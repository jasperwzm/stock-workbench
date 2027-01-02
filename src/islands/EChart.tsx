import { useEffect, useRef } from 'react';
import type { EChartsCoreOption, EChartsType } from 'echarts/core';

type EChartsRuntime = typeof import('./echarts-runtime');
let runtimePromise: Promise<EChartsRuntime> | null = null;

function loadRuntime(): Promise<EChartsRuntime> {
  runtimePromise ??= import('./echarts-runtime');
  return runtimePromise;
}

export interface EChartProps {
  option: EChartsCoreOption;
  ariaLabel: string;
  className?: string;
  /** 不等待进入视口，立刻加载图表运行时（用于导出等按需触发场景）。 */
  eager?: boolean;
  onReady?: (chart: EChartsType | null) => void;
}

/**
 * ECharts 的薄封装：按需懒加载运行时、进入视口附近才初始化，
 * 随容器 resize、卸载时 dispose。
 */
export default function EChart({
  option,
  ariaLabel,
  className = '',
  eager = false,
  onReady,
}: EChartProps) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const optionRef = useRef(option);
  const onReadyRef = useRef(onReady);
  const startRef = useRef<() => void>(() => {});
  optionRef.current = option;
  onReadyRef.current = onReady;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    let started = false;
    let chart: EChartsType | null = null;
    let ro: ResizeObserver | null = null;
    let io: IntersectionObserver | null = null;

    const start = () => {
      if (started || cancelled) return;
      started = true;
      io?.disconnect();
      io = null;
      void loadRuntime()
        .then((runtime) => {
          if (cancelled || !el.isConnected) return;
          chart = runtime.initChart(el);
          chartRef.current = chart;
          chart.setOption(optionRef.current);
          onReadyRef.current?.(chart);
          ro = new ResizeObserver(() => {
            // 容器尺寸变化（如横竖屏切换）时先收起提示，避免旧坐标的浮层把页面撑出横向溢出。
            chart?.dispatchAction({ type: 'hideTip' });
            chart?.resize();
          });
          ro.observe(el);
        })
        .catch(() => {
          // 图表运行时分包加载失败时保持占位容器，不影响页面其余内容。
        });
    };
    startRef.current = start;

    if (typeof IntersectionObserver === 'undefined') {
      start();
    } else {
      io = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) start();
        },
        { rootMargin: '120px 0px' },
      );
      io.observe(el);
    }

    return () => {
      cancelled = true;
      io?.disconnect();
      ro?.disconnect();
      if (chart) {
        if (chartRef.current === chart) chartRef.current = null;
        onReadyRef.current?.(null);
        chart.dispose();
      }
      startRef.current = () => {};
    };
    // 只在挂载时初始化；后续选项 / eager 由下面的 effect 处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (eager) startRef.current();
  }, [eager]);

  useEffect(() => {
    chartRef.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div ref={ref} className={`echart w-full ${className}`.trim()} role="img" aria-label={ariaLabel} />;
}
