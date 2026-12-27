import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../../workers/src/index';
import type { Env } from '../../workers/src/env';
import {
  DATA_WORKFLOW_FILE,
  runDataCron,
  shanghaiDateKey,
  slotForCron,
} from '../../workers/src/data-cron';
import { SqliteD1, sqliteRow } from './d1';
import { FakeGitHub } from './fake-github';

interface Harness {
  env: Env;
  db: SqliteD1;
  github: FakeGitHub;
}

const CRON_1630 = '30 8 * * 1-5';
const CRON_1830 = '30 10 * * 1-5';

function harness(overrides: Partial<Env> = {}): Harness {
  const db = new SqliteD1();
  db.applyMigrations();
  const github = new FakeGitHub();
  vi.stubGlobal('fetch', github.handler);
  const env: Env = {
    DB: db,
    GITHUB_OWNER: 'jasperwzm',
    GITHUB_REPO: 'stock-workbench',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'test-token',
    GITHUB_DISPATCH_TOKEN: 'test-dispatch-token',
    ...overrides,
  };
  return { env, db, github };
}

async function fireScheduled(
  env: Env,
  cron: string,
  scheduledTime: number,
): Promise<void> {
  const pending: Promise<unknown>[] = [];
  await worker.scheduled(
    { cron, scheduledTime },
    env,
    { waitUntil: (promise) => pending.push(promise) },
  );
  await Promise.all(pending);
}

