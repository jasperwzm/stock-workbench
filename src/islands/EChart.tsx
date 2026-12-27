import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import {
  AriaComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption, EChartsType } from 'echarts/core';

echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, AriaComponent, CanvasRenderer]);

export interface EChartProps {
  option: EChartsCoreOption;
  ariaLabel: string;
  className?: string;
  onReady?: (chart: EChartsType) => void;
}

/** ECharts 的薄封装：按需引入、随容器 resize、卸载时 dispose，并导出 PNG。 */
export default function EChart({ option, ariaLabel, className = '', onReady }: EChartProps) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<EChartsType | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    chart.setOption(option);
    onReady?.(chart);
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
      if (chartRef.current === chart) chartRef.current = null;
    };
    // 只在挂载时初始化；后续选项由下面的 effect 更新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    chartRef.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div ref={ref} className={`echart w-full ${className}`.trim()} role="img" aria-label={ariaLabel} />;
}

/** 从已经挂载的 EChart 容器中取 PNG data URL（用于「导出 PNG」）。 */
export function chartToPngDataUrl(el: HTMLElement | null): string | null {
  if (!el) return null;
  const chart = echarts.getInstanceByDom(el);
  if (!chart) return null;
  const surface =
    typeof document !== 'undefined'
      ? getComputedStyle(document.documentElement).getPropertyValue('--surface').trim() || '#fbfcfd'
      : '#fbfcfd';
  return chart.getDataURL({
    type: 'png',
    pixelRatio: 2,
    backgroundColor: surface,
  });
}
