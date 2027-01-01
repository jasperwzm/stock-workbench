import { useEffect, useMemo, useRef, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import EChart from './EChart';
import { useTheme } from './useTheme';
import { useChartWindow } from './useChartWindow';
import sentimentUrl from '../../data/snapshots/sentiment.json?url';
import { chartPalette, type ChartPalette } from '../lib/theme';
import { buildDataZoom, type ChartWindow } from '../lib/chart-zoom';
import {
  RANGE_OPTIONS,
  parseSentimentRows,
  type SentimentRow,
} from '../lib/sentiment';

interface Props {
  cutoff: string;
}

function baseOption(
  dates: string[],
  label: string,
  palette: ChartPalette,
  window: ChartWindow,
): EChartsCoreOption {
  return {
    animationDuration: 280,
    animationDurationUpdate: 180,
    textStyle: {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      color: palette.text,
    },
    grid: { left: 54, right: 14, top: 44, bottom: 74 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: palette.tooltipBg,
      borderWidth: 0,
      textStyle: { color: palette.tooltipFg, fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: palette.axis, type: 'dashed' } },
      valueFormatter: (value: unknown) =>
        typeof value === 'number' ? `${value.toLocaleString('zh-CN')} 家` : String(value ?? ''),
    },
    legend: {
      top: 2,
      left: 0,
      itemWidth: 18,
      itemHeight: 4,
      itemGap: 18,
      icon: 'roundRect',
      textStyle: { color: palette.text, fontSize: 12 },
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
      splitLine: { lineStyle: { color: palette.grid, type: 'dashed' } },
      axisLabel: { color: palette.text, fontSize: 11 },
      name: '家',
      nameTextStyle: { color: palette.text, fontSize: 11 },
    },
    dataZoom: buildDataZoom(palette, window, dates.length),
    aria: { enabled: true, description: label },
  };
}

function lineSeries(name: string, data: number[], color: string) {
  return {
    name,
    type: 'line',
    data,
    showSymbol: false,
    smooth: false,
    sampling: 'lttb',
    lineStyle: { color, width: 1.7 },
    itemStyle: { color },
    emphasis: { focus: 'series' },
    animation: true,
  };
}