function dispatchCount(db: SqliteD1): number {
  return sqliteRow<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM data_dispatches')!.n;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('盘后数据 Cron · 派发 update-data.yml', () => {
  it('16:30 / 18:30 分别派发对应 slot；同一交易日同一档位重复触发只派发一次', async () => {
    const { env, db, github } = harness();
    try {
      const at1630 = Date.parse('2026-12-25T08:30:00Z'); // 2026-12-25 16:30 Asia/Shanghai
      await fireScheduled(env, CRON_1630, at1630);
      expect(github.dispatches).toEqual([
        {
          workflow: DATA_WORKFLOW_FILE,
          ref: 'main',
          inputs: { slot: '1630' },
          token: 'test-dispatch-token',
        },
      ]);
      expect(
        sqliteRow(db, 'SELECT run_date, slot, status, workflow FROM data_dispatches WHERE run_date = ? AND slot = ?', '2026-12-25', '1630'),
      ).toMatchObject({
        run_date: '2026-12-25',
        slot: '1630',
        status: 'dispatched',
        workflow: 'update-data.yml',
      });

      // Cloudflare / 手动重放同一交易日 16:30：幂等跳过，不再调用 GitHub。
      const requestsBefore = github.requests.length;
      await fireScheduled(env, CRON_1630, at1630);
      await fireScheduled(env, CRON_1630, Date.parse('2026-12-25T08:35:00Z'));
      expect(github.dispatches).toHaveLength(1);
      expect(github.requests.length).toBe(requestsBefore);
      expect(dispatchCount(db)).toBe(1);

      // 同日 18:30 是独立档位，需要补跑一次。
      const at1830 = Date.parse('2026-12-25T10:30:00Z');
      const result = await runDataCron(env, CRON_1830, at1830);
      expect(result).toEqual({ status: 'dispatched', runDate: '2026-12-25', slot: '1830' });
      expect(github.dispatches[1]).toMatchObject({
        workflow: 'update-data.yml',
        ref: 'main',
        inputs: { slot: '1830' },
      });
      expect(dispatchCount(db)).toBe(2);

      // 下一个交易日仍会正常派发。
      await fireScheduled(env, CRON_1830, Date.parse('2026-12-28T10:30:00Z'));
      expect(github.dispatches).toHaveLength(3);
      expect(dispatchCount(db)).toBe(3);
    } finally {
      db.close();
    }
  });

  it('并发触发同一日期档位：只有一个派发，另一个判为 duplicate', async () => {
    const { env, db, github } = harness();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        started = resolve;
      });
      const slowFetch: typeof fetch = async (input, init) => {
        started();
        await gate;
        return github.handler(input, init);
      };
      const at = Date.parse('2026-12-25T08:30:00Z');
      const first = runDataCron(env, CRON_1630, at, slowFetch);
      await startedPromise;
      const second = await runDataCron(env, CRON_1630, at, github.handler);
      expect(second).toEqual({ status: 'duplicate', runDate: '2026-12-25', slot: '1630' });
      release();
      expect(await first).toEqual({ status: 'dispatched', runDate: '2026-12-25', slot: '1630' });
      expect(github.dispatches).toHaveLength(1);
      expect(dispatchCount(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it('GitHub 派发失败会释放 pending 占位并记录错误，同档位随后可以重试成功', async () => {
    const { env, db, github } = harness();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const at = Date.parse('2026-12-25T08:30:00Z');
      github.failNextDispatch = 'server';
      const failed = await runDataCron(env, CRON_1630, at);
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('GitHub');
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(github.dispatches).toHaveLength(0);
      expect(dispatchCount(db)).toBe(0);

      const retried = await runDataCron(env, CRON_1630, at);
      expect(retried).toEqual({ status: 'dispatched', runDate: '2026-12-25', slot: '1630' });
      expect(github.dispatches).toHaveLength(1);
      expect(dispatchCount(db)).toBe(1);

      // 已成功派发后再遇到失败状态也不会覆盖幂等记录。
      github.failNextDispatch = 'forbidden';
      const duplicate = await runDataCron(env, CRON_1630, at);
      expect(duplicate.status).toBe('duplicate');
      expect(dispatchCount(db)).toBe(1);
    } finally {
      consoleError.mockRestore();
      db.close();
    }
  });

  it('优先用 GITHUB_DISPATCH_TOKEN；未单独配置时退回 GITHUB_TOKEN；都没配置则失败且不落幂等记录', async () => {
    const first = harness();
    try {
      await runDataCron(first.env, CRON_1630, Date.parse('2026-12-25T08:30:00Z'));
      expect(first.github.dispatches[0].token).toBe('test-dispatch-token');
    } finally {
      first.db.close();
    }

    const second = harness({ GITHUB_DISPATCH_TOKEN: undefined, GITHUB_TOKEN: 'test-token' });
    try {
      await runDataCron(second.env, CRON_1630, Date.parse('2026-12-25T08:30:00Z'));
      expect(second.github.dispatches[0].token).toBe('test-token');
    } finally {
      second.db.close();
    }

    const third = harness({ GITHUB_DISPATCH_TOKEN: undefined, GITHUB_TOKEN: undefined });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runDataCron(third.env, CRON_1630, Date.parse('2026-12-25T08:30:00Z'));
      expect(result.status).toBe('failed');
      expect(result.error).toContain('尚未配置');
      expect(third.github.dispatches).toHaveLength(0);
      expect(dispatchCount(third.db)).toBe(0);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
      third.db.close();
    }
  });

  it('其他 cron 只清理过期会话，不触发数据工作流', async () => {
    const { env, db, github } = harness();
    try {
      db.db
        .prepare("INSERT INTO sessions (token_hash, created_at, expires_at, revoked_at) VALUES ('old', 0, 1, NULL)")
        .run();
      await fireScheduled(env, '0 0 * * *', Date.parse('2026-12-25T00:00:00Z'));
      expect(sqliteRow(db, 'SELECT token_hash FROM sessions')).toBeUndefined();
      expect(github.dispatches).toHaveLength(0);
      expect(dispatchCount(db)).toBe(0);
      expect(await runDataCron(env, '0 0 * * *', Date.parse('2026-12-25T00:00:00Z'))).toEqual({
        status: 'ignored',
      });
    } finally {
      db.close();
    }
  });

  it('Cron 槽位映射与 Asia/Shanghai 日期键不受 UTC 跨日影响', () => {
    expect(slotForCron(CRON_1630)).toBe('1630');
    expect(slotForCron(CRON_1830)).toBe('1830');
    expect(slotForCron('  30   8 * * 1-5 ')).toBe('1630');
    expect(slotForCron('0 0 * * *')).toBeNull();
    expect(shanghaiDateKey(Date.parse('2026-12-25T15:59:59Z'))).toBe('2026-12-25');
    expect(shanghaiDateKey(Date.parse('2026-12-25T16:00:00Z'))).toBe('2026-12-26');
    expect(shanghaiDateKey(Date.parse('2026-12-25T08:30:00Z'))).toBe('2026-12-25');
    expect(shanghaiDateKey(Date.parse('2026-12-25T10:30:00Z'))).toBe('2026-12-25');
    expect(shanghaiDateKey(Date.parse('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
  });
});
