import { beforeAll, describe, expect, it } from 'vitest';
import shRaw from '../../data/snapshots/screener/sh000001.json';
import szRaw from '../../data/snapshots/screener/sz399006.json';
import { buildDatasets } from '../../src/lib/screener/indicators';
import { evaluateMixed, evaluateSeparate, evaluateView } from '../../src/lib/screener/annual';
import { createDefaultState } from '../../src/lib/screener/config';
import type {
  IndexDataset,
  IndexId,
  IndexViewConfig,
  RawIndexSnapshot,
  View,
} from '../../src/lib/screener/types';

// 与 2026-12-25 的 golden 合计 / 年份数对齐；自动更新继续追加历史行后这些断言仍保持稳定。
function sliceTo(raw: RawIndexSnapshot, end: string): RawIndexSnapshot {
  const rows = raw.rows.filter(([date]) => date <= end);
  return { ...raw, rows, rowCount: rows.length, end: rows[rows.length - 1][0] };
}

const snapshots = {
  sh: sliceTo(shRaw as unknown as RawIndexSnapshot, '2026-12-25'),
  sz: sliceTo(szRaw as unknown as RawIndexSnapshot, '2026-12-25'),
};

let datasets: Record<IndexId, IndexDataset>;
beforeAll(() => {
  datasets = buildDatasets(snapshots);
});

function makeData(
  id: IndexId,
  dates: string[],
  close: number[],
  values: Record<string, number[]> = {},
): IndexDataset {
  const dateIndex = new Map(dates.map((d, i) => [d, i]));
  return {
    id,
    name: id,
    shortName: id,
    dates,
    values: { close, ...values },
    dateIndex,
    years: dates.map((d) => Number(d.slice(0, 4))),
    startYear: Number(dates[0].slice(0, 4)),
    endYear: Number(dates[dates.length - 1].slice(0, 4)),
    rowCount: dates.length,
    startDate: dates[0],
    endDate: dates[dates.length - 1],
  };
}

const cfg = (overrides: Partial<IndexViewConfig> = {}): IndexViewConfig => ({
  enabled: true,
  selection: { ema: [], ma: [] },
  logic: 'and',
  conditions: [],
  ...overrides,
});

function makeView(overrides: Partial<View> = {}): View {
  return {
    id: 'test',
    title: '测试',
    indices: { sh: cfg({ enabled: false }), sz: cfg({ enabled: false }) },
    mode: 'separate',
    mixed: { logic: 'and', conditions: [] },
    ...overrides,
  };
}

describe('预置视图 golden 数值', () => {
  it('三个预置视图的合计 / 峰值 / 2026 年数与独立计算一致', () => {
    const state = createDefaultState();
    expect(state.views).toHaveLength(3);

    const a = evaluateView(state.views[0], datasets);
    expect(a.requestedIds).toEqual(['sh']);
    expect(a.series[0].id).toBe('sh');
    expect(a.series[0].total).toBe(3051);
    expect(a.series[0].peakYear).toBe(2006);
    expect(a.series[0].peakCount).toBe(178);
    expect(a.series[0].data[a.years.indexOf(2026)]).toBe(60);
    expect(a.series[0].data[a.years.indexOf(2024)]).toBe(81);
    expect(a.years[0]).toBe(1990);
    expect(a.years.at(-1)).toBe(2026);

    const b = evaluateView(state.views[1], datasets);
    expect(b.requestedIds).toEqual(['sz']);
    expect(b.series[0].total).toBe(1332);
    expect(b.series[0].peakYear).toBe(2013);
    expect(b.series[0].peakCount).toBe(145);
    expect(b.series[0].data[b.years.indexOf(2026)]).toBe(68);
    expect(b.years[0]).toBe(2010);

    const c = evaluateView(state.views[2], datasets);
    expect(c.requestedIds).toEqual(['sh', 'sz']);
    expect(c.series).toHaveLength(1);
    expect(c.series[0].id).toBe('mixed');
    expect(c.series[0].total).toBe(1202);
    expect(c.series[0].peakYear).toBe(2015);
    expect(c.series[0].peakCount).toBe(114);
    expect(c.series[0].data[c.years.indexOf(2026)]).toBe(55);
  });

  it('预置视图的年份数组连续，数据与年份一一对齐', () => {
    const a = evaluateView(createDefaultState().views[0], datasets);
    expect(a.years.length).toBe(a.years.at(-1)! - a.years[0] + 1);
    expect(a.series[0].data).toHaveLength(a.years.length);
    expect(a.series[0].counts.reduce((x, y) => x + y, 0)).toBe(a.series[0].total);
  });
});

