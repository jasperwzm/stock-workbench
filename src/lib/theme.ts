// 主题（白天 / 黑夜）与图表配色的共享常量。不依赖 DOM，可在浏览器 / SSR / 测试中通用。

export type Theme = 'light' | 'dark';

export const THEME_KEY = 'stock-workbench:theme';
export const THEME_LIGHT_COLOR = '#f2f1eb';
export const THEME_DARK_COLOR = '#12100c';

export function normalizeTheme(value: unknown): Theme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

/** 已保存的显式选择优先；没有选择时跟随系统偏好。 */
export function resolveTheme(stored: unknown, prefersDark: boolean): Theme {
  return normalizeTheme(stored) ?? (prefersDark ? 'dark' : 'light');
}

export interface ChartPalette {
  text: string;
  axis: string;
  grid: string;
  tooltipBg: string;
  tooltipFg: string;
  surface: string;
  up: string;
  down: string;
  seriesSh: string;
  seriesSz: string;
  seriesMixed: string;
}

export const CHART_PALETTES: Record<Theme, ChartPalette> = {
  light: {
    text: '#6f6554',
    axis: '#b7ab97',
    grid: '#ece4d4',
    tooltipBg: 'rgba(29,27,23,.94)',
    tooltipFg: '#f8f2e4',
    surface: '#fffdf8',
    up: '#b23a2b',
    down: '#23774f',
    seriesSh: '#8a6a2f',
    seriesSz: '#4f6180',
    seriesMixed: '#6e5a78',
  },
  dark: {
    text: '#b8ad9a',
    axis: '#6d6252',
    grid: '#322c23',
    tooltipBg: 'rgba(244,236,223,.96)',
    tooltipFg: '#1c1811',
    surface: '#1d1a14',
    up: '#e1695a',
    down: '#5fae87',
    seriesSh: '#d6b06a',
    seriesSz: '#8aa4cc',
    seriesMixed: '#b99bd0',
  },
};

export function chartPalette(theme: Theme): ChartPalette {
  return CHART_PALETTES[theme];
}

export function seriesColor(palette: ChartPalette, series: { id: string; color: string }): string {
  if (series.id === 'sh') return palette.seriesSh;
  if (series.id === 'sz') return palette.seriesSz;
  if (series.id === 'mixed') return palette.seriesMixed;
  return series.color;
}
