import { describe, expect, it } from 'vitest';
import { chartPalette } from '../../src/lib/theme';
import {
  SECTOR_GROUPS,
  SECTOR_PERIODS,
  boardChange,
  buildHeatmapItems,
  buildSectorTreemapOption,
  escapeHtml,
  heatmapColor,
  heatmapTextColor,
  parseSectorHeatmapSnapshot,
  renderSectorTooltip,
  sectorBlockLabel,
  summarizeSectorBoards,
  type SectorBoard,
  type SectorHeatmapSnapshot,
} from '../../src/lib/sector-heatmap';

const board = (overrides: Partial<SectorBoard> = {}): SectorBoard => ({
  code: 'pt01801080',
  name: '电子',
  changePct: 1.88,
  chg5dPct: -3.14,
  chg20dPct: -13.6,
  chgYtdPct: -10.65,
  amount: 232804330000,
  marketCap: 16643330000000,
  floatMarketCap: 11181479000000,
  turnoverRate: 2.07,
  upCount: 448,
  totalCount: 498,
  leader: { code: 'sh688262', name: '国芯科技', changePct: 19.99 },
  ...overrides,
});

const payload = {
  schemaVersion: 1,
  kind: 'sector-heatmap',
  date: '2026-12-31',
  asOf: '2026-12-31',
  fetchedAt: '2027-01-02T04:20:14Z',
  source: '测试源',
  scope: '测试范围',
  method: {
    version: 'sector-heatmap-v1',
    area: 'amount',
    areaLabel: '当日成交额',
    areaUnit: 'yuan',
    periods: [
      { key: 'day', label: '当日', field: 'changePct' },
      { key: '5d', label: '近 5 日', field: 'chg5dPct' },
      { key: '20d', label: '近 20 日', field: 'chg20dPct' },
      { key: 'ytd', label: '今年以来', field: 'chgYtdPct' },
    ],
    industryTaxonomy: '申万一级 / 申万二级（腾讯板块榜）',
    note: '测试口径',
  },
  counts: { industries: 1, industries2: 1, concepts: 1 },
  industries: [board()],
  industries2: [board({ code: 'pt01801081', name: '半导体', changePct: 1.76 })],
  concepts: [board({ code: 'pt02GN0001', name: 'AI 概念', changePct: -2.5 })],
};

describe('板块热力图快照解析', () => {
  it('解析三组板块并保留缺失字段为 null', () => {
    const withMissing = {
      ...payload,
      industries: [
        board({
          changePct: null,
          amount: null,
          leader: null,
          upCount: null,
          totalCount: null,
        }),
      ],
    };
    const parsed = parseSectorHeatmapSnapshot(withMissing);
    expect(parsed).not.toBeNull();
    expect(parsed!.kind).toBe('sector-heatmap');
    expect(parsed!.date).toBe('2026-12-31');
    expect(parsed!.counts).toEqual({ industries: 1, industries2: 1, concepts: 1 });
    expect(parsed!.industries).toHaveLength(1);
    expect(parsed!.industries[0].changePct).toBeNull();
    expect(parsed!.industries[0].amount).toBeNull();
    expect(parsed!.industries[0].leader).toBeNull();
    expect(parsed!.industries2[0].name).toBe('半导体');
    expect(parsed!.concepts[0].changePct).toBe(-2.5);
    expect(parsed!.method.periods).toHaveLength(4);
    expect(parsed!.method.areaLabel).toBe('当日成交额');
  });

  it('非法结构返回 null', () => {
    expect(parseSectorHeatmapSnapshot(null)).toBeNull();
    expect(parseSectorHeatmapSnapshot({})).toBeNull();
    expect(parseSectorHeatmapSnapshot({ ...payload, kind: 'other' })).toBeNull();
    expect(parseSectorHeatmapSnapshot({ ...payload, date: '' })).toBeNull();
    expect(parseSectorHeatmapSnapshot({ ...payload, industries: [] })).toBeNull();
    expect(
      parseSectorHeatmapSnapshot({
        ...payload,
        concepts: [{ code: 'x' }],
      }),
    ).toBeNull();
    expect(
      parseSectorHeatmapSnapshot({ ...payload, industries2: 'not-array' }),
    ).toBeNull();
  });

  it('周期取值与缺失统计', () => {
    const boards = [
      board({ changePct: 1.2, chg5dPct: -0.5 }),
      board({ code: 'b', name: '银行', changePct: -0.8, chg5dPct: 0 }),
      board({ code: 'c', name: '缺失', changePct: null, chg5dPct: null, chg20dPct: null }),
    ];
    expect(boardChange(boards[0], 'day')).toBe(1.2);
    expect(boardChange(boards[0], '5d')).toBe(-0.5);
    expect(boardChange(boards[2], '20d')).toBeNull();
    expect(summarizeSectorBoards(boards, 'day')).toEqual({
      total: 3,
      up: 1,
      down: 1,
      flat: 0,
      missing: 1,
    });
    expect(summarizeSectorBoards(boards, '5d')).toEqual({
      total: 3,
      up: 0,
      down: 1,
      flat: 1,
      missing: 1,
    });
  });
});

