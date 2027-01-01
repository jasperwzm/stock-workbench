import { useEffect, useMemo, useRef, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import EChart from './EChart';
import { useTheme } from './useTheme';
import { useChartWindow } from './useChartWindow';
import panoramaUrl from '../../data/snapshots/panorama.json?url';
import { chartPalette, type ChartPalette } from '../lib/theme';
import { buildDataZoom, type ChartWindow } from '../lib/chart-zoom';
import { RANGE_OPTIONS } from '../lib/sentiment';
import {
  MA_SERIES,
  amountInYi,
  amountVsAverage,
  fmtAmountAuto,
  fmtPct,
  fmtSignedPct,
  parsePanoramaSnapshot,
  type PanoramaRow,
} from '../lib/panorama';

interface Props {
  cutoff: string;
}

const FONT =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const intFormatter = new Intl.NumberFormat('zh-CN');

function fmtInt(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return intFormatter.format(value);
}

type TooltipParams = { axisValue?: unknown; axisValueLabel?: unknown };

function makeRowTooltip(
  rowByDate: Map<string, PanoramaRow>,
  render: (row: PanoramaRow) => Array<[string, string]>,
): (params: unknown) => string {
  return (params: unknown) => {
    const list = (Array.isArray(params) ? params : [params]) as TooltipParams[];
    const rawDate = list[0]?.axisValue ?? list[0]?.axisValueLabel;
    const date = rawDate == null ? '' : String(rawDate);
    const row = rowByDate.get(date);
    if (!row) return '';
    const lines = render(row).map(([label, value]) => `<div>${label}：${value}</div>`);
    return [`<div style="font-weight:700;margin-bottom:4px">${date}</div>`, ...lines].join('');
  };
}

function tooltipBase(palette: ChartPalette) {
  return {
    trigger: 'axis',
    confine: true,
    backgroundColor: palette.tooltipBg,
    borderWidth: 0,
    textStyle: { color: palette.tooltipFg, fontSize: 12 },
    axisPointer: { type: 'line', lineStyle: { color: palette.axis, type: 'dashed' } },
  };
}

function baseOption(
  dates: string[],
  label: string,
  palette: ChartPalette,
  window: ChartWindow,
  options: { boundaryGap?: boolean; right?: number; legend?: boolean } = {},
): EChartsCoreOption {
  return {
    animationDuration: 240,
    animationDurationUpdate: 160,
    textStyle: { fontFamily: FONT, color: palette.text },
    grid: {
      left: 56,
      right: options.right ?? 16,
      top: options.legend === false ? 38 : 46,
      bottom: 74,
    },
    tooltip: tooltipBase(palette),
    legend:
      options.legend === false
        ? undefined
        : {
            top: 2,
            left: 0,
            itemWidth: 18,
            itemHeight: 4,
            itemGap: 16,
            icon: 'roundRect',
            textStyle: { color: palette.text, fontSize: 12 },
          },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: options.boundaryGap ?? false,
      axisLine: { lineStyle: { color: palette.axis } },
      axisTick: { show: false },
      axisLabel: { color: palette.text, fontSize: 11, hideOverlap: true, margin: 12 },
      splitLine: { show: false },
    },
    dataZoom: buildDataZoom(palette, window, dates.length),
    aria: { enabled: true, description: label },
  };
}

function lineSeries(
  name: string,
  data: Array<number | null>,
  color: string,
  dash?: string | null,
) {
  return {
    name,
    type: 'line',
    data,
    showSymbol: false,
    connectNulls: false,
    smooth: false,
    sampling: 'lttb',
    lineStyle: { color, width: 1.7, type: dash ?? 'solid' },
    itemStyle: { color },
    emphasis: { focus: 'series' },
  };
}

function yAxisBase(palette: ChartPalette) {
  return {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: palette.text, fontSize: 11 },
    nameTextStyle: { color: palette.text, fontSize: 11 },
    splitLine: { lineStyle: { color: palette.grid, type: 'dashed' } },
  };
}

