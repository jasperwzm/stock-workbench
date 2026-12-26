import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { EChartsCoreOption, EChartsType } from 'echarts/core';
import EChart from './EChart';
import {
  INDEX_META,
  INDEX_ORDER,
  FAMILIES,
  OP_KEYS,
  OP_LABELS,
  PERIODS,
  type Family,
  type IndexId,
  type Op,
  type RawIndexSnapshot,
  type ScreenerState,
  type YearlyResult,
} from '../lib/screener/types';
import {
  getValidConditions,
  getValidMixedConditions,
  mixedTokensForView,
  tokenLabel,
  tokensForIndex,
} from '../lib/screener/conditions';
import { buildDatasets } from '../lib/screener/indicators';
import { evaluateView } from '../lib/screener/annual';
import {
  STORAGE_KEY,
  createDefaultState,
  exportConfig,
  getActiveView,
  parseImportedConfig,
  parseStoredConfig,
} from '../lib/screener/config';
import {
  addIndexCondition,
  addMixedCondition,
  addView,
  applyBullishToIndex,
  applyBullishToMixed,
  duplicateAt,
  moveView,
  patchIndexCondition,
  patchMixedCondition,
  removeIndexCondition,
  removeMixedCondition,
  removeView,
  renameView,
  setActiveView,
  setIndexEnabled,
  setIndexLogic,
  setMixedLogic,
  setMode,
  togglePeriod,
} from '../lib/screener/actions';
import {
  buildYearlyCsv,
  describeResultForAria,
  safeFilename,
} from '../lib/screener/export';

interface Props {
  snapshots: Record<IndexId, RawIndexSnapshot>;
  cutoff: string;
}

interface Notice {
  kind: 'ok' | 'error' | 'info';
  text: string;
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = Number.parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadDataUrl(dataUrl: string, filename: string): void {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function buildChartOption(result: YearlyResult, cutoff: string): EChartsCoreOption {
  const partialYear = Number(cutoff.slice(0, 4));
  const isPartial = cutoff < `${partialYear}-12-31`;
  const labels = result.years.map((y) =>
    isPartial && y === partialYear ? `${y}*` : String(y),
  );

  return {
    animationDuration: 320,
    animationDurationUpdate: 200,
    textStyle: {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      color: '#6f6554',
    },
    color: result.series.map((s) => s.color),
    legend: {
      show: result.series.length > 1,
      top: 0,
      left: 0,
      itemWidth: 18,
      itemHeight: 4,
      itemGap: 18,
      icon: 'roundRect',
      textStyle: { color: '#6f6554', fontSize: 12 },
    },
    grid: {
      left: 46,
      right: 14,
      top: result.series.length > 1 ? 40 : 18,
      bottom: 30,
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(29,27,23,.94)',
      borderWidth: 0,
      padding: 0,
      textStyle: { color: '#f8f2e4', fontSize: 12 },
      extraCssText: 'border-radius:12px;padding:11px 13px;',
      axisPointer: { type: 'line', lineStyle: { color: '#b7ab97', type: 'dashed' } },
      formatter: (params: unknown) => {
        const list = (Array.isArray(params) ? params : [params]) as Array<{
          axisValue?: string;
          marker?: string;
          seriesName?: string;
          value?: unknown;
        }>;
        const year = list[0]?.axisValue ?? '';
        const body = list
          .map(
            (p) =>
              `<div>${p.marker ?? ''}${p.seriesName ?? ''}：${
                p.value == null ? '—' : `${String(p.value)} 天`
              }</div>`,
          )
          .join('');
        return `<div style="font-weight:700;margin-bottom:4px">${year}</div>${body}`;
      },
    },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: '#b7ab97' } },
      axisTick: { show: false },
      axisLabel: { color: '#6f6554', fontSize: 11, hideOverlap: true, margin: 12 },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      minInterval: 1,
      name: '天',
      nameGap: 15,
      nameTextStyle: { color: '#8d8170', fontSize: 11 },
      axisLabel: { color: '#6f6554', fontSize: 11 },
      splitLine: { lineStyle: { color: '#ece4d4', type: 'dashed' } },
    },
    series: result.series.map((s) => ({
      name: s.name,
      type: 'line',
      data: s.data,
      connectNulls: false,
      showSymbol: true,
      symbol: 'circle',
      symbolSize: 5,
      lineStyle: { color: s.color, width: 2.4, cap: 'round', join: 'round' },
      itemStyle: { color: s.color, borderColor: '#fffdf8', borderWidth: 1.4 },
      emphasis: { focus: 'series' },
      areaStyle:
        result.series.length === 1 ? { color: hexToRgba(s.color, 0.09) } : undefined,
    })),
    aria: { enabled: true, description: describeResultForAria(result) },
  };
}

