import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../workers/src/index';
import type { Env, R2Bucket, R2ListedObject, R2Object, R2Objects } from '../../workers/src/env';
import {
  BACKUP_STATUS_KEY,
  classifyBackupKey,
  handleBackupDownload,
  handleBackupStatus,
  shanghaiMonthKey,
} from '../../workers/src/routes/backup';
import { SqliteD1, sqliteRow } from './d1';

const ORIGIN = 'https://jasperwzm.github.io';
const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-session-secret-0123456789';

interface StoredObject {
  bytes: Uint8Array;
  uploaded: Date;
  contentType?: string;
}

class FakeR2 implements R2Bucket {
  readonly objects = new Map<string, StoredObject>();
  readonly calls: Array<{ op: string; key?: string; prefix?: string }> = [];
  failGet = false;
  failList = false;
  failPut = false;
  private clock = Date.parse('2026-12-27T00:00:00Z');

  seed(key: string, value: string | Uint8Array, contentType = 'application/octet-stream'): void {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    this.clock += 1000;
    this.objects.set(key, {
      bytes: new Uint8Array(bytes),
      uploaded: new Date(this.clock),
      contentType,
    });
  }

  private listed(key: string): R2ListedObject | null {
    const obj = this.objects.get(key);
    if (!obj) return null;
    return {
      key,
      size: obj.bytes.byteLength,
      uploaded: obj.uploaded,
      httpMetadata: { contentType: obj.contentType },
    };
  }

  async head(key: string): Promise<R2ListedObject | null> {
    this.calls.push({ op: 'head', key });
    return this.listed(key);
  }

  async get(key: string): Promise<R2Object | null> {
    this.calls.push({ op: 'get', key });
    if (this.failGet) throw new Error('R2 get failed');
    const obj = this.objects.get(key);
    if (!obj) return null;
    return {
      key,
      size: obj.bytes.byteLength,
      uploaded: obj.uploaded,
      httpMetadata: { contentType: obj.contentType },
      async arrayBuffer() {
        return obj.bytes.buffer.slice(obj.bytes.byteOffset, obj.bytes.byteOffset + obj.bytes.byteLength) as ArrayBuffer;
      },
      async text() {
        return new TextDecoder().decode(obj.bytes);
      },
    };
  }

  async put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string | Blob | ReadableStream | null,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown> {
    this.calls.push({ op: 'put', key });
    if (this.failPut) throw new Error('R2 put failed');
    let bytes: Uint8Array;
    if (typeof value === 'string') bytes = new TextEncoder().encode(value);
    else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
    else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else bytes = new Uint8Array();
    this.objects.set(key, {
      bytes: new Uint8Array(bytes),
      uploaded: new Date((this.clock += 1000)),
      contentType: options?.httpMetadata?.contentType,
    });
    return { key };
  }

  async delete(keys: string | string[]): Promise<unknown> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
    return {};
  }

  async list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<R2Objects> {
    this.calls.push({ op: 'list', prefix: options?.prefix });
    if (this.failList) throw new Error('R2 list failed');
    const prefix = options?.prefix ?? '';
    const all = Array.from(this.objects.keys())
      .filter((key) => key.startsWith(prefix))
      .sort();
    const start = options?.cursor ? Number(options.cursor) : 0;
    const limit = options?.limit ?? 1000;
    const slice = all.slice(start, start + limit);
    const truncated = start + slice.length < all.length;
    const objects: R2ListedObject[] = [];
    for (const key of slice) {
      const item = this.listed(key);
      if (item) objects.push(item);
    }
    return {
      objects,
      truncated,
      cursor: truncated ? String(start + slice.length) : undefined,
    };
  }
}

interface Harness {
  env: Env;
  db: SqliteD1;
  r2: FakeR2;
  cookie: string;
}

async function makeHarness(overrides: Partial<Env> = {}): Promise<Harness> {
  const db = new SqliteD1();
  db.applyMigrations();
  const r2 = new FakeR2();
  const env: Env = {
    DB: db,
    BACKUPS: r2,
    ADMIN_PASSWORD: PASSWORD,
    SESSION_SECRET: SECRET,
    ALLOWED_ORIGINS: ORIGIN,
    ...overrides,
  };
  const login = await worker.fetch(
    new Request('https://api.example/api/auth/login', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    }),
    env,
  );
  expect(login.status).toBe(200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  return { env, db, r2, cookie };
}

