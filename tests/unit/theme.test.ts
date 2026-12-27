import { describe, expect, it } from 'vitest';
import {
  CHART_PALETTES,
  chartPalette,
  normalizeTheme,
  resolveTheme,
  seriesColor,
  type ChartPalette,
} from '../../src/lib/theme';

describe('主题偏好解析', () => {
  it('只接受 light / dark 的已保存值', () => {
    expect(normalizeTheme('light')).toBe('light');
    expect(normalizeTheme('dark')).toBe('dark');
    expect(normalizeTheme('system')).toBeNull();
    expect(normalizeTheme(null)).toBeNull();
    expect(normalizeTheme('')).toBeNull();
  });

  it('显式保存优先；没有保存时跟随系统偏好', () => {
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme(null, true)).toBe('dark');
    expect(resolveTheme(null, false)).toBe('light');
    expect(resolveTheme('bogus', true)).toBe('dark');
  });
});

describe('图表主题配色', () => {
  it('白天 / 黑夜各有一套完整配色，且非涨跌系列不使用绿色语义', () => {
    for (const theme of ['light', 'dark'] as const) {
      const palette: ChartPalette = chartPalette(theme);
      expect(palette).toBe(CHART_PALETTES[theme]);
      for (const value of Object.values(palette)) expect(value).toMatch(/^#|^rgba?\(/);
      // 上涨用红、下跌用绿（A 股约定），指数系列用金 / 蓝 / 紫。
      expect(palette.up).not.toBe(palette.down);
      expect(palette.seriesSh).toBe(theme === 'light' ? '#8a6a2f' : '#d6b06a');
      expect(palette.seriesSz).not.toBe(palette.down);
      expect(palette.seriesMixed).not.toBe(palette.down);
    }
  });

  it('按系列 id 取主题色，未知系列回退到原始颜色', () => {
    const palette = chartPalette('dark');
    expect(seriesColor(palette, { id: 'sh', color: '#8a6a2f' })).toBe(palette.seriesSh);
    expect(seriesColor(palette, { id: 'sz', color: '#4f6180' })).toBe(palette.seriesSz);
    expect(seriesColor(palette, { id: 'mixed', color: '#6e5a78' })).toBe(palette.seriesMixed);
    expect(seriesColor(palette, { id: 'other', color: '#123456' })).toBe('#123456');
  });
});
