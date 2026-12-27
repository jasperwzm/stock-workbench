import {
  FAMILIES,
  INDEX_IDS,
  isOp,
  OP_KEYS,
  SCHEMA_VERSION,
  type Condition,
  type IndexId,
  type IndexViewConfig,
  type Op,
  type ScreenerState,
  type View,
} from './types';
import {
  normalizeSelected,
  pruneView,
} from './conditions';

export const STORAGE_KEY = 'stock-workbench:screener:v1';

const baseCondition = (id: string, left: string, right: string, op: Op = 'gt'): Condition => ({
  id,
  left,
  op,
  right,
});

function presetEma5View(id: string, title: string, enabled: IndexId): View {
  const idx = (flag: boolean, prefix: string): IndexViewConfig => ({
    enabled: flag,
    selection: { ema: [5, 50], ma: [] },
    logic: 'and',
    conditions: [
      baseCondition(`${prefix}-c1`, 'close', 'ema5'),
      baseCondition(`${prefix}-c2`, 'ema5', 'ema50'),
    ],
  });
  return {
    id,
    title,
    indices: {
      sh: idx(enabled === 'sh', `${id}-sh`),
      sz: idx(enabled === 'sz', `${id}-sz`),
    },
    mode: 'separate',
    mixed: { logic: 'and', conditions: [] },
  };
}

export function createDefaultViews(): View[] {
  return [
    presetEma5View('preset-sh-ema5', '上证 · EMA5 多头', 'sh'),
    presetEma5View('preset-sz-ema5', '创业板 · EMA5 多头', 'sz'),
    {
      id: 'preset-mixed-ema20',
      title: '混合 · 上证EMA20 + 创业板5/20',
      indices: {
        sh: {
          enabled: true,
          selection: { ema: [20], ma: [] },
          logic: 'and',
          conditions: [baseCondition('preset-mixed-sh-c1', 'close', 'ema20')],
        },
        sz: {
          enabled: true,
          selection: { ema: [5, 20], ma: [] },
          logic: 'and',
          conditions: [
            baseCondition('preset-mixed-sz-c1', 'close', 'ema5'),
            baseCondition('preset-mixed-sz-c2', 'ema5', 'ema20'),
          ],
        },
      },
      mode: 'mixed',
      mixed: {
        logic: 'and',
        conditions: [
          baseCondition('preset-mixed-m1', 'sh.close', 'sh.ema20'),
          baseCondition('preset-mixed-m2', 'sz.close', 'sz.ema5'),
          baseCondition('preset-mixed-m3', 'sz.ema5', 'sz.ema20'),
        ],
      },
    },
  ];
}

export function createDefaultState(): ScreenerState {
  return {
    schemaVersion: SCHEMA_VERSION,
    activeViewId: 'preset-sh-ema5',
    views: createDefaultViews(),
  };
}

/**
 * 「恢复默认预置」的默认行为：只补齐本机缺少的预置，不删除自建视图、不覆盖改过的同名预置。
 * 每次补齐到末尾；再次调用是幂等的。被删掉的预置若云端有墓碑，由同步层带墓碑版本显式恢复。
 */
export function addMissingPresets(state: ScreenerState): ScreenerState {
  const existing = new Set(state.views.map((view) => view.id));
  const missing = createDefaultViews().filter((view) => !existing.has(view.id));
  if (missing.length === 0) return state;
  const views = [...state.views, ...structuredClone(missing)];
  return {
    ...state,
    views,
    activeViewId: views.some((view) => view.id === state.activeViewId)
      ? state.activeViewId
      : views[0].id,
  };
}

export default createDefaultState;

export function makeId(prefix: string): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeCondition(value: unknown, allowed: Set<string>): Condition | null {
  if (!isRecord(value)) return null;
  if (typeof value.left !== 'string' || typeof value.right !== 'string') return null;
  if (!isOp(value.op)) return null;
  if (!allowed.has(value.left) || !allowed.has(value.right)) return null;
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : makeId('c_');
  return { id, left: value.left, op: value.op, right: value.right };
}

function parseIndexConfig(value: unknown): IndexViewConfig | null {
  if (!isRecord(value)) return null;
  const selectionRaw = isRecord(value.selection) ? value.selection : {};
  const selection = {
    ema: normalizeSelected(selectionRaw.ema),
    ma: normalizeSelected(selectionRaw.ma),
  };
  const cfg: IndexViewConfig = {
    enabled: value.enabled === true,
    selection,
    logic: value.logic === 'or' ? 'or' : 'and',
    conditions: [],
  };
  const allowed = new Set<string>(['close']);
  for (const family of FAMILIES) for (const p of selection[family]) allowed.add(`${family}${p}`);
  const rawConditions = Array.isArray(value.conditions) ? value.conditions : [];
  const seen = new Set<string>();
  for (const item of rawConditions) {
    const c = normalizeCondition(item, allowed);
    if (!c) continue;
    if (seen.has(c.id)) c.id = makeId('c_');
    seen.add(c.id);
    cfg.conditions.push(c);
  }
  return cfg;
}

