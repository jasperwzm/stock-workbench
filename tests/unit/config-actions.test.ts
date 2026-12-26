import { describe, expect, it } from 'vitest';
import {
  createDefaultState,
  exportConfig,
  normalizeState,
  parseImportedConfig,
  parseStoredConfig,
} from '../../src/lib/screener/config';
import {
  addIndexCondition,
  addMixedCondition,
  addView,
  applyBullishToIndex,
  applyBullishToMixed,
  duplicateAt,
  moveView,
  removeView,
  renameView,
  setActiveView,
  setIndexEnabled,
  setMode,
  togglePeriod,
} from '../../src/lib/screener/actions';
import type { ScreenerState } from '../../src/lib/screener/types';

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const pairs = (conds: Array<{ left: string; op: string; right: string }>) =>
  conds.map((c) => [c.left, c.op, c.right]);

describe('默认预置与配置校验', () => {
  it('默认 3 个预置视图的顺序、启用状态与条件', () => {
    const s = createDefaultState();
    expect(s.views.map((v) => v.title)).toEqual([
      '上证 · EMA5 多头',
      '创业板 · EMA5 多头',
      '混合 · 上证EMA20 + 创业板5/20',
    ]);
    expect(s.activeViewId).toBe(s.views[0].id);
    expect(s.views.map((v) => v.mode)).toEqual(['separate', 'separate', 'mixed']);
    expect([s.views[0].indices.sh.enabled, s.views[0].indices.sz.enabled]).toEqual([true, false]);
    expect([s.views[1].indices.sh.enabled, s.views[1].indices.sz.enabled]).toEqual([false, true]);
    expect(pairs(s.views[0].indices.sh.conditions)).toEqual([
      ['close', 'gt', 'ema5'],
      ['ema5', 'gt', 'ema50'],
    ]);
    expect(pairs(s.views[2].mixed.conditions)).toEqual([
      ['sh.close', 'gt', 'sh.ema20'],
      ['sz.close', 'gt', 'sz.ema5'],
      ['sz.ema5', 'gt', 'sz.ema20'],
    ]);
  });

  it('导出 → 导入往返一致', () => {
    const s = createDefaultState();
    const res = parseImportedConfig(exportConfig(s));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.state).toEqual(s);
  });

  it('坏 JSON / 错版本 / 缺 views 都返回错误，不抛异常', () => {
    expect(parseImportedConfig('{oops').ok).toBe(false);
    expect(normalizeState(null).ok).toBe(false);
    expect(normalizeState({ schemaVersion: 2, views: [] }).ok).toBe(false);
    expect(normalizeState({ schemaVersion: 1, views: [] }).ok).toBe(false);
    expect(parseStoredConfig(null)).toBeNull();
    expect(parseStoredConfig('{"schemaVersion":1}')).toBeNull();
    expect(parseStoredConfig('not json')).toBeNull();
  });

  it('规范化时丢掉引用未勾选周期的条件，其他视图保留', () => {
    const s = createDefaultState();
    const raw = clone(s) as unknown as Record<string, unknown>;
    (raw.views as Array<{ indices: { sh: { conditions: Array<Record<string, unknown>> } } }>)[0].indices.sh.conditions.push({
      id: 'bad',
      left: 'close',
      op: 'gt',
      right: 'ema999',
    });
    const res = normalizeState(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.state.views[0].indices.sh.conditions).toHaveLength(2);
      expect(res.state.views[0].indices.sh.conditions.some((c) => c.id === 'bad')).toBe(false);
      expect(res.state.views).toHaveLength(3);
    }
  });

  it('normalize 接受缺省 activeViewId、非法的 active 回退第一视图', () => {
    const raw = clone(createDefaultState()) as unknown as Record<string, unknown>;
    raw.activeViewId = 'not-there';
    const res = normalizeState(raw);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.state.activeViewId).toBe(res.state.views[0].id);
  });
});

