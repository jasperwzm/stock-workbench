// 主题（白天 / 黑夜）与图表配色的共享常量。不依赖 DOM，可在浏览器 / SSR / 测试中通用。

export type Theme = 'light' | 'dark';

export const THEME_KEY = 'stock-workbench:theme';
export const THEME_LIGHT_COLOR = '#f3f4f6';
export const THEME_DARK_COLOR = '#0e1116';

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
  neutral: string;
  seriesSh: string;
  seriesSz: string;
  seriesMixed: string;
}

export const CHART_PALETTES: Record<Theme, ChartPalette> = {
  light: {
    text: '#5d6470',
    axis: '#9aa1ad',
    grid: '#e1e4e9',
    tooltipBg: 'rgba(12,15,20,.94)',
    tooltipFg: '#f6f7f9',
    surface: '#fbfcfd',
    up: '#ff0000',
    down: '#008000',
    neutral: '#d9dde4',
    seriesSh: '#101217',
    seriesSz: '#5d6470',
    seriesMixed: '#8a9099',
  },
  dark: {
    text: '#98a0ad',
    axis: '#67707e',
    grid: '#262d38',
    tooltipBg: 'rgba(237,239,243,.96)',
    tooltipFg: '#0e1116',
    surface: '#161a21',
    up: '#ff0000',
    down: '#008000',
    neutral: '#343c49',
    seriesSh: '#edeff3',
    seriesSz: '#aeb4be',
    seriesMixed: '#767d88',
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
