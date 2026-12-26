export type RangeKey = '1y' | '3y' | 'all';

export const RANGE_OPTIONS: Array<{ key: RangeKey; label: string; years: number | null }> = [
  { key: '1y', label: '近 1 年', years: 1 },
  { key: '3y', label: '近 3 年', years: 3 },
  { key: 'all', label: '全部', years: null },
];

export interface SentimentRow {
  date: string;
  tradingCount: number;
  up: number;
  flat: number;
  down: number;
  limitUp: number;
  limitDown: number;
}

/** 从随站快照（列顺序：date, trading_count, up, flat, down, limit_up, limit_down）构造行对象。 */
export function parseSentimentRows(payload: { rows: unknown[][] }): SentimentRow[] {
  return payload.rows.map((r) => ({
    date: String(r[0]),
    tradingCount: Number(r[1]),
    up: Number(r[2]),
    flat: Number(r[3]),
    down: Number(r[4]),
    limitUp: Number(r[5]),
    limitDown: Number(r[6]),
  }));
}

/** 以数据截止日为锚，回溯 N 年（按日历年份，不按浏览器今天）。 */
export function rangeStartDate(cutoff: string, range: RangeKey): string | null {
  const option = RANGE_OPTIONS.find((o) => o.key === range);
  if (!option || option.years === null) return null;
  const [y, m, d] = cutoff.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCFullYear(dt.getUTCFullYear() - option.years);
  return dt.toISOString().slice(0, 10);
}

export function filterRowsByRange<T extends { date: string }>(
  rows: T[],
  range: RangeKey,
  cutoff: string,
): T[] {
  const start = rangeStartDate(cutoff, range);
  return rows.filter((r) => r.date <= cutoff && (start === null || r.date >= start));
}

/** 「涨跌停比」用两数比值展示：涨停 : 跌停；跌停为 0 时显示 —。 */
export function limitRatioLabel(limitUp: number, limitDown: number): string {
  if (!Number.isFinite(limitUp) || !Number.isFinite(limitDown) || limitDown === 0) return '—';
  return `${limitUp} : ${limitDown}`;
}

export function latestSentiment(rows: SentimentRow[]): SentimentRow | undefined {
  return rows[rows.length - 1];
}

/** 千分位格式化（给家数用）。 */
export function fmtCount(n: number): string {
  return new Intl.NumberFormat('zh-CN').format(n);
}
