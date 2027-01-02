import { describe, expect, it } from 'vitest';
import {
  PANORAMA_COLUMNS,
  amountDeviationPct,
  amountInYi,
  amountRegimeLabel,
  amountVsAverage,
  crowdingStats,
  filterPanoramaRows,
  fmtAmountAuto,
  fmtPct,
  fmtSignedNumber,
  fmtSignedPct,
  parsePanoramaSnapshot,
  quantile,
  rollingMedian,
  signedTone,
} from '../../src/lib/panorama';

const payload = {
  date: '2026-12-31',
  asOf: '2026-12-31',
  fetchedAt: '2027-01-01T09:00:00Z',
  source: '测试源',
  scope: '测试范围',
  universeCount: 10,
  activeCount: 8,
  latest: {
    date: '2026-12-31',
    aboveMa20: 28.6,
    aboveMa60: 23.3,
    aboveMa120: 18.4,
    aboveMa250: 12.0,
    upRatio: 85.3,
    medianReturn: 1.61,
    newHigh250: 42,
    newLow250: 134,
    totalAmount: 1318403801274,
    amountMa250: 2310926902111,
    amountTop1Share: 17.9,
    amountTop10Share: 59.0,
    samples: {
      active: 8,
      upPairs: 7,
      ma20: 7,
      ma60: 6,
      ma120: 5,
      ma250: 4,
      newHighLow: 4,
      amount: 8,
    },
  },
  history: {
    columns: [...PANORAMA_COLUMNS],
    rows: [
      ['2024-01-02', 1, 2, 3, 4, 5, -0.1, 1, 2, 100, null, 10, 20],
      ['2025-12-31', 40, 30, 20, 10, 55, 0.5, 10, 20, 1000, null, 20, 60],
      ['2026-12-31', 28.6, 23.3, 18.4, 12.0, 85.3, 1.61, 42, 134, 1318403801274, 2310926902111, 17.9, 59.0],
    ],
  },
};

describe('市场全景快照解析与时间范围', () => {
  it('解析 columns + rows，保留缺值并带 samples', () => {
    const parsed = parsePanoramaSnapshot(payload);
    expect(parsed).not.toBeNull();
    expect(parsed!.date).toBe('2026-12-31');
    expect(parsed!.rows).toHaveLength(3);
    expect(parsed!.rows[0].amountMa250).toBeNull();
    expect(parsed!.rows[2].aboveMa20).toBe(28.6);
    expect(parsed!.rows[2].medianReturn).toBe(1.61);
    expect(parsed!.latest.aboveMa20).toBe(28.6);
    expect(parsed!.latest.newLow250).toBe(134);
    expect(parsed!.samples.active).toBe(8);
    expect(parsed!.samples.ma250).toBe(4);
    expect(parsed!.universeCount).toBe(10);
    expect(parsed!.activeCount).toBe(8);
  });

  it('非法结构返回 null', () => {
    expect(parsePanoramaSnapshot(null)).toBeNull();
    expect(parsePanoramaSnapshot({})).toBeNull();
    expect(parsePanoramaSnapshot({ ...payload, history: { columns: ['date'], rows: [] } })).toBeNull();
    expect(
      parsePanoramaSnapshot({
        ...payload,
        history: { columns: payload.history.columns.filter((c) => c !== 'upRatio'), rows: payload.history.rows },
      }),
    ).toBeNull();
    expect(
      parsePanoramaSnapshot({
        ...payload,
        latest: { ...payload.latest, samples: { ...payload.latest.samples, active: -1 } },
      }),
    ).toBeNull();
    expect(parsePanoramaSnapshot({ ...payload, history: { ...payload.history, rows: [] } })).toBeNull();
  });

  it('以数据截止日为锚过滤时间范围，不按浏览器今天', () => {
    const parsed = parsePanoramaSnapshot(payload)!;
    expect(filterPanoramaRows(parsed.rows, '1y', '2026-12-31').map((r) => r.date)).toEqual([
      '2025-12-31',
      '2026-12-31',
    ]);
    expect(filterPanoramaRows(parsed.rows, '3y', '2026-12-31').map((r) => r.date)).toEqual([
      '2024-01-02',
      '2025-12-31',
      '2026-12-31',
    ]);
    expect(filterPanoramaRows(parsed.rows, 'all', '2026-12-31')).toHaveLength(3);
    expect(filterPanoramaRows(parsed.rows, '1y', '2026-12-30').map((r) => r.date)).toEqual([
      '2025-12-31',
    ]);
  });
});

