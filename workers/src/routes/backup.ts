import type { Env, R2Bucket, R2ListedObject, R2Object } from '../env';
import { ApiError, json } from '../http';
import { requireSession } from '../auth';

export const BACKUP_STATUS_KEY = 'status/latest.json';
export const BACKUP_CONTENT_PREFIX = 'daily/content/';
export const BACKUP_D1_PREFIX = 'daily/d1/';
export const BACKUP_MONTHLY_PREFIX = 'monthly/';

export const BACKUP_RETENTION = {
  contentDaily: 30,
  d1Daily: 30,
  monthly: 12,
} as const;

const CONTENT_KEY_RE = /^daily\/content\/(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\.zip$/;
const D1_KEY_RE = /^daily\/d1\/(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\.sql$/;
const MONTHLY_KEY_RE = /^monthly\/full-(\d{4}-(?:0[1-9]|1[0-2]))\.zip$/;

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export type BackupKind = 'content' | 'd1' | 'monthly';

export interface BackupKeyInfo {
  kind: BackupKind;
  date?: string;
  month?: string;
}

interface DownloadRow {
  month: string;
  downloaded_at: number;
  size_bytes: number | null;
}

interface BackupListItem {
  key: string;
  size: number;
  uploadedAt: string;
  date?: string;
  month?: string;
}

function methodNotAllowed(): never {
  throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
}

export function classifyBackupKey(key: string): BackupKeyInfo | null {
  let match = CONTENT_KEY_RE.exec(key);
  if (match) return { kind: 'content', date: match[1] };
  match = D1_KEY_RE.exec(key);
  if (match) return { kind: 'd1', date: match[1] };
  match = MONTHLY_KEY_RE.exec(key);
  if (match) return { kind: 'monthly', month: match[1] };
  return null;
}

export function shanghaiMonthKey(epochMs: number): string {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 7);
}

function uploadIso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function requireBackups(env: Env): R2Bucket {
  if (!env.BACKUPS) {
    throw new ApiError(503, 'backup_not_configured', '备份存储尚未配置，请在 Worker 绑定 R2 存储桶 BACKUPS');
  }
  return env.BACKUPS;
}

async function listAll(bucket: R2Bucket, prefix: string): Promise<R2ListedObject[]> {
  const out: R2ListedObject[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await bucket.list({ prefix, limit: 1000, cursor });
    out.push(...result.objects);
    if (!result.truncated) break;
    if (!result.cursor || result.cursor === cursor) break;
    cursor = result.cursor;
  }
  return out;
}

function listedItems(objects: R2ListedObject[], kind: BackupKind): BackupListItem[] {
  const out: BackupListItem[] = [];
  for (const obj of objects) {
    const info = classifyBackupKey(obj.key);
    if (!info || info.kind !== kind) continue;
    const item: BackupListItem = {
      key: obj.key,
      size: obj.size,
      uploadedAt: uploadIso(obj.uploaded),
    };
    if (info.date) item.date = info.date;
    if (info.month) item.month = info.month;
    out.push(item);
  }
  out.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  return out;
}

async function readStatus(bucket: R2Bucket): Promise<Record<string, unknown> | null> {
  let object: R2Object | null;
  try {
    object = await bucket.get(BACKUP_STATUS_KEY);
  } catch {
    throw new ApiError(502, 'backup_storage_error', '暂时无法读取备份状态，请稍后再试');
  }
  if (!object) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await object.text()) as unknown;
  } catch {
    throw new ApiError(502, 'backup_status_invalid', '备份状态文件已损坏，无法读取最近备份结果');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ApiError(502, 'backup_status_invalid', '备份状态文件格式不正确');
  }
  return parsed as Record<string, unknown>;
}

function parseDownloadKey(value: string): string {
  return value.trim();
}

export async function handleBackupStatus(
  request: Request,
  env: Env,
  now = Date.now(),
): Promise<Response> {
  if (request.method !== 'GET') methodNotAllowed();
  await requireSession(request, env, now);
  const bucket = requireBackups(env);
  const currentMonth = shanghaiMonthKey(now);

  let listed: { contentDaily: BackupListItem[]; d1Daily: BackupListItem[]; monthly: BackupListItem[] };
  try {
    const [content, d1, monthly] = await Promise.all([
      listAll(bucket, BACKUP_CONTENT_PREFIX),
      listAll(bucket, BACKUP_D1_PREFIX),
      listAll(bucket, BACKUP_MONTHLY_PREFIX),
    ]);
    listed = {
      contentDaily: listedItems(content, 'content'),
      d1Daily: listedItems(d1, 'd1'),
      monthly: listedItems(monthly, 'monthly'),
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'backup_storage_error', '暂时无法读取备份列表，请稍后再试');
  }

  const latest = await readStatus(bucket);
  const row = await env.DB.prepare(
    'SELECT month, downloaded_at, size_bytes FROM backup_monthly_downloads WHERE month = ?',
  )
    .bind(currentMonth)
    .first<DownloadRow>();

  return json({
    ok: true,
    configured: true,
    serverTime: new Date(now).toISOString(),
    currentMonth,
    latest,
    monthlyDownload: {
      month: currentMonth,
      downloaded: Boolean(row),
      downloadedAt: row ? new Date(row.downloaded_at).toISOString() : null,
    },
    retention: {
      contentDaily: BACKUP_RETENTION.contentDaily,
      d1Daily: BACKUP_RETENTION.d1Daily,
      monthly: BACKUP_RETENTION.monthly,
    },
    backups: listed,
  });
}

function downloadFilename(info: BackupKeyInfo, key: string): string {
  if (info.kind === 'content') return `stock-workbench-content-${info.date}.zip`;
  if (info.kind === 'd1') return `stock-workbench-d1-${info.date}.sql`;
  return `stock-workbench-full-${info.month}.zip`;
}

export async function handleBackupDownload(
  request: Request,
  env: Env,
  now = Date.now(),
): Promise<Response> {
  if (request.method !== 'GET') methodNotAllowed();
  await requireSession(request, env, now);
  const bucket = requireBackups(env);

  const url = new URL(request.url);
  const rawKey = url.searchParams.get('key');
  if (!rawKey) throw new ApiError(400, 'missing_backup_key', '缺少备份文件标识');
  const key = parseDownloadKey(rawKey);
  const info = classifyBackupKey(key);
  if (!info) throw new ApiError(400, 'invalid_backup_key', '备份文件标识不合法');

  let object: R2Object | null;
  try {
    object = await bucket.get(key);
  } catch {
    throw new ApiError(502, 'backup_storage_error', '暂时无法读取备份文件，请稍后再试');
  }
  if (!object) throw new ApiError(404, 'backup_not_found', '找不到这份备份，可能已被保留策略清理');

  let bytes: ArrayBuffer;
  try {
    bytes = await object.arrayBuffer();
  } catch {
    throw new ApiError(502, 'backup_storage_error', '读取备份文件内容失败，请稍后再试');
  }

  if (info.kind === 'monthly' && info.month) {
    await env.DB.prepare(
      `INSERT INTO backup_monthly_downloads (month, downloaded_at, size_bytes)
       VALUES (?, ?, ?)
       ON CONFLICT(month) DO UPDATE SET
         downloaded_at = excluded.downloaded_at,
         size_bytes = excluded.size_bytes`,
    )
      .bind(info.month, now, bytes.byteLength)
      .run();
  }

  const filename = downloadFilename(info, key);
  const contentType =
    info.kind === 'd1' ? 'application/sql; charset=utf-8' : 'application/zip';
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
