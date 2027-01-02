/** 市场全景图快照解析、时间范围与展示工具。 */
import { filterRowsByRange, type RangeKey } from './sentiment';

export const PANORAMA_COLUMNS = [
  'date',
  'aboveMa20',
  'aboveMa60',
  'aboveMa120',
  'aboveMa250',
  'upRatio',
  'medianReturn',
  'newHigh250',
  'newLow250',
  'totalAmount',
  'amountMa250',
  'amountTop1Share',
  'amountTop10Share',
] as const;

export const PANORAMA_METRIC_COLUMNS = PANORAMA_COLUMNS.slice(1) as readonly string[];

export interface PanoramaMetrics {
  aboveMa20: number | null;
  aboveMa60: number | null;
  aboveMa120: number | null;
  aboveMa250: number | null;
  upRatio: number | null;
  medianReturn: number | null;
  newHigh250: number | null;
  newLow250: number | null;
  totalAmount: number | null;
  amountMa250: number | null;
  amountTop1Share: number | null;
  amountTop10Share: number | null;
}

export interface PanoramaRow extends PanoramaMetrics {
  date: string;
}

export interface PanoramaSamples {
  active: number;
  upPairs: number;
  ma20: number;
  ma60: number;
  ma120: number;
  ma250: number;
  newHighLow: number;
  amount: number;
}

export interface PanoramaSnapshot {
  date: string;
  asOf: string;
  fetchedAt: string;
  source: string;
  scope: string;
  universeCount: number;
  activeCount: number;
  latest: PanoramaRow;
  samples: PanoramaSamples;
  rows: PanoramaRow[];
}

const SAMPLE_KEYS: Array<keyof PanoramaSamples> = [
  'active',
  'upPairs',
  'ma20',
  'ma60',
  'ma120',
  'ma250',
  'newHighLow',
  'amount',
];

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toIntOrNull(value: unknown): number | null {
  const number = toNumberOrNull(value);
  return number === null ? null : Math.trunc(number);
}

function parseMetrics(item: unknown[], indexOf: (name: string) => number): PanoramaMetrics {
  return {
    aboveMa20: toNumberOrNull(item[indexOf('aboveMa20')]),
    aboveMa60: toNumberOrNull(item[indexOf('aboveMa60')]),
    aboveMa120: toNumberOrNull(item[indexOf('aboveMa120')]),
    aboveMa250: toNumberOrNull(item[indexOf('aboveMa250')]),
    upRatio: toNumberOrNull(item[indexOf('upRatio')]),
    medianReturn: toNumberOrNull(item[indexOf('medianReturn')]),
    newHigh250: toIntOrNull(item[indexOf('newHigh250')]),
    newLow250: toIntOrNull(item[indexOf('newLow250')]),
    totalAmount: toNumberOrNull(item[indexOf('totalAmount')]),
    amountMa250: toNumberOrNull(item[indexOf('amountMa250')]),
    amountTop1Share: toNumberOrNull(item[indexOf('amountTop1Share')]),
    amountTop10Share: toNumberOrNull(item[indexOf('amountTop10Share')]),
  };
}

function parseSamples(value: unknown): PanoramaSamples | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const samples = {} as Record<keyof PanoramaSamples, number>;
  for (const key of SAMPLE_KEYS) {
    const parsed = toNumberOrNull(raw[key]);
    if (parsed === null || parsed < 0) return null;
    samples[key] = Math.trunc(parsed);
  }
  return samples;
}

/** 从 panorama.json（history.columns + rows）解析出前端行对象；结构不合法返回 null。 */
export function parsePanoramaSnapshot(payload: unknown): PanoramaSnapshot | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  const history = raw.history;
  if (!history || typeof history !== 'object') return null;
  const historyRaw = history as Record<string, unknown>;
  const columns = Array.isArray(historyRaw.columns)
    ? historyRaw.columns.map((item) => String(item))
    : [];
  if (columns.length === 0) return null;
  const indexOf = (name: string) => columns.indexOf(name);
  if (indexOf('date') < 0) return null;
  for (const name of PANORAMA_METRIC_COLUMNS) {
    if (indexOf(name) < 0) return null;
  }
  const rowsRaw = Array.isArray(historyRaw.rows) ? historyRaw.rows : [];
  const rows: PanoramaRow[] = [];
  for (const item of rowsRaw) {
    if (!Array.isArray(item)) continue;
    const date = String(item[indexOf('date')] ?? '').trim();
    if (!date) continue;
    rows.push({ date, ...parseMetrics(item, indexOf) });
  }
  if (rows.length === 0) return null;

  const rawLatest = raw.latest;
  const latestObj =
    rawLatest && typeof rawLatest === 'object' ? (rawLatest as Record<string, unknown>) : {};
  const samples = parseSamples(latestObj.samples);
  if (!samples) return null;

  const last = rows[rows.length - 1];
  const date = String(raw.date ?? last.date);
  return {
    date,
    asOf: String(raw.asOf ?? date),
    fetchedAt: String(raw.fetchedAt ?? ''),
    source: String(raw.source ?? ''),
    scope: String(raw.scope ?? ''),
    universeCount: toIntOrNull(raw.universeCount) ?? samples.active,
    activeCount: toIntOrNull(raw.activeCount) ?? samples.active,
    latest: { ...last },
    samples,
    rows,
  };
}

/** 截止日及范围过滤；锚点始终是数据截止日，不是浏览器今天。 */
export function filterPanoramaRows(
  rows: PanoramaRow[],
  range: RangeKey,
  cutoff: string,
): PanoramaRow[] {
  return filterRowsByRange(rows, range, cutoff);
}

function finite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function fmtPct(value: number | null | undefined, digits = 1): string {
  if (!finite(value)) return '—';
  return `${value.toFixed(digits)}%`;
}

