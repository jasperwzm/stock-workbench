import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EChartsCoreOption, EChartsType } from 'echarts/core';
import EChart from './EChart';
import { useTheme } from './useTheme';
import fearGreedUrl from '../../data/snapshots/fear-greed.json?url';
import { chartPalette, type ChartPalette } from '../lib/theme';
import { RANGE_OPTIONS, type RangeKey } from '../lib/sentiment';
import {
  MIN_FEAR_GREED_VISIBLE_DAYS,
  fearGreedStatus,
  formatFearGreedChange,
  latestFearGreedWindow,
  parseFearGreedHistory,
  rangeKeyForWindow,
  windowForRange,
  windowFromZoomEvent,
  zoomFearGreedWindow,
  type FearGreedPoint,
  type FearGreedWindow,
} from '../lib/fear-greed';

interface Props {
  cutoff: string;
}

function withAlpha(hex: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) return hex;
  const value = Number.parseInt(match[1], 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function buildOption(
  rows: FearGreedPoint[],
  initialWindow: FearGreedWindow,
  palette: ChartPalette,
): EChartsCoreOption {
  const dates = rows.map((row) => row.date);
  const rowByDate = new Map(rows.map((row) => [row.date, row]));
  const previousByDate = new Map<string, number>();
  for (let i = 1; i < rows.length; i += 1) {
    previousByDate.set(rows[i].date, rows[i - 1].value);
  }
  const minValueSpan = Math.max(0, Math.min(MIN_FEAR_GREED_VISIBLE_DAYS - 1, rows.length - 1));
  const startDate = dates[initialWindow.start] ?? '';
  const endDate = dates[initialWindow.end] ?? '';

  return {
    animationDuration: 280,
    animationDurationUpdate: 180,
    textStyle: {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      color: palette.text,
    },
    grid: { left: 54, right: 16, top: 34, bottom: 74 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: palette.tooltipBg,
      borderWidth: 0,
      textStyle: { color: palette.tooltipFg, fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: palette.axis, type: 'dashed' } },
      formatter: (params: unknown) => {
        const list = (Array.isArray(params) ? params : [params]) as Array<{
          axisValue?: unknown;
        }>;
        const rawDate = list[0]?.axisValue;
        const date = rawDate == null ? '' : String(rawDate);
        const point = rowByDate.get(date);
        if (!point) return '';
        const previous = previousByDate.get(point.date);
        return [
          `<div style="font-weight:700;margin-bottom:4px">${point.date}</div>`,
          `<div>恐贪指数：${point.value.toFixed(1)} · ${fearGreedStatus(point.value)}</div>`,
          `<div>较前一日：${formatFearGreedChange(point.value, previous)}</div>`,
        ].join('');
      },
    },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      axisLine: { lineStyle: { color: palette.axis } },
      axisTick: { show: false },
      axisLabel: { color: palette.text, fontSize: 11, hideOverlap: true, margin: 12 },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      interval: 20,
      name: '恐贪指数',
      nameGap: 16,
      nameTextStyle: { color: palette.text, fontSize: 11 },
      axisLabel: { color: palette.text, fontSize: 11 },
      splitLine: { lineStyle: { color: palette.grid, type: 'dashed' } },
    },
    dataZoom: [
      {
        type: 'inside',
        xAxisIndex: 0,
        filterMode: 'filter',
        startValue: initialWindow.start,
        endValue: initialWindow.end,
        minValueSpan: minValueSpan,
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
        startValue: initialWindow.start,
        endValue: initialWindow.end,
        minValueSpan: minValueSpan,
        zoomLock: false,
        brushSelect: false,
        showDetail: false,
        showDataShadow: 'auto',
        height: 26,
        bottom: 8,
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
    ],
    series: [
      {
        name: '恐贪指数',
        type: 'line',
        data: rows.map((row) => row.value),
        showSymbol: false,
        symbol: 'circle',
        symbolSize: 5,
        smooth: false,
        connectNulls: false,
        lineStyle: { color: palette.seriesSh, width: 1.9 },
        itemStyle: { color: palette.seriesSh },
        emphasis: { focus: 'series' },
      },
    ],
    aria: {
      enabled: true,
      description: `每日恐贪指数历史曲线，${startDate} 至 ${endDate}`,
    },
  };
}

