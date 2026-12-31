import { useEffect, useMemo, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import EChart from './EChart';
import { useTheme } from './useTheme';
import fearGreedUrl from '../../data/snapshots/fear-greed.json?url';
import { chartPalette, type ChartPalette } from '../lib/theme';
import {
  RANGE_OPTIONS,
  filterRowsByRange,
  rangeStartDate,
  type RangeKey,
} from '../lib/sentiment';
import {
  fearGreedStatus,
  formatFearGreedChange,
  parseFearGreedHistory,
  type FearGreedPoint,
} from '../lib/fear-greed';

interface Props {
  cutoff: string;
}

function buildOption(
  rows: FearGreedPoint[],
  previousByDate: Map<string, number>,
  rangeLabel: string,
  palette: ChartPalette,
): EChartsCoreOption {
  const dates = rows.map((row) => row.date);
  return {
    animationDuration: 280,
    animationDurationUpdate: 180,
    textStyle: {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      color: palette.text,
    },
    grid: { left: 54, right: 16, top: 34, bottom: 36 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: palette.tooltipBg,
      borderWidth: 0,
      textStyle: { color: palette.tooltipFg, fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: palette.axis, type: 'dashed' } },
      formatter: (params: unknown) => {
        const list = (Array.isArray(params) ? params : [params]) as Array<{ dataIndex?: number }>;
        const index = typeof list[0]?.dataIndex === 'number' ? list[0].dataIndex : -1;
        const point = index >= 0 ? rows[index] : undefined;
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
      description: `每日恐贪指数历史曲线（${rangeLabel}），${dates[0] ?? ''} 至 ${dates[dates.length - 1] ?? ''}`,
    },
  };
}

export default function FearGreedChart({ cutoff }: Props) {
  const [range, setRange] = useState<RangeKey>('1y');
  const [rows, setRows] = useState<FearGreedPoint[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const theme = useTheme();
  const palette = chartPalette(theme);

  useEffect(() => {
    let cancelled = false;
    fetch(fearGreedUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ history?: unknown[][] }>;
      })
      .then((payload) => {
        if (cancelled) return;
        setRows(parseFearGreedHistory(payload));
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

  const previousByDate = useMemo(() => {
    const map = new Map<string, number>();
    if (!rows) return map;
    for (let i = 1; i < rows.length; i += 1) {
      map.set(rows[i].date, rows[i - 1].value);
    }
    return map;
  }, [rows]);

  const rangeLabel = RANGE_OPTIONS.find((o) => o.key === range)?.label ?? '近 1 年';
  const windowHint = range === 'all' ? '全部数据' : `自 ${rangeStartDate(cutoff, range) ?? ''} 起`;
  const option = useMemo(
    () => buildOption(filtered, previousByDate, rangeLabel, palette),
    [filtered, previousByDate, rangeLabel, palette],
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

  return (
    <div className="flex flex-col gap-[0.8rem]">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.6rem] border border-line bg-surface px-4 py-3">
        <div>
          <p className="text-[0.84rem] font-semibold">时间范围</p>
          <p className="sentiment-range__hint text-[0.72rem] text-muted">
            截至 {cutoff} · {windowHint} · {filtered.length} 个交易日
          </p>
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

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="fear-history-chart-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="fear-history-chart-title" className="text-[1.05rem] font-semibold">
            每日恐贪指数 · 历史曲线
          </h3>
          <p className="text-[0.73rem] text-muted">盘后日频 · 每日一个读数</p>
        </header>
        <EChart
          option={option}
          className="h-[335px] max-md:h-[260px]"
          ariaLabel={`每日恐贪指数历史曲线（${rangeLabel}），${filtered[0]?.date ?? ''} 至 ${filtered[filtered.length - 1]?.date ?? ''}`}
        />
        <p className="mt-1 border-t border-line-soft pt-2 text-[0.72rem] leading-[1.7] text-muted">
          分档：&lt;20 极度恐惧 · 20–40 恐惧 · 40–60 中性 · 60–80 贪婪 · ≥80 极度贪婪。每个交易日只有一个盘后读数，用折线展示。
        </p>
      </section>
    </div>
  );
}
