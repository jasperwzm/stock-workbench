import { describe, expect, it } from 'vitest';
import manifest from '../../data/snapshots/manifest.json';
import fearGreed from '../../data/snapshots/fear-greed.json';
import sentiment from '../../data/snapshots/sentiment.json';
import sh from '../../data/snapshots/screener/sh000001.json';
import sz from '../../data/snapshots/screener/sz399006.json';
import { latestSentiment, parseSentimentRows } from '../../src/lib/sentiment';

describe('数据快照', () => {
  it('三份数据在同一截止日，行数与 manifest 一致', () => {
    expect(manifest.dataCutoff).toBe('2026-12-25');
    expect(sh.end).toBe(manifest.dataCutoff);
    expect(sz.end).toBe(manifest.dataCutoff);
    expect(sentiment.end).toBe(manifest.dataCutoff);
    expect(sh.rowCount).toBe(8793);
    expect(sz.rowCount).toBe(4025);
    expect(sentiment.rowCount).toBe(4124);
    expect([sh.rows.length, sz.rows.length, sentiment.rows.length]).toEqual([8793, 4025, 4124]);
  });

  it('快照内容首尾日期与来源元数据', () => {
    expect(sh.start).toBe('1990-12-19');
    expect(sz.start).toBe('2010-06-01');
    expect(sentiment.start).toBe('2010-01-04');
    expect(sh.rows[0]).toEqual(['1990-12-19', 99.98]);
    expect((sh.rows[sh.rows.length - 1] as [string, number])[0]).toBe('2026-12-25');
    expect(sh.rows[sh.rows.length - 1][1]).toBeCloseTo(3557.736, 3);
    expect(sz.rows[sz.rows.length - 1][1]).toBeCloseTo(2189.3339, 4);
  });

  it('快照与 manifest 带 source / asOf / fetchedAt 元数据', () => {
    for (const payload of [sh, sz, sentiment, fearGreed]) {
      expect(payload.source).toBeTruthy();
      expect(payload.asOf).toBe('2026-12-25');
      expect(payload.fetchedAt).toBeTruthy();
    }
    for (const file of manifest.files) {
      expect(file.asOf).toBe('2026-12-25');
      expect(file.fetchedAt).toBeTruthy();
      expect(file.source).toBeTruthy();
    }
    expect(manifest.dataCutoff).toBe('2026-12-25');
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
    expect(last.date).toBe('2026-12-25');
    expect(last.up).toBe(713);
    expect(last.down).toBe(4450);
    expect(last.flat).toBe(54);
    expect(last.limitUp).toBe(29);
    expect(last.limitDown).toBe(94);
    expect(last.tradingCount).toBe(5217);
    expect(rows.every((r) => [r.up, r.flat, r.down].every((n) => Number.isFinite(n)))).toBe(true);
  });

  it('情绪快照来源分段：baostock 2010 起 + 通达信 2026 年段', () => {
    expect(sentiment.sources.map((s) => s.raw)).toEqual([
      'baostock_snapshot_FREE_DATA_v0',
      'tdx_daily_package',
    ]);
    expect(sentiment.sources[0].from).toBe('2010-01-04');
    expect(sentiment.sources[0].to).toBe('2026-09-24');
    expect(sentiment.sources[1].from).toBe('2026-09-28');
    expect(sentiment.sources[1].to).toBe('2026-12-25');
  });

  it('恐贪快照只存最新值并带来源与日期', () => {
    expect(fearGreed.value).toBe(52.8);
    expect(fearGreed.status).toBe('中性');
    expect(fearGreed.date).toBe('2026-12-25');
    expect(fearGreed.source).toContain('聚变智研');
    expect(fearGreed.note).toContain('韭圈儿');
    expect(Object.keys(fearGreed)).not.toContain('history');
  });
});
