import { describe, expect, it } from 'vitest';
import {
  MIN_FEAR_GREED_VISIBLE_DAYS,
  clampFearGreedWindow,
  fearGreedStatus,
  formatFearGreedChange,
  latestFearGreedWindow,
  parseFearGreedHistory,
  rangeKeyForWindow,
  windowForRange,
  windowFromZoomEvent,
  zoomFearGreedWindow,
  type FearGreedPoint,
} from '../../src/lib/fear-greed';

function makeRows(count: number): FearGreedPoint[] {
  const rows: FearGreedPoint[] = [];
  const start = Date.UTC(2020, 0, 1);
  for (let i = 0; i < count; i += 1) {
    rows.push({
      date: new Date(start + i * 86400000).toISOString().slice(0, 10),
      value: 50,
    });
  }
  return rows;
}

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

describe('恐贪指数时间窗口', () => {
  const rows = makeRows(1000);

  it('按截止日和近 1 年 / 近 3 年 / 全部定位窗口', () => {
    const cutoff = rows[rows.length - 1].date;
    const oneYear = windowForRange(rows, '1y', cutoff);
    const threeYears = windowForRange(rows, '3y', cutoff);
    const all = windowForRange(rows, 'all', cutoff);
    expect(oneYear?.end).toBe(999);
    expect(oneYear!.end - oneYear!.start + 1).toBeGreaterThan(360);
    expect(oneYear!.end - oneYear!.start + 1).toBeLessThan(370);
    expect(threeYears!.end - threeYears!.start + 1).toBe(rows.length);
    expect(all).toEqual({ start: 0, end: 999 });
    expect(windowForRange(rows, '1y', '2019-01-01')).toBeNull();
  });

  it('限制边界并保持最小可见交易日', () => {
    expect(clampFearGreedWindow({ start: -10, end: 5 }, 100)).toEqual({ start: 0, end: 19 });
    expect(clampFearGreedWindow({ start: 90, end: 120 }, 100)).toEqual({ start: 80, end: 99 });
    expect(clampFearGreedWindow({ start: 8, end: 2 }, 100)).toEqual({ start: 2, end: 21 });
    expect(clampFearGreedWindow({ start: 0, end: 10 }, 10)).toEqual({ start: 0, end: 9 });
    expect(clampFearGreedWindow({ start: 0, end: 10 }, 0)).toBeNull();
  });

  it('以中心缩放并限制最小值和总量', () => {
    const zoomedIn = zoomFearGreedWindow({ start: 100, end: 199 }, 1000, 0.65);
    expect(zoomedIn).toEqual({ start: 118, end: 182 });
    expect(zoomedIn!.end - zoomedIn!.start + 1).toBe(65);

    const atMin = zoomFearGreedWindow({ start: 100, end: 110 }, 1000, 0.5);
    expect(atMin).toEqual({ start: 100, end: 119 });
    expect(atMin!.end - atMin!.start + 1).toBe(MIN_FEAR_GREED_VISIBLE_DAYS);

    const atEdge = zoomFearGreedWindow({ start: 0, end: 9 }, 1000, 1.5);
    expect(atEdge).toEqual({ start: 0, end: 29 });

    const full = zoomFearGreedWindow({ start: 0, end: 999 }, 1000, 1.5);
    expect(full).toEqual({ start: 0, end: 999 });
    expect(zoomFearGreedWindow(null, 1000, 0.65)).toBeNull();
  });

  it('回到最新时保持当前跨度', () => {
    expect(latestFearGreedWindow({ start: 100, end: 149 }, 1000)).toEqual({ start: 950, end: 999 });
    expect(latestFearGreedWindow({ start: 0, end: 9 }, 10)).toEqual({ start: 0, end: 9 });
    expect(latestFearGreedWindow(null, 10)).toBeNull();
  });

  it('根据窗口反查当前预设按钮', () => {
    const cutoff = rows[rows.length - 1].date;
    const all = windowForRange(rows, 'all', cutoff)!;
    expect(rangeKeyForWindow(rows, all, cutoff)).toBe('all');
    expect(rangeKeyForWindow(rows, { start: 100, end: 149 }, cutoff)).toBeNull();
  });

  it('解析 datazoom 事件的百分比与下标窗口', () => {
    const fromPercent = windowFromZoomEvent({ start: 10, end: 20 }, 1000);
    expect(fromPercent).toEqual({ start: 100, end: 199 });
    const fromBatch = windowFromZoomEvent(
      { batch: [{ dataZoomId: 'inside', start: 50, end: 60 }] },
      1000,
    );
    expect(fromBatch).toEqual({ start: 500, end: 599 });
    expect(windowFromZoomEvent({ startValue: 200, endValue: 249 }, 1000)).toEqual({
      start: 200,
      end: 249,
    });
    expect(windowFromZoomEvent(null, 1000)).toBeNull();
    expect(windowFromZoomEvent({ start: 'x', end: 1 }, 1000)).toBeNull();
  });
});
