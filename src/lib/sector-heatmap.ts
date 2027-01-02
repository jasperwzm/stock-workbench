/** 板块热力图快照解析、颜色分档、格式化与 ECharts 矩形树图配置。 */
import type { EChartsCoreOption } from 'echarts/core';
import { fmtAmountAuto, fmtSignedPct } from './panorama';
import type { ChartPalette } from './theme';

export type SectorGroupKey = 'industries' | 'industries2' | 'concepts';
export type SectorPeriodKey = 'day' | '5d' | '20d' | 'ytd';

export interface SectorLeader {
  code: string;
  name: string;
  changePct: number | null;
}

export interface SectorBoard {
  code: string;
  name: string;
  changePct: number | null;
  chg5dPct: number | null;
  chg20dPct: number | null;
  chgYtdPct: number | null;
  amount: number | null;
  marketCap: number | null;
  floatMarketCap: number | null;
  turnoverRate: number | null;
  upCount: number | null;
  totalCount: number | null;
  leader: SectorLeader | null;
}

export interface SectorPeriod {
  key: SectorPeriodKey;
  label: string;
  field: 'changePct' | 'chg5dPct' | 'chg20dPct' | 'chgYtdPct';
  /** 颜色截断幅度：涨跌幅绝对值达到该百分比即用最浓的红 / 绿。 */
  scale: number;
}

export interface SectorGroupOption {
  key: SectorGroupKey;
  label: string;
  /** 说明文字（计数与口径提示）。 */
  note: string;
}

export interface SectorHeatmapMethod {
  version: string;
  area: string;
  areaLabel: string;
  areaUnit: string;
  periods: SectorPeriod[];
  industryTaxonomy: string;
  note: string;
}

export interface SectorHeatmapSnapshot {
  schemaVersion: number;
  kind: 'sector-heatmap';
  date: string;
  asOf: string;
  fetchedAt: string;
  source: string;
  scope: string;
  method: SectorHeatmapMethod;
  counts: Record<SectorGroupKey, number>;
  industries: SectorBoard[];
  industries2: SectorBoard[];
  concepts: SectorBoard[];
}

export const SECTOR_GROUPS: readonly SectorGroupOption[] = [
  {
    key: 'industries',
    label: '申万一级',
    note: '申万一级行业 · 腾讯板块榜申万口径',
  },
  {
    key: 'industries2',
    label: '申万二级',
    note: '申万二级行业 · 腾讯板块榜申万口径',
  },
  {
    key: 'concepts',
    label: '概念',
    note: '概念板块 · 成员重叠，成交额会重复计入',
  },
];

export const SECTOR_PERIODS: readonly SectorPeriod[] = [
  { key: 'day', label: '当日', field: 'changePct', scale: 5 },
  { key: '5d', label: '近 5 日', field: 'chg5dPct', scale: 10 },
  { key: '20d', label: '近 20 日', field: 'chg20dPct', scale: 15 },
  { key: 'ytd', label: '今年以来', field: 'chgYtdPct', scale: 30 },
];

const GROUP_KEYS: readonly SectorGroupKey[] = ['industries', 'industries2', 'concepts'];
const FONT =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toIntOrNull(value: unknown): number | null {
  const number = toNumberOrNull(value);
  return number === null ? null : Math.trunc(number);
}

function parseLeader(value: unknown): SectorLeader | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const code = typeof raw.code === 'string' ? raw.code.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!code || !name) return null;
  return { code, name, changePct: toNumberOrNull(raw.changePct) };
}

function parseBoard(value: unknown): SectorBoard | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const code = typeof raw.code === 'string' ? raw.code.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!code || !name) return null;
  return {
    code,
    name,
    changePct: toNumberOrNull(raw.changePct),
    chg5dPct: toNumberOrNull(raw.chg5dPct),
    chg20dPct: toNumberOrNull(raw.chg20dPct),
    chgYtdPct: toNumberOrNull(raw.chgYtdPct),
    amount: toNumberOrNull(raw.amount),
    marketCap: toNumberOrNull(raw.marketCap),
    floatMarketCap: toNumberOrNull(raw.floatMarketCap),
    turnoverRate: toNumberOrNull(raw.turnoverRate),
    upCount: toIntOrNull(raw.upCount),
    totalCount: toIntOrNull(raw.totalCount),
    leader: parseLeader(raw.leader),
  };
}

