// 筛选台视图同步的纯函数：请求差异、合并服务端快照、冲突与首次合并预览。
// 仅依赖 types/config，不碰 DOM / fetch，方便在 Node 与浏览器共用与单测。
import { createDefaultViews, normalizeState } from './config';
import { SCHEMA_VERSION, type ScreenerState, type View } from './types';

export const SYNC_META_KEY = 'stock-workbench:screener:sync:v1';
export const GENERATION_BACKUP_PREFIX = 'stock-workbench:screener:generation-backup:';

export interface WireView {
  id: string;
  content: View | null;
  revision: number;
  deleted: boolean;
  updatedAt?: number;
}

export interface WireOrder {
  ids: string[];
  revision: number;
}

export interface SyncSnapshot {
  ok: true;
  initialized: boolean;
  generation: number;
  order: WireOrder;
  views: WireView[];
  status?: string;
  conflicts?: ServerConflict[];
  applied?: string[];
}

export type ServerConflict =
  | { type: 'view'; id: string; reason: string; server: WireView | null }
  | { type: 'order'; reason: string; server: WireOrder };

export interface BaselineEntry {
  revision: number;
  /** 规范化视图 JSON；null 表示服务端该 id 是墓碑（已删除）。 */
  contentJson: string | null;
}

export type PendingReason = 'updated' | 'exists' | 'unknown' | 'deleted';

export interface PendingConflict {
  id: string;
  reason: PendingReason;
  /** 本机修改后的视图；删除冲突时本机视图已被移出列表，只留在这里，不能丢。 */
  local: View | null;
  server: WireView | null;
  at: number;
}

export interface SyncMeta {
  version: 1;
  hasSynced: boolean;
  generation: number;
  orderRevision: number;
  orderIds: string[];
  baseline: Record<string, BaselineEntry>;
  pending: Record<string, PendingConflict>;
}

export interface ViewChange {
  id: string;
  baseRevision: number | null;
  content: View | null;
}

export interface SyncRequest {
  generation: number;
  views: ViewChange[];
  order?: { ids: string[]; baseRevision: number };
}

export interface SentInfo {
  views: Record<string, string | null>;
  order: { ids: string[]; baseRevision: number } | null;
  hadChanges: boolean;
}

export interface BuiltSyncRequest {
  request: SyncRequest;
  sent: SentInfo;
}

export interface SyncEvent {
  type: 'remote_deleted' | 'order_refreshed' | 'delete_not_applied' | 'generation_changed';
  id?: string;
  message: string;
}

export interface SyncApplyResult {
  state: ScreenerState;
  meta: SyncMeta;
  events: SyncEvent[];
}

export interface MergePreviewItem {
  id: string;
  status: 'same' | 'local-only' | 'cloud-only' | 'conflict';
  reason?: 'updated' | 'deleted';
  local: View | null;
  server: WireView | null;
}

export interface MergePreview {
  items: MergePreviewItem[];
  conflicts: MergePreviewItem[];
  localCount: number;
  cloudCount: number;
}

export type MergeChoice = 'local' | 'cloud';

export function createSyncMeta(): SyncMeta {
  return {
    version: 1,
    hasSynced: false,
    generation: 1,
    orderRevision: 0,
    orderIds: [],
    baseline: {},
    pending: {},
  };
}

