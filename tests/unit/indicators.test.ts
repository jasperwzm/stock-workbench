import { describe, expect, it } from 'vitest';
import golden from '../fixtures/indicator-golden.json';
import shRaw from '../../data/snapshots/screener/sh000001.json';
import szRaw from '../../data/snapshots/screener/sz399006.json';
import {
  buildDataset,
  buildDatasets,
  computeEMA,
  computeMA,
  validateSnapshot,
} from '../../src/lib/screener/indicators';
import type { RawIndexSnapshot } from '../../src/lib/screener/types';

const sh = shRaw as unknown as RawIndexSnapshot;
const sz = szRaw as unknown as RawIndexSnapshot;

describe('均线口径', () => {
  it('MA：窗口不足为空，窗口够时为算术平均', () => {
    expect(computeMA([1, 2, 3], 2)).toEqual([Number.NaN, 1.5, 2.5]);
    const ma = computeMA([1, 2, 3, 4, 5], 3);
    expect(ma[0]).toBeNaN();
    expect(ma[1]).toBeNaN();
    expect(ma[2]).toBe(2);
    expect(ma[3]).toBe(3);
    expect(ma[4]).toBe(4);
  });

  it('EMA：以最早收盘价为初值，按 2/(N+1) 递推', () => {
    const ema = computeEMA([1, 2, 3], 3);
    expect(ema[0]).toBe(1);
    expect(ema[1]).toBeCloseTo(1.5, 12);
    expect(ema[2]).toBeCloseTo(2.25, 12);
  });

  it('前端从 close 算出的 MA / EMA 与数据字典口径的 CSV 列对拍', () => {
    const datasets = buildDatasets({ sh, sz });
    for (const sample of golden.samples) {
      const ds = datasets[sample.id as 'sh' | 'sz'];
      const i = ds.dateIndex.get(sample.date);
      expect(i, `${sample.id} ${sample.date} 应存在`).toBeDefined();
      expect(ds.values.close[i!]).toBeCloseTo(sample.close, 8);
      for (const [field, expected] of Object.entries(sample.values)) {
        const actual = ds.values[field][i!];
        if (expected === null) {
          expect(Number.isNaN(actual), `${sample.id} ${sample.date} ${field} 应为空`).toBe(true);
        } else {
          expect(actual, `${sample.id} ${sample.date} ${field}`).toBeCloseTo(expected as number, 6);
        }
      }
    }
  });

  it('buildDataset 生成连续年份与 dateIndex；快照校验通过', () => {
    const ds = buildDataset(sh, 'sh');
    expect(ds.rowCount).toBe(sh.rows.length);
    expect(ds.rowCount).toBeGreaterThanOrEqual(8793);
    expect(ds.startDate).toBe('1990-12-19');
    expect(ds.endDate).toBe(sh.rows[sh.rows.length - 1][0]);
    expect(ds.startYear).toBe(1990);
    expect(ds.endYear).toBe(Number(ds.endDate.slice(0, 4)));
    expect(ds.dateIndex.get(ds.endDate)).toBe(ds.rowCount - 1);
    expect(validateSnapshot(sh)).toEqual([]);
    expect(validateSnapshot(sz)).toEqual([]);
  });

  it('validateSnapshot 能发现错误', () => {
    const broken = { ...sh, rowCount: 1 };
    expect(validateSnapshot(broken).length).toBeGreaterThan(0);
    const dup = { ...sh, rows: [sh.rows[0], sh.rows[0]], start: sh.rows[0][0], end: sh.rows[0][0], rowCount: 2 };
    expect(validateSnapshot(dup).length).toBeGreaterThan(0);
  });
});