function parseBoards(value: unknown): SectorBoard[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const boards: SectorBoard[] = [];
  for (const item of value) {
    const board = parseBoard(item);
    if (!board) return null;
    boards.push(board);
  }
  return boards;
}

function parsePeriods(value: unknown): SectorPeriod[] {
  if (!Array.isArray(value) || value.length === 0) return [...SECTOR_PERIODS];
  const parsed: SectorPeriod[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const known = SECTOR_PERIODS.find((period) => period.key === raw.key);
    if (!known) continue;
    parsed.push({
      key: known.key,
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : known.label,
      field: known.field,
      scale: known.scale,
    });
  }
  return parsed.length > 0 ? parsed : [...SECTOR_PERIODS];
}

/** 从 sector-heatmap.json 解析快照；结构不合法返回 null。 */
export function parseSectorHeatmapSnapshot(payload: unknown): SectorHeatmapSnapshot | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  if (raw.kind !== 'sector-heatmap') return null;
  const date = typeof raw.date === 'string' ? raw.date.trim() : '';
  const asOf = typeof raw.asOf === 'string' ? raw.asOf.trim() : date;
  if (!date || !asOf) return null;
  const groups: Partial<Record<SectorGroupKey, SectorBoard[]>> = {};
  for (const key of GROUP_KEYS) {
    const boards = parseBoards(raw[key]);
    if (!boards) return null;
    groups[key] = boards;
  }
  const methodRaw =
    raw.method && typeof raw.method === 'object' ? (raw.method as Record<string, unknown>) : {};
  const countsRaw =
    raw.counts && typeof raw.counts === 'object' ? (raw.counts as Record<string, unknown>) : {};
  const counts = {} as Record<SectorGroupKey, number>;
  for (const key of GROUP_KEYS) {
    const boards = groups[key] as SectorBoard[];
    counts[key] = toIntOrNull(countsRaw[key]) ?? boards.length;
  }
  const schemaVersion = toIntOrNull(raw.schemaVersion) ?? 1;
  return {
    schemaVersion,
    kind: 'sector-heatmap',
    date,
    asOf,
    fetchedAt: typeof raw.fetchedAt === 'string' ? raw.fetchedAt : '',
    source: typeof raw.source === 'string' ? raw.source : '',
    scope: typeof raw.scope === 'string' ? raw.scope : '',
    method: {
      version: typeof methodRaw.version === 'string' ? methodRaw.version : '',
      area: typeof methodRaw.area === 'string' ? methodRaw.area : 'amount',
      areaLabel: typeof methodRaw.areaLabel === 'string' ? methodRaw.areaLabel : '当日成交额',
      areaUnit: typeof methodRaw.areaUnit === 'string' ? methodRaw.areaUnit : 'yuan',
      periods: parsePeriods(methodRaw.periods),
      industryTaxonomy:
        typeof methodRaw.industryTaxonomy === 'string' ? methodRaw.industryTaxonomy : '',
      note: typeof methodRaw.note === 'string' ? methodRaw.note : '',
    },
    counts,
    industries: groups.industries as SectorBoard[],
    industries2: groups.industries2 as SectorBoard[],
    concepts: groups.concepts as SectorBoard[],
  };
}

export function sectorPeriod(key: SectorPeriodKey): SectorPeriod {
  return SECTOR_PERIODS.find((period) => period.key === key) ?? SECTOR_PERIODS[0];
}

export function sectorGroup(key: SectorGroupKey): SectorGroupOption {
  return SECTOR_GROUPS.find((group) => group.key === key) ?? SECTOR_GROUPS[0];
}

export function boardChange(board: SectorBoard, period: SectorPeriodKey): number | null {
  return board[sectorPeriod(period).field];
}

export interface SectorSummary {
  total: number;
  up: number;
  down: number;
  flat: number;
  missing: number;
}

