import type { Env } from '../env';
import { ApiError, json, readJson } from '../http';
import { requireSession } from '../auth';
import { normalizeState } from '../../../src/lib/screener/config';
import { SCHEMA_VERSION } from '../../../src/lib/screener/types';

const MAX_LIVE_VIEWS = 100;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

interface ViewRow {
  id: string;
  content: string | null;
  revision: number;
  deleted: number;
  updated_at: number;
}

interface MetaRow {
  generation: number;
  order_revision: number;
  order_json: string;
  initialized: number;
  updated_at: number;
}

interface WireView {
  id: string;
  content: unknown | null;
  revision: number;
  deleted: boolean;
  updatedAt: number;
}

interface ParsedViewChange {
  id: string;
  baseRevision: number | null;
  content: unknown | null;
}

interface ParsedOrder {
  ids: string[];
  baseRevision: number;
}

interface ParsedSync {
  generation: number;
  views: ParsedViewChange[];
  order: ParsedOrder | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readState(env: Env): Promise<{ meta: MetaRow; rows: ViewRow[] }> {
  const meta = await env.DB.prepare(
    'SELECT generation, order_revision, order_json, initialized, updated_at FROM view_sync WHERE id = 1',
  ).first<MetaRow>();
  if (!meta) throw new ApiError(500, 'internal_error', '视图同步状态尚未初始化，请先执行 D1 迁移');
  const rows = (
    await env.DB.prepare('SELECT id, content, revision, deleted, updated_at FROM views ORDER BY id').all<ViewRow>()
  ).results ?? [];
  return { meta, rows };
}

function parseOrder(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** 只保留当前有效的视图 id；顺序数组里不能出现重复。 */
function orderWithoutStale(ids: string[], liveIds: Set<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!liveIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function toWire(row: ViewRow): WireView {
  let content: unknown | null = null;
  if (!row.deleted && row.content !== null) {
    try {
      content = JSON.parse(row.content) as unknown;
    } catch {
      throw new ApiError(500, 'internal_error', '视图记录内容损坏');
    }
  }
  return {
    id: row.id,
    content,
    revision: row.revision,
    deleted: Boolean(row.deleted),
    updatedAt: row.updated_at,
  };
}

function stateResponse(
  meta: MetaRow,
  rows: ViewRow[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const liveRows = rows.filter((r) => !r.deleted);
  const liveIds = new Set(liveRows.map((r) => r.id));
  const orderIds = orderWithoutStale(parseOrder(meta.order_json), liveIds);
  return {
    ok: true,
    initialized: Boolean(meta.initialized),
    generation: meta.generation,
    order: { ids: orderIds, revision: meta.order_revision },
    views: rows.map(toWire),
    ...extra,
  };
}

function normalizeView(id: string, content: unknown): { ok: true; view: unknown; serialized: string } | { ok: false; error: string } {
  if (!isRecord(content)) return { ok: false, error: `视图 ${id} 的内容不是对象` };
  if (content.id !== id) return { ok: false, error: `视图 ${id} 的内容里的 id 不一致` };
  const result = normalizeState({
    schemaVersion: SCHEMA_VERSION,
    activeViewId: id,
    views: [content],
  });
  if (!result.ok) return { ok: false, error: result.error };
  const view = result.state.views.find((v) => v.id === id);
  if (!view) return { ok: false, error: `视图 ${id} 校验失败` };
  const serialized = JSON.stringify(view);
  if (new TextEncoder().encode(serialized).byteLength > 200_000) {
    return { ok: false, error: `视图 ${id} 太大` };
  }
  return { ok: true, view, serialized };
}

function parseSyncPayload(input: Record<string, unknown>): ParsedSync {
  if (typeof input.generation !== 'number' || !Number.isInteger(input.generation) || input.generation < 1) {
    throw new ApiError(400, 'invalid_sync', 'generation 不合法');
  }
  const out: ParsedSync = { generation: input.generation, views: [], order: null };

  if (input.views !== undefined && input.views !== null) {
    if (!Array.isArray(input.views)) throw new ApiError(400, 'invalid_sync', 'views 必须是数组');
    if (input.views.length > 300) throw new ApiError(400, 'invalid_sync', '一次提交的视图太多');
    for (const raw of input.views) {
      if (!isRecord(raw)) throw new ApiError(400, 'invalid_sync', '视图条目格式不正确');
      const id = raw.id;
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
        throw new ApiError(400, 'invalid_sync', '视图 id 不合法');
      }
      const base = raw.baseRevision;
      if (base !== null && (typeof base !== 'number' || !Number.isInteger(base) || base < 0)) {
        throw new ApiError(400, 'invalid_sync', `视图 ${id} 的 baseRevision 不合法`);
      }
      const content = raw.content;
      if (content !== null) {
        const normalized = normalizeView(id, content);
        if (!normalized.ok) throw new ApiError(400, 'invalid_view', normalized.error);
        out.views.push({ id, baseRevision: base, content: normalized.view });
      } else {
        out.views.push({ id, baseRevision: base, content: null });
      }
    }
  }

  if (input.order !== undefined && input.order !== null) {
    if (!isRecord(input.order)) throw new ApiError(400, 'invalid_sync', 'order 格式不正确');
    const ids = input.order.ids;
    const baseRevision = input.order.baseRevision;
    if (
      !Array.isArray(ids) ||
      !ids.every((id) => typeof id === 'string' && ID_PATTERN.test(id)) ||
      typeof baseRevision !== 'number' ||
      !Number.isInteger(baseRevision) ||
      baseRevision < 0
    ) {
      throw new ApiError(400, 'invalid_sync', 'order.ids / order.baseRevision 不合法');
    }
    const unique = new Set(ids);
    if (unique.size !== ids.length) throw new ApiError(400, 'invalid_sync', 'order.ids 有重复项');
    out.order = { ids: ids as string[], baseRevision };
  }

  return out;
}

function sameStoredContent(row: ViewRow, content: unknown | null): boolean {
  if (content === null) return Boolean(row.deleted);
  if (row.deleted || row.content === null) return false;
  return row.content === JSON.stringify(content);
}

export async function handleGetViews(request: Request, env: Env): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  const { meta, rows } = await readState(env);
  return json(stateResponse(meta, rows));
}

export async function handleSyncViews(request: Request, env: Env): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  const payload = parseSyncPayload(await readJson(request, 4_000_000));
  const { meta, rows } = await readState(env);
  const now = Date.now();

  if (payload.generation !== meta.generation) {
    // 恢复 D1 后 generation 变了：客户端需要先另存本机副本，再接受这份状态。
    return json(stateResponse(meta, rows, { status: 'generation_mismatch', conflicts: [] }));
  }

  const byId = new Map(rows.map((row) => [row.id, row]));
  const nextById = new Map(rows.map((row) => [row.id, { ...row }]));
  const conflicts: Record<string, unknown>[] = [];
  const applied: string[] = [];
  const changedRows: Array<{ previous: ViewRow | null; next: ViewRow }> = [];
  const newIdOrder: string[] = [];

  for (const change of payload.views) {
    const current = byId.get(change.id) ?? null;
    if (change.baseRevision === null) {
      if (current) {
        if (sameStoredContent(current, change.content)) continue;
        conflicts.push({
          type: 'view',
          id: change.id,
          reason: current.deleted ? 'deleted' : 'exists',
          server: toWire(current),
        });
        continue;
      }
      if (change.content === null) {
        // 新建同时删除：没有要落地的记录。
        continue;
      }
      const next: ViewRow = {
        id: change.id,
        content: JSON.stringify(change.content),
        revision: 1,
        deleted: 0,
        updated_at: now,
      };
      nextById.set(change.id, next);
      changedRows.push({ previous: null, next });
      newIdOrder.push(change.id);
      applied.push(change.id);
      continue;
    }

    if (!current) {
      conflicts.push({ type: 'view', id: change.id, reason: 'unknown', server: null });
      continue;
    }
    if (current.revision !== change.baseRevision) {
      if (sameStoredContent(current, change.content)) {
        // 响应丢失后的重试 / 另一设备已经拿到同一内容：算确认，不制造冲突。
        continue;
      }
      conflicts.push({
        type: 'view',
        id: change.id,
        reason: current.deleted ? 'deleted' : 'updated',
        server: toWire(current),
      });
      continue;
    }
    if (sameStoredContent(current, change.content)) continue;

    const next: ViewRow = {
      id: current.id,
      content: change.content === null ? null : JSON.stringify(change.content),
      revision: current.revision + 1,
      deleted: change.content === null ? 1 : 0,
      updated_at: now,
    };
    nextById.set(next.id, next);
    changedRows.push({ previous: current, next });
    if (change.content === null) {
      // 内容被删除；排序整理在下面统一处理。
    }
    applied.push(change.id);
  }

  const finalRows = Array.from(nextById.values());
  const finalLiveRows = finalRows.filter((row) => !row.deleted);
  if (finalLiveRows.length > MAX_LIVE_VIEWS) {
    throw new ApiError(400, 'too_many_views', `视图最多 ${MAX_LIVE_VIEWS} 个`);
  }
  const finalLiveIds = finalLiveRows.map((row) => row.id);
  const finalLiveSet = new Set(finalLiveIds);
  const currentLiveIds = new Set(rows.filter((row) => !row.deleted).map((row) => row.id));

  const storedOrder = orderWithoutStale(parseOrder(meta.order_json), currentLiveIds);
  // 服务端兜底的顺序：先保留仍存活的原顺序，把新出现的视图追加末尾（按请求里的顺序）。
  const fallbackOrder = [...storedOrder.filter((id) => finalLiveSet.has(id))];
  for (const id of [...newIdOrder, ...finalLiveIds]) {
    if (!fallbackOrder.includes(id) && finalLiveSet.has(id)) fallbackOrder.push(id);
  }

  let finalOrder = fallbackOrder;
  let orderConflict = false;
  if (payload.order) {
    const requested = payload.order.ids;
    const requestedSet = new Set(requested);
    const exactLiveSet =
      requested.length === finalLiveIds.length && finalLiveIds.every((id) => requestedSet.has(id));
    if (!exactLiveSet) {
      orderConflict = true;
    } else if (payload.order.baseRevision === meta.order_revision) {
      finalOrder = requested;
    } else if (JSON.stringify(requested) === JSON.stringify(fallbackOrder)) {
      // 顺序没变，只是基线落后了：跟随服务端整理后的顺序，不算冲突。
      finalOrder = fallbackOrder;
    } else {
      orderConflict = true;
    }
  }
  if (orderConflict) {
    conflicts.push({
      type: 'order',
      reason: 'updated',
      server: {
        ids: fallbackOrder,
        revision: meta.order_revision,
      },
    });
  }

  const orderChanged = JSON.stringify(storedOrder) !== JSON.stringify(finalOrder);
  const nextOrderRevision = orderChanged ? meta.order_revision + 1 : meta.order_revision;
  const nextOrderJson = JSON.stringify(finalOrder);

  // 用条件写保证单视图的乐观并发：revision 没对上就不覆盖（D1 batch 要么整体成功，要么失败回滚）。
  const statements = changedRows.map(({ previous, next }) => {
    if (!previous) {
      return env.DB.prepare(
        'INSERT INTO views (id, content, revision, deleted, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).bind(next.id, next.content, next.revision, next.deleted, next.updated_at);
    }
    return env.DB.prepare(
      'UPDATE views SET content = ?, revision = ?, deleted = ?, updated_at = ? WHERE id = ? AND revision = ?',
    ).bind(next.content, next.revision, next.deleted, next.updated_at, next.id, previous.revision);
  });
  statements.push(
    env.DB.prepare(
      `UPDATE view_sync
          SET order_json = ?, order_revision = ?, initialized = 1, updated_at = ?
        WHERE id = 1 AND order_revision = ? AND generation = ?`,
    ).bind(nextOrderJson, nextOrderRevision, now, meta.order_revision, meta.generation),
  );

  let results;
  try {
    results = await env.DB.batch(statements);
  } catch (error) {
    // 两设备同时写同一个视图 / 新建同 id：D1 约束或事务回滚，让客户端拉最新状态再合并。
    console.error('view sync write failed', error);
    throw new ApiError(409, 'sync_retry', '视图在同步时发生了并发变化，请刷新后重试');
  }
  const metaResult = results[results.length - 1];
  const metaOk = (metaResult?.meta?.changes ?? 0) === 1;
  const changedOk = changedRows.every((_, i) => (results[i]?.meta?.changes ?? 0) === 1);
  if (!metaOk || !changedOk) {
    throw new ApiError(409, 'sync_retry', '视图在同步时发生了并发变化，请刷新后重试');
  }

  const responseMeta: MetaRow = {
    generation: meta.generation,
    order_revision: nextOrderRevision,
    order_json: nextOrderJson,
    initialized: 1,
    updated_at: now,
  };
  const response = stateResponse(responseMeta, Array.from(nextById.values()), {
    status: conflicts.length > 0 ? 'conflict' : 'ok',
    conflicts,
    applied,
  });
  return json(response);
}

export type { ParsedSync };
