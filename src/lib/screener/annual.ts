import {
  INDEX_IDS,
  INDEX_META,
  INDEX_ORDER,
  MIXED_META,
  OP_FUNCTIONS,
  type Condition,
  type IndexDataset,
  type IndexId,
  type IndexViewConfig,
  type SeriesResult,
  type View,
  type YearlyResult,
} from './types';
import {
  getValidConditions,
  getValidMixedConditions,
  splitMixedToken,
} from './conditions';

interface Evaluation {
  id: string;
  kind: 'index' | 'mixed';
  name: string;
  shortName: string;
  color: string;
  startYear: number;
  endYear: number;
  total: number;
  peakYear: number | null;
  peakCount: number;
  counts: number[];
}

function summarize(id: string, kind: 'index' | 'mixed', name: string, shortName: string, color: string, startYear: number, counts: number[]): Evaluation {
  let total = 0;
  let peakCount = 0;
  let peakYear: number | null = null;
  for (let i = 0; i < counts.length; i += 1) {
    total += counts[i];
    if (counts[i] > peakCount) {
      peakCount = counts[i];
      peakYear = startYear + i;
    }
  }
  return {
    id,
    kind,
    name,
    shortName,
    color,
    startYear,
    endYear: startYear + counts.length - 1,
    total,
    peakYear,
    peakCount,
    counts,
  };
}

function alignCounts(ev: Evaluation, years: number[]): Array<number | null> {
  return years.map((year) =>
    year < ev.startYear || year > ev.endYear ? null : (ev.counts[year - ev.startYear] ?? null),
  );
}

function toSeries(ev: Evaluation, years: number[]): SeriesResult {
  return { ...ev, data: alignCounts(ev, years) };
}

/**
 * 分别统计：每个启用且条件有效的指数独立判断、各自累加交易日。
 * 与原型 evaluateIndex 等价（包括「空值 → 条件不成立」）。
 */
export function evaluateIndex(
  id: IndexId,
  config: IndexViewConfig,
  dataset: IndexDataset,
): Evaluation | null {
  if (!config.enabled) return null;
  const conditions = getValidConditions(config);
  if (!conditions.length) return null;

  const prepared = conditions.map((c) => ({
    left: dataset.values[c.left],
    right: dataset.values[c.right],
    compare: OP_FUNCTIONS[c.op],
  }));
  const logic = config.logic === 'or' ? 'or' : 'and';
  const startYear = dataset.startYear;
  const counts = new Array<number>(dataset.endYear - dataset.startYear + 1).fill(0);

  for (let i = 0; i < dataset.dates.length; i += 1) {
    let all = true;
    let any = false;
    for (const c of prepared) {
      const a = c.left?.[i];
      const b = c.right?.[i];
      const ok =
        typeof a === 'number' && typeof b === 'number' && !Number.isNaN(a) && !Number.isNaN(b)
          ? c.compare(a, b)
          : false;
      if (ok) any = true;
      else all = false;
      if ((logic === 'and' && !ok) || (logic === 'or' && ok)) break;
    }
    if (logic === 'or' ? any : all) counts[dataset.years[i] - startYear] += 1;
  }

  return summarize(
    id,
    'index',
    INDEX_META[id].name,
    INDEX_META[id].shortName,
    INDEX_META[id].color,
    startYear,
    counts,
  );
}

export function evaluateSeparate(
  view: View,
  datasets: Record<IndexId, IndexDataset>,
): YearlyResult {
  const requestedIds = INDEX_IDS.filter((id) => {
    const cfg = view.indices[id];
    return cfg?.enabled && getValidConditions(cfg).length > 0;
  });
  if (!requestedIds.length) return { requestedIds, years: [], series: [] };

  const evaluations = requestedIds
    .map((id) => evaluateIndex(id, view.indices[id], datasets[id]))
    .filter((x): x is Evaluation => x !== null);
  if (!evaluations.length) return { requestedIds, years: [], series: [] };

  const startYear = Math.min(...evaluations.map((e) => e.startYear));
  const endYear = Math.max(...evaluations.map((e) => e.endYear));
  const years: number[] = [];
  for (let y = startYear; y <= endYear; y += 1) years.push(y);

  return { requestedIds, years, series: evaluations.map((e) => toSeries(e, years)) };
}