export function parseSyncMeta(text: string | null | undefined): SyncMeta {
  if (!text) return createSyncMeta();
  try {
    const raw = JSON.parse(text) as Partial<SyncMeta> | null;
    if (!raw || typeof raw !== 'object' || raw.version !== 1) return createSyncMeta();
    const baseline: Record<string, BaselineEntry> = {};
    if (raw.baseline && typeof raw.baseline === 'object') {
      for (const [id, entry] of Object.entries(raw.baseline)) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof entry.revision !== 'number' ||
          !(entry.contentJson === null || typeof entry.contentJson === 'string')
        ) {
          continue;
        }
        baseline[id] = { revision: entry.revision, contentJson: entry.contentJson };
      }
    }
    const pending: Record<string, PendingConflict> = {};
    if (raw.pending && typeof raw.pending === 'object') {
      for (const [id, entry] of Object.entries(raw.pending)) {
        if (!entry || typeof entry !== 'object' || typeof entry.reason !== 'string') continue;
        pending[id] = entry as PendingConflict;
      }
    }
    return {
      version: 1,
      hasSynced: raw.hasSynced === true,
      generation: typeof raw.generation === 'number' && raw.generation >= 1 ? raw.generation : 1,
      orderRevision:
        typeof raw.orderRevision === 'number' && raw.orderRevision >= 0 ? raw.orderRevision : 0,
      orderIds: Array.isArray(raw.orderIds)
        ? raw.orderIds.filter((id): id is string => typeof id === 'string')
        : [],
      baseline,
      pending,
    };
  } catch {
    return createSyncMeta();
  }
}

export function serializeSyncMeta(meta: SyncMeta): string {
  return JSON.stringify(meta);
}

/** 键按字典序排序的 JSON，避免对象字段顺序不同造成误判冲突。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function canonicalViewJson(view: View): string {
  return canonicalJson(view);
}

export function hasPendingConflicts(meta: SyncMeta): boolean {
  return Object.keys(meta.pending).length > 0;
}

export function isPristineDefaultState(state: ScreenerState): boolean {
  return canonicalJson(state.views) === canonicalJson(createDefaultViews());
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** 本机相对上次确认基线产生的变更（视图 + 顺序）。没有变更时仍可发送空请求拉取远端。 */
export function buildSyncRequest(state: ScreenerState, meta: SyncMeta): BuiltSyncRequest {
  const changes: ViewChange[] = [];
  const sentViews: Record<string, string | null> = {};
  const localIds = state.views.map((view) => view.id);
  const localById = new Map(state.views.map((view) => [view.id, view]));

  for (const view of state.views) {
    const json = canonicalViewJson(view);
    const base = meta.baseline[view.id];
    if (!base) {
      changes.push({ id: view.id, baseRevision: null, content: view });
      sentViews[view.id] = json;
    } else if (base.contentJson === null) {
      // 本机显式恢复曾被删除 / 墓碑化的预置视图：带墓碑版本写入，生成更新版本。
      changes.push({ id: view.id, baseRevision: base.revision, content: view });
      sentViews[view.id] = json;
    } else if (base.contentJson !== json) {
      changes.push({ id: view.id, baseRevision: base.revision, content: view });
      sentViews[view.id] = json;
    }
  }

  for (const id of Object.keys(meta.baseline).sort()) {
    if (localById.has(id)) continue;
    const base = meta.baseline[id];
    if (base.contentJson === null) continue;
    changes.push({ id, baseRevision: base.revision, content: null });
    sentViews[id] = null;
  }

  let order: { ids: string[]; baseRevision: number } | null = null;
  if (!sameIds(localIds, meta.orderIds)) {
    order = { ids: localIds, baseRevision: meta.orderRevision };
  }

  const request: SyncRequest = { generation: meta.generation, views: changes };
  if (order) request.order = order;
  const sent: SentInfo = {
    views: sentViews,
    order,
    hadChanges: changes.length > 0 || order !== null,
  };
  return { request, sent };
}