describe('板块热力图颜色与矩形数据', () => {
  const light = chartPalette('light');

  it('红涨绿跌、中性灰与端点截断', () => {
    expect(heatmapColor(null, 5, light)).toBe(light.neutral);
    expect(heatmapColor(0, 5, light)).toBe(light.neutral);
    expect(heatmapColor(5, 5, light)).toBe(light.up);
    expect(heatmapColor(99, 5, light)).toBe(light.up);
    expect(heatmapColor(-5, 5, light)).toBe(light.down);
    expect(heatmapColor(-99, 5, light)).toBe(light.down);
    const mildUp = heatmapColor(1, 5, light);
    const strongUp = heatmapColor(4, 5, light);
    expect(mildUp).not.toBe(light.neutral);
    expect(strongUp).not.toBe(light.neutral);
    expect(mildUp).not.toBe(strongUp);
    expect(heatmapTextColor(light.neutral)).toBe('#101217');
    expect(heatmapTextColor(light.up)).toBe('#ffffff');
    expect(heatmapTextColor(light.down)).toBe('#ffffff');
  });

  it('只保留正成交额板块，按成交额降序并带颜色与标签', () => {
    const boards = [
      board({ code: 'a', name: '小板块', amount: 10 }),
      board({ code: 'b', name: '无成交', amount: null }),
      board({ code: 'c', name: '零成交', amount: 0 }),
      board({ code: 'd', name: '大板块', amount: 100, changePct: -2 }),
    ];
    const items = buildHeatmapItems(boards, 'day', light);
    expect(items.map((item) => item.board.name)).toEqual(['大板块', '小板块']);
    expect(items[0].value).toBe(100);
    expect(items[0].color).toBe(heatmapColor(-2, 5, light));
    expect(items[0].textColor).toBe(heatmapTextColor(items[0].color));
    expect(items[1].color).toBe(heatmapColor(1.88, 5, light));
  });

  it('色块标签与悬停提示包含周期、成交额、家数与领涨股并转义 HTML', () => {
    const [item] = buildHeatmapItems(
      [board({ name: '<b>电子</b>', leader: { code: 'sh1', name: 'A&B', changePct: 20 } })],
      '5d',
      light,
    );
    expect(sectorBlockLabel(item)).toBe('-3.14%\n<b>电子</b>');
    const html = renderSectorTooltip(item, '5d');
    expect(html).toContain('&lt;b&gt;电子&lt;/b&gt;');
    expect(html).toContain('近 5 日');
    expect(html).toContain('-3.14%');
    expect(html).toContain('当日');
    expect(html).toContain('+1.88%');
    expect(html).toContain('今年以来');
    expect(html).toContain('成交额');
    expect(html).toContain('2,328 亿');
    expect(html).toContain('11.18 万亿');
    expect(html).toContain('448 / 498');
    expect(html).toContain('A&amp;B +20.00%');
    expect(html).toContain('2.07%');
    expect(escapeHtml(`<a href="x">'&`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  });
});

describe('板块热力图 ECharts 配置', () => {
  it('生成矩形树图数据、标签与提示回调', () => {
    const parsed = parseSectorHeatmapSnapshot(payload) as SectorHeatmapSnapshot;
    const palette = chartPalette('light');
    const option = buildSectorTreemapOption({
      snapshot: parsed,
      group: 'industries',
      period: 'day',
      palette,
    }) as unknown as {
      tooltip: { formatter: (params: unknown) => string };
      series: Array<{
        type: string;
        name: string;
        data: Array<{
          name: string;
          value: number;
          raw: unknown;
          itemStyle: { color: string };
        }>;
        label: { formatter: (params: unknown) => string };
        nodeClick: string;
      }>;
      aria: { description: string };
    };
    expect(option.series[0].type).toBe('treemap');
    expect(option.series[0].nodeClick).toBe('zoomToNode');
    expect(option.series[0].name).toBe('申万一级 · 当日');
    expect(option.series[0].data).toHaveLength(1);
    expect(option.series[0].data[0].name).toBe('电子');
    expect(option.series[0].data[0].value).toBe(232804330000);
    const label = option.series[0].label.formatter({
      data: { raw: buildHeatmapItems(parsed.industries, 'day', palette)[0] },
    });
    expect(label).toBe('+1.88%\n电子');
    expect(option.series[0].label.formatter({ data: {} })).toBe('');
    const tooltip = option.tooltip.formatter({
      data: { raw: buildHeatmapItems(parsed.industries, 'day', palette)[0] },
    });
    expect(tooltip).toContain('电子');
    expect(tooltip).toContain('领涨股');
    expect(option.tooltip.formatter({ data: {} })).toBe('');
    expect(option.aria.description).toContain('申万一级板块热力图');
    expect(option.aria.description).toContain('红涨绿跌');

    const conceptOption = buildSectorTreemapOption({
      snapshot: parsed,
      group: 'concepts',
      period: 'ytd',
      palette,
    }) as unknown as {
      series: Array<{
        data: Array<{ itemStyle: { color: string } }>;
      }>;
    };
    expect(conceptOption.series[0].data[0].itemStyle.color).toBe(
      heatmapColor(-10.65, 30, palette),
    );
  });

  it('分组与周期选项常量完整', () => {
    expect(SECTOR_GROUPS.map((group) => group.key)).toEqual(['industries', 'industries2', 'concepts']);
    expect(SECTOR_PERIODS.map((period) => period.key)).toEqual(['day', '5d', '20d', 'ytd']);
    expect(SECTOR_PERIODS.map((period) => period.scale)).toEqual([5, 10, 15, 30]);
  });
});
