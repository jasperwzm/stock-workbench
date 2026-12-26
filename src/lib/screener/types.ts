// 筛选台的类型与常量。纯数据，不依赖 DOM，可在 Node / 浏览器 / 测试中通用。

export const SCHEMA_VERSION = 1 as const;

export const PERIODS = [5, 10, 20, 30, 50, 60, 120, 200, 250] as const;
export type Period = (typeof PERIODS)[number];

export const FAMILIES = ['ema', 'ma'] as const;
export type Family = (typeof FAMILIES)[number];

export const INDEX_IDS = ['sh', 'sz'] as const;
export type IndexId = (typeof INDEX_IDS)[number];

export const INDEX_META: Record<
  IndexId,
  { name: string; shortName: string; color: string }
> = {
  sh: { name: '上证指数', shortName: '上证', color: '#8a6a2f' },
  sz: { name: '创业板指', shortName: '创业板', color: '#4f6180' },
};

export const MIXED_META = { name: '混合条件', shortName: '混合', color: '#6e5a78' };

export const INDEX_ORDER: IndexId[] = ['sh', 'sz'];

export const OP_KEYS = ['gt', 'gte', 'lt', 'lte'] as const;
export type Op = (typeof OP_KEYS)[number];

export const OP_LABELS: Record<Op, string> = {
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
};

export const OP_FUNCTIONS: Record<Op, (a: number, b: number) => boolean> = {
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
};

export interface Condition {
  id: string;
  left: string;
  op: Op;
  right: string;
}

export interface IndexViewConfig {
  enabled: boolean;
  selection: { ema: Period[]; ma: Period[] };
  logic: 'and' | 'or';
  conditions: Condition[];
}

export interface MixedConfig {
  logic: 'and' | 'or';
  conditions: Condition[];
}

export interface View {
  id: string;
  title: string;
  indices: Record<IndexId, IndexViewConfig>;
  mode: 'separate' | 'mixed';
  mixed: MixedConfig;
}

export interface ScreenerState {
  schemaVersion: typeof SCHEMA_VERSION;
  activeViewId: string;
  views: View[];
}

export interface RawIndexSnapshot {
  schemaVersion: number;
  code: string;
  name: string;
  short: string;
  start: string;
  end: string;
  rowCount: number;
  rows: Array<[string, number]>;
}

export interface IndexDataset {
  id: IndexId;
  name: string;
  shortName: string;
  dates: string[];
  /** 每个字段一条按日期升序的数组；无效值为 NaN。字段：close、maN、emaN */
  values: Record<string, number[]>;
  dateIndex: Map<string, number>;
  years: number[];
  startYear: number;
  endYear: number;
  rowCount: number;
  startDate: string;
  endDate: string;
}

export interface SeriesResult {
  id: string;
  kind: 'index' | 'mixed';
  name: string;
  shortName: string;
  color: string;
  startYear: number;
  endYear: number;
  total: number;
  peakYear: number | null;
  peakCount: number;
  counts: number[];
  data: Array<number | null>;
}

export interface YearlyResult {
  requestedIds: IndexId[];
  years: number[];
  series: SeriesResult[];
}

export function isOp(value: unknown): value is Op {
  return typeof value === 'string' && (OP_KEYS as readonly string[]).includes(value);
}

export function isPeriod(value: unknown): value is Period {
  return typeof value === 'number' && (PERIODS as readonly number[]).includes(value);
}
