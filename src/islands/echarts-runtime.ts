import * as echarts from 'echarts/core';
import { BarChart, LineChart, TreemapChart } from 'echarts/charts';
import {
  AriaComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsType } from 'echarts/core';

echarts.use([
  LineChart,
  BarChart,
  TreemapChart,
  DataZoomComponent,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  AriaComponent,
  CanvasRenderer,
]);

/** 初始化一个 canvas 渲染的 ECharts 实例；由 EChart 懒加载后调用。 */
export function initChart(el: HTMLElement): EChartsType {
  return echarts.init(el, undefined, { renderer: 'canvas' });
}
