import { describe, expect, it } from 'vitest';
import {
  addMissingPresets,
  createDefaultState,
  createDefaultViews,
} from '../../src/lib/screener/config';
import {
  GENERATION_BACKUP_PREFIX,
  SYNC_META_KEY,
  adoptCloudSnapshot,
  applySyncResult,
  buildMergePreview,
  buildSyncRequest,
  canonicalViewJson,
  createGenerationBackupPayload,
  createSyncMeta,
  isPristineDefaultState,
  parseSyncMeta,
  planFirstMerge,
  resolveConflict,
  serializeSyncMeta,
  type SyncMeta,
  type SyncSnapshot,
  type WireView,
} from '../../src/lib/screener/sync';
import type { ScreenerState, View } from '../../src/lib/screener/types';

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function makeSnapshot(options: {
  generation?: number;
  orderIds?: string[];
  orderRevision?: number;
  rows: Array<{ view?: View; id?: string; revision: number; deleted?: boolean }>;
  conflicts?: SyncSnapshot['conflicts'];
  status?: string;
}): SyncSnapshot {
  const orderIds = options.orderIds ?? options.rows.filter((r) => !r.deleted).map((r) => r.id ?? r.view!.id);
  const rows: WireView[] = options.rows.map((r) => ({
    id: r.id ?? r.view!.id,
    content: r.deleted ? null : clone(r.view!),
    revision: r.revision,
    deleted: Boolean(r.deleted),
    updatedAt: 1_800_000_000_000,
  }));
  return {
    ok: true,
    initialized: true,
    generation: options.generation ?? 1,
    order: { ids: orderIds, revision: options.orderRevision ?? 1 },
    views: rows,
    status: options.status,
    conflicts: options.conflicts,
  };
}

function initialCloud(): { state: ScreenerState; meta: SyncMeta; snapshot: SyncSnapshot } {
  const state = createDefaultState();
  const snapshot = makeSnapshot({
    rows: state.views.map((view) => ({ view, revision: 1 })),
    orderRevision: 1,
  });
  const { meta } = adoptCloudSnapshot(state, snapshot);
  return { state, meta, snapshot };
}

function rowOf(snapshot: SyncSnapshot, id: string): WireView | undefined {
  return snapshot.views.find((row) => row.id === id);
}

describe('同步元数据与默认预置', () => {
  it('元数据解析 / 序列化往返；损坏输入回退初始状态', () => {
    const meta = createSyncMeta();
    expect(parseSyncMeta(serializeSyncMeta(meta))).toEqual(meta);
    expect(parseSyncMeta('not json')).toEqual(createSyncMeta());
    expect(parseSyncMeta('{"version":2}')).toEqual(createSyncMeta());
    expect(SYNC_META_KEY).toContain('screener:sync');
  });

  it('addMissingPresets 只补缺少的预置，不删自建、不覆盖改过的同名预置，且幂等', () => {
    const base = createDefaultState();
    const modified = {
      ...clone(base.views[0]),
      title: '我改过的预置',
    };
    const custom: View = { ...clone(createDefaultViews()[0]), id: 'v_custom', title: '自建视图' };
    const state: ScreenerState = {
      ...base,
      views: [modified, custom],
      activeViewId: 'v_custom',
    };
    const next = addMissingPresets(state);
    expect(next.views.map((v) => v.id)).toEqual([
      modified.id,
      'v_custom',
      'preset-sz-ema5',
      'preset-mixed-ema20',
    ]);
    expect(next.views[0].title).toBe('我改过的预置');
    expect(next.activeViewId).toBe('v_custom');
    expect(addMissingPresets(next)).toBe(next);
  });

  it('isPristineDefaultState 只认未改过的默认三视图', () => {
    const state = createDefaultState();
    expect(isPristineDefaultState(state)).toBe(true);
    const edited = clone(state);
    edited.views[0].title = '改了';
    expect(isPristineDefaultState(edited)).toBe(false);
    expect(isPristineDefaultState({ ...state, activeViewId: edited.views[1].id })).toBe(true);
  });
});