/** 直接采用云端完整快照（首次登录且本机只有默认预置、或恢复后代次变化时）。 */
export function adoptCloudSnapshot(
  localState: ScreenerState,
  snapshot: SyncSnapshot,
  options: { baseMeta?: SyncMeta } = {},
): SyncApplyResult {
  const liveById = new Map<string, View>();
  for (const row of snapshot.views) {
    if (row.deleted || !row.content) continue;
    liveById.set(row.id, row.content);
  }
  const ordered: View[] = [];
  const seen = new Set<string>();
  for (const id of snapshot.order.ids) {
    const view = liveById.get(id);
    if (view && !seen.has(id)) {
      ordered.push(view);
      seen.add(id);
    }
  }
  for (const row of snapshot.views) {
    if (row.deleted || !row.content || seen.has(row.id)) continue;
    ordered.push(row.content);
    seen.add(row.id);
  }
  const views = ordered.length > 0 ? ordered : localState.views;
  const activeViewId = views.some((v) => v.id === localState.activeViewId)
    ? localState.activeViewId
    : views[0].id;
  const state: ScreenerState = {
    schemaVersion: SCHEMA_VERSION,
    activeViewId,
    views,
  };
  const baseline: Record<string, BaselineEntry> = {};
  for (const row of snapshot.views) {
    baseline[row.id] = {
      revision: row.revision,
      contentJson: row.deleted || !row.content ? null : canonicalViewJson(row.content),
    };
  }
  const meta: SyncMeta = {
    version: 1,
    hasSynced: true,
    generation: snapshot.generation,
    orderRevision: snapshot.order.revision,
    orderIds: [...snapshot.order.ids],
    baseline,
    pending: {},
  };
  void options;
  return { state, meta, events: [] };
}

