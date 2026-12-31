import { beforeAll, describe, expect, it } from 'vitest';
import shRaw from '../../data/snapshots/screener/sh000001.json';
import szRaw from '../../data/snapshots/screener/sz399006.json';
import { buildDatasets } from '../../src/lib/screener/indicators';
import { evaluateView } from '../../src/lib/screener/annual';
import { createDefaultState } from '../../src/lib/screener/config';
import { buildYearlyCsv, describeResultForAria, safeFilename } from '../../src/lib/screener/export';
import type { IndexDataset, IndexId, RawIndexSnapshot } from '../../src/lib/screener/types';

// 与 2026-12-25 的 golden 年份数对齐；自动更新继续追加历史行后这些断言仍保持稳定。
function sliceTo(raw: RawIndexSnapshot, end: string): RawIndexSnapshot {
  const rows = raw.rows.filter(([date]) => date <= end);
  return { ...raw, rows, rowCount: rows.length, end: rows[rows.length - 1][0] };
}

let datasets: Record<IndexId, IndexDataset>;
beforeAll(() => {
  datasets = buildDatasets({
    sh: sliceTo(shRaw as unknown as RawIndexSnapshot, '2026-12-25'),
    sz: sliceTo(szRaw as unknown as RawIndexSnapshot, '2026-12-25'),
  });
});

describe('导出 CSV', () => {
  it('带 BOM、元信息、年份明细、合计与峰值', () => {
    const view = createDefaultState().views[0];
    const res = evaluateView(view, datasets);
    const csv = buildYearlyCsv(view, res, '2026-12-25');
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines[0]).toBe('视图,上证 · EMA5 多头');
    expect(lines[1]).toBe('数据截至,2026-12-25');
    expect(lines[2]).toBe('统计方式,分别统计');
    expect(lines).toContain('年份,上证指数（天）');
    expect(lines).toContain('2026*,60');
    expect(lines.some((l) => l.startsWith('合计,3051'))).toBe(true);
    expect(lines.some((l) => l.startsWith('峰值,178'))).toBe(true);
    expect(lines.some((l) => l.startsWith('峰值年份,2006'))).toBe(true);
  });

  it('混合视图包含条件说明与混合列', () => {
    const view = createDefaultState().views[2];
    const res = evaluateView(view, datasets);
    const csv = buildYearlyCsv(view, res, '2026-12-25');
    expect(csv).toContain('统计方式,混合筛选');
    expect(csv).toContain('年份,混合条件（天）');
    expect(csv).toContain(
      '混合条件,全部满足：上证收盘价 > 上证EMA20；创业板收盘价 > 创业板EMA5；创业板EMA5 > 创业板EMA20',
    );
    expect(csv).toContain('合计,1202');
  });

  it('文件名清理与读屏摘要', () => {
    expect(safeFilename('a/b:c?d')).toBe('a_b_c_d');
    expect(safeFilename('')).toBe('index-ema-screener');
    const res = evaluateView(createDefaultState().views[0], datasets);
    expect(describeResultForAria(res)).toContain('上证指数：累计 3051 天');
    expect(describeResultForAria({ requestedIds: [], years: [], series: [] })).toContain('没有');
  });
});