/** 当前分组 / 周期下的涨跌家数统计（缺失值单独计数，不当成平盘）。 */
export function summarizeSectorBoards(
  boards: readonly SectorBoard[],
  period: SectorPeriodKey,
): SectorSummary {
  const summary: SectorSummary = { total: boards.length, up: 0, down: 0, flat: 0, missing: 0 };
  for (const board of boards) {
    const change = boardChange(board, period);
    if (change === null) summary.missing += 1;
    else if (change > 0) summary.up += 1;
    else if (change < 0) summary.down += 1;
    else summary.flat += 1;
  }
  return summary;
}

function parseHexColor(color: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return null;
  const hex = match[1];
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function toHex(value: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(value)));
  return clamped.toString(16).padStart(2, '0');
}

function mixColors(from: string, to: string, ratio: number): string {
  const a = parseHexColor(from);
  const b = parseHexColor(to);
  if (!a || !b) return from;
  const t = Math.max(0, Math.min(1, ratio));
  return `#${toHex(a[0] + (b[0] - a[0]) * t)}${toHex(a[1] + (b[1] - a[1]) * t)}${toHex(
    a[2] + (b[2] - a[2]) * t,
  )}`;
}

/**
 * 涨跌幅 → 热力图颜色：0 为中性灰，向正数渐变到上涨红，向负数渐变到下跌绿；
 * 绝对值达到 scale 后取端点色，缺失值保持中性灰。
 */
export function heatmapColor(
  changePct: number | null | undefined,
  scale: number,
  palette: ChartPalette,
): string {
  const neutral = palette.neutral;
  if (typeof changePct !== 'number' || !Number.isFinite(changePct)) return neutral;
  if (changePct === 0 || !Number.isFinite(scale) || scale <= 0) return neutral;
  const ratio = Math.min(1, Math.abs(changePct) / scale);
  const intensity = Math.pow(ratio, 0.72);
  return changePct > 0
    ? mixColors(neutral, palette.up, intensity)
    : mixColors(neutral, palette.down, intensity);
}

