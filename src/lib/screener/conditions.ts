import {
  FAMILIES,
  INDEX_IDS,
  INDEX_META,
  INDEX_ORDER,
  OP_LABELS,
  PERIODS,
  isOp,
  isPeriod,
  type Condition,
  type IndexId,
  type IndexViewConfig,
  type Op,
  type Period,
  type View,
} from './types';
import { fieldLabel } from './indicators';

export interface ConditionDraft {
  left: string;
  op: Op;
  right: string;
}

/** 能出现在条件下拉框里的字段：close + 当前勾选的 MA / EMA。 */
export function tokensForIndex(config: IndexViewConfig): string[] {
  const tokens = ['close'];
  for (const family of FAMILIES) {
    const selected = [...new Set(config.selection[family] ?? [])]
      .filter((p): p is Period => isPeriod(p))
      .sort((a, b) => a - b);
    for (const p of selected) tokens.push(`${family}${p}`);
  }
  return tokens;
}

export function normalizeSelected(values: unknown): Period[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(isPeriod))].sort((a, b) => a - b);
}

export function getValidConditions(config: IndexViewConfig): Condition[] {
  const allowed = new Set(tokensForIndex(config));
  return (config.conditions ?? []).filter(
    (c) => c && isOp(c.op) && allowed.has(c.left) && allowed.has(c.right),
  );
}

export function splitMixedToken(token: string): { indexId: IndexId; field: string } | null {
  if (typeof token !== 'string') return null;
  const i = token.indexOf('.');
  if (i <= 0) return null;
  const indexId = token.slice(0, i);
  if (!INDEX_IDS.includes(indexId as IndexId)) return null;
  const field = token.slice(i + 1);
  if (!/^(close|(?:ma|ema)\d+)$/.test(field)) return null;
  return { indexId: indexId as IndexId, field };
}

export function mixedTokensForView(view: View): string[] {
  const tokens: string[] = [];
  for (const id of INDEX_ORDER) {
    const cfg = view.indices[id];
    if (!cfg?.enabled) continue;
    for (const t of tokensForIndex(cfg)) tokens.push(`${id}.${t}`);
  }
  return tokens;
}

export function getValidMixedConditions(view: View): Condition[] {
  const allowed = new Set(mixedTokensForView(view));
  return (view.mixed.conditions ?? []).filter(
    (c) => c && isOp(c.op) && allowed.has(c.left) && allowed.has(c.right),
  );
}

export function tokenLabel(token: string, mixed = false): string {
  if (mixed) {
    const parsed = splitMixedToken(token);
    if (parsed) return `${INDEX_META[parsed.indexId].shortName}${fieldLabel(parsed.field)}`;
    return token;
  }
  return fieldLabel(token);
}

export function conditionText(condition: Condition, mixed = false): string {
  return `${tokenLabel(condition.left, mixed)} ${OP_LABELS[condition.op]} ${tokenLabel(condition.right, mixed)}`;
}

/** 给人看的条件摘要（CSV 头信息 / 图表 aria / 屏幕阅读器都可用）。 */
export function conditionSummary(conditions: Condition[], logic: 'and' | 'or', mixed = false): string {
  if (!conditions.length) return '未设置条件';
  const prefix = logic === 'or' ? '任一满足' : '全部满足';
  return `${prefix}：${conditions.map((c) => conditionText(c, mixed)).join('；')}`;
}

/** 删除引用了未勾选周期 / 未启用指数的条件（原型同名逻辑）。返回新对象。 */
export function pruneInvalidConditions(config: IndexViewConfig): IndexViewConfig {
  const valid = getValidConditions(config);
  if (valid.length === (config.conditions ?? []).length) return config;
  return { ...config, conditions: valid };
}

export function pruneMixed(view: View): View {
  const valid = getValidMixedConditions(view);
  if (valid.length === (view.mixed.conditions ?? []).length) return view;
  return { ...view, mixed: { ...view.mixed, conditions: valid } };
}

/** 修改勾选 / 启用指数后调用：清理不再合法的条件。 */
export function pruneView(view: View): View {
  const indices = { ...view.indices };
  for (const id of INDEX_IDS) indices[id] = pruneInvalidConditions(view.indices[id]);
  const withIndices: View = { ...view, indices };
  return pruneMixed(withIndices);
}

/**
 * 「一键多头排列」的纯函数：按一组勾选的 EMA / MA 分别生成
 * 收盘价 > 短周期 > 次短周期 > … > 长周期（不跨 EMA / MA 家族）。
 */
export function bullishConditionsForSelection(selection: IndexViewConfig['selection']): ConditionDraft[] {
  const drafts: ConditionDraft[] = [];
  for (const family of FAMILIES) {
    const selected = [...new Set(selection[family] ?? [])].sort((a, b) => a - b);
    if (!selected.length) continue;
    drafts.push({ left: 'close', op: 'gt', right: `${family}${selected[0]}` });
    for (let i = 0; i < selected.length - 1; i += 1) {
      drafts.push({ left: `${family}${selected[i]}`, op: 'gt', right: `${family}${selected[i + 1]}` });
    }
  }
  return drafts;
}

/** 混合筛选下：对每个启用的指数分别生成它的多头排列（token 加指数前缀）。 */
export function bullishConditionDraftsForView(view: View): ConditionDraft[] {
  const drafts: ConditionDraft[] = [];
  for (const id of INDEX_ORDER) {
    const cfg = view.indices[id];
    if (!cfg.enabled) continue;
    for (const d of bullishConditionsForSelection(cfg.selection)) {
      drafts.push({
        left: `${id}.${d.left}`,
        op: d.op,
        right: `${id}.${d.right}`,
      });
    }
  }
  return drafts;
}

export function validSelectionForFamily(value: unknown): Period[] {
  return normalizeSelected(value).filter(isPeriod);
}

export function allPeriods(): readonly number[] {
  return PERIODS;
}
