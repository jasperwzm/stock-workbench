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
  CROWDING_WINDOW,
  MA_SERIES,
  amountDeviationPct,
  amountInYi,
  amountRegimeLabel,
  amountVsAverage,
  crowdingStats,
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
  const crowding = useMemo(() => crowdingStats(chartRows), [chartRows]);
  const crowdingMedianByDate = useMemo(() => {
    const map = new Map<string, number | null>();
    chartRows.forEach((row, index) => {
      map.set(row.date, crowding.medianSeries[index] ?? null);
    });
    return map;
  }, [chartRows, crowding]);
  const latestPanorama = chartRows.length > 0 ? chartRows[chartRows.length - 1] : null;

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
        formatter: makeRowTooltip(rowByDate, (row) => {
          const deviation = amountDeviationPct(row.totalAmount, row.amountMa250);
          return [
            ['全市场成交额', fmtAmountAuto(row.totalAmount)],
            ['250 日均值', fmtAmountAuto(row.amountMa250)],
            ['相当于均值', amountVsAverage(row.totalAmount, row.amountMa250)],
            [
              '较 250 日均值',
              deviation === null
                ? '—'
                : `${fmtSignedPct(deviation, 1)}（${amountRegimeLabel(row.totalAmount, row.amountMa250)}）`,
            ],
          ];
        }),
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
    const base = baseOption(dates, '市场拥挤度历史曲线', palette, win);
    const markLineData: Array<Record<string, unknown>> = [];
    if (crowding.q98 !== null) {
      markLineData.push({
        yAxis: crowding.q98,
        name: '98% 分位',
        lineStyle: { color: palette.seriesSh, type: 'dashed', width: 1.2 },
        label: {
          position: 'insideEndTop',
          formatter: `98% 分位 ${fmtPct(crowding.q98)}`,
          color: palette.text,
          fontSize: 10,
          backgroundColor: palette.surface,
          padding: [2, 4],
        },
      });
    }
    if (crowding.q02 !== null) {
      markLineData.push({
        yAxis: crowding.q02,
        name: '2% 分位',
        lineStyle: { color: palette.seriesMixed, type: 'dotted', width: 1.2 },
        label: {
          position: 'insideEndBottom',
          formatter: `2% 分位 ${fmtPct(crowding.q02)}`,
          color: palette.text,
          fontSize: 10,
          backgroundColor: palette.surface,
          padding: [2, 4],
        },
      });
    }
    const top1Series = {
      ...lineSeries(
        '前 1% 成交额占比',
        chartRows.map((row) => row.amountTop1Share),
        palette.seriesSh,
      ),
      ...(markLineData.length > 0
        ? {
            markLine: {
              silent: true,
              symbol: 'none',
              animation: false,
              data: markLineData,
            },
          }
        : {}),
    };
    const medianSeries = {
      ...lineSeries('250 日滚动中位数', crowding.medianSeries, palette.text, 'dashed'),
      lineStyle: { color: palette.text, width: 1.3, type: 'dashed' },
      z: 1,
    };
    return {
      ...base,
      tooltip: {
        ...tooltipBase(palette),
        formatter: makeRowTooltip(rowByDate, (row) => [
          ['前 1% 成交额占比', fmtPct(row.amountTop1Share)],
          ['前 10% 成交额占比', fmtPct(row.amountTop10Share)],
          ['250 日滚动中位数', fmtPct(crowdingMedianByDate.get(row.date) ?? null)],
        ]),
      },
      yAxis: {
        ...yAxisBase(palette),
        type: 'value',
        min: 0,
        name: '占比',
        axisLabel: { color: palette.text, fontSize: 11, formatter: '{value}%' },
      },
      series: [top1Series, medianSeries],
    };
  }, [chartRows, crowding, crowdingMedianByDate, dates, palette, rowByDate]);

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
  const latestDeviation = latestPanorama
    ? amountDeviationPct(latestPanorama.totalAmount, latestPanorama.amountMa250)
    : null;
  const latestRegime = latestPanorama
    ? amountRegimeLabel(latestPanorama.totalAmount, latestPanorama.amountMa250)
    : '—';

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

      <section
        className="border border-line bg-surface px-4 pt-4 pb-3"
        aria-labelledby="panorama-crowding-title"
      >
        <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
          <div>
            <h3 id="panorama-crowding-title" className="text-[1.12rem] font-semibold">
              成交额与拥挤度
            </h3>
            <p className="mt-[0.2rem] text-[0.73rem] text-muted">
              成交额相对 250 日均值的放量 / 缩量，以及市场拥挤度所处的历史位置
            </p>
          </div>
          <p className="text-[0.72rem] text-muted">子面板 · 与上方图表共用时间窗口</p>
        </header>

        <dl className="panorama-crowding-summary m-0 mt-3 grid grid-cols-[repeat(3,minmax(0,1fr))] gap-px border border-line bg-line max-md:grid-cols-1">
          <div className="bg-surface px-4 py-[0.85rem]">
            <dt className="text-[0.74rem] text-muted">成交额偏离 250 日均值</dt>
            <dd className="mt-[0.2rem] font-mono text-[1.65rem] leading-[1.3] tabular-nums max-md:text-[1.45rem]">
              {latestDeviation === null ? '—' : fmtSignedPct(latestDeviation, 1)}
              <span className="ml-[0.6em] inline-block border border-line px-[0.35rem] py-[0.05rem] align-middle font-sans text-[0.72rem] font-normal text-muted">
                {latestRegime}
              </span>
            </dd>
            <p className="mt-[0.3rem] text-[0.72rem] leading-[1.7] text-muted">
              最新 {fmtAmountAuto(latestPanorama?.totalAmount)} / 250 日均值{' '}
              {fmtAmountAuto(latestPanorama?.amountMa250)} ·{' '}
              {amountVsAverage(latestPanorama?.totalAmount, latestPanorama?.amountMa250)}
            </p>
          </div>
          <div className="bg-surface px-4 py-[0.85rem]">
            <dt className="text-[0.74rem] text-muted">市场拥挤度 · 前 1% 成交额占比</dt>
            <dd className="mt-[0.2rem] font-mono text-[1.65rem] leading-[1.3] tabular-nums max-md:text-[1.45rem]">
              {fmtPct(crowding.current)}
            </dd>
            <p className="mt-[0.3rem] text-[0.72rem] leading-[1.7] text-muted">
              {CROWDING_WINDOW} 日滚动中位数 {fmtPct(crowding.median250)} · 全历史{' '}
              {fmtPct(crowding.historicalPercentile, 0)} 分位
            </p>
          </div>
          <div className="bg-surface px-4 py-[0.85rem]">
            <dt className="text-[0.74rem] text-muted">拥挤度全历史参考区间</dt>
            <dd className="mt-[0.2rem] font-mono text-[1.45rem] leading-[1.35] tabular-nums max-md:text-[1.35rem]">
              {fmtPct(crowding.q02)} — {fmtPct(crowding.q98)}
            </dd>
            <p className="mt-[0.3rem] text-[0.72rem] leading-[1.7] text-muted">
              2% / 98% 分位 · {fmtInt(crowding.sampleSize)} 个交易日样本 · 前 10% 占比{' '}
              {fmtPct(latestPanorama?.amountTop10Share)}
            </p>
          </div>
        </dl>

        <section className="mt-4 border-t border-line-soft pt-3" aria-labelledby="chart-amount-title">
          <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
            <h4 id="chart-amount-title" className="text-[1.05rem] font-semibold">全市场成交额 · 亿元</h4>
            <p className="text-[0.73rem] text-muted">全市场成交额 / 250 日均值 · 悬停看偏离幅度</p>
          </header>
          <EChart
            option={amountOption}
            className="h-[370px] max-md:h-[310px]"
            ariaLabel={`全市场成交额历史曲线${chartHint}`}
            onReady={(chart) => zoom.bindChart('amount', chart)}
          />
        </section>

        <section className="mt-4 border-t border-line-soft pt-3" aria-labelledby="chart-concentration-title">
          <header className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.25rem] border-b border-line-soft pb-2">
            <h4 id="chart-concentration-title" className="text-[1.05rem] font-semibold">
              市场拥挤度 · 前 1% 成交额占比
            </h4>
            <p className="text-[0.73rem] text-muted">
              前 1% 成交额占比 / 250 日滚动中位数 / 2% · 98% 全历史分位
            </p>
          </header>
          <EChart
            option={concentrationOption}
            className="h-[370px] max-md:h-[310px]"
            ariaLabel={`市场拥挤度历史曲线${chartHint}`}
            onReady={(chart) => zoom.bindChart('concentration', chart)}
          />
        </section>
      </section>

      <p className="text-[0.72rem] leading-[1.7] text-muted">
        图表上滚轮缩放、按住左右拖动平移，底部滑轨可拖动或拉伸；手机双指捏合缩放、单指左右拖动。五张图共用同一可见区间，缩放与平移只调整可见窗口，不重新取数。成交额偏离 = 全市场成交额 / 250 日均值 − 1；拥挤度为前 1% 成交额占比，参考线为 250 日滚动中位数与全历史 2% / 98% 分位。
      </p>
    </div>
  );
}
