import {
  createDefaultState,
  duplicateView,
  getActiveView,
  makeId,
  makeNewView,
  titleOrFallback,
} from './config';
import {
  bullishConditionDraftsForView,
  bullishConditionsForSelection,
  mixedTokensForView,
  normalizeSelected,
  pruneView,
  tokensForIndex,
} from './conditions';
import type {
  Condition,
  Family,
  IndexId,
  IndexViewConfig,
  Period,
  ScreenerState,
  View,
} from './types';

export function updateView(
  state: ScreenerState,
  viewId: string,
  updater: (view: View) => View,
): ScreenerState {
  let changed = false;
  const views = state.views.map((v) => {
    if (v.id !== viewId) return v;
    const next = updater(v);
    if (next !== v) changed = true;
    return next;
  });
  return changed ? { ...state, views } : state;
}

export function updateIndex(
  state: ScreenerState,
  viewId: string,
  indexId: IndexId,
  updater: (config: IndexViewConfig) => IndexViewConfig,
): ScreenerState {
  return updateView(state, viewId, (view) => {
    const next = updater(view.indices[indexId]);
    return next === view.indices[indexId]
      ? view
      : { ...view, indices: { ...view.indices, [indexId]: next } };
  });
}

export function setActiveView(state: ScreenerState, viewId: string): ScreenerState {
  if (!state.views.some((v) => v.id === viewId) || state.activeViewId === viewId) return state;
  return { ...state, activeViewId: viewId };
}

export function addView(state: ScreenerState): ScreenerState {
  const view = makeNewView(state);
  return { ...state, views: [...state.views, view], activeViewId: view.id };
}

export function duplicateAt(state: ScreenerState, viewId: string): ScreenerState {
  const i = state.views.findIndex((v) => v.id === viewId);
  if (i < 0) return state;
  const copy = duplicateView(state.views[i]);
  const views = [...state.views];
  views.splice(i + 1, 0, copy);
  return { ...state, views, activeViewId: copy.id };
}

export function renameView(state: ScreenerState, viewId: string, title: string): ScreenerState {
  const clean = titleOrFallback(title);
  return updateView(state, viewId, (v) => (v.title === clean ? v : { ...v, title: clean }));
}

export function moveView(state: ScreenerState, viewId: string, direction: -1 | 1): ScreenerState {
  const i = state.views.findIndex((v) => v.id === viewId);
  const j = i + direction;
  if (i < 0 || j < 0 || j >= state.views.length) return state;
  const views = [...state.views];
  [views[i], views[j]] = [views[j], views[i]];
  return { ...state, views };
}

export function removeView(state: ScreenerState, viewId: string): ScreenerState {
  if (state.views.length <= 1) return state;
  const i = state.views.findIndex((v) => v.id === viewId);
  if (i < 0) return state;
  const views = state.views.filter((v) => v.id !== viewId);
  let activeViewId = state.activeViewId;
  if (activeViewId === viewId) activeViewId = views[Math.min(i, views.length - 1)].id;
  return { ...state, views, activeViewId };
}

export function restoreDefaultState(): ScreenerState {
  return createDefaultState();
}

export function setMode(state: ScreenerState, viewId: string, mode: 'separate' | 'mixed'): ScreenerState {
  return updateView(state, viewId, (v) => (v.mode === mode ? v : { ...v, mode }));
}

export function setIndexEnabled(
  state: ScreenerState,
  viewId: string,
  indexId: IndexId,
  enabled: boolean,
): ScreenerState {
  return updateView(state, viewId, (view) => {
    const cfg = view.indices[indexId];
    if (cfg.enabled === enabled) return view;
    return pruneView({ ...view, indices: { ...view.indices, [indexId]: { ...cfg, enabled } } });
  });
}

export function togglePeriod(
  state: ScreenerState,
  viewId: string,
  indexId: IndexId,
  family: Family,
  period: Period,
): ScreenerState {
  return updateView(state, viewId, (view) => {
    const cfg = view.indices[indexId];
    const current = cfg.selection[family];
    const next = current.includes(period)
      ? current.filter((p) => p !== period)
      : normalizeSelected([...current, period]);
    const updated = { ...cfg, selection: { ...cfg.selection, [family]: next } };
    return pruneView({ ...view, indices: { ...view.indices, [indexId]: updated } });
  });
}