describe('视图操作', () => {
  it('新增 / 复制 / 改名 / 上移 / 下移 / 删除', () => {
    let s: ScreenerState = createDefaultState();
    s = addView(s);
    expect(s.views).toHaveLength(4);
    expect(s.activeViewId).toBe(s.views[3].id);
    expect(s.views[3].title).toBe('新视图 4');

    s = duplicateAt(s, s.views[0].id);
    const copyId = s.activeViewId;
    expect(s.views).toHaveLength(5);
    expect(s.views[1].title).toBe('上证 · EMA5 多头（副本）');
    expect(s.views[1].id).toBe(copyId);
    expect(s.activeViewId).toBe(copyId);

    s = renameView(s, copyId, '  我的视图  ');
    expect(s.views.find((v) => v.id === copyId)!.title).toBe('我的视图');
    s = renameView(s, copyId, '   ');
    expect(s.views.find((v) => v.id === copyId)!.title).toBe('未命名视图');

    const before = s.views.map((v) => v.id);
    s = moveView(s, copyId, -1);
    expect(s.views.map((v) => v.id)).not.toEqual(before);
    expect(s.views.findIndex((v) => v.id === copyId)).toBe(0);

    s = removeView(s, copyId);
    expect(s.views).toHaveLength(4);
    expect(s.views.some((v) => v.id === copyId)).toBe(false);

    const one = { ...createDefaultState(), views: [createDefaultState().views[0]], activeViewId: 'preset-sh-ema5' };
    const stayed = removeView(one, one.activeViewId);
    expect(stayed.views).toHaveLength(1);
  });

  it('切换统计方式不丢条件；取消勾选会清掉引用该周期的条件', () => {
    let s = createDefaultState();
    const id = s.views[0].id;
    const before = clone(s.views[0].indices.sh.conditions);
    s = setMode(s, id, 'mixed');
    s = setMode(s, id, 'separate');
    expect(s.views[0].indices.sh.conditions).toEqual(before);

    s = togglePeriod(s, id, 'sh', 'ema', 50);
    expect(s.views[0].indices.sh.selection.ema).toEqual([5]);
    expect(pairs(s.views[0].indices.sh.conditions)).toEqual([['close', 'gt', 'ema5']]);
    expect(s.views[0].mode).toBe('separate');
  });

  it('停用指数会清掉引用它的混合条件，但保留指数自己的条件', () => {
    let s = createDefaultState();
    const id = s.views[2].id;
    s = setIndexEnabled(s, id, 'sh', false);
    expect(s.views[2].indices.sh.enabled).toBe(false);
    expect(s.views[2].mixed.conditions).toHaveLength(2);
    expect(s.views[2].mixed.conditions.every((c) => c.left.startsWith('sz.'))).toBe(true);
    expect(s.views[2].indices.sh.conditions).toHaveLength(1);
  });

  it('切换当前视图', () => {
    const s = createDefaultState();
    const next = setActiveView(s, s.views[1].id);
    expect(next.activeViewId).toBe(s.views[1].id);
    expect(setActiveView(s, 'missing')).toBe(s);
  });
});

describe('条件编辑与一键多头排列', () => {
  it('没有勾选均线时不能添加条件；有均线时可以添加', () => {
    let s = createDefaultState();
    const id = s.views[0].id;
    s = togglePeriod(s, id, 'sh', 'ema', 5);
    s = togglePeriod(s, id, 'sh', 'ema', 50);
    // 两条条件都引用被取消的周期 → 被清空；selection 现在为空
    expect(s.views[0].indices.sh.selection.ema).toEqual([]);
    expect(s.views[0].indices.sh.conditions).toEqual([]);
    const unchanged = addIndexCondition(s, id, 'sh');
    expect(unchanged).toBe(s);

    s = togglePeriod(s, id, 'sh', 'ema', 20);
    s = addIndexCondition(s, id, 'sh');
    expect(s.views[0].indices.sh.conditions).toHaveLength(1);
    const c = s.views[0].indices.sh.conditions[0];
    expect(c.left).toBe('close');
    expect(c.op).toBe('gt');
    expect(c.right).toBe('ema20');
  });

  it('一键多头排列：分别对每个家族生成 close > 短 > 长，并替换旧条件', () => {
    let s = createDefaultState();
    const id = s.views[0].id;
    s = clone(s);
    s.views[0].indices.sh.selection = { ema: [10, 20, 50], ma: [5] };
    s = applyBullishToIndex(s, id, 'sh');
    expect(pairs(s.views[0].indices.sh.conditions)).toEqual([
      ['close', 'gt', 'ema10'],
      ['ema10', 'gt', 'ema20'],
      ['ema20', 'gt', 'ema50'],
      ['close', 'gt', 'ma5'],
    ]);
    expect(new Set(s.views[0].indices.sh.conditions.map((c) => c.id)).size).toBe(4);
  });

  it('混合筛选的一键多头排列：对启用指数加前缀分别生成', () => {
    let s = createDefaultState();
    const id = s.views[2].id;
    s = applyBullishToMixed(s, id);
    expect(pairs(s.views[2].mixed.conditions)).toEqual([
      ['sh.close', 'gt', 'sh.ema20'],
      ['sz.close', 'gt', 'sz.ema5'],
      ['sz.ema5', 'gt', 'sz.ema20'],
    ]);
  });

  it('混合条件添加默认用启用指数的 close 与均线；全停用时无法添加', () => {
    let s = createDefaultState();
    const id = s.views[2].id;
    s = addMixedCondition(s, id);
    expect(s.views[2].mixed.conditions).toHaveLength(4);
    const c = s.views[2].mixed.conditions[3];
    expect(c.left).toBe('sh.close');
    expect(c.right).toBe('sh.ema20');

    s = setIndexEnabled(s, id, 'sh', false);
    s = setIndexEnabled(s, id, 'sz', false);
    const before = s;
    expect(addMixedCondition(s, id)).toBe(before);
  });
});