export function fmtSignedPct(value: number | null | undefined, digits = 2): string {
  if (!finite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

export function fmtSignedNumber(value: number | null | undefined, digits = 1): string {
  if (!finite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}`;
}

/** 成交额（元）转亿元，保留 2 位小数；无值返回 null。 */
export function amountInYi(value: number | null | undefined): number | null {
  if (!finite(value)) return null;
  return Math.round((value / 1e8) * 100) / 100;
}

/** 概览卡用：自动用「万亿 / 亿」展示成交额。 */
export function fmtAmountAuto(value: number | null | undefined): string {
  if (!finite(value)) return '—';
  if (Math.abs(value) >= 1e12) {
    return `${(value / 1e12).toLocaleString('zh-CN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} 万亿`;
  }
  return `${(value / 1e8).toLocaleString('zh-CN', {
    maximumFractionDigits: value >= 1e10 ? 0 : 1,
  })} 亿`;
}

/** 成交额占 250 日均值的倍数，例如 0.57×。 */
export function amountVsAverage(
  totalAmount: number | null | undefined,
  amountMa250: number | null | undefined,
): string {
  if (!finite(totalAmount) || !finite(amountMa250) || amountMa250 <= 0) return '—';
  return `${(totalAmount / amountMa250).toFixed(2)}×`;
}

/** 成交额相对 250 日均值的偏离百分比：totalAmount / amountMa250 − 1。 */
export function amountDeviationPct(
  totalAmount: number | null | undefined,
  amountMa250: number | null | undefined,
): number | null {
  if (!finite(totalAmount) || !finite(amountMa250) || amountMa250 <= 0) return null;
  return (totalAmount / amountMa250 - 1) * 100;
}

/** 成交额相对 250 日均值是放量、缩量还是持平。 */
export function amountRegimeLabel(
  totalAmount: number | null | undefined,
  amountMa250: number | null | undefined,
): '放量' | '缩量' | '持平' | '—' {
  const deviation = amountDeviationPct(totalAmount, amountMa250);
  if (deviation === null) return '—';
  if (deviation > 0) return '放量';
  if (deviation < 0) return '缩量';
  return '持平';
}

/** 近 N 个数据点的滚动中位数；窗口内任一点缺失则不计算，返回 null。 */
export function rollingMedian(
  values: ReadonlyArray<number | null | undefined>,
  window: number,
): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  const size = Math.trunc(window);
  if (!Number.isFinite(size) || size <= 0 || values.length < size) return result;
  for (let i = size - 1; i < values.length; i += 1) {
    const slice: number[] = [];
    let valid = true;
    for (let j = i - size + 1; j <= i; j += 1) {
      const value = values[j];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        valid = false;
        break;
      }
      slice.push(value);
    }
    if (!valid) continue;
    slice.sort((a, b) => a - b);
    const mid = Math.floor(slice.length / 2);
    result[i] = slice.length % 2 === 1 ? slice[mid] : (slice[mid - 1] + slice[mid]) / 2;
  }
  return result;
}

function quantileSorted(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const clamped = Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0;
  const position = (sorted.length - 1) * clamped;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/** 线性插值分位数；忽略 null / 非有限值，空序列返回 null。 */
export function quantile(
  values: ReadonlyArray<number | null | undefined>,
  p: number,
): number | null {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  return quantileSorted(sorted, p);
}

export const CROWDING_WINDOW = 250;
export const CROWDING_QUANTILE_LOW = 0.02;
export const CROWDING_QUANTILE_HIGH = 0.98;

export interface CrowdingStats {
  current: number | null;
  median250: number | null;
  medianSeries: Array<number | null>;
  q02: number | null;
  q98: number | null;
  /** 最新值在截至 cutoff 的全部历史样本中的百分位（0–100）。 */
  historicalPercentile: number | null;
  sampleSize: number;
}

/**
 * 由快照派生的市场拥挤度：前 1% 成交额占比的 250 日滚动中位数、
 * 截至 cutoff 的全历史 2% / 98% 分位与当前位置。不新增快照字段。
 */
export function crowdingStats(
  rows: ReadonlyArray<Pick<PanoramaRow, 'amountTop1Share'>>,
  window: number = CROWDING_WINDOW,
): CrowdingStats {
  const values = rows.map((row) => row.amountTop1Share);
  const medianSeries = rollingMedian(values, window);
  const current = values.length > 0 ? (values[values.length - 1] ?? null) : null;
  const sorted = values.filter(finite).sort((a, b) => a - b);
  const q02 = quantileSorted(sorted, CROWDING_QUANTILE_LOW);
  const q98 = quantileSorted(sorted, CROWDING_QUANTILE_HIGH);
  const historicalPercentile =
    current !== null && sorted.length > 0
      ? (sorted.filter((value) => value <= current).length / sorted.length) * 100
      : null;
  return {
    current,
    median250: medianSeries.length > 0 ? medianSeries[medianSeries.length - 1] : null,
    medianSeries,
    q02,
    q98,
    historicalPercentile,
    sampleSize: sorted.length,
  };
}

export function signedTone(value: number | null | undefined): 'up' | 'down' | 'flat' {
  if (!finite(value) || value === 0) return 'flat';
  return value > 0 ? 'up' : 'down';
}

/** 给多序列均线占比图挑选的线型：前三条实线不同灰度，最后一条虚线，避免只靠颜色区分。 */
export const MA_SERIES = [
  { key: 'aboveMa20', label: 'MA20', dash: null as string | null },
  { key: 'aboveMa60', label: 'MA60', dash: null as string | null },
  { key: 'aboveMa120', label: 'MA120', dash: null as string | null },
  { key: 'aboveMa250', label: 'MA250', dash: 'dashed' as string | null },
] as const;