export default function FearGreedChart({ cutoff }: Props) {
  const [rows, setRows] = useState<FearGreedPoint[] | null>(null);
  const [visible, setVisible] = useState<FearGreedWindow | null>(null);
  const [activePreset, setActivePreset] = useState<RangeKey | null>('1y');
  const [loadError, setLoadError] = useState(false);
  const theme = useTheme();
  const palette = chartPalette(theme);

  const rowsRef = useRef<FearGreedPoint[]>([]);
  const visibleRef = useRef<FearGreedWindow | null>(null);
  const chartRef = useRef<EChartsType | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(fearGreedUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ history?: unknown[][] }>;
      })
      .then((payload) => {
        if (cancelled) return;
        const parsed = parseFearGreedHistory(payload);
        const initial = windowForRange(parsed, '1y', cutoff);
        rowsRef.current = parsed;
        visibleRef.current = initial;
        setRows(parsed);
        setVisible(initial);
        setActivePreset(initial ? '1y' : null);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [cutoff]);

  const handleDataZoom = useCallback(
    (params: unknown) => {
      const allRows = rowsRef.current;
      const next = windowFromZoomEvent(params, allRows.length);
      if (!next) return;
      visibleRef.current = next;
      setVisible((prev) =>
        prev && prev.start === next.start && prev.end === next.end ? prev : next,
      );
      setActivePreset(rangeKeyForWindow(allRows, next, cutoff));
    },
    [cutoff],
  );

  const handleReady = useCallback(
    (chart: EChartsType | null) => {
      const previous = chartRef.current;
      if (previous && previous !== chart) previous.off('datazoom', handleDataZoom);
      chartRef.current = chart;
      if (!chart) return;
      chart.on('datazoom', handleDataZoom);
      const currentWindow = visibleRef.current;
      if (currentWindow) {
        // 图表懒加载前如果已经点了范围按钮，初始化后补上当前窗口。
        chart.dispatchAction({
          type: 'dataZoom',
          startValue: currentWindow.start,
          endValue: currentWindow.end,
        });
      }
    },
    [handleDataZoom],
  );

  const applyWindow = useCallback(
    (next: FearGreedWindow | null) => {
      if (!next) return;
      const allRows = rowsRef.current;
      visibleRef.current = next;
      setVisible(next);
      setActivePreset(rangeKeyForWindow(allRows, next, cutoff));
      chartRef.current?.dispatchAction({
        type: 'dataZoom',
        startValue: next.start,
        endValue: next.end,
      });
    },
    [cutoff],
  );

  const option = useMemo(
    () => (rows && visibleRef.current ? buildOption(rows, visibleRef.current, palette) : null),
    [rows, palette],
  );

  if (!rows) {
    return (
      <div
        className="mt-4 rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted"
        role={loadError ? 'alert' : 'status'}
      >
        {loadError ? '恐贪指数历史数据加载失败，请检查网络后刷新重试。' : '正在加载恐贪指数历史数据…'}
      </div>
    );
  }

  if (rows.length === 0 || !visible || !option) {
    return (
      <div className="mt-4 rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted" role="status">
        暂无恐贪指数历史数据。
      </div>
    );
  }

  const minCount = Math.min(MIN_FEAR_GREED_VISIBLE_DAYS, rows.length);
  const visibleCount = visible.end - visible.start + 1;
  const firstDate = rows[visible.start]?.date ?? '';
  const lastDate = rows[visible.end]?.date ?? '';
  const rangeLabel =
    (activePreset && RANGE_OPTIONS.find((item) => item.key === activePreset)?.label) ||
    '自定义区间';
  const windowHint = activePreset === 'all' ? '全部数据' : `当前 ${firstDate} 至 ${lastDate}`;
  const canZoomIn = visibleCount > minCount;
  const canZoomOut = visibleCount < rows.length;
  const canGoLatest = visible.end < rows.length - 1;

  return (
    <div className="flex flex-col gap-[0.8rem]">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.6rem] border border-line bg-surface px-4 py-3">
        <div>
          <p className="text-[0.84rem] font-semibold">时间范围</p>
          <p className="sentiment-range__hint text-[0.72rem] text-muted">
            截至 {cutoff} · {windowHint} · {visibleCount} 个交易日
          </p>
        </div>
        <div className="inline-flex flex-wrap border border-line bg-surface" role="group" aria-label="时间范围">
          {RANGE_OPTIONS.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`min-h-9 cursor-pointer border border-transparent border-t-2 px-[0.85rem] py-[0.3rem] text-[0.8rem] ${
                activePreset === item.key
                  ? 'border-ink border-t-ink bg-surface-accent font-semibold text-accent-strong'
                  : 'bg-transparent text-ink-soft hover:text-accent-strong'
              }`}
              aria-pressed={activePreset === item.key}
              onClick={() => applyWindow(windowForRange(rows, item.key, cutoff))}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="fear-history-chart-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.4rem] border-b border-line-soft pb-2">
          <h3 id="fear-history-chart-title" className="text-[1.05rem] font-semibold">
            每日恐贪指数 · 历史曲线
          </h3>
          <div className="flex flex-wrap items-center gap-x-[0.6rem] gap-y-[0.35rem]">
            <p className="text-[0.73rem] text-muted">盘后日频 · 每日一个读数</p>
            <div className="inline-flex flex-wrap items-center gap-[0.35rem]" role="group" aria-label="图表缩放与定位">
              <button
                type="button"
                className="min-h-10 min-w-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() => applyWindow(zoomFearGreedWindow(visibleRef.current, rows.length, 0.65))}
                disabled={!canZoomIn}
                title="放大时间轴（也可在图表上滚轮缩放）"
              >
                放大
              </button>
              <button
                type="button"
                className="min-h-10 min-w-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() => applyWindow(zoomFearGreedWindow(visibleRef.current, rows.length, 1.5))}
                disabled={!canZoomOut}
                title="缩小时间轴（也可在图表上滚轮缩放）"
              >
                缩小
              </button>
              <button
                type="button"
                className="min-h-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() => applyWindow(latestFearGreedWindow(visibleRef.current, rows.length))}
                disabled={!canGoLatest}
                title="保持当前缩放，跳到最新交易日"
              >
                回到最新
              </button>
            </div>
          </div>
        </header>
        <EChart
          option={option}
          className="h-[390px] max-md:h-[330px]"
          ariaLabel={`每日恐贪指数历史曲线（${rangeLabel}），${firstDate} 至 ${lastDate}，${visibleCount} 个交易日`}
          onReady={handleReady}
        />
        <p className="mt-1 border-t border-line-soft pt-2 text-[0.72rem] leading-[1.7] text-muted">
          分档：&lt;20 极度恐惧 · 20–40 恐惧 · 40–60 中性 · 60–80 贪婪 · ≥80 极度贪婪。每个交易日只有一个盘后读数，用折线展示。图表上滚轮缩放、按住左右拖动平移，底部滑轨可拖动或拉伸；手机双指捏合缩放、单指左右拖动。
        </p>
      </section>
    </div>
  );
}