/** 应用 POST /api/views/sync 的完整服务端快照，同时保留同步期间继续输入的本机更改。 */
export function applySyncResult(params: {
  state: ScreenerState;
  meta: SyncMeta;
  sent: SentInfo;
  snapshot: SyncSnapshot;
  now?: number;
}): SyncApplyResult {
  const { state, meta, sent, snapshot } = params;
  const now = params.now ?? Date.now();
  const localById = new Map(state.views.map((view) => [view.id, view]));
  const serverById = new Map(snapshot.views.map((row) => [row.id, row]));
  const resultById = new Map<string, View>();
  const pending: Record<string, PendingConflict> = { ...meta.pending };
  const events: SyncEvent[] = [];

  const processingIds = new Set<string>([
    ...localById.keys(),
    ...Object.keys(meta.baseline),
    ...serverById.keys(),
    ...Object.keys(sent.views),
  ]);

  for (const id of processingIds) {
    const serverRow = serverById.get(id);
    const localView = localById.get(id) ?? null;
    const localJson = localView ? canonicalViewJson(localView) : null;
    const base = meta.baseline[id];
    const sentJson = Object.prototype.hasOwnProperty.call(sent.views, id)
      ? sent.views[id]
      : undefined;

    if (!serverRow) {
      // 服务端没有这条记录：保留本机视图；若提交过仍未落地，交给下一轮重试 / 冲突处理。
      if (localView) {
        resultById.set(id, localView);
        if (sentJson !== undefined && sentJson !== localJson) {
          pending[id] = {
            id,
            reason: 'unknown',
            local: localView,
            server: null,
            at: now,
          };
        }
      }
      continue;
    }

    const serverJson =
      serverRow.deleted || !serverRow.content ? null : canonicalViewJson(serverRow.content);

    if (serverRow.deleted || !serverRow.content) {
      // 远端是墓碑。
      if (!localView) {
        continue;
      }
      const unchangedSinceBaseline = base?.contentJson === localJson;
      if (unchangedSinceBaseline) {
        events.push({
          type: 'remote_deleted',
          id,
          message: `视图「${localView.title}」已在其他设备删除。`,
        });
        continue;
      }
      // 本机改过 / 显式恢复过，但远端墓碑更新：默认保留删除，把本机内容暂存到待处理，不能静默丢。
      pending[id] = {
        id,
        reason: 'deleted',
        local: localView,
        server: null,
        at: now,
        // 记录墓碑行本身，便于界面展示与恢复时带正确版本。
      };
      pending[id].server = { ...serverRow, content: null };
      continue;
    }

    const serverView = serverRow.content;

    if (localView) {
      if (localJson === serverJson) {
        resultById.set(id, localView);
        continue;
      }
      if (sentJson !== undefined && sentJson === serverJson) {
        // 我们刚提交的版本已成功；本机又在同步途中改了，保留新输入等下一轮。
        resultById.set(id, localView);
        continue;
      }
      if (sentJson === undefined && base?.contentJson === localJson) {
        // 本机没改，远端更新：接受远端。
        resultById.set(id, serverView);
        continue;
      }
      if (sentJson !== undefined && sentJson === localJson) {
        // 本机修改没有被接受：与远端并发修改冲突，保留本机内容等用户选择。
        resultById.set(id, localView);
        pending[id] = {
          id,
          reason: base ? 'updated' : 'exists',
          local: localView,
          server: serverRow,
          at: now,
        };
        continue;
      }
      if (sentJson === undefined && base?.contentJson === serverJson) {
        // 服务端还是旧基线，本机在拉取途中新改的：保留本机，下一轮提交。
        resultById.set(id, localView);
        continue;
      }
      if (sentJson === undefined && !base) {
        // 拉取途中本机新建了同 id 视图但还没提交：按冲突保留。
        resultById.set(id, localView);
        pending[id] = {
          id,
          reason: 'exists',
          local: localView,
          server: serverRow,
          at: now,
        };
        continue;
      }
      // 其他情况：本机与远端都不同，不能静默覆盖。
      resultById.set(id, localView);
      pending[id] = {
        id,
        reason: 'updated',
        local: localView,
        server: serverRow,
        at: now,
      };
      continue;
    }

    // 本机没有这个视图。
    if (base && base.contentJson !== null) {
      // 本机删除了它。
      if (sentJson === null) {
        // 删除请求因远端并发修改没有成功：以远端为准恢复显示并提示，不静默丢远端更新。
        resultById.set(id, serverView);
        events.push({
          type: 'delete_not_applied',
          id,
          message: `删除视图失败：远端已有更新，已保留远端版本「${serverView.title}」。`,
        });
      } else if (sentJson === undefined) {
        // 删除发生在同步途中，保留本机删除意图等下轮；服务端更新已写进新基线。
      } else {
        resultById.set(id, serverView);
      }
      continue;
    }

    // 本机从未有过：远端新增的视图直接接纳。
    resultById.set(id, serverView);
  }

  // 顺序：以服务端最新顺序为准；同步途中本机新出现的视图按本机顺序追加到末尾。
  const orderedViews: View[] = [];
  const placed = new Set<string>();
  for (const id of snapshot.order.ids) {
    const view = resultById.get(id);
    if (view && !placed.has(id)) {
      orderedViews.push(view);
      placed.add(id);
    }
  }
  for (const view of state.views) {
    if (placed.has(view.id)) continue;
    const value = resultById.get(view.id);
    if (value) {
      orderedViews.push(value);
      placed.add(view.id);
    }
  }
  for (const [id, view] of resultById) {
    if (placed.has(id)) continue;
    orderedViews.push(view);
    placed.add(id);
  }

  let orderRefreshed = false;
  if (sent.order && !sameIds(snapshot.order.ids, sent.order.ids)) {
    const serverConflictOrder = (snapshot.conflicts ?? []).some((c) => c.type === 'order');
    if (serverConflictOrder) {
      orderRefreshed = true;
      events.push({
        type: 'order_refreshed',
        message: '视图顺序已在其他设备调整，已刷新为远端顺序。',
      });
    }
  }
  void orderRefreshed;

  let finalViews = orderedViews;
  if (finalViews.length === 0) {
    finalViews = state.views.length > 0 ? state.views : createDefaultViews();
  }
  const activeViewId = finalViews.some((v) => v.id === state.activeViewId)
    ? state.activeViewId
    : finalViews[0].id;
  const nextState: ScreenerState = {
    schemaVersion: SCHEMA_VERSION,
    activeViewId,
    views: finalViews,
  };

  const baseline: Record<string, BaselineEntry> = {};
  for (const row of snapshot.views) {
    baseline[row.id] = {
      revision: row.revision,
      contentJson: row.deleted || !row.content ? null : canonicalViewJson(row.content),
    };
  }
  // 待处理里的墓碑版本同样来自服务端快照，确保恢复时带正确 revision。
  for (const [id, item] of Object.entries(pending)) {
    if (item.reason === 'deleted') {
      const row = serverById.get(id);
      if (row) {
        item.server = { ...row, content: null };
        baseline[id] = { revision: row.revision, contentJson: null };
      }
    }
  }

  const nextMeta: SyncMeta = {
    version: 1,
    hasSynced: true,
    generation: snapshot.generation,
    orderRevision: snapshot.order.revision,
    orderIds: [...snapshot.order.ids],
    baseline,
    pending,
  };

  return { state: nextState, meta: nextMeta, events };
}

