import { describe, expect, it } from 'vitest';
import manifest from '../../data/snapshots/manifest.json';
import fearGreed from '../../data/snapshots/fear-greed.json';
import rps from '../../data/snapshots/rps.json';
import sentiment from '../../data/snapshots/sentiment.json';
import sh from '../../data/snapshots/screener/sh000001.json';
import sz from '../../data/snapshots/screener/sz399006.json';
import { latestSentiment, parseSentimentRows } from '../../src/lib/sentiment';
import { parseRpsSnapshot } from '../../src/lib/rps';

const cutoff = manifest.dataCutoff;

describe('数据快照', () => {
  it('三份数据在同一截止日，行数与 manifest 一致', () => {
    expect(cutoff).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sh.end).toBe(cutoff);
    expect(sz.end).toBe(cutoff);
    expect(sentiment.end).toBe(cutoff);
    // 自动更新只追加行；锁住历史下限，避免快照被截断。
    expect(sh.rowCount).toBeGreaterThanOrEqual(8793);
    expect(sz.rowCount).toBeGreaterThanOrEqual(4025);
    expect(sentiment.rowCount).toBeGreaterThanOrEqual(4124);
    expect(sh.rowCount).toBe(sh.rows.length);
    expect(sz.rowCount).toBe(sz.rows.length);
    expect(sentiment.rowCount).toBe(sentiment.rows.length);
  });

  it('快照内容首尾日期与来源元数据', () => {
    expect(sh.start).toBe('1990-12-19');
    expect(sz.start).toBe('2010-06-01');
    expect(sentiment.start).toBe('2010-01-04');
    expect(sh.rows[0]).toEqual(['1990-12-19', 99.98]);
    const shLast = sh.rows[sh.rows.length - 1] as [string, number];
    const szLast = sz.rows[sz.rows.length - 1] as [string, number];
    expect(shLast[0]).toBe(cutoff);
    expect(szLast[0]).toBe(cutoff);
    expect(shLast[1]).toBeGreaterThan(0);
    expect(szLast[1]).toBeGreaterThan(0);
    // 2026-12-25 的已知收盘价在后续追加后仍保持稳定。
    const shKnown = sh.rows.find((row) => row[0] === '2026-12-25') as [string, number] | undefined;
    const szKnown = sz.rows.find((row) => row[0] === '2026-12-25') as [string, number] | undefined;
    expect(shKnown?.[1]).toBeCloseTo(3557.736, 3);
    expect(szKnown?.[1]).toBeCloseTo(2189.3339, 4);
  });

  it('快照与 manifest 带 source / asOf / fetchedAt 元数据', () => {
    for (const payload of [sh, sz, sentiment, fearGreed]) {
      expect(payload.source).toBeTruthy();
      expect(payload.asOf).toBe(cutoff);
      expect(payload.fetchedAt).toBeTruthy();
    }
    for (const file of manifest.files) {
      expect(file.asOf).toBe(cutoff);
      expect(file.fetchedAt).toBeTruthy();
      expect(file.source).toBeTruthy();
    }
    expect(manifest.dataCutoff).toBe(cutoff);
  });

  it('情绪快照的列顺序与最新交易日数据', () => {
    expect(sentiment.columns).toEqual([
      'date',
      'trading_count',
      'up_count',
      'flat_count',
      'down_count',
      'limit_up_count',
      'limit_down_count',
    ]);
    const rows = parseSentimentRows(sentiment as { rows: unknown[][] });
    const last = latestSentiment(rows)!;
    expect(last.date).toBe(cutoff);
    expect(last.tradingCount).toBe(last.up + last.flat + last.down);
    expect(last.limitUp).toBeLessThanOrEqual(last.up);
    expect(last.limitDown).toBeLessThanOrEqual(last.down);
    expect(rows.every((r) => [r.up, r.flat, r.down].every((n) => Number.isFinite(n)))).toBe(true);
  });

  it('情绪快照来源分段：baostock 2010 起 + 通达信 2026 年段 + 自动更新分段', () => {
    expect(sentiment.sources.length).toBeGreaterThanOrEqual(2);
    expect(sentiment.sources[0].raw).toBe('baostock_snapshot_FREE_DATA_v0');
    expect(sentiment.sources[0].from).toBe('2010-01-04');
    expect(sentiment.sources[0].to).toBe('2026-09-24');
    expect(sentiment.sources[1].raw).toBe('tdx_daily_package');
    expect(sentiment.sources[1].from).toBe('2026-09-28');
    expect(sentiment.sources[1].to >= '2026-09-28').toBe(true);
    const lastSegment = sentiment.sources[sentiment.sources.length - 1];
    expect(lastSegment.to).toBe(cutoff);
    expect(lastSegment.from <= lastSegment.to).toBe(true);
  });

  it('恐贪快照为自建情绪指数最新值并带来源、因子与日期', () => {
    expect(Number.isFinite(fearGreed.value)).toBe(true);
    expect(fearGreed.value).toBeGreaterThanOrEqual(0);
    expect(fearGreed.value).toBeLessThanOrEqual(100);
    expect(fearGreed.status).toBeTruthy();
    expect(fearGreed.date).toBe(cutoff);
    expect(fearGreed.source).toContain('自建');
    expect(fearGreed.note).toContain('自建口径');
    expect(fearGreed.method.version).toBe('emotion-v1');
    expect(fearGreed.components.map((item) => item.key)).toEqual([
      'breadth',
      'limit',
      'trend',
      'momentum',
    ]);
    for (const item of fearGreed.components) {
      expect(item.score).toBeGreaterThanOrEqual(0);
      expect(item.score).toBeLessThanOrEqual(100);
    }
    expect(fearGreed.components.reduce((sum, item) => sum + item.weight, 0)).toBeCloseTo(1);
    const weighted = fearGreed.components.reduce((sum, item) => sum + item.weight * item.score, 0);
    expect(Math.abs(fearGreed.value - weighted)).toBeLessThanOrEqual(0.1);
    const history = fearGreed.history as Array<[string, number]>;
    expect(history.length).toBeGreaterThanOrEqual(4000);
    expect(history[0][0]).toBe('2010-04-02');
    expect(history[history.length - 1]).toEqual([cutoff, fearGreed.value]);
    expect(history.every((row) => row[1] >= 0 && row[1] <= 100)).toBe(true);
    expect(history.every((row, i) => i === 0 || history[i - 1][0] < row[0])).toBe(true);
    const manifestEntry = manifest.files.find((file) => file.path === 'fear-greed.json');
    expect(manifestEntry?.kind).toBe('fear-greed-daily');
    expect(manifestEntry?.rowCount).toBe(history.length);
    expect(manifestEntry?.start).toBe(history[0][0]);
    expect(manifestEntry?.end).toBe(cutoff);
  });

  it('RPS 快照：截止日、涨跌窗口、RPS 有效样本与强势家数自洽', () => {
    expect(rps.date).toBe(cutoff);
    expect(rps.asOf).toBe(cutoff);
    expect(rps.fetchedAt).toBeTruthy();
    expect(rps.source).toBeTruthy();
    expect(rps.scope).toBeTruthy();
    const parsed = parseRpsSnapshot(rps);
    expect(parsed).not.toBeNull();
    expect(parsed!.rows.length).toBe(rps.rankedCount);
    expect(rps.rowCount).toBe(rps.rows.length);
    expect(rps.rankedCount).toBeLessThanOrEqual(rps.universeCount);
    expect(rps.rankedCount).toBeGreaterThan(rps.universeCount * 0.9);
    for (const window of ['250', '120', '50', '20', '5'] as const) {
      expect(rps.validCounts[window]).toBeGreaterThan(0);
      expect(rps.validCounts[window]).toBeLessThanOrEqual(rps.rankedCount);
      expect(rps.strongCounts[window]).toBeGreaterThanOrEqual(0);
      expect(rps.strongCounts[window]).toBeLessThanOrEqual(rps.validCounts[window]);
    }
    const manifestEntry = manifest.files.find((file) => file.path === 'rps.json');
    expect(manifestEntry?.kind).toBe('rps-daily');
    expect(manifestEntry?.date).toBe(cutoff);
    expect(manifestEntry?.rowCount).toBe(rps.rankedCount);
  });
});
