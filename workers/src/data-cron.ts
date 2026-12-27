import type { Env } from './env';
import { dispatchWorkflow, githubDispatchConfig } from './github';

export const DATA_WORKFLOW_FILE = 'update-data.yml';

/** Cloudflare Cron 是 UTC；16:30 / 18:30 Asia/Shanghai = 08:30 / 10:30 UTC，周一至周五触发。 */
export const DATA_CRON_SLOTS: Readonly<Record<string, string>> = {
  '30 8 * * 1-5': '1630',
  '30 10 * * 1-5': '1830',
};

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface DataCronResult {
  status: 'dispatched' | 'duplicate' | 'failed' | 'ignored';
  runDate?: string;
  slot?: string;
  error?: string;
}

function normalizeCron(cron: string): string {
  return cron.trim().replace(/\s+/g, ' ');
}

/** 交易日 / 幂等键用 Asia/Shanghai 日期，不依赖 Worker 运行环境本地时区。 */
export function shanghaiDateKey(epochMs: number): string {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function slotForCron(cron: string): string | null {
  return DATA_CRON_SLOTS[normalizeCron(cron)] ?? null;
}

export function isDataCron(cron: string): boolean {
  return slotForCron(cron) !== null;
}

async function claimDispatch(
  env: Env,
  runDate: string,
  slot: string,
  now: number,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO data_dispatches
       (run_date, slot, status, workflow, created_at, updated_at, dispatched_at)
     VALUES (?, ?, 'pending', ?, ?, ?, NULL)`,
  )
    .bind(runDate, slot, DATA_WORKFLOW_FILE, now, now)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * 订阅盘后 Cron：同一交易日同一档位幂等派发一次 update-data.yml。
 * 节假日不在这里判断「是不是交易日」——工作日 cron 照常触发，由工作流里的真实行情时间戳探针
 * 判断当天是否有新交易日并正常跳过（不按工作日硬更新）。派发失败会释放 pending 占用，便于重试。
 */
export async function runDataCron(
  env: Env,
  cron: string,
  scheduledTime: number,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<DataCronResult> {
  const slot = slotForCron(cron);
  if (!slot) return { status: 'ignored' };
  const now = scheduledTime > 0 ? scheduledTime : Date.now();
  const runDate = shanghaiDateKey(now);

  try {
    const config = githubDispatchConfig(env);
    const claimed = await claimDispatch(env, runDate, slot, now);
    if (!claimed) {
      return { status: 'duplicate', runDate, slot };
    }
    try {
      await dispatchWorkflow(config, DATA_WORKFLOW_FILE, { slot }, fetchImpl);
    } catch (error) {
      // 派发失败不能留下 pending 占位，否则当天后续重试会被误判为已派发。
      await env.DB.prepare(
        "DELETE FROM data_dispatches WHERE run_date = ? AND slot = ? AND status = 'pending'",
      )
        .bind(runDate, slot)
        .run();
      throw error;
    }
    await env.DB.prepare(
      "UPDATE data_dispatches SET status = 'dispatched', updated_at = ?, dispatched_at = ? WHERE run_date = ? AND slot = ?",
    )
      .bind(Date.now(), Date.now(), runDate, slot)
      .run();
    return { status: 'dispatched', runDate, slot };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[data-cron] 派发 ${DATA_WORKFLOW_FILE} 失败 (${runDate} ${slot}): ${message}`,
    );
    return { status: 'failed', runDate, slot, error: message };
  }
}