/** 解决一个待处理冲突：选本机或云端。返回下一步要用的状态与元数据。 */
export function resolveConflict(
  state: ScreenerState,
  meta: SyncMeta,
  id: string,
  choice: MergeChoice,
): { state: ScreenerState; meta: SyncMeta; needsSync: boolean } {
  const item = meta.pending[id];
  const pending = { ...meta.pending };
  delete pending[id];
  const baseline = { ...meta.baseline };

  if (!item) return { state, meta: { ...meta, pending }, needsSync: false };

  if (item.reason === 'deleted') {
    if (choice === 'local') {
      const restored = item.local;
      if (restored) {
        const views = state.views.some((v) => v.id === id)
          ? state.views
          : [...state.views, restored];
        return {
          state: {
            ...state,
            views,
            activeViewId: views.some((v) => v.id === state.activeViewId)
              ? state.activeViewId
              : restored.id,
          },
          meta: { ...meta, pending },
          needsSync: true,
        };
      }
      return { state, meta: { ...meta, pending }, needsSync: false };
    }
    return { state, meta: { ...meta, pending }, needsSync: false };
  }

  if (choice === 'local') {
    if (item.server) {
      baseline[id] = {
        revision: item.server.revision,
        contentJson:
          item.server.deleted || !item.server.content
            ? null
            : canonicalViewJson(item.server.content),
      };
    } else {
      delete baseline[id];
    }
    return { state, meta: { ...meta, baseline, pending }, needsSync: true };
  }

  // 采用云端。
  if (item.reason === 'unknown' || item.server === null) {
    const views = state.views.filter((v) => v.id !== id);
    const safeViews = views.length > 0 ? views : state.views;
    return {
      state: {
        ...state,
        views: safeViews,
        activeViewId: safeViews.some((v) => v.id === state.activeViewId)
          ? state.activeViewId
          : safeViews[0].id,
      },
      meta: { ...meta, pending },
      needsSync: false,
    };
  }
  const serverView = item.server.content;
  if (!serverView) {
    const views = state.views.filter((v) => v.id !== id);
    const safeViews = views.length > 0 ? views : state.views;
    return {
      state: {
        ...state,
        views: safeViews,
        activeViewId: safeViews.some((v) => v.id === state.activeViewId)
          ? state.activeViewId
          : safeViews[0].id,
      },
      meta: { ...meta, pending },
      needsSync: false,
    };
  }
  const existing = state.views.some((v) => v.id === id);
  const views = existing
    ? state.views.map((v) => (v.id === id ? serverView : v))
    : [...state.views, serverView];
  return {
    state: { ...state, views },
    meta: { ...meta, pending },
    needsSync: false,
  };
}

/** 首次登录时的合并预览：本机视图 + 云端活视图逐个对照，相同 id 不同内容必须明确选择。 */
export function buildMergePreview(state: ScreenerState, snapshot: SyncSnapshot): MergePreview {
  const serverById = new Map(snapshot.views.map((row) => [row.id, row]));
  const localById = new Map(state.views.map((view) => [view.id, view]));
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of [...state.views.map((v) => v.id), ...snapshot.order.ids, ...snapshot.views.map((r) => r.id)]) {
    if (seen.has(id)) continue;
    seen.add(id);
    orderedIds.push(id);
  }

  const items: MergePreviewItem[] = [];
  for (const id of orderedIds) {
    const local = localById.get(id) ?? null;
    const server = serverById.get(id) ?? null;
    const serverLive = server && !server.deleted ? server : null;
    if (local && serverLive) {
      const same = canonicalViewJson(local) === canonicalViewJson(serverLive.content as View);
      items.push({
        id,
        status: same ? 'same' : 'conflict',
        reason: same ? undefined : 'updated',
        local,
        server,
      });
    } else if (local && server && server.deleted) {
      items.push({ id, status: 'conflict', reason: 'deleted', local, server });
    } else if (local && !server) {
      items.push({ id, status: 'local-only', local, server: null });
    } else if (!local && serverLive) {
      items.push({ id, status: 'cloud-only', local: null, server });
    }
    // 云端墓碑且本机也没有：忽略。
  }
  return {
    items,
    conflicts: items.filter((item) => item.status === 'conflict'),
    localCount: state.views.length,
    cloudCount: snapshot.views.filter((row) => !row.deleted && row.content).length,
  };
}