/** 根据色块底色选择对比度更好的文字颜色（深色底用白字，浅色底用深字）。 */
export function heatmapTextColor(background: string): string {
  const rgb = parseHexColor(background);
  if (!rgb) return '#101217';
  const yiq = (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000;
  return yiq < 142 ? '#ffffff' : '#101217';
}

export interface HeatmapItem {
  board: SectorBoard;
  value: number;
  changePct: number | null;
  color: string;
  textColor: string;
}

/** 只保留有正成交额的板块作为矩形；面积 = 成交额，颜色 = 所选周期涨跌幅。 */
export function buildHeatmapItems(
  boards: readonly SectorBoard[],
  period: SectorPeriodKey,
  palette: ChartPalette,
): HeatmapItem[] {
  const { scale } = sectorPeriod(period);
  return boards
    .filter((board) => typeof board.amount === 'number' && Number.isFinite(board.amount) && board.amount > 0)
    .map((board) => {
      const changePct = boardChange(board, period);
      const color = heatmapColor(changePct, scale, palette);
      return {
        board,
        value: board.amount as number,
        changePct,
        color,
        textColor: heatmapTextColor(color),
      };
    })
    .sort((a, b) => b.value - a.value || a.board.code.localeCompare(b.board.code));
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTurnoverRate(value: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)}%`;
}

function fmtBreadth(board: SectorBoard): string {
  if (board.totalCount === null) return '—';
  const up = board.upCount === null ? '—' : String(board.upCount);
  return `${up} / ${board.totalCount}`;
}

function fmtLeader(leader: SectorLeader | null): string {
  if (!leader) return '—';
  return `${leader.name} ${fmtSignedPct(leader.changePct, 2)}`;
}

function tooltipRow(label: string, value: string, strong = false): string {
  const labelHtml = `<span style="opacity:.72">${escapeHtml(label)}</span>`;
  const valueHtml = strong
    ? `<strong style="font-weight:700">${escapeHtml(value)}</strong>`
    : `<span>${escapeHtml(value)}</span>`;
  return `<div style="display:flex;justify-content:space-between;gap:18px;line-height:1.65">${labelHtml}${valueHtml}</div>`;
}

/** 悬停提示 HTML：板块名、四个周期涨跌幅、成交额 / 市值、涨跌家数与领涨股。 */
export function renderSectorTooltip(item: HeatmapItem, period: SectorPeriodKey): string {
  const board = item.board;
  const selected = sectorPeriod(period);
  const lines = [
    `<div style="font-weight:700;margin-bottom:4px">${escapeHtml(board.name)} <span style="font-weight:400;opacity:.65">${escapeHtml(board.code)}</span></div>`,
  ];
  for (const p of SECTOR_PERIODS) {
    lines.push(tooltipRow(p.label, fmtSignedPct(boardChange(board, p.key), 2), p.key === selected.key));
  }
  lines.push(
    '<div style="height:1px;margin:5px 0;background:rgba(128,128,128,.35)"></div>',
    tooltipRow('成交额', fmtAmountAuto(board.amount)),
    tooltipRow('流通市值', fmtAmountAuto(board.floatMarketCap)),
    tooltipRow('总市值', fmtAmountAuto(board.marketCap)),
    tooltipRow('换手率', fmtTurnoverRate(board.turnoverRate)),
    tooltipRow('上涨 / 总家数', fmtBreadth(board)),
    tooltipRow('领涨股', fmtLeader(board.leader)),
  );
  return lines.join('');
}

/** 色块内标签：涨跌幅 + 板块名；缺失值显示「—」。 */
export function sectorBlockLabel(item: HeatmapItem): string {
  return `${fmtSignedPct(item.changePct, 2)}\n${item.board.name}`;
}

export interface SectorTreemapInput {
  snapshot: SectorHeatmapSnapshot;
  group: SectorGroupKey;
  period: SectorPeriodKey;
  palette: ChartPalette;
}

export function buildSectorTreemapOption({
  snapshot,
  group,
  period,
  palette,
}: SectorTreemapInput): EChartsCoreOption {
  const boards = snapshot[group];
  const items = buildHeatmapItems(boards, period, palette);
  const groupOption = sectorGroup(group);
  const periodOption = sectorPeriod(period);
  const data = items.map((item) => ({
    name: item.board.name,
    value: item.value,
    itemStyle: {
      color: item.color,
      borderColor: palette.surface,
      borderWidth: 1,
    },
    label: { color: item.textColor },
    raw: item,
  }));
  return {
    animationDuration: 240,
    animationDurationUpdate: 160,
    textStyle: { fontFamily: FONT, color: palette.text },
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: palette.tooltipBg,
      borderWidth: 0,
      textStyle: { color: palette.tooltipFg, fontSize: 12 },
      formatter: (params: unknown) => {
        const dataRaw =
          params && typeof params === 'object'
            ? ((params as { data?: { raw?: HeatmapItem } }).data?.raw ?? null)
            : null;
        return dataRaw ? renderSectorTooltip(dataRaw, period) : '';
      },
    },
    series: [
      {
        type: 'treemap',
        name: `${groupOption.label} · ${periodOption.label}`,
        left: 0,
        right: 0,
        top: 0,
        bottom: 26,
        roam: false,
        nodeClick: 'zoomToNode',
        breadcrumb: {
          show: true,
          left: 4,
          bottom: 3,
          height: 20,
          itemStyle: {
            color: palette.surface,
            borderColor: palette.axis,
            textStyle: { color: palette.text, fontSize: 11 },
          },
          emphasis: { itemStyle: { color: palette.grid } },
        },
        itemStyle: {
          borderColor: palette.surface,
          borderWidth: 1,
          gapWidth: 1,
        },
        label: {
          show: true,
          position: 'inside',
          fontSize: 12,
          lineHeight: 16,
          overflow: 'truncate',
          formatter: (params: unknown) => {
            const dataRaw =
              params && typeof params === 'object'
                ? ((params as { data?: { raw?: HeatmapItem } }).data?.raw ?? null)
                : null;
            return dataRaw ? sectorBlockLabel(dataRaw) : '';
          },
        },
        upperLabel: { show: false },
        emphasis: {
          itemStyle: { borderColor: palette.text, borderWidth: 2 },
        },
        data,
      },
    ],
    aria: {
      enabled: true,
      description: `${groupOption.label}板块热力图（${periodOption.label}，按${snapshot.method.areaLabel}，红涨绿跌，共 ${items.length} 个板块）`,
    },
  };
}