describe('首次合并预览与迁移', () => {
  it('相同 id 不同内容必须明确选择；本机 / 云端独有视图取并集；删除墓碑可显式恢复', () => {
    const base = createDefaultState();
    const localView0 = clone(base.views[0]);
    const localView1 = clone(base.views[1]);
    localView1.title = '本机的标题';
    const localOnly: View = { ...clone(base.views[0]), id: 'v_local', title: '仅本机' };
    const local: ScreenerState = {
      ...base,
      views: [localView0, localView1, clone(base.views[2]), localOnly],
      activeViewId: 'v_local',
    };
    const cloudView0 = clone(base.views[0]);
    const cloudView1 = clone(base.views[1]);
    cloudView1.title = '云端的标题';
    const cloudOnly: View = { ...clone(base.views[0]), id: 'v_cloud', title: '仅云端' };
    const cloud = makeSnapshot({
      generation: 3,
      orderRevision: 4,
      orderIds: [cloudView0.id, cloudView1.id, cloudOnly.id],
      rows: [
        { view: cloudView0, revision: 2 },
        { view: cloudView1, revision: 5 },
        { view: cloudOnly, revision: 2 },
        { id: base.views[2].id, revision: 3, deleted: true },
      ],
    });

    const preview = buildMergePreview(local, cloud);
    expect(preview.items.map((item) => [item.id, item.status])).toEqual([
      ['preset-sh-ema5', 'same'],
      ['preset-sz-ema5', 'conflict'],
      [base.views[2].id, 'conflict'],
      ['v_local', 'local-only'],
      ['v_cloud', 'cloud-only'],
    ]);
    expect(preview.conflicts.map((item) => [item.id, item.reason])).toEqual([
      ['preset-sz-ema5', 'updated'],
      [base.views[2].id, 'deleted'],
    ]);

    expect(planFirstMerge(local, cloud, {})).toMatchObject({ ok: false });
    expect(planFirstMerge(local, cloud, { 'preset-sz-ema5': 'local' })).toMatchObject({ ok: false });

    const chooseLocal = planFirstMerge(local, cloud, {
      'preset-sz-ema5': 'local',
      [base.views[2].id]: 'cloud',
    });
    expect(chooseLocal.ok).toBe(true);
    if (!chooseLocal.ok) return;
    expect(chooseLocal.state.views.map((v) => v.id)).toEqual([
      'preset-sh-ema5',
      'preset-sz-ema5',
      'v_local',
      'v_cloud',
    ]);
    expect(chooseLocal.state.views[1].title).toBe('本机的标题');
    expect(chooseLocal.state.activeViewId).toBe('v_local');
    expect(chooseLocal.request.generation).toBe(3);
    expect(chooseLocal.request.order).toEqual({
      ids: ['preset-sh-ema5', 'preset-sz-ema5', 'v_local', 'v_cloud'],
      baseRevision: 4,
    });
    expect(chooseLocal.request.views.map((c) => [c.id, c.baseRevision])).toEqual([
      ['preset-sz-ema5', 5],
      ['v_local', null],
    ]);

    const chooseCloud = planFirstMerge(local, cloud, {
      'preset-sz-ema5': 'cloud',
      [base.views[2].id]: 'local',
    });
    expect(chooseCloud.ok).toBe(true);
    if (!chooseCloud.ok) return;
    expect(chooseCloud.state.views.map((v) => v.id)).toEqual([
      'preset-sh-ema5',
      'preset-sz-ema5',
      base.views[2].id,
      'v_local',
      'v_cloud',
    ]);
    expect(chooseCloud.state.views[1].title).toBe('云端的标题');
    expect(chooseCloud.request.views.map((c) => [c.id, c.baseRevision])).toEqual([
      [base.views[2].id, 3],
      ['v_local', null],
    ]);
  });

  it('导入旧 JSON 作为迁移：改名走更新、缺失视图发删除、新视图以新建提交', () => {
    const { state, meta } = initialCloud();
    const imported = clone(state);
    imported.views[0].title = '导入改名';
    imported.views.splice(1, 1);
    const extra: View = { ...clone(state.views[0]), id: 'v_imported', title: '导入新增' };
    imported.views.push(extra);

    const { request, sent } = buildSyncRequest(imported, meta);
    expect(
      request.views.map((c) => `${c.id}:${c.baseRevision}:${c.content === null ? 'del' : 'set'}`).sort(),
    ).toEqual(
      [
        'preset-sh-ema5:1:set',
        'preset-sz-ema5:1:del',
        'v_imported:null:set',
      ].sort(),
    );
    expect(sent.order?.ids).toEqual(imported.views.map((v) => v.id));
    expect(sent.order?.baseRevision).toBe(1);
  });
});