describe('条件判断与空值', () => {
  it('条件遇空值不成立', () => {
    const sh = makeData('sh', ['2020-01-01', '2020-01-02', '2020-01-03'], [5, 6, 7], {
      ema5: [Number.NaN, 1, 10],
    });
    const sz = makeData('sz', ['2020-01-01'], [1]);
    const view = makeView({
      indices: {
        sh: cfg({
          selection: { ema: [5], ma: [] },
          conditions: [{ id: 'c', left: 'close', op: 'gt', right: 'ema5' }],
        }),
        sz: cfg({ enabled: false }),
      },
    });
    const res = evaluateSeparate(view, { sh, sz });
    expect(res.series[0].total).toBe(1);
    expect(res.series[0].counts).toEqual([1]);
  });

  it('全部满足 vs 任一满足', () => {
    const sh = makeData('sh', ['2020-01-01', '2020-01-02', '2020-01-03'], [3, 3, 3], {
      ema5: [1, 2, 4],
      ema10: [1, 3, 1],
    });
    const sz = makeData('sz', ['2020-01-01'], [1]);
    const conditions = [
      { id: 'c1', left: 'close', op: 'gt' as const, right: 'ema5' },
      { id: 'c2', left: 'close', op: 'gt' as const, right: 'ema10' },
    ];
    const andView = makeView({
      indices: {
        sh: cfg({ selection: { ema: [5, 10], ma: [] }, conditions, logic: 'and' }),
        sz: cfg({ enabled: false }),
      },
    });
    const orView = makeView({
      indices: {
        sh: cfg({ selection: { ema: [5, 10], ma: [] }, conditions, logic: 'or' }),
        sz: cfg({ enabled: false }),
      },
    });
    expect(evaluateView(andView, { sh, sz }).series[0].counts).toEqual([1]);
    expect(evaluateView(orView, { sh, sz }).series[0].counts).toEqual([3]);
  });

  it('四个比较符都可用；未启用 / 无条件的指数不出系列', () => {
    const dates = ['2020-01-01', '2020-01-02'];
    const sh = makeData('sh', dates, [1, 2], { ema5: [1, 1] });
    const sz = makeData('sz', dates, [1, 1], { ema5: [1, 1] });
    const ops = ['gt', 'gte', 'lt', 'lte'] as const;
    const counts = ops.map((op) => {
      const view = makeView({
        indices: {
          sh: cfg({
            selection: { ema: [5], ma: [] },
            conditions: [{ id: 'c', left: 'close', op, right: 'ema5' }],
          }),
          sz: cfg({ enabled: false }),
        },
      });
      return evaluateView(view, { sh, sz }).series[0]?.total ?? 0;
    });
    // [1,2] vs [1,1]: > = [false,true]; >= [true,true]; < [false,false]; <= [true,false]
    expect(counts).toEqual([1, 2, 0, 1]);

    const noConds = makeView({
      indices: { sh: cfg({ enabled: true }), sz: cfg({ enabled: true }) },
    });
    expect(evaluateView(noConds, { sh, sz }).series).toEqual([]);
  });
});

describe('混合筛选与共同交易日', () => {
  it('可跨指数比较，只统计引用到的指数共同有行情的日期', () => {
    const sh = makeData('sh', ['2020-01-01', '2020-01-02'], [10, 20]);
    const sz = makeData('sz', ['2020-01-01', '2020-01-03'], [5, 5]);
    const view = makeView({
      indices: { sh: cfg({ enabled: true }), sz: cfg({ enabled: true }) },
      mode: 'mixed',
      mixed: {
        logic: 'and',
        conditions: [{ id: 'c', left: 'sh.close', op: 'gt', right: 'sz.close' }],
      },
    });
    const res = evaluateMixed(view, { sh, sz });
    expect(res.requestedIds).toEqual(['sh', 'sz']);
    expect(res.years).toEqual([2020]);
    expect(res.series[0].counts).toEqual([1]);
  });

  it('没被条件引用的指数不参与共同交易日的要求', () => {
    const sh = makeData('sh', ['2020-01-01', '2020-01-02'], [10, 20]);
    const sz = makeData('sz', ['2020-01-01'], [5]);
    const view = makeView({
      indices: { sh: cfg({ enabled: true }), sz: cfg({ enabled: true }) },
      mode: 'mixed',
      mixed: {
        logic: 'and',
        conditions: [{ id: 'c', left: 'sh.close', op: 'gte', right: 'sh.close' }],
      },
    });
    const res = evaluateMixed(view, { sh, sz });
    expect(res.requestedIds).toEqual(['sh']);
    expect(res.series[0].counts).toEqual([2]);
  });

  it('混合筛选支持视图级「任一满足」', () => {
    const sh = makeData('sh', ['2020-01-01', '2020-01-02'], [1, 10]);
    const sz = makeData('sz', ['2020-01-01', '2020-01-02'], [1, 1]);
    const view = makeView({
      indices: { sh: cfg({ enabled: true }), sz: cfg({ enabled: true }) },
      mode: 'mixed',
      mixed: {
        logic: 'or',
        conditions: [
          { id: 'c1', left: 'sh.close', op: 'gt', right: 'sh.ema5' },
          { id: 'c2', left: 'sz.close', op: 'gt', right: 'sz.ema5' },
        ],
      },
    });
    // sh 需有 ema5 才合法
    view.indices.sh.selection.ema = [5];
    view.indices.sz.selection.ema = [5];
    sh.values.ema5 = [1, 1];
    sz.values.ema5 = [1, 1];
    const res = evaluateMixed(view, { sh, sz });
    expect(res.series[0].counts).toEqual([1]);
  });

  it('分别统计：不同起始年份用 null 对齐，不画 0', () => {
    const sh = makeData('sh', ['1999-12-31', '2020-01-01'], [1, 2]);
    const sz = makeData('sz', ['2020-01-01'], [1]);
    const always = [{ id: 'c', left: 'close', op: 'gte' as const, right: 'close' }];
    const view = makeView({
      indices: { sh: cfg({ conditions: always }), sz: cfg({ conditions: always }) },
    });
    const res = evaluateSeparate(view, { sh, sz });
    expect(res.years[0]).toBe(1999);
    expect(res.years.at(-1)).toBe(2020);
    expect(res.years).toHaveLength(22);
    const shData = res.series.find((s) => s.id === 'sh')!.data;
    const szData = res.series.find((s) => s.id === 'sz')!.data;
    expect(shData[0]).toBe(1);
    expect(shData.at(-1)).toBe(1);
    expect(szData.at(-1)).toBe(1);
    expect(szData.slice(0, -1).every((v) => v === null)).toBe(true);
  });
});
