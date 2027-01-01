import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EChartsType } from 'echarts/core';
import {
  MIN_CHART_VISIBLE_DAYS,
  latestChartWindow,
  rangeKeyForWindow,
  windowForRange,
  windowFromZoomEvent,
  zoomChartWindow,
  type ChartWindow,
} from '../lib/chart-zoom';
import { RANGE_OPTIONS, type RangeKey } from '../lib/sentiment';

interface Options {
  rows: ReadonlyArray<{ date: string }>;
  cutoff: string;
  initialRange?: RangeKey;
  minVisible?: number;
}

interface BoundChart {
  chart: EChartsType;
  handler: (params: unknown) => void;
}

/**
 * 多张历史图共用的时间窗口：预设范围、滚轮/拖动/滑轨缩放平移、缩放按钮与回到最新。
 * 同一组图表共享一个窗口；任一图表触发 datazoom 时同步到同组其余图表。
 */
export function useChartWindow({
  rows,
  cutoff,
  initialRange = '1y',
  minVisible,
}: Options) {
  const minVisibleDays = minVisible ?? MIN_CHART_VISIBLE_DAYS;
  const initial = useMemo(
    () =>
      rows.length > 0
        ? windowForRange(rows, initialRange, cutoff, minVisibleDays)
        : null,
    [rows, cutoff, initialRange, minVisibleDays],
  );
  const [state, setState] = useState<ChartWindow | null>(null);
  const current = state ?? initial;

  const currentRef = useRef<ChartWindow | null>(current);
  currentRef.current = current;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const previousRowsRef = useRef(rows);

  // 数据加载 / 切换后恢复初始范围；首次加载时 state 为 null，已直接使用 initial。
  useEffect(() => {
    if (previousRowsRef.current !== rows) {
      previousRowsRef.current = rows;
      setState(null);
    }
  }, [rows]);

  const chartsRef = useRef(new Map<string, BoundChart>());
  const syncingRef = useRef(false);

  const applyWindow = useCallback((next: ChartWindow | null, sourceId?: string) => {
    if (!next) return;
    const existing = currentRef.current;
    if (existing && existing.start === next.start && existing.end === next.end) return;
    currentRef.current = next;
    setState(next);
    syncingRef.current = true;
    try {
      for (const [id, entry] of chartsRef.current) {
        if (id === sourceId) continue;
        entry.chart.dispatchAction({
          type: 'dataZoom',
          startValue: next.start,
          endValue: next.end,
        });
      }
    } finally {
      syncingRef.current = false;
    }
  }, []);

  const bindChart = useCallback(
    (id: string, chart: EChartsType | null) => {
      const existing = chartsRef.current.get(id);
      if (existing) {
        existing.chart.off('datazoom', existing.handler);
        chartsRef.current.delete(id);
      }
      if (!chart) return;
      const handler = (params: unknown) => {
        if (syncingRef.current) return;
        const next = windowFromZoomEvent(params, rowsRef.current.length, minVisibleDays);
        if (next) applyWindow(next, id);
      };
      chart.on('datazoom', handler);
      chartsRef.current.set(id, { chart, handler });
      const active = currentRef.current;
      if (active) {
        syncingRef.current = true;
        try {
          chart.dispatchAction({
            type: 'dataZoom',
            startValue: active.start,
            endValue: active.end,
          });
        } finally {
          syncingRef.current = false;
        }
      }
    },
    [applyWindow, minVisibleDays],
  );

  const applyPreset = useCallback(
    (range: RangeKey) => {
      applyWindow(windowForRange(rowsRef.current, range, cutoff, minVisibleDays));
    },
    [applyWindow, cutoff, minVisibleDays],
  );

  const zoomBy = useCallback(
    (ratio: number) => {
      applyWindow(
        zoomChartWindow(currentRef.current, rowsRef.current.length, ratio, minVisibleDays),
      );
    },
    [applyWindow, minVisibleDays],
  );

  const zoomIn = useCallback(() => zoomBy(0.65), [zoomBy]);
  const zoomOut = useCallback(() => zoomBy(1.5), [zoomBy]);

  const goLatest = useCallback(() => {
    applyWindow(latestChartWindow(currentRef.current, rowsRef.current.length, minVisibleDays));
  }, [applyWindow, minVisibleDays]);

  const total = rows.length;
  const activePreset =
    current && total > 0
      ? rangeKeyForWindow(rows, current, cutoff, minVisibleDays)
      : null;
  const visibleCount = current ? current.end - current.start + 1 : 0;
  const firstDate = current && total > 0 ? (rows[current.start]?.date ?? '') : '';
  const lastDate = current && total > 0 ? (rows[current.end]?.date ?? '') : '';
  const rangeLabel =
    (activePreset && RANGE_OPTIONS.find((item) => item.key === activePreset)?.label) ||
    (current ? '自定义区间' : '');
  const windowHint =
    activePreset === 'all'
      ? '全部数据'
      : current && total > 0
        ? `当前 ${firstDate} 至 ${lastDate}`
        : '';
  const minCount = Math.min(minVisibleDays, total);
  const canZoomIn = !!current && total > 0 && visibleCount > minCount;
  const canZoomOut = !!current && total > 0 && visibleCount < total;
  const canGoLatest = !!current && total > 0 && current.end < total - 1;

  return {
    window: current,
    activePreset,
    visibleCount,
    firstDate,
    lastDate,
    rangeLabel,
    windowHint,
    canZoomIn,
    canZoomOut,
    canGoLatest,
    applyPreset,
    zoomIn,
    zoomOut,
    goLatest,
    bindChart,
  };
}
