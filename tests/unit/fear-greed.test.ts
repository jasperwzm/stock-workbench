import { describe, expect, it } from 'vitest';
import {
  fearGreedStatus,
  formatFearGreedChange,
  parseFearGreedHistory,
} from '../../src/lib/fear-greed';

describe('恐贪指数历史序列', () => {
  it('解析 [date, value] 行并跳过非法行', () => {
    expect(
      parseFearGreedHistory({
        history: [
          ['2026-12-30', 22.1],
          ['2026-12-31', 23.3],
          ['bad'],
          ['2026-12-32', 'NaN'],
        ],
      }),
    ).toEqual([
      { date: '2026-12-30', value: 22.1 },
      { date: '2026-12-31', value: 23.3 },
    ]);
    expect(parseFearGreedHistory({})).toEqual([]);
  });

  it('分档阈值与数据口径一致', () => {
    expect(fearGreedStatus(10)).toBe('极度恐惧');
    expect(fearGreedStatus(19.9)).toBe('极度恐惧');
    expect(fearGreedStatus(20)).toBe('恐惧');
    expect(fearGreedStatus(40)).toBe('中性');
    expect(fearGreedStatus(60)).toBe('贪婪');
    expect(fearGreedStatus(80)).toBe('极度贪婪');
    expect(fearGreedStatus(100)).toBe('极度贪婪');
  });

  it('展示较前一日变化', () => {
    expect(formatFearGreedChange(23.3, 22.1)).toBe('+1.2');
    expect(formatFearGreedChange(20.9, 23.3)).toBe('-2.4');
    expect(formatFearGreedChange(50, 50)).toBe('0.0');
    expect(formatFearGreedChange(50)).toBe('—');
  });
});