export function setIndexLogic(state: ScreenerState, viewId: string, indexId: IndexId, logic: 'and' | 'or'): ScreenerState {
  return updateIndex(state, viewId, indexId, (cfg) =>
    cfg.logic === logic ? cfg : { ...cfg, logic },
  );
}

export function setMixedLogic(state: ScreenerState, viewId: string, logic: 'and' | 'or'): ScreenerState {
  return updateView(state, viewId, (v) =>
    v.mixed.logic === logic ? v : { ...v, mixed: { ...v.mixed, logic } },
  );
}

export function addIndexCondition(state: ScreenerState, viewId: string, indexId: IndexId): ScreenerState {
  return updateView(state, viewId, (view) => {
    const cfg = view.indices[indexId];
    const tokens = tokensForIndex(cfg);
    if (tokens.length < 2) return view;
    const right = tokens.find((t) => t !== 'close') ?? tokens[1];
    const condition: Condition = { id: makeId('c_'), left: 'close', op: 'gt', right };
    return {
      ...view,
      indices: { ...view.indices, [indexId]: { ...cfg, conditions: [...cfg.conditions, condition] } },
    };
  });
}

export function patchIndexCondition(
  state: ScreenerState,
  viewId: string,
  indexId: IndexId,
  conditionId: string,
  patch: Partial<Omit<Condition, 'id'>>,
): ScreenerState {
  return updateIndex(state, viewId, indexId, (cfg) => ({
    ...cfg,
    conditions: cfg.conditions.map((c) => (c.id === conditionId ? { ...c, ...patch } : c)),
  }));
}

export function removeIndexCondition(
  state: ScreenerState,
  viewId: string,
  indexId: IndexId,
  conditionId: string,
): ScreenerState {
  return updateIndex(state, viewId, indexId, (cfg) => ({
    ...cfg,
    conditions: cfg.conditions.filter((c) => c.id !== conditionId),
  }));
}

export function addMixedCondition(state: ScreenerState, viewId: string): ScreenerState {
  return updateView(state, viewId, (view) => {
    const tokens = mixedTokensForView(view);
    if (tokens.length < 2) return view;
    const left = tokens.find((t) => t.endsWith('.close')) ?? tokens[0];
    const right = tokens.find((t) => t !== left)!;
    const condition: Condition = { id: makeId('c_'), left, op: 'gt', right };
    return { ...view, mixed: { ...view.mixed, conditions: [...view.mixed.conditions, condition] } };
  });
}

export function patchMixedCondition(
  state: ScreenerState,
  viewId: string,
  conditionId: string,
  patch: Partial<Omit<Condition, 'id'>>,
): ScreenerState {
  return updateView(state, viewId, (view) => ({
    ...view,
    mixed: {
      ...view.mixed,
      conditions: view.mixed.conditions.map((c) => (c.id === conditionId ? { ...c, ...patch } : c)),
    },
  }));
}

export function removeMixedCondition(state: ScreenerState, viewId: string, conditionId: string): ScreenerState {
  return updateView(state, viewId, (view) => ({
    ...view,
    mixed: { ...view.mixed, conditions: view.mixed.conditions.filter((c) => c.id !== conditionId) },
  }));
}

/** 分别统计：该指数「一键多头排列」——替换该指数已有条件。 */
export function applyBullishToIndex(state: ScreenerState, viewId: string, indexId: IndexId): ScreenerState {
  return updateIndex(state, viewId, indexId, (cfg) => {
    const drafts = bullishConditionsForSelection(cfg.selection);
    if (!drafts.length) return cfg;
    return { ...cfg, conditions: drafts.map((d) => ({ ...d, id: makeId('c_') })) };
  });
}

/** 混合筛选：对启用的每个指数分别生成，替换视图的混合条件。 */
export function applyBullishToMixed(state: ScreenerState, viewId: string): ScreenerState {
  return updateView(state, viewId, (view) => {
    const drafts = bullishConditionDraftsForView(view);
    if (!drafts.length) return view;
    return { ...view, mixed: { ...view.mixed, conditions: drafts.map((d) => ({ ...d, id: makeId('c_') })) } };
  });
}

export function activeView(state: ScreenerState): View {
  return getActiveView(state);
}
