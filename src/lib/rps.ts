/** 相对强度 RPS 快照解析、筛选、排序与展示工具。 */

export const RPS_WINDOWS = [250, 120, 50, 20, 5] as const;
export type RpsWindow = (typeof RPS_WINDOWS)[number];
export const RPS_STRONG_THRESHOLD = 90;
export const RPS_WEAK_THRESHOLD = 10;

export type RpsFilterKey = 'all' | RpsWindow;

export const RPS_FILTERS: Array<{ key: RpsFilterKey; label: string }> = [
  { key: 'all', label: '全部个股' },
  ...RPS_WINDOWS.map((window) => ({ key: window, label: `RPS${window} ≥ 90` })),
];

export type RpsSortKey = 'code' | 'name' | `rps${RpsWindow}` | `ret${RpsWindow}`;
export type SortDir = 'asc' | 'desc';

export interface RpsRow {
  code: string;
  name: string;
  rps: Record<RpsWindow, number | null>;
  ret: Record<RpsWindow, number | null>;
}

export interface RpsSnapshot {
  date: string;
  asOf: string;
  fetchedAt: string;
  source: string;
  scope: string;
  universeCount: number;
  rankedCount: number;
  validCounts: Record<string, number>;
  strongCounts: Record<string, number>;
  rows: RpsRow[];
}

export interface RpsFilterState {
  filter: RpsFilterKey;
  query: string;
}

function emptyWindows(): Record<RpsWindow, number | null> {
  return { 250: null, 120: null, 50: null, 20: null, 5: null };
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** 从 rps.json（columns + rows）解析成前端行对象。 */
export function parseRpsSnapshot(payload: unknown): RpsSnapshot | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  const columns = Array.isArray(raw.columns) ? raw.columns.map((item) => String(item)) : [];
  const rowsRaw = Array.isArray(raw.rows) ? raw.rows : [];
  if (columns.length === 0 || rowsRaw.length === 0) return null;
  const indexOf = (name: string) => columns.indexOf(name);
  const codeIdx = indexOf('code');
  const nameIdx = indexOf('name');
  if (codeIdx < 0 || nameIdx < 0) return null;

  const rows: RpsRow[] = [];
  for (const item of rowsRaw) {
    if (!Array.isArray(item)) continue;
    const code = String(item[codeIdx] ?? '').trim();
    const name = String(item[nameIdx] ?? '').trim();
    if (!code || !name) continue;
    const rps = emptyWindows();
    const ret = emptyWindows();
    for (const window of RPS_WINDOWS) {
      rps[window] = toNumberOrNull(item[indexOf(`rps${window}`)]);
      ret[window] = toNumberOrNull(item[indexOf(`ret${window}`)]);
    }
    rows.push({ code, name, rps, ret });
  }
  if (rows.length === 0) return null;

  const counts = (key: 'validCounts' | 'strongCounts') => {
    const source = raw[key];
    const result: Record<string, number> = {};
    for (const window of RPS_WINDOWS) {
      const value =
        source && typeof source === 'object'
          ? toNumberOrNull((source as Record<string, unknown>)[String(window)])
          : null;
      result[String(window)] = value ?? 0;
    }
    return result;
  };

  return {
    date: String(raw.date ?? ''),
    asOf: String(raw.asOf ?? raw.date ?? ''),
    fetchedAt: String(raw.fetchedAt ?? ''),
    source: String(raw.source ?? ''),
    scope: String(raw.scope ?? ''),
    universeCount: toNumberOrNull(raw.universeCount) ?? rows.length,
    rankedCount: toNumberOrNull(raw.rankedCount) ?? rows.length,
    validCounts: counts('validCounts'),
    strongCounts: counts('strongCounts'),
    rows,
  };
}

export function filterRpsRows(rows: RpsRow[], state: RpsFilterState): RpsRow[] {
  const query = state.query.trim().toLowerCase();
  return rows.filter((row) => {
    if (state.filter !== 'all') {
      const value = row.rps[state.filter];
      if (value === null || value < RPS_STRONG_THRESHOLD) return false;
    }
    if (!query) return true;
    return row.code.toLowerCase().includes(query) || row.name.toLowerCase().includes(query);
  });
}

function sortValue(row: RpsRow, key: RpsSortKey): string | number | null {
  if (key === 'code') return row.code;
  if (key === 'name') return row.name;
  const match = /^(rps|ret)(250|120|50|20|5)$/.exec(key);
  if (!match) return null;
  const window = Number(match[2]) as RpsWindow;
  return match[1] === 'rps' ? row.rps[window] : row.ret[window];
}

/** 排序：数值列缺值永远排最后；同值按代码升序保证稳定。 */
export function sortRpsRows(rows: RpsRow[], key: RpsSortKey, dir: SortDir): RpsRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = sortValue(a, key);
    const bv = sortValue(b, key);
    if (av === null && bv === null) return a.code.localeCompare(b.code);
    if (av === null) return 1;
    if (bv === null) return -1;
    if (typeof av === 'number' && typeof bv === 'number') {
      if (av !== bv) return (av - bv) * sign;
      return a.code.localeCompare(b.code);
    }
    const textA = String(av);
    const textB = String(bv);
    if (textA !== textB) {
      const compared =
        key === 'name'
          ? textA.localeCompare(textB, 'zh-CN')
          : textA.localeCompare(textB);
      return compared * sign;
    }
    return a.code.localeCompare(b.code);
  });
}

export function pageCount(total: number, pageSize: number): number {
  if (!Number.isFinite(total) || !Number.isFinite(pageSize) || pageSize <= 0) return 1;
  return Math.max(1, Math.ceil(total / pageSize));
}

export function clampPage(page: number, total: number, pageSize: number): number {
  const max = pageCount(total, pageSize);
  const integer = Number.isFinite(page) ? Math.trunc(page) : 1;
  return Math.max(1, Math.min(max, integer));
}

export function formatRps(value: number | null): string {
  return value === null ? '—' : value.toFixed(1);
}

export function formatRetPct(value: number | null): string {
  if (value === null) return '—';
  const normalized = Math.abs(value) < 0.005 ? 0 : value;
  return `${normalized > 0 ? '+' : ''}${normalized.toFixed(2)}%`;
}

export type RpsTone = 'strong' | 'weak' | 'neutral';

export function rpsTone(value: number | null): RpsTone {
  if (value === null) return 'neutral';
  if (value >= RPS_STRONG_THRESHOLD) return 'strong';
  if (value <= RPS_WEAK_THRESHOLD) return 'weak';
  return 'neutral';
}

export function retTone(value: number | null): 'up' | 'down' | 'neutral' {
  if (value === null || Math.abs(value) < 0.005) return 'neutral';
  return value > 0 ? 'up' : 'down';
}
