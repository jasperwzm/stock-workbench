import {
  MIN_CHART_VISIBLE_DAYS,
  clampChartWindow,
  latestChartWindow,
  zoomChartWindow,
  type ChartWindow,
} from './chart-zoom';

export {
  windowForRange,
  rangeKeyForWindow,
  windowFromZoomEvent,
} from './chart-zoom';

export interface FearGreedPoint {
  date: string;
  value: number;
}

/** 图表可见窗口对应的历史序列下标（含两端）。 */
export type FearGreedWindow = ChartWindow;

/** 时间轴最少保留的交易日数量，防止放大到失去趋势意义。 */
export const MIN_FEAR_GREED_VISIBLE_DAYS = MIN_CHART_VISIBLE_DAYS;

/** 把 fear-greed.json 中的历史序列（[date, value]）转成图表行对象。 */
export function parseFearGreedHistory(payload: { history?: unknown[][] }): FearGreedPoint[] {
  const rows = Array.isArray(payload?.history) ? payload.history : [];
  return rows
    .filter((row): row is unknown[] => Array.isArray(row) && row.length >= 2)
    .map((row) => ({ date: String(row[0]), value: Number(row[1]) }))
    .filter((point) => Boolean(point.date) && Number.isFinite(point.value));
}

/** 与数据口径一致的情绪分档文字。 */
export function fearGreedStatus(value: number): string {
  if (value < 20) return '极度恐惧';
  if (value < 40) return '恐惧';
  if (value < 60) return '中性';
  if (value < 80) return '贪婪';
  return '极度贪婪';
}

/** 与前一日读数之差，保留 1 位小数；没有前一日数据时显示 —。 */
export function formatFearGreedChange(current: number, previous?: number): string {
  if (previous === undefined || !Number.isFinite(previous)) return '—';
  const diff = current - previous;
  if (Math.abs(diff) < 0.05) return '0.0';
  return `${diff > 0 ? '+' : ''}${diff.toFixed(1)}`;
}

export const clampFearGreedWindow = clampChartWindow;
export const zoomFearGreedWindow = zoomChartWindow;
export const latestFearGreedWindow = latestChartWindow;