export default function SentimentCharts({ cutoff }: Props) {
  const [rows, setRows] = useState<SentimentRow[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const theme = useTheme();
  const palette = chartPalette(theme);

  useEffect(() => {
    let cancelled = false;
    fetch(sentimentUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ rows: unknown[][] }>;
      })
      .then((payload) => {
        if (cancelled) return;
        setRows(parseSentimentRows(payload));
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const chartRows = useMemo(
    () => (rows ? rows.filter((row) => row.date <= cutoff) : []),
    [rows, cutoff],
  );
  const zoom = useChartWindow({ rows: chartRows, cutoff });
  const dates = useMemo(() => chartRows.map((row) => row.date), [chartRows]);
  const windowRef = useRef<ChartWindow | null>(zoom.window);
  windowRef.current = zoom.window;

  const upDownOption = useMemo<EChartsCoreOption | null>(() => {
    const win = windowRef.current;
    if (!win || dates.length === 0) return null;
    return {
      ...baseOption(dates, '涨跌家数历史曲线', palette, win),
      series: [
        lineSeries('上涨家数', chartRows.map((r) => r.up), palette.up),
        lineSeries('下跌家数', chartRows.map((r) => r.down), palette.down),
      ],
    };
  }, [chartRows, dates, palette]);

  const limitOption = useMemo<EChartsCoreOption | null>(() => {
    const win = windowRef.current;
    if (!win || dates.length === 0) return null;
    return {
      ...baseOption(dates, '涨停跌停家数历史曲线', palette, win),
      series: [
        lineSeries('涨停家数', chartRows.map((r) => r.limitUp), palette.up),
        lineSeries('跌停家数', chartRows.map((r) => r.limitDown), palette.down),
      ],
    };
  }, [chartRows, dates, palette]);

  if (!rows) {
    return (
      <div
        className="mt-6 rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted"
        role={loadError ? 'alert' : 'status'}
      >
        {loadError
          ? '情绪历史数据加载失败，请检查网络后刷新重试。'
          : '正在加载情绪历史数据…'}
      </div>
    );
  }

  if (chartRows.length === 0 || !zoom.window || !upDownOption || !limitOption) {
    return (
      <div className="mt-6 rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted" role="status">
        暂无情绪历史数据。
      </div>
    );
  }

  return (
    <div className="mt-6 flex flex-col gap-[0.8rem]">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.6rem] border border-line bg-surface px-4 py-3">
        <div>
          <p className="text-[0.84rem] font-semibold">时间范围 · 两张图共用</p>
          <p className="sentiment-range__hint text-[0.72rem] text-muted">
            截至 {cutoff} · {zoom.windowHint} · {zoom.visibleCount} 个交易日
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-[0.6rem] gap-y-[0.45rem]">
          <div className="inline-flex flex-wrap border border-line bg-surface" role="group" aria-label="时间范围">
            {RANGE_OPTIONS.map((o) => (
              <button
                key={o.key}
                type="button"
                className={`min-h-9 cursor-pointer border border-transparent border-t-2 px-[0.85rem] py-[0.3rem] text-[0.8rem] ${
                  zoom.activePreset === o.key
                    ? 'border-ink border-t-ink bg-surface-accent font-semibold text-accent-strong'
                    : 'bg-transparent text-ink-soft hover:text-accent-strong'
                }`}
                aria-pressed={zoom.activePreset === o.key}
                onClick={() => zoom.applyPreset(o.key)}
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="inline-flex flex-wrap items-center gap-[0.35rem]" role="group" aria-label="图表缩放与定位">
            <button
              type="button"
              className="min-h-10 min-w-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
              onClick={zoom.zoomIn}
              disabled={!zoom.canZoomIn}
              title="放大时间轴（也可在图表上滚轮缩放）"
            >
              放大
            </button>
            <button
              type="button"
              className="min-h-10 min-w-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
              onClick={zoom.zoomOut}
              disabled={!zoom.canZoomOut}
              title="缩小时间轴（也可在图表上滚轮缩放）"
            >
              缩小
            </button>
            <button
              type="button"
              className="min-h-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
              onClick={zoom.goLatest}
              disabled={!zoom.canGoLatest}
              title="保持当前缩放，跳到最新交易日"
            >
              回到最新
            </button>
          </div>
        </div>
      </div>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-updown-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-updown-title" className="text-[1.05rem] font-semibold">涨跌家数 · 每日历史曲线</h3>
          <p className="text-[0.73rem] text-muted">上涨家数 / 下跌家数</p>
        </header>
        <EChart
          option={upDownOption}
          className="h-[370px] max-md:h-[310px]"
          ariaLabel={`涨跌家数历史曲线（${zoom.rangeLabel}），${zoom.firstDate} 至 ${zoom.lastDate}，${zoom.visibleCount} 个交易日`}
          onReady={(chart) => zoom.bindChart('updown', chart)}
        />
      </section>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-limit-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-limit-title" className="text-[1.05rem] font-semibold">涨跌停家数 · 每日历史曲线</h3>
          <p className="text-[0.73rem] text-muted">涨停家数 / 跌停家数</p>
        </header>
        <EChart
          option={limitOption}
          className="h-[370px] max-md:h-[310px]"
          ariaLabel={`涨停跌停家数历史曲线（${zoom.rangeLabel}），${zoom.firstDate} 至 ${zoom.lastDate}，${zoom.visibleCount} 个交易日`}
          onReady={(chart) => zoom.bindChart('limit', chart)}
        />
      </section>

      <p className="text-[0.72rem] leading-[1.7] text-muted">
        图表上滚轮缩放、按住左右拖动平移，底部滑轨可拖动或拉伸；手机双指捏合缩放、单指左右拖动。两张图共用同一可见区间，缩放与平移只调整可见窗口，不重新取数。
      </p>
    </div>
  );
}
