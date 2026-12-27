import { useEffect, useMemo, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import EChart from './EChart';
import { useTheme } from './useTheme';
import sentimentUrl from '../../data/snapshots/sentiment.json?url';
import { chartPalette, type ChartPalette } from '../lib/theme';
import {
  RANGE_OPTIONS,
  filterRowsByRange,
  parseSentimentRows,
  rangeStartDate,
  type RangeKey,
  type SentimentRow,
} from '../lib/sentiment';

interface Props {
  cutoff: string;
}

function baseOption(dates: string[], label: string, palette: ChartPalette): EChartsCoreOption {
  return {
    animationDuration: 280,
    animationDurationUpdate: 180,
    textStyle: {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      color: palette.text,
    },
    grid: { left: 54, right: 14, top: 44, bottom: 34 },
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
    lineStyle: { color, width: 1.7 },
    itemStyle: { color },
    emphasis: { focus: 'series' },
    animation: true,
  };
}

export default function SentimentCharts({ cutoff }: Props) {
  const [range, setRange] = useState<RangeKey>('1y');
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

  const filtered = useMemo(
    () => (rows ? filterRowsByRange(rows, range, cutoff) : []),
    [rows, range, cutoff],
  );

  const dates = filtered.map((r) => r.date);
  const rangeLabel = RANGE_OPTIONS.find((o) => o.key === range)?.label ?? '近 1 年';
  const windowHint = range === 'all' ? '全部数据' : `自 ${rangeStartDate(cutoff, range) ?? ''} 起`;

  const upDownOption = useMemo<EChartsCoreOption>(
    () => ({
      ...baseOption(dates, `涨跌家数历史曲线（${rangeLabel}）`, palette),
      series: [
        lineSeries('上涨家数', filtered.map((r) => r.up), palette.up),
        lineSeries('下跌家数', filtered.map((r) => r.down), palette.down),
      ],
    }),
    [dates, filtered, rangeLabel, palette],
  );

  const limitOption = useMemo<EChartsCoreOption>(
    () => ({
      ...baseOption(dates, `涨停跌停家数历史曲线（${rangeLabel}）`, palette),
      series: [
        lineSeries('涨停家数', filtered.map((r) => r.limitUp), palette.up),
        lineSeries('跌停家数', filtered.map((r) => r.limitDown), palette.down),
      ],
    }),
    [dates, filtered, rangeLabel, palette],
  );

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

  return (
    <div className="mt-6 flex flex-col gap-[0.8rem]">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.6rem] border border-line bg-surface px-4 py-3">
        <div>
          <p className="text-[0.84rem] font-semibold">时间范围 · 两张图共用</p>
          <p className="sentiment-range__hint text-[0.72rem] text-muted">截至 {cutoff} · {windowHint} · {filtered.length} 个交易日</p>
        </div>
        <div className="inline-flex flex-wrap border border-line bg-surface" role="group" aria-label="时间范围">
          {RANGE_OPTIONS.map((o) => (
            <button
              key={o.key}
              type="button"
              className={`min-h-9 cursor-pointer border border-transparent border-t-2 px-[0.85rem] py-[0.3rem] text-[0.8rem] ${
                range === o.key
                  ? 'border-ink border-t-ink bg-surface-accent font-semibold text-accent-strong'
                  : 'bg-transparent text-ink-soft hover:text-accent-strong'
              }`}
              aria-pressed={range === o.key}
              onClick={() => setRange(o.key)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-updown-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-updown-title" className="text-[1.05rem] font-semibold">涨跌家数 · 每日历史曲线</h3>
          <p className="text-[0.73rem] text-muted">上涨家数 / 下跌家数</p>
        </header>
        <EChart
          option={upDownOption}
          className="h-[315px] max-md:h-[250px]"
          ariaLabel={`涨跌家数历史曲线（${rangeLabel}），${dates[0] ?? ''} 至 ${dates[dates.length - 1] ?? ''}`}
        />
      </section>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-limit-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-limit-title" className="text-[1.05rem] font-semibold">涨跌停家数 · 每日历史曲线</h3>
          <p className="text-[0.73rem] text-muted">涨停家数 / 跌停家数</p>
        </header>
        <EChart
          option={limitOption}
          className="h-[315px] max-md:h-[250px]"
          ariaLabel={`涨停跌停家数历史曲线（${rangeLabel}），${dates[0] ?? ''} 至 ${dates[dates.length - 1] ?? ''}`}
        />
      </section>
    </div>
  );
}
