import {
  INDEX_IDS,
  INDEX_META,
  type ScreenerState,
  type SeriesResult,
  type View,
  type YearlyResult,
} from './types';
import { conditionSummary, getValidConditions, getValidMixedConditions } from './conditions';

function csvCell(value: unknown): string {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(',');
}

/**
 * 「导出当前视图年度明细 CSV」。
 * 内容 = 视图 / 数据截至 / 条件说明 + 年度明细表 + 合计 / 峰值。
 * 带 UTF-8 BOM + CRLF，Excel 打开中文不乱码。
 */
export function buildYearlyCsv(view: View, result: YearlyResult, cutoff: string): string {
  const rows: string[] = [];
  rows.push(csvRow(['视图', view.title]));
  rows.push(csvRow(['数据截至', cutoff]));
  rows.push(csvRow(['统计方式', view.mode === 'mixed' ? '混合筛选' : '分别统计']));

  if (view.mode === 'mixed') {
    const conditions = getValidMixedConditions(view);
    rows.push(csvRow(['混合条件', conditionSummary(conditions, view.mixed.logic, true)]));
  } else {
    for (const id of INDEX_IDS) {
      const cfg = view.indices[id];
      if (!cfg.enabled) continue;
      rows.push(
        csvRow([
          `${INDEX_META[id].name}条件`,
          conditionSummary(getValidConditions(cfg), cfg.logic, false),
        ]),
      );
    }
  }
  rows.push('');

  const partialYear = Number(cutoff.slice(0, 4));
  const isPartial = cutoff < `${partialYear}-12-31`;
  rows.push(csvRow(['年份', ...result.series.map((s) => `${s.name}（天）`)]));
  for (let i = 0; i < result.years.length; i += 1) {
    const year = result.years[i];
    rows.push(
      csvRow([
        isPartial && year === partialYear ? `${year}*` : year,
        ...result.series.map((s) => s.data[i] ?? ''),
      ]),
    );
  }
  rows.push(csvRow(['合计', ...result.series.map((s) => s.total)]));
  rows.push(csvRow(['峰值', ...result.series.map((s) => (s.peakYear === null ? '' : s.peakCount))]));
  rows.push(csvRow(['峰值年份', ...result.series.map((s) => s.peakYear ?? '')]));

  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

export function safeFilename(input: string, fallback = 'index-ema-screener'): string {
  return (
    String(input || '')
      .replace(/[\\/:*?"<>|\r\n]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 56) || fallback
  );
}

export function describeResultForAria(result: YearlyResult): string {
  if (!result.series.length) return '当前没有满足条件、可以统计的结果。';
  return result.series
    .map((s) => {
      const peak =
        s.peakYear === null ? '暂无满足条件的交易日' : `峰值 ${s.peakYear} 年，${s.peakCount} 天`;
      return `${s.name}：累计 ${s.total} 天，${peak}`;
    })
    .join('；');
}

export function activeSeriesSummary(series: SeriesResult): string {
  if (series.peakYear === null) return '暂无满足条件的交易日';
  return `峰值 ${series.peakYear} 年 · ${series.peakCount} 天`;
}

export function updateActiveFromImport(state: ScreenerState, imported: ScreenerState): ScreenerState {
  return {
    ...imported,
    schemaVersion: state.schemaVersion,
    activeViewId: imported.activeViewId || imported.views[0].id,
  };
}