/**
 * 混合筛选：同一视图内所有条件合并，同一交易日一起判断；可跨指数比较。
 * 只统计条件引用到的指数共同有行情的日期。
 */
export function evaluateMixed(
  view: View,
  datasets: Record<IndexId, IndexDataset>,
): YearlyResult {
  const conditions = getValidMixedConditions(view);
  const referenced = new Set<IndexId>();
  for (const c of conditions) {
    for (const token of [c.left, c.right]) {
      const parsed = splitMixedToken(token);
      if (parsed) referenced.add(parsed.indexId);
    }
  }
  const requestedIds = INDEX_ORDER.filter((id) => referenced.has(id));
  if (!conditions.length) return { requestedIds, years: [], series: [] };
  if (requestedIds.some((id) => !datasets[id])) return { requestedIds, years: [], series: [] };

  const prepared = conditions.map((c: Condition) => {
    const l = splitMixedToken(c.left)!;
    const r = splitMixedToken(c.right)!;
    return {
      leftId: l.indexId,
      leftField: l.field,
      rightId: r.indexId,
      rightField: r.field,
      compare: OP_FUNCTIONS[c.op],
    };
  });

  // 用条件引用到的（行数最少的）指数日期序列做候选；随后再逐条验证每个引用指数都有该日。
  const primary = requestedIds
    .map((id) => datasets[id])
    .sort((a, b) => a.dates.length - b.dates.length)[0];

  const logic = view.mixed.logic === 'or' ? 'or' : 'and';
  const byYear = new Map<number, number>();
  let firstYear: number | null = null;
  let lastYear: number | null = null;

  for (const date of primary.dates) {
    const indexByIndexId: Partial<Record<IndexId, number>> = {};
    let complete = true;
    for (const id of requestedIds) {
      const idx = datasets[id].dateIndex.get(date);
      if (idx === undefined) {
        complete = false;
        break;
      }
      indexByIndexId[id] = idx;
    }
    if (!complete) continue;

    const year = Number(date.slice(0, 4));
    if (firstYear === null) firstYear = year;
    lastYear = year;

    let all = true;
    let any = false;
    for (const c of prepared) {
      const li = indexByIndexId[c.leftId]!;
      const ri = indexByIndexId[c.rightId]!;
      const a = datasets[c.leftId].values[c.leftField]?.[li];
      const b = datasets[c.rightId].values[c.rightField]?.[ri];
      const ok =
        typeof a === 'number' && typeof b === 'number' && !Number.isNaN(a) && !Number.isNaN(b)
          ? c.compare(a, b)
          : false;
      if (ok) any = true;
      else all = false;
      if ((logic === 'and' && !ok) || (logic === 'or' && ok)) break;
    }
    if (logic === 'or' ? any : all) byYear.set(year, (byYear.get(year) ?? 0) + 1);
  }

  if (firstYear === null || lastYear === null) return { requestedIds, years: [], series: [] };

  const years: number[] = [];
  for (let y = firstYear; y <= lastYear; y += 1) years.push(y);
  const counts = years.map((y) => byYear.get(y) ?? 0);

  const ev = summarize(
    'mixed',
    'mixed',
    MIXED_META.name,
    MIXED_META.shortName,
    MIXED_META.color,
    firstYear,
    counts,
  );
  return { requestedIds, years, series: [toSeries(ev, years)] };
}

export function evaluateView(
  view: View,
  datasets: Record<IndexId, IndexDataset>,
): YearlyResult {
  return view.mode === 'mixed' ? evaluateMixed(view, datasets) : evaluateSeparate(view, datasets);
}

/** 年度表底部「合计 / 峰值」的显示辅助。 */
export function peakLabel(s: SeriesResult): string {
  return s.peakYear === null ? '—' : `${s.peakYear} 年 · ${s.peakCount} 天`;
}