export default function PanoramaCharts({ cutoff }: Props) {
  const [rows, setRows] = useState<PanoramaRow[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const theme = useTheme();
  const palette = chartPalette(theme);

  useEffect(() => {
    let cancelled = false;
    fetch(panoramaUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<unknown>;
      })
      .then((payload) => {
        if (cancelled) return;
        const snapshot = parsePanoramaSnapshot(payload);
        if (!snapshot) throw new Error('panorama snapshot invalid');
        setRows(snapshot.rows);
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
  const rowByDate = useMemo(
    () => new Map(chartRows.map((row) => [row.date, row])),
    [chartRows],
  );
  const windowRef = useRef<ChartWindow | null>(zoom.window);
  windowRef.current = zoom.window;

  const maOption = useMemo<EChartsCoreOption | null>(() => {
    const win = windowRef.current;
    if (!win || chartRows.length === 0) return null;
    const colors = [palette.seriesSh, palette.seriesSz, palette.seriesMixed, palette.text];
    return {
      ...baseOption(dates, '均线之上占比历史曲线', palette, win),
      tooltip: {
        ...tooltipBase(palette),
        formatter: makeRowTooltip(rowByDate, (row) => [
          ['MA20 之上', fmtPct(row.aboveMa20)],
          ['MA60 之上', fmtPct(row.aboveMa60)],
          ['MA120 之上', fmtPct(row.aboveMa120)],
          ['MA250 之上', fmtPct(row.aboveMa250)],
        ]),
      },
      yAxis: {
        ...yAxisBase(palette),
        type: 'value',
        min: 0,
        max: 100,
        interval: 20,
        name: '占比',
        axisLabel: { color: palette.text, fontSize: 11, formatter: '{value}%' },
      },
      series: MA_SERIES.map((item, index) =>
        lineSeries(
          item.label,
          chartRows.map((row) => row[item.key]),
          colors[index],
          index === MA_SERIES.length - 1 ? 'dashed' : null,
        ),
      ),
    };
  }, [chartRows, dates, palette, rowByDate]);

  const upDownOption = useMemo<EChartsCoreOption | null>(() => {
    const win = windowRef.current;
    if (!win || chartRows.length === 0) return null;
    const base = baseOption(dates, '每日涨跌历史曲线', palette, win, {
      boundaryGap: true,
      right: 58,
    });
    return {
      ...base,
      tooltip: {
        ...tooltipBase(palette),
        formatter: makeRowTooltip(rowByDate, (row) => [
          ['上涨家数占比', fmtPct(row.upRatio)],
          ['中位数涨幅', fmtSignedPct(row.medianReturn)],
        ]),
      },
      yAxis: [
        {
          ...yAxisBase(palette),
          type: 'value',
          min: 0,
          max: 100,
          interval: 20,
          name: '上涨占比',
          axisLabel: { color: palette.text, fontSize: 11, formatter: '{value}%' },
        },
        {
          ...yAxisBase(palette),
          type: 'value',
          name: '中位数涨幅',
          splitLine: { show: false },
          axisLabel: { color: palette.text, fontSize: 11, formatter: '{value}%' },
        },
      ],
      series: [
        {
          name: '上涨家数占比',
          type: 'line',
          yAxisIndex: 0,
          data: chartRows.map((row) => row.upRatio),
          showSymbol: false,
          connectNulls: false,
          smooth: false,
          sampling: 'lttb',
          lineStyle: { color: palette.seriesSh, width: 1.7 },
          itemStyle: { color: palette.seriesSh },
          z: 3,
        },
        {
          name: '中位数涨幅',
          type: 'bar',
          yAxisIndex: 1,
          barMaxWidth: 12,
          data: chartRows.map((row) =>
            row.medianReturn === null
              ? '-'
              : {
                  value: row.medianReturn,
                  itemStyle: { color: row.medianReturn >= 0 ? palette.up : palette.down },
                },
          ),
          itemStyle: { color: palette.seriesMixed },
          z: 2,
        },
      ],
    };
  }, [chartRows, dates, palette, rowByDate]);

  const highLowOption = useMemo<EChartsCoreOption | null>(() => {
    const win = windowRef.current;
    if (!win || chartRows.length === 0) return null;
    const base = baseOption(dates, '250 日新高新低历史曲线', palette, win);
    return {
      ...base,
      tooltip: {
        ...tooltipBase(palette),
        formatter: makeRowTooltip(rowByDate, (row) => [
          ['250 日新高', row.newHigh250 === null ? '—' : `${fmtInt(row.newHigh250)} 家`],
          ['250 日新低', row.newLow250 === null ? '—' : `${fmtInt(row.newLow250)} 家`],
        ]),
      },
      yAxis: {
        ...yAxisBase(palette),
        type: 'value',
        min: 0,
        name: '家',
      },
      series: [
        lineSeries('250 日新高', chartRows.map((row) => row.newHigh250), palette.up),
        lineSeries('250 日新低', chartRows.map((row) => row.newLow250), palette.down),
      ],
    };
  }, [chartRows, dates, palette, rowByDate]);

  const amountOption = useMemo<EChartsCoreOption | null>(() => {
    const win = windowRef.current;
    if (!win || chartRows.length === 0) return null;
    const base = baseOption(dates, '全市场成交额历史曲线', palette, win);
    return {
      ...base,
      tooltip: {
        ...tooltipBase(palette),
        formatter: makeRowTooltip(rowByDate, (row) => [
          ['全市场成交额', fmtAmountAuto(row.totalAmount)],
          ['250 日均值', fmtAmountAuto(row.amountMa250)],
          ['相当于均值', amountVsAverage(row.totalAmount, row.amountMa250)],
        ]),
      },
      yAxis: {
        ...yAxisBase(palette),
        type: 'value',
        min: 0,
        name: '亿元',
      },
      series: [
        lineSeries(
          '全市场成交额',
          chartRows.map((row) => amountInYi(row.totalAmount)),
          palette.seriesSh,
        ),
        lineSeries(
          '250 日均值',
          chartRows.map((row) => amountInYi(row.amountMa250)),
          palette.seriesSz,
          'dashed',
        ),
      ],
    };
  }, [chartRows, dates, palette, rowByDate]);

  const concentrationOption = useMemo<EChartsCoreOption | null>(() => {
    const win = windowRef.current;
    if (!win || chartRows.length === 0) return null;
    const base = baseOption(dates, '成交额集中度历史曲线', palette, win);
    return {
      ...base,
      tooltip: {
        ...tooltipBase(palette),
        formatter: makeRowTooltip(rowByDate, (row) => [
          ['前 1% 成交额占比', fmtPct(row.amountTop1Share)],
          ['前 10% 成交额占比', fmtPct(row.amountTop10Share)],
        ]),
      },
      yAxis: {
        ...yAxisBase(palette),
        type: 'value',
        min: 0,
        max: 100,
        interval: 20,
        name: '占比',
        axisLabel: { color: palette.text, fontSize: 11, formatter: '{value}%' },
      },
      series: [
        lineSeries(
          '前 1% 成交额占比',
          chartRows.map((row) => row.amountTop1Share),
          palette.seriesSh,
        ),
        lineSeries(
          '前 10% 成交额占比',
          chartRows.map((row) => row.amountTop10Share),
          palette.seriesMixed,
        ),
      ],
    };
  }, [chartRows, dates, palette, rowByDate]);

  if (!rows) {
    return (
      <div
        className="mt-6 rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted"
        role={loadError ? 'alert' : 'status'}
      >
        {loadError
          ? '市场全景历史数据加载失败，请检查网络后刷新重试。'
          : '正在加载市场全景历史数据…'}
      </div>
    );
  }

  if (
    chartRows.length === 0 ||
    !zoom.window ||
    !maOption ||
    !upDownOption ||
    !highLowOption ||
    !amountOption ||
    !concentrationOption
  ) {
    return (
      <div className="mt-6 rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted" role="status">
        暂无市场全景历史数据。
      </div>
    );
  }

  const chartHint = `（${zoom.rangeLabel}），${zoom.firstDate} 至 ${zoom.lastDate}，${zoom.visibleCount} 个交易日`;

  return (
    <div className="mt-6 flex flex-col gap-[0.8rem]">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.6rem] border border-line bg-surface px-4 py-3">
        <div>
          <p className="text-[0.84rem] font-semibold">时间范围 · 五张图共用</p>
          <p className="panorama-range__hint text-[0.72rem] text-muted">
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

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-ma-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-ma-title" className="text-[1.05rem] font-semibold">均线之上占比 · 每日历史曲线</h3>
          <p className="text-[0.73rem] text-muted">MA20 / MA60 / MA120 / MA250 · 有效样本内占比</p>
        </header>
        <EChart
          option={maOption}
          className="h-[370px] max-md:h-[310px]"
          ariaLabel={`均线之上占比历史曲线${chartHint}`}
          onReady={(chart) => zoom.bindChart('ma', chart)}
        />
      </section>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-updown-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-updown-title" className="text-[1.05rem] font-semibold">每日涨跌 · 上涨占比与中位数涨幅</h3>
          <p className="text-[0.73rem] text-muted">线：上涨家数占比（左轴） · 柱：中位数涨幅（右轴）</p>
        </header>
        <EChart
          option={upDownOption}
          className="h-[370px] max-md:h-[310px]"
          ariaLabel={`每日涨跌历史曲线${chartHint}`}
          onReady={(chart) => zoom.bindChart('updown', chart)}
        />
      </section>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-highlow-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-highlow-title" className="text-[1.05rem] font-semibold">250 日新高 / 新低 · 家数</h3>
          <p className="text-[0.73rem] text-muted">收盘价达到 / 跌破近 250 个自身交易日收盘最高 / 最低</p>
        </header>
        <EChart
          option={highLowOption}
          className="h-[370px] max-md:h-[310px]"
          ariaLabel={`250 日新高新低历史曲线${chartHint}`}
          onReady={(chart) => zoom.bindChart('highlow', chart)}
        />
      </section>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-amount-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-amount-title" className="text-[1.05rem] font-semibold">全市场成交额 · 亿元</h3>
          <p className="text-[0.73rem] text-muted">全市场成交额 / 250 日均值</p>
        </header>
        <EChart
          option={amountOption}
          className="h-[370px] max-md:h-[310px]"
          ariaLabel={`全市场成交额历史曲线${chartHint}`}
          onReady={(chart) => zoom.bindChart('amount', chart)}
        />
      </section>

      <section className="border border-line bg-surface px-4 pt-3 pb-2" aria-labelledby="chart-concentration-title">
        <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <h3 id="chart-concentration-title" className="text-[1.05rem] font-semibold">成交额集中度 · 占比</h3>
          <p className="text-[0.73rem] text-muted">成交额最高 1% / 10% 个股合计占全市场成交额</p>
        </header>
        <EChart
          option={concentrationOption}
          className="h-[370px] max-md:h-[310px]"
          ariaLabel={`成交额集中度历史曲线${chartHint}`}
          onReady={(chart) => zoom.bindChart('concentration', chart)}
        />
      </section>

      <p className="text-[0.72rem] leading-[1.7] text-muted">
        图表上滚轮缩放、按住左右拖动平移，底部滑轨可拖动或拉伸；手机双指捏合缩放、单指左右拖动。五张图共用同一可见区间，缩放与平移只调整可见窗口，不重新取数。
      </p>
    </div>
  );
}