/** 根据首次合并预览与用户选择构造第一次同步请求与预期的本机状态。 */
export function planFirstMerge(
  state: ScreenerState,
  snapshot: SyncSnapshot,
  choices: Record<string, MergeChoice>,
):
  | { ok: true; state: ScreenerState; request: SyncRequest; sent: SentInfo }
  | { ok: false; error: string } {
  const preview = buildMergePreview(state, snapshot);
  const missing = preview.conflicts.filter((item) => !choices[item.id]);
  if (missing.length > 0) {
    return { ok: false, error: `还有 ${missing.length} 个同 id 不同内容的视图未选择保留哪份` };
  }

  const selected: View[] = [];
  const changes: ViewChange[] = [];
  const sentViews: Record<string, string | null> = {};

  for (const item of preview.items) {
    if (item.status === 'same') {
      const serverView = item.server?.content ?? item.local!;
      selected.push(serverView);
      continue;
    }
    if (item.status === 'cloud-only') {
      selected.push(item.server!.content as View);
      continue;
    }
    if (item.status === 'local-only') {
      const local = item.local!;
      selected.push(local);
      changes.push({ id: local.id, baseRevision: null, content: local });
      sentViews[local.id] = canonicalViewJson(local);
      continue;
    }
    // conflict
    const choice = choices[item.id];
    if (choice === 'cloud') {
      if (item.server && !item.server.deleted && item.server.content) {
        selected.push(item.server.content);
      }
      continue;
    }
    const local = item.local!;
    selected.push(local);
    changes.push({
      id: local.id,
      baseRevision: item.server ? item.server.revision : null,
      content: local,
    });
    sentViews[local.id] = canonicalViewJson(local);
  }

  if (selected.length === 0) {
    // 云端为空且本机没有视图时不应该走到这里；保留默认预置作为兜底。
    selected.push(...createDefaultViews());
  }

  const ids = selected.map((view) => view.id);
  const request: SyncRequest = {
    generation: snapshot.generation,
    views: changes,
    order: { ids, baseRevision: snapshot.order.revision },
  };
  const sent: SentInfo = {
    views: sentViews,
    order: request.order ?? null,
    hadChanges: changes.length > 0 || Boolean(request.order),
  };
  const normalized = normalizeState({
    schemaVersion: SCHEMA_VERSION,
    activeViewId: state.activeViewId,
    views: selected,
  });
  const finalViews = normalized.ok ? normalized.state.views : selected;
  const finalState: ScreenerState = {
    schemaVersion: SCHEMA_VERSION,
    activeViewId: finalViews.some((v) => v.id === state.activeViewId)
      ? state.activeViewId
      : finalViews[0].id,
    views: finalViews,
  };
  return { ok: true, state: finalState, request, sent };
}

export function createGenerationBackupPayload(
  state: ScreenerState,
  fromGeneration: number,
  toGeneration: number,
  now = Date.now(),
): { key: string; value: string } {
  const key = `${GENERATION_BACKUP_PREFIX}g${fromGeneration}-to-g${toGeneration}-${now}`;
  const value = JSON.stringify({
    savedAt: new Date(now).toISOString(),
    fromGeneration,
    toGeneration,
    state,
  });
  return { key, value };
}