function makeRequest(
  method: string,
  path: string,
  cookie?: string,
  payload?: unknown,
): Request {
  const headers = new Headers({ origin: ORIGIN });
  if (cookie) headers.set('cookie', cookie);
  if (payload !== undefined) headers.set('content-type', 'application/json');
  return new Request(`https://api.example${path}`, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

const NOW = Date.parse('2026-12-27T08:00:00Z');

let active: Harness[] = [];

afterEach(() => {
  for (const h of active) h.db.close();
  active = [];
  vi.restoreAllMocks();
});

beforeEach(() => {
  active = [];
});

describe('备份接口 · 登录保护与状态', () => {
  it('未登录不能看状态或下载，且不会触碰 R2 / D1 标记', async () => {
    const h = await makeHarness();
    active.push(h);
    h.r2.seed('monthly/full-2026-12.zip', 'zip-bytes');
    const callsBefore = h.r2.calls.length;

    for (const path of [
      '/api/backup/status',
      '/api/backup/download?key=monthly%2Ffull-2026-12.zip',
    ]) {
      const res = await worker.fetch(makeRequest('GET', path), h.env);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
    }
    expect(h.r2.calls.length).toBe(callsBefore);
    expect(sqliteRow(h.db, 'SELECT * FROM backup_monthly_downloads')).toBeUndefined();
  });

  it('登录后返回最近状态、排序后的备份列表与本月下载标记（不暴露非法 key）', async () => {
    const h = await makeHarness();
    active.push(h);
    const latest = {
      schemaVersion: 1,
      backupDate: '2026-12-27',
      startedAt: '2026-12-27T01:00:00Z',
      finishedAt: '2026-12-27T01:01:00Z',
      ok: true,
      failedStep: null,
      error: null,
      latest: {
        content: { key: 'daily/content/2026-12-27.zip', size: 10, fileCount: 3 },
        d1: { key: 'daily/d1/2026-12-27.sql', size: 4 },
        monthly: { key: 'monthly/full-2026-12.zip', size: 20 },
      },
    };
    h.r2.seed(BACKUP_STATUS_KEY, JSON.stringify(latest), 'application/json');
    h.r2.seed('daily/content/2026-12-26.zip', 'old-content');
    h.r2.seed('daily/content/2026-12-27.zip', 'new-content');
    h.r2.seed('daily/content/ignore.txt', 'ignore');
    h.r2.seed('daily/d1/2026-12-27.sql', 'sql');
    h.r2.seed('monthly/full-2026-11.zip', 'old-month');
    h.r2.seed('monthly/full-2026-12.zip', 'new-month');

    const res = await handleBackupStatus(makeRequest('GET', '/api/backup/status', h.cookie), h.env, NOW);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({
      ok: true,
      configured: true,
      currentMonth: '2026-12',
      monthlyDownload: { month: '2026-12', downloaded: false, downloadedAt: null },
      retention: { contentDaily: 30, d1Daily: 30, monthly: 12 },
    });
    expect(body.latest).toEqual(latest);
    expect(body.backups.contentDaily.map((x: any) => x.key)).toEqual([
      'daily/content/2026-12-27.zip',
      'daily/content/2026-12-26.zip',
    ]);
    expect(body.backups.d1Daily).toHaveLength(1);
    expect(body.backups.monthly.map((x: any) => x.month)).toEqual(['2026-12', '2026-11']);
    expect(body.backups.contentDaily[0]).toMatchObject({
      key: 'daily/content/2026-12-27.zip',
      date: '2026-12-27',
      size: 11,
    });
    expect(body.serverTime).toBe('2026-12-27T08:00:00.000Z');
  });

  it('未绑定 BACKUPS 时登录后返回 503，未登录仍先返回 401', async () => {
    const h = await makeHarness({ BACKUPS: undefined });
    active.push(h);
    const anon = await worker.fetch(makeRequest('GET', '/api/backup/status'), h.env);
    expect(anon.status).toBe(401);

    const status = await worker.fetch(makeRequest('GET', '/api/backup/status', h.cookie), h.env);
    expect(status.status).toBe(503);
    expect(await status.json()).toMatchObject({
      ok: false,
      error: { code: 'backup_not_configured' },
    });
    const download = await worker.fetch(
      makeRequest('GET', '/api/backup/download?key=monthly%2Ffull-2026-12.zip', h.cookie),
      h.env,
    );
    expect(download.status).toBe(503);
  });

  it('状态文件缺失返回 latest=null；损坏或 R2 读取失败返回明确 502', async () => {
    const h = await makeHarness();
    active.push(h);
    const missing = await handleBackupStatus(makeRequest('GET', '/api/backup/status', h.cookie), h.env, NOW);
    expect(missing.status).toBe(200);
    expect((await missing.json()) as Record<string, unknown>).toMatchObject({ ok: true, latest: null });

    h.r2.seed(BACKUP_STATUS_KEY, '{broken', 'application/json');
    const broken = await worker.fetch(makeRequest('GET', '/api/backup/status', h.cookie), h.env);
    expect(broken.status).toBe(502);
    expect(await broken.json()).toMatchObject({
      ok: false,
      error: { code: 'backup_status_invalid' },
    });

    h.r2.failList = true;
    const listFail = await worker.fetch(makeRequest('GET', '/api/backup/status', h.cookie), h.env);
    expect(listFail.status).toBe(502);
    expect(await listFail.json()).toMatchObject({
      ok: false,
      error: { code: 'backup_storage_error' },
    });
  });
});

describe('备份接口 · 受保护下载与月度下载标记', () => {
  it('下载月全量包写入当月标记，状态随即显示本月已下载；旧月份不算本月', async () => {
    const h = await makeHarness();
    active.push(h);
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]);
    const currentMonth = shanghaiMonthKey(Date.now());
    const [year, month] = currentMonth.split('-').map(Number);
    const previousMonth =
      month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
    const previousKey = `monthly/full-${previousMonth}.zip`;
    const currentKey = `monthly/full-${currentMonth}.zip`;
    h.r2.seed(previousKey, new Uint8Array([1]));
    h.r2.seed(currentKey, zipBytes);

    const oldMonth = await worker.fetch(
      makeRequest('GET', `/api/backup/download?key=${encodeURIComponent(previousKey)}`, h.cookie),
      h.env,
    );
    expect(oldMonth.status).toBe(200);
    expect(await oldMonth.arrayBuffer()).toEqual(new Uint8Array([1]).buffer);
    expect(
      sqliteRow<{ month: string }>(h.db, 'SELECT month FROM backup_monthly_downloads'),
    ).toEqual({ month: previousMonth });
    let status = await handleBackupStatus(makeRequest('GET', '/api/backup/status', h.cookie), h.env, Date.now());
    expect((await status.json()) as Record<string, any>).toMatchObject({
      monthlyDownload: { month: currentMonth, downloaded: false },
    });

    const current = await worker.fetch(
      makeRequest('GET', `/api/backup/download?key=${encodeURIComponent(currentKey)}`, h.cookie),
      h.env,
    );
    expect(current.status).toBe(200);
    expect(current.headers.get('content-type')).toBe('application/zip');
    expect(current.headers.get('content-disposition')).toBe(
      `attachment; filename="stock-workbench-full-${currentMonth}.zip"`,
    );
    expect(current.headers.get('cache-control')).toBe('private, no-store');
    expect(current.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await current.arrayBuffer())).toEqual(zipBytes);

    const row = sqliteRow<{ month: string; downloaded_at: number; size_bytes: number }>(
      h.db,
      'SELECT month, downloaded_at, size_bytes FROM backup_monthly_downloads WHERE month = ?',
      currentMonth,
    );
    expect(row?.month).toBe(currentMonth);
    expect(row?.size_bytes).toBe(zipBytes.byteLength);
    expect(row?.downloaded_at).toBeTypeOf('number');

    status = await handleBackupStatus(makeRequest('GET', '/api/backup/status', h.cookie), h.env, Date.now());
    const body = (await status.json()) as Record<string, any>;
    expect(body.monthlyDownload).toMatchObject({
      month: currentMonth,
      downloaded: true,
    });
    expect(body.monthlyDownload.downloadedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('下载 content / D1 返回附件头但不写月度标记；不存在 / 非法 key 给出可读错误', async () => {
    const h = await makeHarness();
    active.push(h);
    h.r2.seed('daily/content/2026-12-27.zip', 'content-zip');
    h.r2.seed('daily/d1/2026-12-27.sql', 'CREATE TABLE t (id TEXT);');

    const content = await worker.fetch(
      makeRequest('GET', '/api/backup/download?key=daily%2Fcontent%2F2026-12-27.zip', h.cookie),
      h.env,
    );
    expect(content.status).toBe(200);
    expect(content.headers.get('content-type')).toBe('application/zip');
    expect(content.headers.get('content-disposition')).toBe(
      'attachment; filename="stock-workbench-content-2026-12-27.zip"',
    );
    expect(await content.text()).toBe('content-zip');

    const d1 = await worker.fetch(
      makeRequest('GET', '/api/backup/download?key=daily%2Fd1%2F2026-12-27.sql', h.cookie),
      h.env,
    );
    expect(d1.status).toBe(200);
    expect(d1.headers.get('content-type')).toBe('application/sql; charset=utf-8');
    expect(d1.headers.get('content-disposition')).toBe(
      'attachment; filename="stock-workbench-d1-2026-12-27.sql"',
    );
    expect(await d1.text()).toBe('CREATE TABLE t (id TEXT);');
    expect(sqliteRow(h.db, 'SELECT * FROM backup_monthly_downloads')).toBeUndefined();

    const notFound = await worker.fetch(
      makeRequest('GET', '/api/backup/download?key=monthly%2Ffull-2026-10.zip', h.cookie),
      h.env,
    );
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toMatchObject({ error: { code: 'backup_not_found' } });

    const missingKey = await worker.fetch(
      makeRequest('GET', '/api/backup/download', h.cookie),
      h.env,
    );
    expect(missingKey.status).toBe(400);
    expect(await missingKey.json()).toMatchObject({ error: { code: 'missing_backup_key' } });

    for (const key of [
      'status/latest.json',
      '../status/latest.json',
      'daily/content/2026-99-99.zip',
      'daily/content/2026-12-27.zip/../x',
      'monthly/full-2026-12.json',
    ]) {
      const bad = await worker.fetch(
        makeRequest('GET', `/api/backup/download?key=${encodeURIComponent(key)}`, h.cookie),
        h.env,
      );
      expect(bad.status, key).toBe(400);
      expect(await bad.json()).toMatchObject({ error: { code: 'invalid_backup_key' } });
    }
  });

  it('退出登录 / 过期会话后下载被拒绝；非 GET 方法 405', async () => {
    const h = await makeHarness();
    active.push(h);
    h.r2.seed('daily/content/2026-12-27.zip', 'zip');
    const logout = await worker.fetch(
      makeRequest('POST', '/api/auth/logout', h.cookie),
      h.env,
    );
    expect(logout.status).toBe(200);
    const res = await worker.fetch(
      makeRequest('GET', '/api/backup/download?key=daily%2Fcontent%2F2026-12-27.zip', h.cookie),
      h.env,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'unauthorized' } });

    const h2 = await makeHarness();
    active.push(h2);
    const method = await worker.fetch(
      makeRequest('POST', '/api/backup/status', h2.cookie, {}),
      h2.env,
    );
    expect(method.status).toBe(405);
  });

  it('R2 下载失败或读取失败返回 502，且不会误写月度标记', async () => {
    const h = await makeHarness();
    active.push(h);
    h.r2.seed('monthly/full-2026-12.zip', 'zip');
    h.r2.failGet = true;
    const res = await worker.fetch(
      makeRequest('GET', '/api/backup/download?key=monthly%2Ffull-2026-12.zip', h.cookie),
      h.env,
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'backup_storage_error' } });
    expect(sqliteRow(h.db, 'SELECT * FROM backup_monthly_downloads')).toBeUndefined();
  });
});

describe('备份 key 分类与月份计算', () => {
  it('严格只认三类备份 key', () => {
    expect(classifyBackupKey('daily/content/2026-12-27.zip')).toEqual({
      kind: 'content',
      date: '2026-12-27',
    });
    expect(classifyBackupKey('daily/d1/2026-12-27.sql')).toEqual({
      kind: 'd1',
      date: '2026-12-27',
    });
    expect(classifyBackupKey('monthly/full-2026-12.zip')).toEqual({
      kind: 'monthly',
      month: '2026-12',
    });
    expect(classifyBackupKey('monthly/full-2026-13.zip')).toBeNull();
    expect(classifyBackupKey('daily/content/2026-02-31.zip')).not.toBeNull(); // 由备份脚本生成合法日期
    expect(classifyBackupKey('daily/content/2026-12-27.zip.bak')).toBeNull();
    expect(shanghaiMonthKey(Date.parse('2026-12-31T16:00:00Z'))).toBe('2027-01');
    expect(shanghaiMonthKey(Date.parse('2026-12-31T15:59:59Z'))).toBe('2026-12');
  });
});
