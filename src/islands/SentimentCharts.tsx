import { useMemo, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import EChart from './EChart';
import {
  RANGE_OPTIONS,
  filterRowsByRange,
  rangeStartDate,
  type RangeKey,
  type SentimentRow,
} from '../lib/sentiment';

interface Props {
  rows: SentimentRow[];
  cutoff: string;
}

const COLORS = {
  up: '#b23a2b',
  down: '#23774f',
  text: '#6f6554',
  axis: '#b7ab97',
  split: '#ece4d4',
};

function baseOption(dates: string[], label: string): EChartsCoreOption {
  return {
    animationDuration: 280,
    animationDurationUpdate: 180,
    textStyle: {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      color: COLORS.text,
    },
    grid: { left: 54, right: 14, top: 44, bottom: 34 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(29,27,23,.94)',
      borderWidth: 0,
      textStyle: { color: '#f8f2e4', fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: COLORS.axis, type: 'dashed' } },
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
      textStyle: { color: COLORS.text, fontSize: 12 },
    },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      axisLine: { lineStyle: { color: COLORS.axis } },
      axisTick: { show: false },
      axisLabel: { color: COLORS.text, fontSize: 11, hideOverlap: true, margin: 12 },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      splitLine: { lineStyle: { color: COLORS.split, type: 'dashed' } },
      axisLabel: { color: COLORS.text, fontSize: 11 },
      name: '家',
      nameTextStyle: { color: COLORS.text, fontSize: 11 },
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

export default function SentimentCharts({ rows, cutoff }: Props) {
  const [range, setRange] = useState<RangeKey>('1y');
  const filtered = useMemo(() => filterRowsByRange(rows, range, cutoff), [rows, range, cutoff]);

  const dates = filtered.map((r) => r.date);
  const rangeLabel = RANGE_OPTIONS.find((o) => o.key === range)?.label ?? '近 1 年';
  const windowHint = range === 'all' ? '全部数据' : `自 ${rangeStartDate(cutoff, range) ?? ''} 起`;

  const upDownOption = useMemo<EChartsCoreOption>(
    () => ({
      ...baseOption(dates, `涨跌家数历史曲线（${rangeLabel}）`),
      series: [
        lineSeries('上涨家数', filtered.map((r) => r.up), COLORS.up),
        lineSeries('下跌家数', filtered.map((r) => r.down), COLORS.down),
      ],
    }),
    [dates, filtered, rangeLabel],
  );

  const limitOption = useMemo<EChartsCoreOption>(
    () => ({
      ...baseOption(dates, `涨停跌停家数历史曲线（${rangeLabel}）`),
      series: [
        lineSeries('涨停家数', filtered.map((r) => r.limitUp), COLORS.up),
        lineSeries('跌停家数', filtered.map((r) => r.limitDown), COLORS.down),
      ],
    }),
    [dates, filtered, rangeLabel],
  );

  return (
    <div className="sentiment-charts">
      <div className="sentiment-range">
        <div>
          <p className="sentiment-range__label">时间范围 · 两张图共用</p>
          <p className="sentiment-range__hint">截至 {cutoff} · {windowHint} · {filtered.length} 个交易日</p>
        </div>
        <div className="segmented" role="group" aria-label="时间范围">
          {RANGE_OPTIONS.map((o) => (
            <button
              key={o.key}
              type="button"
              className={`segmented__btn${range === o.key ? ' is-active' : ''}`}
              aria-pressed={range === o.key}
              onClick={() => setRange(o.key)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      <section className="chart-card" aria-labelledby="chart-updown-title">
        <header className="chart-card__head">
          <h3 id="chart-updown-title">涨跌家数 · 每日历史曲线</h3>
          <p>上涨家数 vs 下跌家数</p>
        </header>
        <EChart
          option={upDownOption}
          className="echart--sentiment"
          ariaLabel={`涨跌家数历史曲线（${rangeLabel}），${dates[0] ?? ''} 至 ${dates[dates.length - 1] ?? ''}`}
        />
      </section>

      <section className="chart-card" aria-labelledby="chart-limit-title">
        <header className="chart-card__head">
          <h3 id="chart-limit-title">涨跌停家数 · 每日历史曲线</h3>
          <p>涨停家数 vs 跌停家数</p>
        </header>
        <EChart
          option={limitOption}
          className="echart--sentiment"
          ariaLabel={`涨停跌停家数历史曲线（${rangeLabel}），${dates[0] ?? ''} 至 ${dates[dates.length - 1] ?? ''}`}
        />
      </section>
    </div>
  );
}