describe('增量请求与服务端快照合并', () => {
  it('无改动拉取只发空 views；首次上传带新建与顺序', () => {
    const state = createDefaultState();
    const fresh = createSyncMeta();
    const built = buildSyncRequest(state, fresh);
    expect(built.request.views).toHaveLength(3);
    expect(built.request.order?.ids).toEqual(state.views.map((v) => v.id));
    expect(built.request.order?.baseRevision).toBe(0);

    const { meta } = initialCloud();
    const noChange = buildSyncRequest(state, meta);
    expect(noChange.request.views).toEqual([]);
    expect(noChange.request.order).toBeUndefined();
    expect(noChange.sent.hadChanges).toBe(false);
  });

  it('远端修改且本机未改时接受远端；其他视图不变', () => {
    const { state, meta, snapshot } = initialCloud();
    const remoteView = clone(state.views[0]);
    remoteView.title = '远端新标题';
    const nextSnapshot = makeSnapshot({
      rows: snapshot.views.map((row) =>
        row.id === remoteView.id ? { view: remoteView, revision: 2 } : { view: row.content!, revision: row.revision },
      ),
      orderRevision: 1,
    });
    const sent = buildSyncRequest(state, meta).sent;
    const applied = applySyncResult({ state, meta, sent, snapshot: nextSnapshot });
    expect(applied.events).toEqual([]);
    expect(applied.meta.pending).toEqual({});
    expect(applied.state.views[0].title).toBe('远端新标题');
    expect(applied.state.views[1].title).toBe(state.views[1].title);
    expect(applied.meta.baseline[remoteView.id]).toMatchObject({ revision: 2 });
  });

  it('两端改同一视图：保留本机并生成待处理冲突；选本机用远端新 revision 再覆盖，选云端直接采用', () => {
    const { state, meta, snapshot } = initialCloud();
    const id = state.views[0].id;
    const local = clone(state);
    local.views[0].title = '本机修改';
    const remoteView = clone(state.views[0]);
    remoteView.title = '远端修改';

    const nextSnapshot = makeSnapshot({
      rows: snapshot.views.map((row) =>
        row.id === id ? { view: remoteView, revision: 2 } : { view: row.content!, revision: row.revision },
      ),
      orderRevision: 1,
      status: 'conflict',
      conflicts: [{ type: 'view', id, reason: 'updated', server: { id, content: remoteView, revision: 2, deleted: false } }],
    });
    const built = buildSyncRequest(local, meta);
    expect(built.request.views).toMatchObject([{ id, baseRevision: 1 }]);
    const applied = applySyncResult({ state: local, meta, sent: built.sent, snapshot: nextSnapshot, now: 100 });
    expect(applied.state.views[0].title).toBe('本机修改');
    expect(applied.meta.pending[id]).toMatchObject({ reason: 'updated', at: 100 });
    expect(applied.meta.baseline[id]).toMatchObject({ revision: 2 });
    expect(canonicalViewJson(applied.meta.baseline[id].contentJson as unknown as View)).toBeTruthy();

    // 自动同步被冲突阻止（由调用方检查 pending），用户选保持本机：带远端 revision 覆盖。
    const keepLocal = resolveConflict(applied.state, applied.meta, id, 'local');
    expect(keepLocal.needsSync).toBe(true);
    expect(keepLocal.meta.pending).toEqual({});
    const retry = buildSyncRequest(keepLocal.state, keepLocal.meta);
    expect(retry.request.views).toMatchObject([{ id, baseRevision: 2 }]);
    expect(retry.request.views[0].content?.title).toBe('本机修改');

    const useCloud = resolveConflict(applied.state, applied.meta, id, 'cloud');
    expect(useCloud.needsSync).toBe(false);
    expect(useCloud.state.views[0].title).toBe('远端修改');
    expect(useCloud.meta.pending).toEqual({});
    expect(buildSyncRequest(useCloud.state, useCloud.meta).request.views).toEqual([]);
  });

  it('同步途中继续输入：已提交版本成功不误报冲突，保留新内容并用新基线再提交', () => {
    const { state, meta, snapshot } = initialCloud();
    const id = state.views[0].id;
    const sentState = clone(state);
    sentState.views[0].title = '第一次输入';
    const sent = buildSyncRequest(sentState, meta).sent;
    const localNow = clone(sentState);
    localNow.views[0].title = '同步途中继续输入';
    const serverView = clone(sentState.views[0]);
    const nextSnapshot = makeSnapshot({
      rows: snapshot.views.map((row) =>
        row.id === id ? { view: serverView, revision: 2 } : { view: row.content!, revision: row.revision },
      ),
      orderRevision: 1,
    });
    const applied = applySyncResult({ state: localNow, meta, sent, snapshot: nextSnapshot });
    expect(applied.meta.pending).toEqual({});
    expect(applied.state.views[0].title).toBe('同步途中继续输入');
    expect(applied.meta.baseline[id]).toMatchObject({ revision: 2 });
    const nextBuilt = buildSyncRequest(applied.state, applied.meta);
    expect(nextBuilt.request.views).toMatchObject([{ id, baseRevision: 2 }]);
    expect(nextBuilt.request.views[0].content?.title).toBe('同步途中继续输入');
  });

  it('远端删除且本机未改：接受删除；本机改过：默认保留删除并暂存本机，可恢复为新版本', () => {
    const { state, meta, snapshot } = initialCloud();
    const id = state.views[0].id;
    const deletedSnapshot = makeSnapshot({
      rows: snapshot.views.map((row) =>
        row.id === id
          ? { id, revision: 2, deleted: true }
          : { view: row.content!, revision: row.revision },
      ),
      orderRevision: 1,
    });

    const unchanged = applySyncResult({
      state,
      meta,
      sent: buildSyncRequest(state, meta).sent,
      snapshot: deletedSnapshot,
    });
    expect(unchanged.events.map((e) => e.type)).toEqual(['remote_deleted']);
    expect(unchanged.state.views.some((v) => v.id === id)).toBe(false);
    expect(unchanged.meta.pending).toEqual({});

    const edited = clone(state);
    edited.views[0].title = '离线改过';
    const sent = buildSyncRequest(edited, meta).sent;
    const conflict = applySyncResult({
      state: edited,
      meta,
      sent,
      snapshot: deletedSnapshot,
      now: 200,
    });
    expect(conflict.state.views.some((v) => v.id === id)).toBe(false);
    expect(conflict.meta.pending[id]).toMatchObject({ reason: 'deleted', at: 200 });
    expect(conflict.meta.pending[id].local?.title).toBe('离线改过');
    expect(conflict.meta.pending[id].server).toMatchObject({ id, deleted: true, revision: 2 });

    // 默认保留删除；用户选恢复：插回本地，下一次带墓碑 revision 2 的新版本恢复。
    const restored = resolveConflict(conflict.state, conflict.meta, id, 'local');
    expect(restored.needsSync).toBe(true);
    expect(restored.meta.pending).toEqual({});
    expect(restored.state.views.some((v) => v.id === id)).toBe(true);
    const restoreReq = buildSyncRequest(restored.state, restored.meta);
    expect(restoreReq.request.views).toMatchObject([{ id, baseRevision: 2 }]);
    expect(restoreReq.request.views[0].content?.title).toBe('离线改过');

    // 选择保持删除：清除待处理，不再提交该 id。
    const keepDeleted = resolveConflict(conflict.state, conflict.meta, id, 'cloud');
    expect(keepDeleted.needsSync).toBe(false);
    expect(keepDeleted.meta.pending).toEqual({});
    expect(keepDeleted.state.views.some((v) => v.id === id)).toBe(false);
  });

  it('补齐曾删除的预置：带墓碑版本显式恢复，不被旧墓碑再次删掉', () => {
    const { state, meta, snapshot } = initialCloud();
    const id = state.views[0].id;
    const deletedSnapshot = makeSnapshot({
      rows: snapshot.views.map((row) =>
        row.id === id
          ? { id, revision: 2, deleted: true }
          : { view: row.content!, revision: row.revision },
      ),
      orderRevision: 1,
    });
    const accepted = applySyncResult({
      state,
      meta,
      sent: buildSyncRequest(state, meta).sent,
      snapshot: deletedSnapshot,
    });
    expect(accepted.meta.baseline[id]).toEqual({ revision: 2, contentJson: null });
    const refilled = addMissingPresets(accepted.state);
    // 补回的位置在末尾；id 与预置一致。
    expect(refilled.views.at(-1)?.id).toBe(id);
    const req = buildSyncRequest(refilled, accepted.meta);
    expect(req.request.views).toContainEqual(
      expect.objectContaining({ id, baseRevision: 2, content: expect.objectContaining({ id }) }),
    );
  });

  it('顺序冲突：服务端接受较新顺序并刷新本机，不拼接数组', () => {
    const { state, meta, snapshot } = initialCloud();
    const local = clone(state);
    const ids = local.views.map((v) => v.id);
    local.views = [local.views[2], local.views[0], local.views[1]];
    const sent = buildSyncRequest(local, meta).sent;
    expect(sent.order?.baseRevision).toBe(1);

    const serverOrder = [ids[1], ids[2], ids[0]];
    const nextSnapshot = makeSnapshot({
      rows: snapshot.views.map((row) => ({ view: row.content!, revision: row.revision })),
      orderIds: serverOrder,
      orderRevision: 2,
      status: 'conflict',
      conflicts: [{ type: 'order', reason: 'updated', server: { ids: serverOrder, revision: 2 } }],
    });
    const applied = applySyncResult({ state: local, meta, sent, snapshot: nextSnapshot });
    expect(applied.state.views.map((v) => v.id)).toEqual(serverOrder);
    expect(applied.events.map((e) => e.type)).toEqual(['order_refreshed']);
    expect(applied.meta.orderIds).toEqual(serverOrder);
    expect(applied.meta.orderRevision).toBe(2);
    expect(applied.meta.pending).toEqual({});
  });

  it('恢复 D1 后同步代次变化：状态与元数据整体采用云端快照，并生成先保存本机副本的载荷', () => {
    const { state, meta, snapshot } = initialCloud();
    const restoredSnapshot = makeSnapshot({
      generation: 2,
      orderRevision: 3,
      rows: snapshot.views.map((row) => ({ view: row.content!, revision: 7 })),
    });
    const backup = createGenerationBackupPayload(state, meta.generation, restoredSnapshot.generation, 1234);
    expect(backup.key.startsWith(GENERATION_BACKUP_PREFIX)).toBe(true);
    const parsed = JSON.parse(backup.value) as { fromGeneration: number; toGeneration: number; state: ScreenerState };
    expect(parsed.fromGeneration).toBe(1);
    expect(parsed.toGeneration).toBe(2);
    expect(parsed.state.views).toHaveLength(3);

    const adopted = adoptCloudSnapshot(state, restoredSnapshot);
    expect(adopted.meta.generation).toBe(2);
    expect(adopted.meta.hasSynced).toBe(true);
    expect(adopted.meta.orderRevision).toBe(3);
    expect(adopted.meta.baseline[state.views[0].id]).toMatchObject({ revision: 7 });
    expect(adopted.state.views.map((v) => v.id)).toEqual(state.views.map((v) => v.id));
  });
});
