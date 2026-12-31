import { RANGE_OPTIONS, rangeStartDate, type RangeKey } from './sentiment';

export interface FearGreedPoint {
  date: string;
  value: number;
}

/** 图表可见窗口对应的历史序列下标（含两端）。 */
export interface FearGreedWindow {
  start: number;
  end: number;
}

/** 时间轴最少保留的交易日数量，防止放大到失去趋势意义。 */
export const MIN_FEAR_GREED_VISIBLE_DAYS = 20;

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

/** 把窗口限制在有效下标内，并保证至少展示 MIN_FEAR_GREED_VISIBLE_DAYS 个交易日（数据不足时全展示）。 */
export function clampFearGreedWindow(
  window: FearGreedWindow,
  total: number,
): FearGreedWindow | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  const size = Math.trunc(total);
  let start = Math.max(0, Math.min(size - 1, Math.trunc(window.start)));
  let end = Math.max(0, Math.min(size - 1, Math.trunc(window.end)));
  if (end < start) [start, end] = [end, start];
  const minCount = Math.min(MIN_FEAR_GREED_VISIBLE_DAYS, size);
  if (end - start + 1 < minCount) {
    if (start + minCount - 1 < size) {
      end = start + minCount - 1;
    } else {
      end = size - 1;
      start = end - minCount + 1;
    }
  }
  return { start, end };
}

/** 按「近 1 年 / 近 3 年 / 全部」定位到截至 cutoff 的预设窗口。 */
export function windowForRange(
  rows: FearGreedPoint[],
  range: RangeKey,
  cutoff: string,
): FearGreedWindow | null {
  if (rows.length === 0) return null;
  let end = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].date <= cutoff) end = i;
    else break;
  }
  if (end < 0) return null;
  const startDate = rangeStartDate(cutoff, range);
  let start = 0;
  if (startDate !== null) {
    const found = rows.findIndex((row, index) => index <= end && row.date >= startDate);
    start = found === -1 ? end : found;
  }
  return clampFearGreedWindow({ start, end }, end + 1);
}

/** 以当前窗口中心为锚点缩放，ratio < 1 放大（显示更少交易日），ratio > 1 缩小。 */
export function zoomFearGreedWindow(
  window: FearGreedWindow | null,
  total: number,
  ratio: number,
): FearGreedWindow | null {
  if (!window) return null;
  const clamped = clampFearGreedWindow(window, total);
  if (!clamped) return null;
  const size = Math.trunc(total);
  const count = clamped.end - clamped.start + 1;
  const minCount = Math.min(MIN_FEAR_GREED_VISIBLE_DAYS, size);
  const targetCount = Math.max(minCount, Math.min(size, Math.round(count * ratio)));
  if (targetCount === count) return clamped;
  const center = (clamped.start + clamped.end) / 2;
  let start = Math.round(center - (targetCount - 1) / 2);
  start = Math.max(0, Math.min(size - targetCount, start));
  return { start, end: start + targetCount - 1 };
}

/** 保持当前缩放跨度，把窗口平移到最新交易日。 */
export function latestFearGreedWindow(
  window: FearGreedWindow | null,
  total: number,
): FearGreedWindow | null {
  if (!window) return null;
  const clamped = clampFearGreedWindow(window, total);
  if (!clamped) return null;
  const size = Math.trunc(total);
  const count = clamped.end - clamped.start + 1;
  const end = size - 1;
  return { start: end - count + 1, end };
}

/** 当前窗口刚好对应某个预设按钮时返回其 key，否则视为自定义区间。 */
export function rangeKeyForWindow(
  rows: FearGreedPoint[],
  window: FearGreedWindow,
  cutoff: string,
): RangeKey | null {
  const all = windowForRange(rows, 'all', cutoff);
  if (all && all.start === window.start && all.end === window.end) return 'all';
  for (const option of RANGE_OPTIONS) {
    if (option.key === 'all') continue;
    const preset = windowForRange(rows, option.key, cutoff);
    if (preset && preset.start === window.start && preset.end === window.end) {
      return option.key;
    }
  }
  return null;
}

interface ZoomSlice {
  start?: unknown;
  end?: unknown;
  startValue?: unknown;
  endValue?: unknown;
}

function parseZoomSlice(slice: ZoomSlice, total: number): FearGreedWindow | null {
  if (total <= 0) return null;
  const startValue = slice.startValue;
  const endValue = slice.endValue;
  if (
    typeof startValue === 'number' &&
    Number.isFinite(startValue) &&
    typeof endValue === 'number' &&
    Number.isFinite(endValue)
  ) {
    return clampFearGreedWindow(
      { start: Math.ceil(startValue), end: Math.floor(endValue) },
      total,
    );
  }
  const startPercent = Number(slice.start);
  const endPercent = Number(slice.end);
  if (!Number.isFinite(startPercent) || !Number.isFinite(endPercent)) return null;
  return clampFearGreedWindow(
    {
      start: Math.ceil((startPercent / 100) * (total - 1)),
      end: Math.floor((endPercent / 100) * (total - 1)),
    },
    total,
  );
}

/**
 * 解析 ECharts datazoom 事件里的窗口：按钮/API 设置时带 startValue/endValue，
 * 滚轮、拖动、滑轨则给百分比 start/end（inside 会放在 batch 里）。
 */
export function windowFromZoomEvent(params: unknown, total: number): FearGreedWindow | null {
  if (!params || typeof params !== 'object') return null;
  const payload = params as ZoomSlice & { batch?: unknown };
  if (Array.isArray(payload.batch) && payload.batch.length > 0) {
    const first = payload.batch[0];
    if (first && typeof first === 'object') {
      return parseZoomSlice(first as ZoomSlice, total);
    }
    return null;
  }
  return parseZoomSlice(payload, total);
}