describe('市场全景展示工具', () => {
  it('百分比、涨跌与缺值格式化', () => {
    expect(fmtPct(28.64)).toBe('28.6%');
    expect(fmtPct(12, 0)).toBe('12%');
    expect(fmtPct(null)).toBe('—');
    expect(fmtSignedPct(1.61)).toBe('+1.61%');
    expect(fmtSignedPct(-0.5)).toBe('-0.50%');
    expect(fmtSignedPct(0)).toBe('0.00%');
    expect(fmtSignedPct(null)).toBe('—');
    expect(fmtSignedNumber(2.34, 1)).toBe('+2.3');
    expect(fmtSignedNumber(-2.34, 1)).toBe('-2.3');
    expect(fmtSignedNumber(null)).toBe('—');
    expect(signedTone(1)).toBe('up');
    expect(signedTone(-1)).toBe('down');
    expect(signedTone(0)).toBe('flat');
    expect(signedTone(null)).toBe('flat');
  });

  it('成交额换算、均额倍数与自动单位', () => {
    expect(amountInYi(1318403801274)).toBe(13184.04);
    expect(amountInYi(null)).toBeNull();
    expect(fmtAmountAuto(1318403801274)).toBe('1.32 万亿');
    expect(fmtAmountAuto(5e10)).toBe('500 亿');
    expect(fmtAmountAuto(1234567890)).toBe('12.3 亿');
    expect(fmtAmountAuto(null)).toBe('—');
    expect(amountVsAverage(2e12, 1e12)).toBe('2.00×');
    expect(amountVsAverage(1e12, 0)).toBe('—');
    expect(amountVsAverage(null, 1e12)).toBe('—');
  });

  it('成交额偏离与放量 / 缩量判断', () => {
    expect(amountDeviationPct(2e12, 1e12)).toBeCloseTo(100, 6);
    expect(amountDeviationPct(5e11, 1e12)).toBeCloseTo(-50, 6);
    expect(amountDeviationPct(1e12, 1e12)).toBe(0);
    expect(amountDeviationPct(1e12, 0)).toBeNull();
    expect(amountDeviationPct(null, 1e12)).toBeNull();
    expect(amountRegimeLabel(2e12, 1e12)).toBe('放量');
    expect(amountRegimeLabel(5e11, 1e12)).toBe('缩量');
    expect(amountRegimeLabel(1e12, 1e12)).toBe('持平');
    expect(amountRegimeLabel(1e12, 0)).toBe('—');
  });

  it('滚动中位数与线性插值分位数', () => {
    expect(rollingMedian([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
    expect(rollingMedian([1, 2, 3, 4, 5], 4)).toEqual([null, null, null, 2.5, 3.5]);
    expect(rollingMedian([1, null, 3, 4, 5], 2)).toEqual([null, null, null, 3.5, 4.5]);
    expect(rollingMedian([1, 2], 3)).toEqual([null, null]);
    expect(rollingMedian([1, 2, 3], 0)).toEqual([null, null, null]);
    expect(quantile([10, 20, 30, 40], 0.25)).toBeCloseTo(17.5, 6);
    expect(quantile([1, null, 3], 0.5)).toBe(2);
    expect(quantile([5], 0.98)).toBe(5);
    expect(quantile([], 0.5)).toBeNull();
  });

  it('市场拥挤度派生统计', () => {
    const rows = [10, 12, 20, 14, 16].map((value) => ({ amountTop1Share: value }));
    const stats = crowdingStats(rows, 3);
    expect(stats.current).toBe(16);
    expect(stats.medianSeries).toEqual([null, null, 12, 14, 16]);
    expect(stats.median250).toBe(16);
    expect(stats.q02).toBeCloseTo(10.16, 6);
    expect(stats.q98).toBeCloseTo(19.68, 6);
    expect(stats.historicalPercentile).toBeCloseTo(80, 6);
    expect(stats.sampleSize).toBe(5);

    const empty = crowdingStats([{ amountTop1Share: null }]);
    expect(empty.current).toBeNull();
    expect(empty.median250).toBeNull();
    expect(empty.q02).toBeNull();
    expect(empty.q98).toBeNull();
    expect(empty.historicalPercentile).toBeNull();
    expect(empty.sampleSize).toBe(0);
  });
});
