import { describe, expect, it } from 'vitest';
import {
  RPS_FILTERS,
  clampPage,
  filterRpsRows,
  formatRetPct,
  formatRps,
  pageCount,
  parseRpsSnapshot,
  retTone,
  rpsTone,
  sortRpsRows,
  type RpsRow,
} from '../../src/lib/rps';

const rows: RpsRow[] = [
  {
    code: 'sh600519',
    name: '贵州茅台',
    rps: { 250: 96, 120: 88, 50: 40, 20: 5, 5: 98 },
    ret: { 250: 32.5, 120: 12.1, 50: -2.3, 20: -8.8, 5: 6.4 },
  },
  {
    code: 'sz000001',
    name: '平安银行',
    rps: { 250: 10, 120: 92, 50: 91, 20: 20, 5: 10 },
    ret: { 250: -12.4, 120: 9.8, 50: 5.1, 20: 0, 5: -1.2 },
  },
  {
    code: 'bj920982',
    name: '新上市公司',
    rps: { 250: null, 120: null, 50: null, 20: 55, 5: null },
    ret: { 250: null, 120: null, 50: null, 20: 1.2, 5: null },
  },
];

describe('RPS 快照解析与表格工具', () => {
  it('解析 columns + rows，并保留缺值', () => {
    const snapshot = parseRpsSnapshot({
      date: '2026-12-31',
      asOf: '2026-12-31',
      fetchedAt: '2026-12-31T08:00:00Z',
      source: '测试源',
      scope: '测试范围',
      universeCount: 3,
      rankedCount: 3,
      validCounts: { 250: 2, 120: 2, 50: 2, 20: 3, 5: 2 },
      strongCounts: { 250: 1, 120: 1, 50: 1, 20: 0, 5: 1 },
      columns: [
        'code',
        'name',
        'rps250',
        'rps120',
        'rps50',
        'rps20',
        'rps5',
        'ret250',
        'ret120',
        'ret50',
        'ret20',
        'ret5',
      ],
      rows: [
        [
          'sh600519',
          '贵州茅台',
          96,
          88,
          40,
          5,
          98,
          32.5,
          12.1,
          -2.3,
          -8.8,
          6.4,
        ],
        ['bj920982', '新上市公司', null, null, null, 55, null, null, null, null, 1.2, null],
      ],
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot!.rows).toHaveLength(2);
    expect(snapshot!.rows[0].rps[250]).toBe(96);
    expect(snapshot!.rows[0].ret[20]).toBe(-8.8);
    expect(snapshot!.rows[1].rps[250]).toBeNull();
    expect(snapshot!.strongCounts['250']).toBe(1);
    expect(parseRpsSnapshot({})).toBeNull();
  });

  it('筛选：全部 / RPS 分档 ≥90 / 搜索代码或名称', () => {
    expect(RPS_FILTERS.map((item) => item.key)).toEqual(['all', 250, 120, 50, 20, 5]);
    expect(filterRpsRows(rows, { filter: 'all', query: '' })).toHaveLength(3);
    expect(filterRpsRows(rows, { filter: 250, query: '' }).map((row) => row.code)).toEqual([
      'sh600519',
    ]);
    expect(filterRpsRows(rows, { filter: 120, query: '' }).map((row) => row.code)).toEqual([
      'sz000001',
    ]);
    expect(filterRpsRows(rows, { filter: 'all', query: '茅台' }).map((row) => row.code)).toEqual([
      'sh600519',
    ]);
    expect(filterRpsRows(rows, { filter: 'all', query: '920982' }).map((row) => row.code)).toEqual([
      'bj920982',
    ]);
    expect(filterRpsRows(rows, { filter: 'all', query: 'SH6005' }).map((row) => row.code)).toEqual([
      'sh600519',
    ]);
  });

  it('排序：数值降序 / 升序，缺值永远排最后', () => {
    expect(sortRpsRows(rows, 'rps250', 'desc').map((row) => row.code)).toEqual([
      'sh600519',
      'sz000001',
      'bj920982',
    ]);
    expect(sortRpsRows(rows, 'rps250', 'asc').map((row) => row.code)).toEqual([
      'sz000001',
      'sh600519',
      'bj920982',
    ]);
    expect(sortRpsRows(rows, 'ret20', 'asc').map((row) => row.code)).toEqual([
      'sh600519',
      'sz000001',
      'bj920982',
    ]);
    expect(sortRpsRows(rows, 'code', 'asc').map((row) => row.code)).toEqual([
      'bj920982',
      'sh600519',
      'sz000001',
    ]);
  });

  it('分页边界与格式化 / 颜色档位', () => {
    expect(pageCount(0, 50)).toBe(1);
    expect(pageCount(101, 50)).toBe(3);
    expect(clampPage(99, 101, 50)).toBe(3);
    expect(clampPage(0, 101, 50)).toBe(1);
    expect(formatRps(96)).toBe('96.0');
    expect(formatRps(null)).toBe('—');
    expect(formatRetPct(12.345)).toBe('+12.35%');
    expect(formatRetPct(-0.001)).toBe('0.00%');
    expect(formatRetPct(null)).toBe('—');
    expect(rpsTone(90)).toBe('strong');
    expect(rpsTone(10)).toBe('weak');
    expect(rpsTone(50)).toBe('neutral');
    expect(rpsTone(null)).toBe('neutral');
    expect(retTone(0.01)).toBe('up');
    expect(retTone(-0.01)).toBe('down');
    expect(retTone(0)).toBe('neutral');
  });
});