/** 宽进严出：接受自己的持久化 / 导出格式（额外字段忽略）。 */
export function normalizeState(input: unknown): { ok: true; state: ScreenerState } | { ok: false; error: string } {
  if (!isRecord(input)) return { ok: false, error: '配置不是 JSON 对象' };
  if (input.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `不支持的配置版本：${String(input.schemaVersion)}` };
  }
  if (!Array.isArray(input.views) || input.views.length === 0) {
    return { ok: false, error: '配置里没有视图（views）' };
  }
  if (input.views.length > 100) return { ok: false, error: '视图数量过多（最多 100 个）' };

  const views: View[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < input.views.length; i += 1) {
    const v = input.views[i];
    if (!isRecord(v)) return { ok: false, error: `第 ${i + 1} 个视图不是对象` };
    const id = typeof v.id === 'string' && v.id.trim() ? v.id.trim() : makeId('v_');
    if (ids.has(id)) return { ok: false, error: `视图 id 重复：${id}` };
    ids.add(id);
    if (!isRecord(v.indices)) return { ok: false, error: `第 ${i + 1} 个视图缺少 indices` };
    const sh = parseIndexConfig(v.indices.sh);
    const sz = parseIndexConfig(v.indices.sz);
    if (!sh || !sz) return { ok: false, error: `第 ${i + 1} 个视图的指数配置不完整` };

    const mixedRaw = isRecord(v.mixed) ? v.mixed : {};
    const mixedLogic = mixedRaw.logic === 'or' ? 'or' : 'and';
    const candidate: View = {
      id,
      title: (typeof v.title === 'string' && v.title.trim() ? v.title.trim() : '未命名视图').slice(0, 80),
      indices: { sh, sz },
      mode: v.mode === 'mixed' ? 'mixed' : 'separate',
      mixed: { logic: mixedLogic, conditions: [] },
    };
    // mixed 条件要与已启用指数 + 已勾选周期的 token 对齐
    const allowedMixed = new Set<string>();
    for (const idxId of INDEX_IDS) {
      const cfg = candidate.indices[idxId];
      if (!cfg.enabled) continue;
      allowedMixed.add(`${idxId}.close`);
      for (const family of FAMILIES) for (const p of cfg.selection[family]) allowedMixed.add(`${idxId}.${family}${p}`);
    }
    const rawMixed = Array.isArray(mixedRaw.conditions) ? mixedRaw.conditions : [];
    const seen = new Set<string>();
    for (const item of rawMixed) {
      const c = normalizeCondition(item, allowedMixed);
      if (!c || !c.left.includes('.') || !c.right.includes('.')) continue;
      if (seen.has(c.id)) c.id = makeId('c_');
      seen.add(c.id);
      candidate.mixed.conditions.push(c);
    }
    views.push(pruneView(candidate));
  }

  const activeViewId =
    typeof input.activeViewId === 'string' && views.some((v) => v.id === input.activeViewId)
      ? input.activeViewId
      : views[0].id;

  return { ok: true, state: { schemaVersion: SCHEMA_VERSION, activeViewId, views } };
}

export function parseStoredConfig(text: string | null | undefined): ScreenerState | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    const res = normalizeState(parsed);
    return res.ok ? res.state : null;
  } catch {
    return null;
  }
}

export function exportConfig(state: ScreenerState): string {
  return JSON.stringify(
    {
      app: 'stock-workbench',
      kind: 'screener-config',
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      activeViewId: state.activeViewId,
      views: state.views,
    },
    null,
    2,
  );
}

export function parseImportedConfig(text: string): { ok: true; state: ScreenerState } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: '不是合法的 JSON 文件' };
  }
  return normalizeState(parsed);
}

export function getActiveView(state: ScreenerState): View {
  return state.views.find((v) => v.id === state.activeViewId) ?? state.views[0];
}

export function titleOrFallback(title: string): string {
  const t = title.replace(/\s+/g, ' ').trim();
  return (t || '未命名视图').slice(0, 80);
}

export function newViewName(state: ScreenerState): string {
  let n = state.views.length + 1;
  const names = new Set(state.views.map((v) => v.title));
  while (names.has(`新视图 ${n}`)) n += 1;
  return `新视图 ${n}`;
}

export function makeNewView(state: ScreenerState): View {
  const id = makeId('v_');
  const mk = (enabled: boolean): IndexViewConfig => ({
    enabled,
    selection: { ema: [5, 50], ma: [] },
    logic: 'and',
    conditions: [
      { id: makeId('c_'), left: 'close', op: 'gt', right: 'ema5' },
      { id: makeId('c_'), left: 'ema5', op: 'gt', right: 'ema50' },
    ],
  });
  return {
    id,
    title: newViewName(state),
    indices: { sh: mk(true), sz: mk(false) },
    mode: 'separate',
    mixed: { logic: 'and', conditions: [] },
  };
}

export function duplicateView(view: View): View {
  return {
    ...structuredClone(view),
    id: makeId('v_'),
    title: `${view.title}（副本）`.slice(0, 80),
  };
}

export const OP_KEYS_EXPORT = OP_KEYS;
