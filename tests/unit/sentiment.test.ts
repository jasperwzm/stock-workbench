import { describe, expect, it } from 'vitest';
import {
  filterRowsByRange,
  fmtCount,
  latestSentiment,
  limitRatioLabel,
  parseSentimentRows,
  rangeStartDate,
} from '../../src/lib/sentiment';
import sentimentRaw from '../../data/snapshots/sentiment.json';

const rows = parseSentimentRows(sentimentRaw as { rows: unknown[][] });

const cutoff = rows[rows.length - 1].date;

describe('情绪面板时间范围', () => {
  it('以数据截止日为锚回溯，不按今天算', () => {
    expect(rangeStartDate('2026-12-25', '1y')).toBe('2025-12-25');
    expect(rangeStartDate('2026-12-25', '3y')).toBe('2023-12-25');
    expect(rangeStartDate('2026-12-25', 'all')).toBeNull();
  });

  it('近 1 年 / 近 3 年 / 全部 的过滤结果', () => {
    const oneStart = rangeStartDate(cutoff, '1y')!;
    const one = filterRowsByRange(rows, '1y', cutoff);
    expect(one.at(-1)!.date).toBe(cutoff);
    expect(one.every((r) => r.date >= oneStart && r.date <= cutoff)).toBe(true);
    expect(one.length).toBeLessThan(rows.length);

    const threeStart = rangeStartDate(cutoff, '3y')!;
    const three = filterRowsByRange(rows, '3y', cutoff);
    expect(three.every((r) => r.date >= threeStart && r.date <= cutoff)).toBe(true);
    expect(three.length).toBeGreaterThan(one.length);
    expect(three.length).toBeLessThan(rows.length);

    expect(filterRowsByRange(rows, 'all', cutoff)).toHaveLength(rows.length);
    expect(filterRowsByRange(rows, '1y', '2000-01-01')).toHaveLength(0);
  });

  it('涨跌停比与最新快照', () => {
    expect(limitRatioLabel(29, 94)).toBe('29 : 94');
    expect(limitRatioLabel(29, 0)).toBe('—');
    expect(limitRatioLabel(0, 0)).toBe('—');
    const last = latestSentiment(rows)!;
    expect(last.date).toBe(cutoff);
    expect(fmtCount(last.up)).toBe(new Intl.NumberFormat('zh-CN').format(last.up));
    expect(fmtCount(last.down)).toBe(new Intl.NumberFormat('zh-CN').format(last.down));
    expect(limitRatioLabel(last.limitUp, last.limitDown)).toBe(`${last.limitUp} : ${last.limitDown}`);
  });
});
