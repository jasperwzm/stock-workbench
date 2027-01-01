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
