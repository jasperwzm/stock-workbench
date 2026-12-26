import {
  INDEX_IDS,
  INDEX_META,
  PERIODS,
  type IndexDataset,
  type IndexId,
  type RawIndexSnapshot,
} from './types';

/** 简单移动平均：窗口不足时（含窗口内任一 NaN）为 NaN。 */
export function computeMA(closes: number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(Number.NaN);
  let sum = 0;
  let valid = 0;
  for (let i = 0; i < closes.length; i += 1) {
    const value = closes[i];
    if (Number.isFinite(value)) {
      sum += value;
      valid += 1;
    }
    if (i >= period) {
      const leaving = closes[i - period];
      if (Number.isFinite(leaving)) {
        sum -= leaving;
        valid -= 1;
      }
    }
    if (i >= period - 1 && valid === period) out[i] = sum / period;
  }
  return out;
}

/**
 * 指数移动平均，口径与数据字典一致：
 *   EMA(t) = close(t) × 2/(N+1) + EMA(t−1) × (N−1)/(N+1)
 * 以最早一条收盘价为初值，从最早一天开始递推（adjust=False）。
 */
export function computeEMA(closes: number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(Number.NaN);
  const k = 2 / (period + 1);
  let prev = Number.NaN;
  for (let i = 0; i < closes.length; i += 1) {
    const close = closes[i];
    if (!Number.isFinite(close)) {
      // 若中间出现缺口，沿用上一值并继续；一期快照 close 无空值。
      if (Number.isFinite(prev)) out[i] = prev;
      continue;
    }
    prev = Number.isFinite(prev) ? close * k + prev * (1 - k) : close;
    out[i] = prev;
  }
  return out;
}

/** 给一个字段（close / maN / emaN）取值的口径说明。 */
export function fieldLabel(field: string): string {
  if (field === 'close') return '收盘价';
  const m = /^(ema|ma)(\d+)$/.exec(field);
  if (m) return `${m[1].toUpperCase()}${m[2]}`;
  return field;
}

/**
 * 从紧凑快照（date, close）生成筛选用的完整数据集。
 * 只看快照里的收盘价，MA / EMA 在这里按数据字典口径现算。
 */
export function buildDataset(snapshot: RawIndexSnapshot, id: IndexId): IndexDataset {
  const meta = INDEX_META[id];
  const dates: string[] = [];
  const closes: number[] = [];
  for (const row of snapshot.rows) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'number') {
      throw new Error(`快照格式不正确：${meta.name}`);
    }
    dates.push(row[0]);
    closes.push(row[1]);
  }
  for (let i = 1; i < dates.length; i += 1) {
    if (dates[i] <= dates[i - 1]) {
      throw new Error(`日期重复或乱序：${meta.name} ${dates[i]}`);
    }
  }

  const values: Record<string, number[]> = { close: closes };
  for (const p of PERIODS) {
    values[`ma${p}`] = computeMA(closes, p);
    values[`ema${p}`] = computeEMA(closes, p);
  }
  const years = dates.map((d) => Number(d.slice(0, 4)));

  return {
    id,
    name: meta.name,
    shortName: meta.shortName,
    dates,
    values,
    dateIndex: new Map(dates.map((d, i) => [d, i])),
    years,
    startYear: years[0] ?? 0,
    endYear: years[years.length - 1] ?? 0,
    rowCount: dates.length,
    startDate: dates[0] ?? '',
    endDate: dates[dates.length - 1] ?? '',
  };
}

export function buildDatasets(
  snapshots: Record<IndexId, RawIndexSnapshot>,
): Record<IndexId, IndexDataset> {
  return {
    sh: buildDataset(snapshots.sh, 'sh'),
    sz: buildDataset(snapshots.sz, 'sz'),
  };
}

/** 简单校验：字段齐全、起止 / 行数一致、close 无空值。返回错误列表。 */
export function validateSnapshot(snapshot: RawIndexSnapshot): string[] {
  const errors: string[] = [];
  if (!snapshot || !Array.isArray(snapshot.rows) || snapshot.rows.length === 0) {
    return ['rows 为空'];
  }
  if (snapshot.rowCount !== snapshot.rows.length) {
    errors.push(`rowCount ${snapshot.rowCount} ≠ rows ${snapshot.rows.length}`);
  }
  if (snapshot.rows[0][0] !== snapshot.start) errors.push('start 与首行日期不一致');
  if (snapshot.rows[snapshot.rows.length - 1][0] !== snapshot.end) errors.push('end 与末行日期不一致');
  for (let i = 0; i < snapshot.rows.length; i += 1) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshot.rows[i][0])) errors.push(`日期格式不对：${snapshot.rows[i][0]}`);
    const c = snapshot.rows[i][1];
    if (typeof c !== 'number' || !Number.isFinite(c) || c <= 0) errors.push(`close 非正数：${snapshot.rows[i][0]}`);
    if (i > 0 && snapshot.rows[i][0] <= snapshot.rows[i - 1][0]) errors.push(`日期未递增：${snapshot.rows[i][0]}`);
    if (errors.length > 5) break;
  }
  return errors;
}

export function snapshotSnapshotSummary(snapshots: Record<IndexId, RawIndexSnapshot>): {
  cutoff: string;
  rows: Record<IndexId, number>;
} {
  const rows = Object.fromEntries(
    INDEX_IDS.map((id) => [id, snapshots[id].rows.length]),
  ) as Record<IndexId, number>;
  const cutoff = INDEX_IDS.map((id) => snapshots[id].end).sort().at(-1) ?? '';
  return { cutoff, rows };
}
