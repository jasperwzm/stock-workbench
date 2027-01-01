/** 历史图表共用：按交易日/年份的时间窗口计算、缩放平移与 dataZoom 组件配置。 */
import type { EChartsCoreOption } from 'echarts/core';
import type { ChartPalette } from './theme';
import { RANGE_OPTIONS, rangeStartDate, type RangeKey } from './sentiment';

export interface ChartWindow {
  start: number;
  end: number;
}

/** 时间轴最少保留的数据点数量，防止放大到失去趋势意义。 */
export const MIN_CHART_VISIBLE_DAYS = 20;

export function clampChartWindow(
  window: ChartWindow,
  total: number,
  minVisible: number = MIN_CHART_VISIBLE_DAYS,
): ChartWindow | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  const size = Math.trunc(total);
  const minCount = Math.max(1, Math.min(Math.trunc(minVisible), size));
  let start = Math.max(0, Math.min(size - 1, Math.trunc(window.start)));
  let end = Math.max(0, Math.min(size - 1, Math.trunc(window.end)));
  if (end < start) [start, end] = [end, start];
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
  rows: ReadonlyArray<{ date: string }>,
  range: RangeKey,
  cutoff: string,
  minVisible: number = MIN_CHART_VISIBLE_DAYS,
): ChartWindow | null {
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
  return clampChartWindow({ start, end }, end + 1, minVisible);
}

/** 以当前窗口中心为锚点缩放，ratio < 1 放大（显示更少数据点），ratio > 1 缩小。 */
export function zoomChartWindow(
  window: ChartWindow | null,
  total: number,
  ratio: number,
  minVisible: number = MIN_CHART_VISIBLE_DAYS,
): ChartWindow | null {
  if (!window) return null;
  const clamped = clampChartWindow(window, total, minVisible);
  if (!clamped) return null;
  const size = Math.trunc(total);
  const count = clamped.end - clamped.start + 1;
  const minCount = Math.max(1, Math.min(Math.trunc(minVisible), size));
  const targetCount = Math.max(minCount, Math.min(size, Math.round(count * ratio)));
  if (targetCount === count) return clamped;
  const center = (clamped.start + clamped.end) / 2;
  let start = Math.round(center - (targetCount - 1) / 2);
  start = Math.max(0, Math.min(size - targetCount, start));
  return { start, end: start + targetCount - 1 };
}

/** 保持当前缩放跨度，把窗口平移到最新一个数据点。 */
export function latestChartWindow(
  window: ChartWindow | null,
  total: number,
  minVisible: number = MIN_CHART_VISIBLE_DAYS,
): ChartWindow | null {
  if (!window) return null;
  const clamped = clampChartWindow(window, total, minVisible);
  if (!clamped) return null;
  const size = Math.trunc(total);
  const count = clamped.end - clamped.start + 1;
  const end = size - 1;
  return { start: end - count + 1, end };
}

/** 当前窗口刚好对应某个预设按钮时返回其 key，否则视为自定义区间。 */
export function rangeKeyForWindow(
  rows: ReadonlyArray<{ date: string }>,
  window: ChartWindow,
  cutoff: string,
  minVisible: number = MIN_CHART_VISIBLE_DAYS,
): RangeKey | null {
  const all = windowForRange(rows, 'all', cutoff, minVisible);
  if (all && all.start === window.start && all.end === window.end) return 'all';
  for (const option of RANGE_OPTIONS) {
    if (option.key === 'all') continue;
    const preset = windowForRange(rows, option.key, cutoff, minVisible);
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

function parseZoomSlice(
  slice: ZoomSlice,
  total: number,
  minVisible: number,
): ChartWindow | null {
  if (total <= 0) return null;
  const startValue = slice.startValue;
  const endValue = slice.endValue;
  if (
    typeof startValue === 'number' &&
    Number.isFinite(startValue) &&
    typeof endValue === 'number' &&
    Number.isFinite(endValue)
  ) {
    return clampChartWindow(
      { start: Math.ceil(startValue), end: Math.floor(endValue) },
      total,
      minVisible,
    );
  }
  const startPercent = Number(slice.start);
  const endPercent = Number(slice.end);
  if (!Number.isFinite(startPercent) || !Number.isFinite(endPercent)) return null;
  return clampChartWindow(
    {
      start: Math.ceil((startPercent / 100) * (total - 1)),
      end: Math.floor((endPercent / 100) * (total - 1)),
    },
    total,
    minVisible,
  );
}

/**
 * 解析 ECharts datazoom 事件里的窗口：按钮/API 设置时带 startValue/endValue，
 * 滚轮、拖动、滑轨则给百分比 start/end（inside 会放在 batch 里）。
 */
export function windowFromZoomEvent(
  params: unknown,
  total: number,
  minVisible: number = MIN_CHART_VISIBLE_DAYS,
): ChartWindow | null {
  if (!params || typeof params !== 'object') return null;
  const payload = params as ZoomSlice & { batch?: unknown };
  if (Array.isArray(payload.batch) && payload.batch.length > 0) {
    const first = payload.batch[0];
    if (first && typeof first === 'object') {
      return parseZoomSlice(first as ZoomSlice, total, minVisible);
    }
    return null;
  }
  return parseZoomSlice(payload, total, minVisible);
}

function withAlpha(hex: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) return hex;
  const value = Number.parseInt(match[1], 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

export interface DataZoomOptions {
  minVisible?: number;
  height?: number;
  bottom?: number;
}

/** 构建与「每日恐贪指数」一致的内置缩放 + 底部滑轨 dataZoom 配置。 */
export function buildDataZoom(
  palette: ChartPalette,
  window: ChartWindow,
  total: number,
  options: DataZoomOptions = {},
): NonNullable<EChartsCoreOption['dataZoom']> {
  const minVisible = options.minVisible ?? MIN_CHART_VISIBLE_DAYS;
  const minValueSpan = Math.max(0, Math.min(minVisible - 1, total - 1));
  const height = options.height ?? 26;
  const bottom = options.bottom ?? 8;
  return [
    {
      type: 'inside',
      xAxisIndex: 0,
      filterMode: 'filter',
      startValue: window.start,
      endValue: window.end,
      minValueSpan,
      zoomOnMouseWheel: true,
      moveOnMouseMove: true,
      moveOnMouseWheel: false,
      zoomLock: false,
      preventDefaultMouseMove: true,
      throttle: 60,
    },
    {
      type: 'slider',
      xAxisIndex: 0,
      filterMode: 'filter',
      startValue: window.start,
      endValue: window.end,
      minValueSpan,
      zoomLock: false,
      brushSelect: false,
      showDetail: false,
      showDataShadow: 'auto',
      height,
      bottom,
      backgroundColor: palette.surface,
      borderColor: palette.grid,
      fillerColor: withAlpha(palette.seriesSh, 0.12),
      handleSize: '120%',
      handleStyle: { color: palette.surface, borderColor: palette.seriesSh, borderWidth: 1.5 },
      moveHandleStyle: { color: palette.seriesSh, opacity: 0.55 },
      emphasis: {
        handleStyle: { color: palette.surface, borderColor: palette.seriesSh, borderWidth: 2 },
        moveHandleStyle: { color: palette.seriesSh, opacity: 0.8 },
      },
      dataBackground: {
        lineStyle: { color: palette.axis, width: 1, opacity: 0.55 },
        areaStyle: { color: palette.grid, opacity: 0.35 },
      },
      selectedDataBackground: {
        lineStyle: { color: palette.seriesSh, width: 1 },
        areaStyle: { color: withAlpha(palette.seriesSh, 0.12) },
      },
    },
  ];
}