export default function ScreenerIsland({ snapshots, cutoff }: Props) {
  const datasets = useMemo(() => buildDatasets(snapshots), [snapshots]);

  const [state, setState] = useState<ScreenerState | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [storageOk, setStorageOk] = useState(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chartRef = useRef<EChartsType | null>(null);

  const view = state ? getActiveView(state) : null;
  const result = useMemo<YearlyResult | null>(
    () => (view ? evaluateView(view, datasets) : null),
    [view, datasets],
  );
  const chartOption = useMemo(
    () => (result && result.series.length ? buildChartOption(result, cutoff) : null),
    [result, cutoff],
  );

  useEffect(() => {
    try {
      const parsed = parseStoredConfig(window.localStorage.getItem(STORAGE_KEY));
      setState(parsed ?? createDefaultState());
    } catch {
      setState(createDefaultState());
      setStorageOk(false);
    }
  }, []);

  useEffect(() => {
    if (!state) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      setStorageOk(false);
    }
  }, [state]);

  useEffect(() => {
    setRenameDraft(view?.title ?? '');
  }, [view?.id, view?.title]);

  if (!state || !view || !result) {
    return (
      <div className="screener-loading" role="status">
        正在读取本地视图…
      </div>
    );
  }

  const apply = (updater: (s: ScreenerState) => ScreenerState) =>
    setState((s) => (s ? updater(s) : s));

  const enabledOrdered = INDEX_ORDER.filter((id) => view.indices[id].enabled);
  const partialYear = Number(cutoff.slice(0, 4));
  const showPartialStar = cutoff < `${partialYear}-12-31`;
  const yearText = (year: number) =>
    showPartialStar && year === partialYear ? `${year}*` : String(year);

  const mixedGroups = enabledOrdered.map((id) => ({
    id,
    label: INDEX_META[id].name,
    options: tokensForIndex(view.indices[id]).map((token) => ({
      value: `${id}.${token}`,
      label: tokenLabel(`${id}.${token}`, true),
    })),
  }));
  const mixedTokens = mixedTokensForView(view);
  const canBullish =
    view.mode === 'mixed'
      ? mixedTokens.some((t) => !t.endsWith('.close'))
      : enabledOrdered.some((id) => tokensForIndex(view.indices[id]).length > 1);
  const canExport = result.series.length > 0;

  const handleBullish = () => {
    if (!canBullish) return;
    apply((s) => {
      const v = getActiveView(s);
      if (v.mode === 'mixed') return applyBullishToMixed(s, v.id);
      let next = s;
      for (const id of INDEX_ORDER) {
        if (getActiveView(next).indices[id].enabled) next = applyBullishToIndex(next, v.id, id);
      }
      return next;
    });
    setNotice({ kind: 'ok', text: '已按当前勾选的 EMA / MA 生成「收盘价 > 短周期 > … > 长周期」，替换原有条件。' });
  };

  const handleCsv = () => {
    if (!canExport) return;
    const csv = buildYearlyCsv(view, result, cutoff);
    downloadBlob(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `${safeFilename(view.title)}-年度明细-${cutoff}.csv`,
    );
    setNotice({ kind: 'ok', text: '已导出当前视图的年度明细 CSV。' });
  };

  const handlePng = () => {
    if (!canExport || !chartRef.current) {
      setNotice({ kind: 'error', text: '图表还没准备好，稍后再试。' });
      return;
    }
    const dataUrl = chartRef.current.getDataURL({
      type: 'png',
      pixelRatio: 2,
      backgroundColor: '#fffdf8',
    });
    downloadDataUrl(dataUrl, `${safeFilename(view.title)}-年度图-${cutoff}.png`);
    setNotice({ kind: 'ok', text: '已导出当前图表 PNG。' });
  };

  const handleExportJson = () => {
    const text = exportConfig(state);
    downloadBlob(
      new Blob([text], { type: 'application/json;charset=utf-8' }),
      `screener-config-${cutoff.replaceAll('-', '')}.json`,
    );
    setNotice({ kind: 'ok', text: '已导出配置 JSON（含当前全部视图与条件）。' });
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    try {
      if (file.size > 2_000_000) {
        setNotice({ kind: 'error', text: '导入失败：文件太大（上限 2 MB）。当前视图没有被改动。' });
        return;
      }
      const text = await file.text();
      const parsed = parseImportedConfig(text);
      if (!parsed.ok) {
        setNotice({ kind: 'error', text: `导入失败：${parsed.error}。当前视图没有被改动。` });
        return;
      }
      if (
        !window.confirm(
          `导入会用文件里的 ${parsed.state.views.length} 个视图替换当前的 ${state.views.length} 个视图，继续吗？`,
        )
      ) {
        return;
      }
      setState(parsed.state);
      setManagerOpen(false);
      setNotice({ kind: 'ok', text: `已导入 ${parsed.state.views.length} 个视图。` });
    } catch {
      setNotice({ kind: 'error', text: '导入失败：读取文件出错。当前视图没有被改动。' });
    } finally {
      input.value = '';
    }
  };

  const commitRename = () => {
    const next = renameDraft.trim();
    if (next) apply((s) => renameView(s, view.id, next));
    else setRenameDraft(view.title);
  };

  const thisIndex = (id: IndexId) => view.indices[id];

  return (
    <div className="screener mt-4">
      <div className="mb-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.6rem] border-b border-line-soft pb-[0.95rem]">
        <div className="flex min-w-0 flex-[1_1_420px] flex-nowrap items-center gap-[0.45rem] max-md:basis-full">
          <div
            className="view-tabs flex min-w-0 flex-[1_1_auto] gap-[0.3rem] overflow-x-auto py-[3px] [-webkit-overflow-scrolling:touch] [scrollbar-width:thin]"
            role="group"
            aria-label="视图切换"
          >
            {state.views.map((v) => (
              <button
                key={v.id}
                type="button"
                className={`view-tab max-w-[260px] flex-[0_0_auto] cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap rounded-pill border px-[0.85rem] py-[0.3rem] text-[0.8rem] ${
                  v.id === view.id
                    ? 'border-ink bg-ink font-semibold text-[#f7eed9]'
                    : 'border-line bg-surface text-ink-soft hover:border-gold-line hover:bg-gold-soft hover:text-gold-strong'
                }`}
                aria-pressed={v.id === view.id}
                onClick={() => apply((s) => setActiveView(s, v.id))}
              >
                {v.title}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn btn--outline btn--small"
            aria-expanded={managerOpen}
            aria-controls="view-manager"
            onClick={() => setManagerOpen((o) => !o)}
          >
            {managerOpen ? '收起管理' : '管理视图'}
          </button>
        </div>
        <p className="screener-dateline flex-[0_0_auto] text-[0.74rem] whitespace-nowrap text-muted max-md:w-full max-md:whitespace-normal">
          数据截止 <strong className="font-mono font-semibold text-gold-strong">{cutoff}</strong>
          <span aria-hidden="true"> · </span>
          自动保存于本机浏览器
        </p>
      </div>

      {managerOpen && (
        <section
          id="view-manager"
          className="mt-[0.9rem] flex flex-col gap-3 rounded-[14px] border border-gold-line bg-surface-gold px-[1.05rem] py-4"
          aria-label="管理视图"
        >
          <div className="flex flex-wrap items-end gap-x-[1.2rem] gap-y-[0.7rem]">
            <label className="flex min-w-0 flex-[1_1_250px] flex-col gap-1">
              <span className="text-[0.72rem] text-muted">当前视图改名</span>
              <input
                className="text-input min-h-10 w-full rounded-[10px] border border-line bg-surface px-[0.7rem] text-ink focus:border-gold-line"
                type="text"
                maxLength={80}
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
            </label>
            <div className="flex flex-wrap items-center gap-[0.4rem] max-md:w-full max-md:[&>button]:flex-[1_1_auto]">
              <button type="button" className="btn btn--primary btn--small" onClick={() => apply(addView)}>
                ＋ 新增视图
              </button>
              <button
                type="button"
                className="btn btn--outline btn--small"
                onClick={() => apply((s) => duplicateAt(s, view.id))}
              >
                复制当前
              </button>
              <button
                type="button"
                className="btn btn--outline btn--small"
                disabled={state.views.findIndex((v) => v.id === view.id) === 0}
                onClick={() => apply((s) => moveView(s, view.id, -1))}
              >
                上移
              </button>
              <button
                type="button"
                className="btn btn--outline btn--small"
                disabled={state.views.findIndex((v) => v.id === view.id) === state.views.length - 1}
                onClick={() => apply((s) => moveView(s, view.id, 1))}
              >
                下移
              </button>
              <button
                type="button"
                className="btn btn--danger btn--small"
                disabled={state.views.length <= 1}
                title={state.views.length <= 1 ? '至少保留一个视图' : undefined}
                onClick={() => {
                  if (window.confirm(`删除视图「${view.title}」？`)) apply((s) => removeView(s, view.id));
                }}
              >
                删除
              </button>
            </div>
          </div>

          <div className="flex flex-col items-start gap-2">
            <div className="flex flex-wrap items-center gap-[0.4rem] max-md:w-full max-md:[&>button]:flex-[1_1_auto]">
              <button type="button" className="btn btn--outline btn--small" onClick={handleExportJson}>
                导出配置 JSON
              </button>
              <button
                type="button"
                className="btn btn--outline btn--small"
                onClick={() => fileInputRef.current?.click()}
              >
                导入配置 JSON
              </button>
              <input
                ref={fileInputRef}
                className="visually-hidden"
                type="file"
                accept="application/json,.json"
                aria-label="选择要导入的配置 JSON 文件"
                onChange={handleImportFile}
              />
              <span className="mx-[0.2rem] h-6 w-px bg-line max-md:hidden" aria-hidden="true" />
              <button
                type="button"
                className="btn btn--outline btn--small"
                onClick={() => {
                  if (window.confirm('恢复默认预置会丢弃当前全部视图的修改，继续吗？')) {
                    setState(createDefaultState());
                    setNotice({ kind: 'ok', text: '已恢复三个默认预置视图。' });
                  }
                }}
              >
                恢复默认预置
              </button>
            </div>
            <p className="text-[0.72rem] leading-[1.75] text-muted">
              视图、条件与当前视图会自动存到本机浏览器（刷新不丢）；导出 JSON 可备份或迁移到别的设备。
            </p>
          </div>
        </section>
      )}

      {notice && (
        <p
          className={`screener-notice mt-[0.8rem] rounded-[10px] border px-[0.85rem] py-2 text-[0.8rem] leading-[1.65] ${
            notice.kind === 'ok'
              ? 'border-gold-line bg-[#f6f1df] text-gold-strong'
              : notice.kind === 'error'
                ? 'border-[#e3c2b8] bg-up-bg text-[#7e2f25]'
                : 'border-line-soft bg-surface-soft text-ink-soft'
          }`}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      )}
      {!storageOk && (
        <p className="screener-notice mt-[0.8rem] rounded-[10px] border border-[#e3c2b8] bg-up-bg px-[0.85rem] py-2 text-[0.8rem] leading-[1.65] text-[#7e2f25]" role="alert">
          当前浏览器无法写入本地存储，刷新后改动可能丢失。
        </p>
      )}

      <section className="mt-[1.9rem]" aria-labelledby="screener-index-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem]">
          <h2 id="screener-index-title" className="text-[1.45rem]">指数与均线</h2>
          <p className="text-[0.85rem] text-muted">内置日线 · 勾选要参与条件的 EMA / MA</p>
        </div>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          {INDEX_ORDER.map((id) => {
            const cfg = thisIndex(id);
            return (
              <fieldset
                key={id}
                className={`min-w-0 rounded-[16px] border border-line bg-surface px-[0.95rem] pt-[0.8rem] pb-[0.95rem] ${
                  cfg.enabled ? '' : 'border-dashed bg-[rgba(255,253,248,0.5)]'
                }`}
              >
                <legend className="mb-[0.35rem] flex w-full items-center justify-between p-0">
                  <label className="inline-flex min-h-[38px] cursor-pointer items-center gap-[0.55rem] font-serif text-[1.15rem]">
                    <input
                      type="checkbox"
                      checked={cfg.enabled}
                      onChange={(e) =>
                        apply((s) => setIndexEnabled(s, view.id, id, e.target.checked))
                      }
                    />
                    <span>{INDEX_META[id].name}</span>
                  </label>
                  <span className="text-[0.68rem] text-muted">
                    {cfg.enabled ? '启用' : '未启用'}
                  </span>
                </legend>
                <div className="flex flex-col gap-[0.3rem]">
                  {FAMILIES.map((family: Family) => (
                    <div className="flex items-start gap-[0.4rem]" key={family}>
                      <p className="m-0 flex-[0_0_2.5rem] pt-2 font-mono text-[0.68rem] text-gold-strong">{family.toUpperCase()}</p>
                      <ul
                        className={`m-0 flex list-none flex-wrap gap-1 p-0 ${
                          cfg.enabled ? '' : 'opacity-[0.66]'
                        }`}
                      >
                        {PERIODS.map((period) => (
                          <li key={period}>
                            <label className="inline-flex min-h-[34px] cursor-pointer items-center gap-[0.2rem] rounded-pill border border-line-soft bg-surface-soft px-2 py-[0.15rem] font-mono text-[0.76rem] text-ink-soft has-checked:border-gold-line has-checked:bg-gold-soft has-checked:text-gold-strong max-md:min-h-[38px] [&>input]:m-0 [&>input]:h-3.5 [&>input]:w-3.5">
                              <input
                                type="checkbox"
                                checked={cfg.selection[family].includes(period)}
                                aria-label={`${INDEX_META[id].shortName} ${family.toUpperCase()}${period}`}
                                onChange={() =>
                                  apply((s) => togglePeriod(s, view.id, id, family, period))
                                }
                              />
                              <span>{period}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </fieldset>
            );
          })}
        </div>
      </section>

      <section className="mt-[1.9rem]" aria-labelledby="screener-mode-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem]">
          <h2 id="screener-mode-title" className="text-[1.45rem]">统计方式</h2>
          <p className="text-[0.85rem] text-muted">切换时各自的条件都保留</p>
        </div>
        <div className="grid grid-cols-[1.15fr_1fr] gap-3 max-tab:grid-cols-1">
          <div className="min-w-0 rounded-[14px] border border-line-soft bg-surface px-[0.95rem] py-[0.8rem]">
            <div className="inline-flex rounded-pill border border-line bg-surface-soft p-[3px]" role="group" aria-label="统计方式">
              <button
                type="button"
                className={`min-h-[38px] cursor-pointer rounded-pill border-0 px-[0.9rem] py-[0.3rem] text-[0.82rem] ${
                  view.mode === 'separate'
                    ? 'bg-ink font-semibold text-[#f7eed9]'
                    : 'bg-transparent text-ink-soft'
                }`}
                aria-pressed={view.mode === 'separate'}
                onClick={() => apply((s) => setMode(s, view.id, 'separate'))}
              >
                分别统计
              </button>
              <button
                type="button"
                className={`min-h-[38px] cursor-pointer rounded-pill border-0 px-[0.9rem] py-[0.3rem] text-[0.82rem] ${
                  view.mode === 'mixed'
                    ? 'bg-ink font-semibold text-[#f7eed9]'
                    : 'bg-transparent text-ink-soft'
                }`}
                aria-pressed={view.mode === 'mixed'}
                onClick={() => apply((s) => setMode(s, view.id, 'mixed'))}
              >
                混合筛选
              </button>
            </div>
            <p className="mt-2 text-[0.74rem] leading-[1.75] text-muted">
              分别统计：每个启用指数独立判断、各自累加交易日。<br />
              混合筛选：同一视图内所有条件合并，同一交易日一起判断；只统计条件引用到的指数共同有行情的日期。
            </p>
          </div>

          <div className="min-w-0 rounded-[14px] border border-line-soft bg-surface px-[0.95rem] py-[0.8rem]">
            <p className="mb-[0.3rem] text-[0.72rem] text-muted">满足方式</p>
            {view.mode === 'mixed' ? (
              <label className="mt-[0.3rem] flex items-center gap-[0.55rem] text-[0.82rem]">
                <span className="visually-hidden">混合条件的满足方式</span>
                <select
                  className="max-w-full min-h-[38px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line"
                  value={view.mixed.logic}
                  onChange={(e) =>
                    apply((s) => setMixedLogic(s, view.id, e.target.value === 'or' ? 'or' : 'and'))
                  }
                >
                  <option value="and">全部满足</option>
                  <option value="or">任一满足</option>
                </select>
              </label>
            ) : enabledOrdered.length ? (
              enabledOrdered.map((id) => (
                <label className="mt-[0.3rem] flex items-center gap-[0.55rem] text-[0.82rem]" key={id}>
                  <span>{INDEX_META[id].shortName}</span>
                  <select
                    className="max-w-full min-h-[38px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line"
                    value={thisIndex(id).logic}
                    aria-label={`${INDEX_META[id].name}条件的满足方式`}
                    onChange={(e) =>
                      apply((s) =>
                        setIndexLogic(s, view.id, id, e.target.value === 'or' ? 'or' : 'and'),
                      )
                    }
                  >
                    <option value="and">全部满足</option>
                    <option value="or">任一满足</option>
                  </select>
                </label>
              ))
            ) : (
              <p className="mt-2 text-[0.74rem] leading-[1.75] text-muted">先启用一个指数。</p>
            )}
          </div>
        </div>
      </section>

      <section className="mt-[1.9rem]" aria-labelledby="screener-condition-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem]">
          <h2 id="screener-condition-title" className="text-[1.45rem]">筛选条件</h2>
          <p className="text-[0.85rem] text-muted">只有勾选的均线才会出现在下拉框里</p>
        </div>

        {view.mode === 'separate' ? (
          enabledOrdered.length ? (
            enabledOrdered.map((id) => {
              const cfg = thisIndex(id);
              const conditions = getValidConditions(cfg);
              const tokens = tokensForIndex(cfg);
              return (
                <section
                  className="mt-3 rounded-[14px] border border-line-soft bg-surface px-[0.95rem] py-[0.8rem] max-md:p-3"
                  key={id}
                  aria-label={`${INDEX_META[id].name}条件`}
                >
                  <header className="condition-card__head mb-2 flex items-baseline justify-between gap-2">
                    <h3 className="m-0 text-[1.05rem]">{INDEX_META[id].name} · 条件</h3>
                    <span className="text-[0.7rem] text-muted">{conditions.length} 条</span>
                  </header>
                  {conditions.length === 0 ? (
                    <p className="py-[0.35rem] text-[0.82rem] leading-[1.75] text-muted">还没有条件。勾选均线后点「添加条件」。</p>
                  ) : (
                    <ol className="condition-list m-0 flex list-none flex-col gap-[0.35rem] p-0">
                      {conditions.map((c, ci) => (
                        <li
                          className="condition-row flex flex-nowrap items-center gap-[0.3rem] max-md:grid max-md:grid-cols-[minmax(0,1fr)_58px_minmax(0,1fr)_38px]"
                          key={c.id}
                        >
                          <select
                            className="min-w-0 max-w-full flex-[1_1_0] max-h-none min-h-[38px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line max-md:w-full"
                            aria-label={`${INDEX_META[id].name} 第 ${ci + 1} 条条件：左侧`}
                            value={c.left}
                            onChange={(e) =>
                              apply((s) =>
                                patchIndexCondition(s, view.id, id, c.id, { left: e.target.value }),
                              )
                            }
                          >
                            {tokens.map((t) => (
                              <option key={t} value={t}>{tokenLabel(t)}</option>
                            ))}
                          </select>
                          <select
                            className="min-w-0 max-w-full min-h-[38px] flex-[0_0_58px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line max-md:w-full"
                            aria-label={`${INDEX_META[id].name} 第 ${ci + 1} 条条件：比较符`}
                            value={c.op}
                            onChange={(e) =>
                              apply((s) =>
                                patchIndexCondition(s, view.id, id, c.id, { op: e.target.value as Op }),
                              )
                            }
                          >
                            {OP_KEYS.map((op) => <option key={op} value={op}>{OP_LABELS[op]}</option>)}
                          </select>
                          <select
                            className="min-w-0 max-w-full flex-[1_1_0] min-h-[38px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line max-md:w-full"
                            aria-label={`${INDEX_META[id].name} 第 ${ci + 1} 条条件：右侧`}
                            value={c.right}
                            onChange={(e) =>
                              apply((s) =>
                                patchIndexCondition(s, view.id, id, c.id, { right: e.target.value }),
                              )
                            }
                          >
                            {tokens.map((t) => (
                              <option key={t} value={t}>{tokenLabel(t)}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="h-[38px] w-[38px] flex-[0_0_38px] cursor-pointer rounded-full border border-line-soft bg-transparent text-[1.1rem] leading-none text-muted hover:border-[#d5b5ab] hover:bg-up-bg hover:text-[#8c392d]"
                            aria-label={`删除 ${INDEX_META[id].name} 第 ${ci + 1} 条条件`}
                            onClick={() => apply((s) => removeIndexCondition(s, view.id, id, c.id))}
                          >
                            ×
                          </button>
                        </li>
                      ))}
                    </ol>
                  )}
                  <div className="mt-[0.6rem] flex flex-wrap items-center gap-x-[0.75rem] gap-y-2">
                    <button
                      type="button"
                      className="btn btn--outline btn--small"
                      disabled={tokens.length < 2}
                      title={tokens.length < 2 ? '请先勾选至少一条均线' : '在末尾添加一条比较条件'}
                      onClick={() => apply((s) => addIndexCondition(s, view.id, id))}
                    >
                      ＋ 添加条件
                    </button>
                  </div>
                </section>
              );
            })
          ) : (
            <p className="py-[0.35rem] text-[0.82rem] leading-[1.75] text-muted">还没有启用的指数。请回到上方勾选上证指数或创业板指。</p>
          )
        ) : (
          <section
            className="mt-3 rounded-[14px] border border-line-soft bg-surface px-[0.95rem] py-[0.8rem] max-md:p-3"
            aria-label="混合条件"
          >
            <header className="condition-card__head mb-2 flex items-baseline justify-between gap-2">
              <h3 className="m-0 text-[1.05rem]">混合条件 · 可跨指数比较</h3>
              <span className="text-[0.7rem] text-muted">{getValidMixedConditions(view).length} 条</span>
            </header>
            {getValidMixedConditions(view).length === 0 ? (
              <p className="py-[0.35rem] text-[0.82rem] leading-[1.75] text-muted">还没有混合条件。勾选指数与均线后点「添加条件」。</p>
            ) : (
              <ol className="condition-list m-0 flex list-none flex-col gap-[0.35rem] p-0">
                {getValidMixedConditions(view).map((c, ci) => (
                  <li
                    className="condition-row flex flex-nowrap items-center gap-[0.3rem] max-md:grid max-md:grid-cols-[minmax(0,1fr)_58px_minmax(0,1fr)_38px]"
                    key={c.id}
                  >
                    <select
                      className="min-w-0 max-w-full flex-[1_1_0] min-h-[38px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line max-md:w-full"
                      aria-label={`混合条件第 ${ci + 1} 条：左侧`}
                      value={c.left}
                      onChange={(e) =>
                        apply((s) =>
                          patchMixedCondition(s, view.id, c.id, { left: e.target.value }),
                        )
                      }
                    >
                      {mixedGroups.map((g) => (
                        <optgroup key={g.id} label={g.label}>
                          {g.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </optgroup>
                      ))}
                    </select>
                    <select
                      className="min-w-0 max-w-full min-h-[38px] flex-[0_0_58px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line max-md:w-full"
                      aria-label={`混合条件第 ${ci + 1} 条：比较符`}
                      value={c.op}
                      onChange={(e) =>
                        apply((s) =>
                          patchMixedCondition(s, view.id, c.id, { op: e.target.value as Op }),
                        )
                      }
                    >
                      {OP_KEYS.map((op) => <option key={op} value={op}>{OP_LABELS[op]}</option>)}
                    </select>
                    <select
                      className="min-w-0 max-w-full flex-[1_1_0] min-h-[38px] rounded-[8px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-gold-line max-md:w-full"
                      aria-label={`混合条件第 ${ci + 1} 条：右侧`}
                      value={c.right}
                      onChange={(e) =>
                        apply((s) =>
                          patchMixedCondition(s, view.id, c.id, { right: e.target.value }),
                        )
                      }
                    >
                      {mixedGroups.map((g) => (
                        <optgroup key={g.id} label={g.label}>
                          {g.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </optgroup>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="h-[38px] w-[38px] flex-[0_0_38px] cursor-pointer rounded-full border border-line-soft bg-transparent text-[1.1rem] leading-none text-muted hover:border-[#d5b5ab] hover:bg-up-bg hover:text-[#8c392d]"
                      aria-label={`删除混合条件第 ${ci + 1} 条`}
                      onClick={() => apply((s) => removeMixedCondition(s, view.id, c.id))}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ol>
            )}
            <div className="mt-[0.6rem] flex flex-wrap items-center gap-x-[0.75rem] gap-y-2">
              <button
                type="button"
                className="btn btn--outline btn--small"
                disabled={mixedTokens.length < 2}
                title={mixedTokens.length < 2 ? '请先启用指数并勾选至少一条均线' : '在末尾添加一条混合条件'}
                onClick={() => apply((s) => addMixedCondition(s, view.id))}
              >
                ＋ 添加条件
              </button>
              <p className="m-0 max-w-[58ch] text-[0.72rem] leading-[1.7] text-muted">只统计条件引用到的指数共同有行情的日期；没被引用的指数不参与。</p>
            </div>
          </section>
        )}
      </section>

      <div className="mt-[1.8rem] flex flex-wrap items-center gap-[0.45rem] [&>button]:min-h-11 max-md:[&>button]:flex-[1_1_auto]" role="group" aria-label="筛选台操作">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!canBullish}
          title="按当前勾选的 EMA / MA 生成「收盘价 > 短周期 > … > 长周期」，替换已有条件"
          onClick={handleBullish}
        >
          一键多头排列
        </button>
        <button type="button" className="btn btn--outline" disabled={!canExport} onClick={handleCsv}>
          导出 CSV
        </button>
        <button type="button" className="btn btn--outline" disabled={!canExport} onClick={handlePng}>
          导出 PNG
        </button>
      </div>

      <section className="mt-[1.9rem]" aria-labelledby="screener-chart-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem]">
          <h2 id="screener-chart-title" className="text-[1.45rem]">年度满足天数</h2>
          <p className="text-[0.85rem] text-muted">按自然年统计 · 折线图</p>
        </div>
        {result.series.length > 0 && chartOption ? (
          <>
            <p className="chart-summary text-[0.84rem] leading-[1.8] text-ink-soft" aria-live="polite">{describeResultForAria(result)}</p>
            <EChart
              option={chartOption}
              className="mt-[0.35rem] h-[360px] max-md:h-[290px]"
              ariaLabel={`年度满足天数折线图。${describeResultForAria(result)}`}
              onReady={(chart) => {
                chartRef.current = chart;
              }}
            />
            <p className="mt-[0.4rem] text-[0.72rem] leading-[1.7] text-faint">
              未满年以 * 标注。当前数据截至 {cutoff}；空值 / 无数据的年份不画 0（折线断开）。
            </p>
          </>
        ) : (
          <div
            className="m-0 rounded-[14px] border border-dashed border-line bg-[rgba(255,253,248,0.5)] px-4 py-6 text-center text-[0.82rem] leading-[1.8] text-muted"
            role="status"
          >
            <p className="mb-1 font-serif text-[1.15rem] text-ink-soft">还没有可统计的结果</p>
            <p>请确认：至少启用一个指数，勾选均线，并有一条有效的条件。</p>
          </div>
        )}
      </section>

      <section className="mt-[1.9rem]" aria-labelledby="screener-table-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem]">
          <h2 id="screener-table-title" className="text-[1.45rem]">年度明细</h2>
          <p className="text-[0.85rem] text-muted">当前视图 · 单位：天</p>
        </div>
        {result.years.length > 0 ? (
          <div
            className="max-w-full overflow-x-auto rounded-[14px] border border-line bg-surface focus-visible:outline-offset-2 [-webkit-overflow-scrolling:touch]"
            tabIndex={0}
            role="region"
            aria-label="年度明细表，可横向滚动"
          >
            <table className="w-full min-w-[420px] border-separate border-spacing-0 text-[0.82rem] tabular-nums">
              <caption className="visually-hidden">
                当前视图各年度满足条件的交易日天数
              </caption>
              <thead>
                <tr>
                  <th
                    scope="col"
                    className="sticky top-0 left-0 z-[3] border-r border-b border-line-soft bg-surface-gold px-[0.7rem] py-[0.46rem] text-left text-[0.75rem] font-semibold whitespace-nowrap"
                  >
                    年份
                  </th>
                  {result.series.map((s) => (
                    <th
                      scope="col"
                      key={s.id}
                      className="sticky top-0 z-[1] border-b border-line-soft bg-surface-gold px-[0.7rem] py-[0.46rem] text-right text-[0.75rem] font-semibold whitespace-nowrap"
                    >
                      {s.name}（天）
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="[&>tr:nth-child(even)>td]:bg-[rgba(248,244,234,0.55)] [&>tr:last-child>th]:border-b-0 [&>tr:last-child>td]:border-b-0">
                {result.years.map((year, yi) => (
                  <tr key={year}>
                    <th
                      scope="row"
                      className="sticky left-0 z-[2] border-r border-b border-line-soft bg-surface px-[0.7rem] py-[0.46rem] text-left font-mono text-[0.76rem] font-semibold whitespace-nowrap text-ink-soft"
                    >
                      {yearText(year)}
                    </th>
                    {result.series.map((s) => (
                      <td
                        key={s.id}
                        className={`border-b border-line-soft px-[0.7rem] py-[0.46rem] text-right whitespace-nowrap ${
                          s.data[yi] === null ? 'text-faint' : ''
                        }`}
                      >
                        {s.data[yi] === null ? '—' : s.data[yi]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th
                    scope="row"
                    className="sticky left-0 z-[2] border-t-2 border-r border-b-0 border-gold-line border-r-line-soft bg-surface-gold px-[0.7rem] py-[0.46rem] text-left font-semibold whitespace-nowrap"
                  >
                    合计
                  </th>
                  {result.series.map((s) => (
                    <td
                      key={s.id}
                      className="border-t-2 border-b-0 border-gold-line bg-surface-gold px-[0.7rem] py-[0.46rem] text-right font-semibold whitespace-nowrap"
                    >
                      {s.total}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th
                    scope="row"
                    className="sticky left-0 z-[2] border-t-2 border-r border-b-0 border-gold-line border-r-line-soft bg-surface-gold px-[0.7rem] py-[0.46rem] text-left font-semibold whitespace-nowrap"
                  >
                    峰值
                  </th>
                  {result.series.map((s) => (
                    <td
                      key={s.id}
                      className="border-t-2 border-b-0 border-gold-line bg-surface-gold px-[0.7rem] py-[0.46rem] text-right font-semibold whitespace-nowrap"
                    >
                      {s.peakYear === null ? '—' : `${s.peakCount}（${s.peakYear} 年）`}
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <p className="m-0 rounded-[14px] border border-dashed border-line bg-[rgba(255,253,248,0.5)] px-4 py-6 text-center text-[0.82rem] leading-[1.8] text-muted">当前没有可统计的年度数据。</p>
        )}
        {showPartialStar && result.years.includes(partialYear) && (
          <p className="mt-[0.6rem] text-[0.74rem] text-muted">* {partialYear} 年未满年（数据截至 {cutoff}）。</p>
        )}
      </section>

      <p className="mt-[1.8rem] text-[0.72rem] leading-[1.75] text-faint">
        一期 · 数据随站内置，条件与统计都在你的浏览器里计算，不上传任何内容。视图只保存在本机浏览器。
      </p>
    </div>
  );
}
