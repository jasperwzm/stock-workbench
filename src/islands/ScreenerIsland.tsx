import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import type { EChartsCoreOption, EChartsType } from 'echarts/core';
import EChart from './EChart';
import { useTheme } from './useTheme';
import shSnapshotUrl from '../../data/snapshots/screener/sh000001.json?url';
import szSnapshotUrl from '../../data/snapshots/screener/sz399006.json?url';
import { chartPalette, seriesColor, type ChartPalette } from '../lib/theme';
import {
  buildDataZoom,
  clampChartWindow,
  latestChartWindow,
  windowFromZoomEvent,
  zoomChartWindow,
  type ChartWindow,
} from '../lib/chart-zoom';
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
  addMissingPresets,
  createDefaultState,
  exportConfig,
  getActiveView,
  parseImportedConfig,
  parseStoredConfig,
} from '../lib/screener/config';
import { ApiClientError, apiRequest } from '../lib/api';
import {
  SYNC_META_KEY,
  adoptCloudSnapshot,
  applySyncResult,
  buildMergePreview,
  buildSyncRequest,
  createGenerationBackupPayload,
  createSyncMeta,
  hasPendingConflicts,
  isPristineDefaultState,
  parseSyncMeta,
  planFirstMerge,
  resolveConflict,
  serializeSyncMeta,
  type MergeChoice,
  type MergePreview,
  type SyncApplyResult,
  type SyncMeta,
  type SyncSnapshot,
} from '../lib/screener/sync';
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
  cutoff: string;
}

interface Notice {
  kind: 'ok' | 'error' | 'info';
  text: string;
}

interface MeResponse {
  ok: true;
  authenticated: boolean;
  configured: boolean;
  expiresAt?: string;
}

interface LoginResponse {
  ok: true;
  authenticated: true;
  expiresAt: string;
}

type SyncStatus = 'local' | 'syncing' | 'synced' | 'error' | 'conflict' | 'preview';

interface AuthState {
  loading: boolean;
  authenticated: boolean;
  configured: boolean;
}

function formatTime(ts: number | null): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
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

const MIN_SCREENER_VISIBLE_YEARS = 3;

function yearLabels(result: YearlyResult, cutoff: string): string[] {
  const partialYear = Number(cutoff.slice(0, 4));
  const isPartial = cutoff < `${partialYear}-12-31`;
  return result.years.map((y) => (isPartial && y === partialYear ? `${y}*` : String(y)));
}

function buildChartOption(
  result: YearlyResult,
  cutoff: string,
  palette: ChartPalette,
  window: ChartWindow,
): EChartsCoreOption {
  const labels = yearLabels(result, cutoff);

  return {
    animationDuration: 320,
    animationDurationUpdate: 200,
    textStyle: {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      color: palette.text,
    },
    color: result.series.map((s) => seriesColor(palette, s)),
    legend: {
      show: result.series.length > 1,
      top: 0,
      left: 0,
      itemWidth: 18,
      itemHeight: 4,
      itemGap: 18,
      icon: 'roundRect',
      textStyle: { color: palette.text, fontSize: 12 },
    },
    grid: {
      left: 46,
      right: 14,
      top: result.series.length > 1 ? 40 : 18,
      bottom: 74,
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: palette.tooltipBg,
      borderWidth: 0,
      padding: 0,
      textStyle: { color: palette.tooltipFg, fontSize: 12 },
      extraCssText: 'border-radius:12px;padding:11px 13px;',
      axisPointer: { type: 'line', lineStyle: { color: palette.axis, type: 'dashed' } },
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
      axisLine: { lineStyle: { color: palette.axis } },
      axisTick: { show: false },
      axisLabel: { color: palette.text, fontSize: 11, hideOverlap: true, margin: 12 },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      minInterval: 1,
      name: '天',
      nameGap: 15,
      nameTextStyle: { color: palette.text, fontSize: 11 },
      axisLabel: { color: palette.text, fontSize: 11 },
      splitLine: { lineStyle: { color: palette.grid, type: 'dashed' } },
    },
    dataZoom: buildDataZoom(palette, window, result.years.length, {
      minVisible: MIN_SCREENER_VISIBLE_YEARS,
    }),
    series: result.series.map((s) => {
      const color = seriesColor(palette, s);
      return {
        name: s.name,
        type: 'line',
        data: s.data,
        connectNulls: false,
        showSymbol: true,
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { color, width: 2.4, cap: 'round', join: 'round' },
        itemStyle: { color, borderColor: palette.surface, borderWidth: 1.4 },
        emphasis: { focus: 'series' },
        areaStyle:
          result.series.length === 1 ? { color: hexToRgba(color, 0.09) } : undefined,
      };
    }),
    aria: { enabled: true, description: describeResultForAria(result) },
  };
}

export default function ScreenerIsland({ cutoff }: Props) {
  const [snapshots, setSnapshots] = useState<Record<IndexId, RawIndexSnapshot> | null>(null);
  const [dataError, setDataError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const load = async (url: string): Promise<RawIndexSnapshot> => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as RawIndexSnapshot;
    };
    Promise.all([load(shSnapshotUrl), load(szSnapshotUrl)])
      .then(([sh, sz]) => {
        if (!cancelled) setSnapshots({ sh, sz });
      })
      .catch(() => {
        if (!cancelled) setDataError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const datasets = useMemo(() => (snapshots ? buildDatasets(snapshots) : null), [snapshots]);

  const [state, setState] = useState<ScreenerState | null>(null);
  const [metaState, setMetaState] = useState<SyncMeta>(() => createSyncMeta());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [storageOk, setStorageOk] = useState(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const [chartEager, setChartEager] = useState(false);
  const pendingPngRef = useRef(false);

  const stateRef = useRef<ScreenerState | null>(null);
  const metaRef = useRef<SyncMeta>(createSyncMeta());
  const [auth, setAuthState] = useState<AuthState>({
    loading: true,
    authenticated: false,
    configured: true,
  });
  const authRef = useRef(auth);
  const setAuth = (next: AuthState) => {
    authRef.current = next;
    setAuthState(next);
  };
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('local');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<SyncSnapshot | null>(null);
  const [previewChoices, setPreviewChoices] = useState<Record<string, MergeChoice>>({});
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [showLogin, setShowLogin] = useState(false);
  const [loginPassword, setLoginPassword] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const syncInFlightRef = useRef(false);
  const syncQueuedRef = useRef(false);
  const syncTimerRef = useRef<number | null>(null);
  const syncRunRef = useRef<(forcePull?: boolean) => void>(() => {});

  const theme = useTheme();
  const palette = chartPalette(theme);
  const view = state ? getActiveView(state) : null;
  const result = useMemo<YearlyResult | null>(
    () => (view && datasets ? evaluateView(view, datasets) : null),
    [view, datasets],
  );
  const [chartZoom, setChartZoom] = useState<ChartWindow | null>(null);
  const totalChartYears = result?.years.length ?? 0;
  const activeChartWindow = useMemo<ChartWindow | null>(() => {
    if (totalChartYears <= 0) return null;
    return clampChartWindow(
      chartZoom ?? { start: 0, end: totalChartYears - 1 },
      totalChartYears,
      MIN_SCREENER_VISIBLE_YEARS,
    );
  }, [chartZoom, totalChartYears]);
  const chartWindowRef = useRef<ChartWindow | null>(activeChartWindow);
  chartWindowRef.current = activeChartWindow;
  const totalChartYearsRef = useRef(totalChartYears);
  totalChartYearsRef.current = totalChartYears;
  const chartOption = useMemo(
    () =>
      result && result.series.length && chartWindowRef.current
        ? buildChartOption(result, cutoff, palette, chartWindowRef.current)
        : null,
    [result, cutoff, palette],
  );
  const applyChartWindow = useCallback((next: ChartWindow | null) => {
    const total = totalChartYearsRef.current;
    if (!next || total <= 0) return;
    const clamped = clampChartWindow(next, total, MIN_SCREENER_VISIBLE_YEARS);
    if (!clamped) return;
    const existing = chartWindowRef.current;
    if (existing && existing.start === clamped.start && existing.end === clamped.end) return;
    chartWindowRef.current = clamped;
    setChartZoom(clamped);
    chartRef.current?.dispatchAction({
      type: 'dataZoom',
      startValue: clamped.start,
      endValue: clamped.end,
    });
  }, []);
  const handleChartZoom = useCallback(
    (params: unknown) => {
      const total = totalChartYearsRef.current;
      const next = windowFromZoomEvent(params, total, MIN_SCREENER_VISIBLE_YEARS);
      if (next) applyChartWindow(next);
    },
    [applyChartWindow],
  );
  const chartZoomHandlerRef = useRef<((params: unknown) => void) | null>(null);

  const updateMeta = (next: SyncMeta) => {
    metaRef.current = next;
    setMetaState(next);
    try {
      window.localStorage.setItem(SYNC_META_KEY, serializeSyncMeta(next));
    } catch {
      setStorageOk(false);
    }
  };

  const commitSyncResult = (applied: SyncApplyResult) => {
    stateRef.current = applied.state;
    setState(applied.state);
    updateMeta(applied.meta);
  };

  const setLocalState = (next: ScreenerState) => {
    stateRef.current = next;
    setState(next);
  };

  const scheduleSyncSoon = () => {
    if (!authRef.current.authenticated) return;
    if (hasPendingConflicts(metaRef.current)) {
      setSyncStatus('conflict');
      return;
    }
    if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null;
      const cur = stateRef.current;
      const meta = metaRef.current;
      if (!cur || hasPendingConflicts(meta)) return;
      if (!meta.hasSynced) {
        syncRunRef.current();
        return;
      }
      const built = buildSyncRequest(cur, meta);
      if (built.sent.hadChanges) syncRunRef.current();
    }, 700);
  };

  const apply = (updater: (s: ScreenerState) => ScreenerState) => {
    const current = stateRef.current;
    if (!current) return;
    const next = updater(current);
    if (next === current) return;
    setLocalState(next);
    scheduleSyncSoon();
  };

  async function runSync(forcePull = false) {
    if (!authRef.current.authenticated) {
      setSyncStatus('local');
      return;
    }
    if (syncInFlightRef.current) {
      syncQueuedRef.current = true;
      return;
    }
    const current = stateRef.current;
    const meta = metaRef.current;
    if (!current) return;
    if (hasPendingConflicts(meta)) {
      setSyncStatus('conflict');
      return;
    }
    if (!forcePull && meta.hasSynced) {
      const built = buildSyncRequest(current, meta);
      if (!built.sent.hadChanges) return;
    }

    syncInFlightRef.current = true;
    setSyncStatus('syncing');
    setSyncError(null);
    try {
      const curState = stateRef.current!;
      const curMeta = metaRef.current;

      if (!curMeta.hasSynced) {
        const cloud = await apiRequest<SyncSnapshot>('/api/views', { method: 'GET' });
        if (!cloud.initialized) {
          const bootMeta: SyncMeta = { ...curMeta, generation: cloud.generation };
          const built = buildSyncRequest(curState, bootMeta);
          const response = await apiRequest<SyncSnapshot>('/api/views/sync', {
            method: 'POST',
            body: built.request,
          });
          const applied = applySyncResult({
            state: curState,
            meta: bootMeta,
            sent: built.sent,
            snapshot: response,
          });
          commitSyncResult(applied);
          setLastSyncedAt(Date.now());
          setSyncStatus(hasPendingConflicts(applied.meta) ? 'conflict' : 'synced');
          if (applied.events.length > 0) {
            setSyncNotice(applied.events.map((event) => event.message).join(' '));
          }
          return;
        }
        if (isPristineDefaultState(curState)) {
          const adopted = adoptCloudSnapshot(curState, cloud);
          commitSyncResult(adopted);
          setLastSyncedAt(Date.now());
          setSyncStatus('synced');
          return;
        }
        setPreview(cloud);
        setPreviewChoices({});
        setPreviewError(null);
        setSyncStatus('preview');
        return;
      }

      const built = buildSyncRequest(curState, curMeta);
      const response = await apiRequest<SyncSnapshot>('/api/views/sync', {
        method: 'POST',
        body: built.request,
      });

      if (response.status === 'generation_mismatch' || response.generation !== curMeta.generation) {
        const backup = createGenerationBackupPayload(
          curState,
          curMeta.generation,
          response.generation,
          Date.now(),
        );
        try {
          window.localStorage.setItem(backup.key, backup.value);
        } catch {
          setStorageOk(false);
        }
        const adopted = adoptCloudSnapshot(curState, response);
        commitSyncResult(adopted);
        setPreview(null);
        setLastSyncedAt(Date.now());
        setSyncStatus('synced');
        setSyncNotice(
          `云端数据已恢复（同步代次 ${curMeta.generation} → ${response.generation}）；恢复前的本机视图已先另存到浏览器存储（${backup.key}）。`,
        );
        return;
      }

      const applied = applySyncResult({
        state: curState,
        meta: curMeta,
        sent: built.sent,
        snapshot: response,
      });
      commitSyncResult(applied);
      setLastSyncedAt(Date.now());
      if (applied.events.length > 0) {
        setSyncNotice(applied.events.map((event) => event.message).join(' '));
      }
      setSyncStatus(hasPendingConflicts(applied.meta) ? 'conflict' : 'synced');
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 401) {
        setAuth({
          loading: false,
          authenticated: false,
          configured: authRef.current.configured,
        });
        setPreview(null);
        setSyncStatus('local');
        setSyncNotice('登录已过期，请重新登录；本机视图没有被改动。');
      } else {
        setSyncStatus('error');
        setSyncError(
          error instanceof Error ? error.message : '同步失败，本机视图已保留，请检查网络后重试。',
        );
      }
    } finally {
      syncInFlightRef.current = false;
      if (syncQueuedRef.current) {
        syncQueuedRef.current = false;
        if (!hasPendingConflicts(metaRef.current)) {
          window.setTimeout(() => syncRunRef.current(forcePull), 0);
        }
      }
    }
  }
  syncRunRef.current = (forcePull = false) => {
    void runSync(forcePull);
  };

  useEffect(() => {
    try {
      const storedMeta = parseSyncMeta(window.localStorage.getItem(SYNC_META_KEY));
      metaRef.current = storedMeta;
      setMetaState(storedMeta);
      const parsed = parseStoredConfig(window.localStorage.getItem(STORAGE_KEY));
      const initial = parsed ?? createDefaultState();
      stateRef.current = initial;
      setState(initial);
    } catch {
      const initial = createDefaultState();
      stateRef.current = initial;
      setState(initial);
      setStorageOk(false);
    }

    let cancelled = false;
    (async () => {
      try {
        const me = await apiRequest<MeResponse>('/api/auth/me');
        if (cancelled) return;
        setAuth({
          loading: false,
          authenticated: Boolean(me.authenticated),
          configured: me.configured !== false,
        });
        if (me.authenticated) {
          syncRunRef.current(true);
        } else {
          setSyncStatus('local');
        }
      } catch (error) {
        if (cancelled) return;
        const offline = error instanceof ApiClientError && error.status === 0;
        setAuth({ loading: false, authenticated: false, configured: !offline });
        setSyncStatus('local');
      }
    })();
    return () => {
      cancelled = true;
    };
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
    const trigger = () => {
      if (document.visibilityState === 'hidden') return;
      if (authRef.current.authenticated) syncRunRef.current(true);
    };
    window.addEventListener('online', trigger);
    window.addEventListener('focus', trigger);
    document.addEventListener('visibilitychange', trigger);
    return () => {
      window.removeEventListener('online', trigger);
      window.removeEventListener('focus', trigger);
      document.removeEventListener('visibilitychange', trigger);
      if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setRenameDraft(view?.title ?? '');
  }, [view?.id, view?.title]);

  if (!snapshots || !datasets) {
    return (
      <div className="screener-loading" role={dataError ? 'alert' : 'status'}>
        {dataError ? '指数数据快照加载失败，请检查网络后刷新重试。' : '正在加载指数数据…'}
      </div>
    );
  }

  if (!state || !view || !result) {
    return (
      <div className="screener-loading" role="status">
        正在读取本地视图…
      </div>
    );
  }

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
  const mergePreview: MergePreview | null =
    preview && state ? buildMergePreview(state, preview) : null;
  const pendingList = Object.values(metaState.pending);
  const previewUnresolved =
    mergePreview?.conflicts.filter((item) => !previewChoices[item.id]).length ?? 0;
  const syncStatusText = auth.loading
    ? '检查登录状态…'
    : !auth.authenticated
      ? '仅本机（登录后可跨设备同步）'
      : syncStatus === 'preview'
        ? '等待首次合并确认'
        : syncStatus === 'syncing'
          ? '同步中…'
          : syncStatus === 'conflict'
            ? `有 ${pendingList.length} 个冲突待处理`
            : syncStatus === 'error'
              ? '同步失败（本机修改已保留）'
              : syncStatus === 'synced'
                ? '已同步'
                : '已登录，待同步';

  const handleLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!loginPassword || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      await apiRequest<LoginResponse>('/api/auth/login', {
        method: 'POST',
        body: { password: loginPassword },
      });
      setAuth({ loading: false, authenticated: true, configured: true });
      setLoginPassword('');
      setShowLogin(false);
      setSyncNotice(null);
      syncRunRef.current(true);
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : '登录失败，请稍后再试。');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // 网络失败时仍退出本机登录态；下次请求会由服务端校验 Cookie。
    }
    setAuth({ loading: false, authenticated: false, configured: true });
    setShowLogin(false);
    setPreview(null);
    setSyncStatus('local');
    setSyncNotice(null);
  };

  const handleResolveConflict = (id: string, choice: MergeChoice) => {
    const cur = stateRef.current;
    if (!cur) return;
    const resolved = resolveConflict(cur, metaRef.current, id, choice);
    setLocalState(resolved.state);
    updateMeta(resolved.meta);
    if (resolved.needsSync) {
      syncRunRef.current();
    } else if (hasPendingConflicts(resolved.meta)) {
      setSyncStatus('conflict');
    } else {
      setSyncStatus('synced');
    }
  };

  const handleConfirmMerge = async () => {
    if (!preview || previewBusy) return;
    const cur = stateRef.current;
    if (!cur) return;
    const plan = planFirstMerge(cur, preview, previewChoices);
    if (!plan.ok) {
      setPreviewError(plan.error);
      return;
    }
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const baseMeta = adoptCloudSnapshot(plan.state, preview).meta;
      const response = await apiRequest<SyncSnapshot>('/api/views/sync', {
        method: 'POST',
        body: plan.request,
      });
      if (response.status === 'generation_mismatch' || response.generation !== preview.generation) {
        const backup = createGenerationBackupPayload(
          plan.state,
          preview.generation,
          response.generation,
          Date.now(),
        );
        try {
          window.localStorage.setItem(backup.key, backup.value);
        } catch {
          setStorageOk(false);
        }
        const adopted = adoptCloudSnapshot(plan.state, response);
        commitSyncResult(adopted);
        setPreview(null);
        setLastSyncedAt(Date.now());
        setSyncStatus('synced');
        setSyncNotice('合并前云端同步代次发生变化，已先把本机副本另存到浏览器存储，再采用最新云端快照。');
        return;
      }
      const applied = applySyncResult({
        state: plan.state,
        meta: baseMeta,
        sent: plan.sent,
        snapshot: response,
      });
      commitSyncResult(applied);
      setPreview(null);
      setPreviewChoices({});
      setLastSyncedAt(Date.now());
      if (applied.events.length > 0) {
        setSyncNotice(applied.events.map((event) => event.message).join(' '));
      }
      setSyncStatus(hasPendingConflicts(applied.meta) ? 'conflict' : 'synced');
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 401) {
        setAuth({ loading: false, authenticated: false, configured: true });
        setPreview(null);
        setSyncStatus('local');
        setSyncNotice('登录已过期，请重新登录后再合并；本机视图没有被改动。');
      } else {
        setPreviewError(error instanceof Error ? error.message : '合并同步失败，请稍后再试。');
      }
    } finally {
      setPreviewBusy(false);
    }
  };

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

  const exportPng = () => {
    const chart = chartRef.current;
    if (!chart) {
      setNotice({ kind: 'error', text: '图表还没准备好，稍后再试。' });
      return;
    }
    const dataUrl = chart.getDataURL({
      type: 'png',
      pixelRatio: 2,
      backgroundColor: palette.surface,
    });
    downloadDataUrl(dataUrl, `${safeFilename(view.title)}-年度图-${cutoff}.png`);
    setNotice({ kind: 'ok', text: '已导出当前图表 PNG。' });
  };

  const handlePng = () => {
    if (!canExport) return;
    if (!chartRef.current) {
      pendingPngRef.current = true;
      setChartEager(true);
      setNotice({ kind: 'info', text: '图表正在加载，加载完成后会自动导出 PNG。' });
      return;
    }
    exportPng();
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
      const syncHint = auth.authenticated
        ? '已登录：这些变更会同步到云端；同 id 不同内容会出现冲突让你选择保留哪份。'
        : '当前未登录，只替换本机视图。';
      if (
        !window.confirm(
          `导入会用文件里的 ${parsed.state.views.length} 个视图替换当前的 ${state.views.length} 个视图。${syncHint}继续吗？`,
        )
      ) {
        return;
      }
      apply(() => parsed.state);
      setManagerOpen(false);
      setNotice({
        kind: 'ok',
        text: `已导入 ${parsed.state.views.length} 个视图${auth.authenticated ? '，正在同步到云端。' : '。'}`,
      });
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
      <div className="mb-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.6rem] border-b border-line pb-[0.75rem]">
        <div className="flex min-w-0 flex-[1_1_420px] flex-nowrap items-center gap-[0.45rem] max-md:basis-full">
          <div
            className="view-tabs flex min-w-0 flex-[1_1_auto] gap-[0.15rem] overflow-x-auto py-[1px] [-webkit-overflow-scrolling:touch] [scrollbar-width:thin]"
            role="group"
            aria-label="视图切换"
          >
            {state.views.map((v) => (
              <button
                key={v.id}
                type="button"
                className={`view-tab max-w-[260px] flex-[0_0_auto] cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap rounded-none border-0 border-b-2 px-[0.75rem] py-[0.45rem] text-[0.8rem] ${
                  v.id === view.id
                    ? 'border-ink bg-surface-accent font-semibold text-accent-strong'
                    : 'border-transparent bg-transparent text-ink-soft hover:bg-surface hover:text-accent-strong'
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
          数据截止 <strong className="font-mono font-semibold text-accent-strong">{cutoff}</strong>
          <span aria-hidden="true"> · </span>
          自动保存于本机浏览器
        </p>
      </div>

      <div
        className="screener-sync mt-[0.7rem] flex flex-wrap items-center gap-x-[0.6rem] gap-y-[0.4rem] rounded-[2px] border border-line bg-surface px-[0.85rem] py-[0.55rem] text-[0.76rem] text-ink-soft"
        role="status"
        aria-live="polite"
        data-sync-status={syncStatus}
      >
        <span className="font-semibold text-ink-soft">云端同步：{syncStatusText}</span>
        {syncStatus === 'error' && syncError && (
          <span className="text-danger-strong">{syncError}</span>
        )}
        {auth.authenticated && syncStatus === 'synced' && lastSyncedAt && (
          <span className="text-muted">上次 {formatTime(lastSyncedAt)}</span>
        )}
        {syncStatus === 'error' && (
          <button
            type="button"
            className="btn btn--outline btn--small"
            onClick={() => syncRunRef.current(true)}
          >
            重试
          </button>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-[0.4rem]">
          {auth.loading ? null : auth.authenticated ? (
            <>
              {metaState.hasSynced ? (
                <button
                  type="button"
                  className="btn btn--outline btn--small"
                  disabled={syncStatus === 'syncing'}
                  onClick={() => syncRunRef.current(true)}
                >
                  立即同步
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--outline btn--small"
                  disabled={syncStatus === 'syncing' || syncStatus === 'preview'}
                  onClick={() => syncRunRef.current(true)}
                >
                  开始合并
                </button>
              )}
              <button type="button" className="btn btn--outline btn--small" onClick={handleLogout}>
                退出登录
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn--outline btn--small"
              aria-expanded={showLogin}
              onClick={() => {
                setShowLogin((open) => !open);
                setLoginError(null);
              }}
            >
              {showLogin ? '收起登录' : '登录同步'}
            </button>
          )}
        </span>
      </div>

      {!auth.authenticated && showLogin && (
        <form
          className="mt-[0.6rem] flex flex-wrap items-end gap-x-[0.65rem] gap-y-[0.5rem] rounded-[2px] border border-ink border-l-2 border-l-ink bg-surface-accent px-[0.85rem] py-[0.7rem]"
          onSubmit={handleLogin}
          aria-label="登录以同步视图"
        >
          <label className="flex min-w-[220px] flex-[1_1_260px] flex-col gap-1 text-[0.74rem] text-muted">
            管理员口令
            <input
              className="text-input min-h-10 w-full rounded-[2px] border border-line bg-surface px-[0.7rem] text-ink focus:border-ink"
              type="password"
              name="password"
              autoComplete="current-password"
              value={loginPassword}
              disabled={loginBusy || auth.configured === false}
              onChange={(event) => setLoginPassword(event.target.value)}
              aria-label="管理员口令"
            />
          </label>
          <button
            type="submit"
            className="btn btn--primary btn--small"
            disabled={loginBusy || !loginPassword || auth.configured === false}
          >
            {loginBusy ? '登录中…' : '登录'}
          </button>
          <button
            type="button"
            className="btn btn--outline btn--small"
            onClick={() => {
              setShowLogin(false);
              setLoginPassword('');
              setLoginError(null);
            }}
          >
            取消
          </button>
          {auth.configured === false && (
            <p className="m-0 basis-full text-[0.74rem] leading-[1.7] text-muted">
              保存服务尚未配置管理员口令或签名密钥（Worker Secrets），当前只能使用本机视图。
            </p>
          )}
          {loginError && (
            <p className="m-0 basis-full text-[0.76rem] leading-[1.7] text-danger-strong" role="alert">
              {loginError}
            </p>
          )}
        </form>
      )}

      {syncNotice && (
        <p className="screener-sync-notice mt-[0.6rem] rounded-[2px] border border-ink bg-notice px-[0.85rem] py-2 text-[0.78rem] leading-[1.7] text-accent-strong" role="status">
          {syncNotice}
          <button
            type="button"
            className="ml-2 cursor-pointer border-0 bg-transparent text-[0.78rem] text-ink-soft underline"
            onClick={() => setSyncNotice(null)}
          >
            知道了
          </button>
        </p>
      )}

      {pendingList.length > 0 && (
        <section
          className="screener-conflicts mt-[0.7rem] flex flex-col gap-2 rounded-[2px] border border-danger-line border-l-2 border-l-danger bg-up-bg px-[0.95rem] py-[0.75rem]"
          aria-label="同步冲突待处理"
        >
          <h3 className="m-0 text-[0.95rem] text-danger-strong">同步冲突待处理</h3>
          <ul className="m-0 flex list-none flex-col gap-[0.55rem] p-0">
            {pendingList.map((item) => {
              const localTitle = item.local?.title ?? '（本机已删除）';
              const serverTitle =
                item.server?.content?.title ??
                (item.server?.deleted ? '云端已删除' : '云端没有记录');
              const description =
                item.reason === 'deleted'
                  ? `本机改过「${localTitle}」，但它在其他设备已删除。默认保留删除；本机修改已暂存，可随时恢复。`
                  : item.reason === 'unknown'
                    ? `「${localTitle}」在云端突然找不到了；可重新提交本机版本或放弃。`
                    : `「${localTitle}」与云端「${serverTitle}」都被修改过，请明确保留哪份。`;
              return (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-x-[0.7rem] gap-y-[0.4rem] text-[0.8rem] leading-[1.7] text-ink-soft"
                  data-conflict-id={item.id}
                  data-conflict-reason={item.reason}
                >
                  <span className="min-w-[220px] flex-[1_1_320px]">{description}</span>
                  <span className="flex flex-wrap items-center gap-[0.4rem]">
                    <button
                      type="button"
                      className="btn btn--primary btn--small"
                      onClick={() => handleResolveConflict(item.id, 'local')}
                    >
                      {item.reason === 'deleted'
                        ? '恢复该视图'
                        : item.reason === 'unknown'
                          ? '重新提交本机版本'
                          : '保留本机版本'}
                    </button>
                    <button
                      type="button"
                      className="btn btn--outline btn--small"
                      onClick={() => handleResolveConflict(item.id, 'cloud')}
                    >
                      {item.reason === 'deleted'
                        ? '保持删除'
                        : item.reason === 'unknown'
                          ? '放弃本机版本'
                          : '使用云端版本'}
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {preview && mergePreview && (
        <section
          id="merge-preview"
          className="mt-[0.7rem] flex flex-col gap-2 rounded-[2px] border border-ink border-l-2 border-l-ink bg-surface-accent px-[0.95rem] py-[0.8rem]"
          aria-label="首次合并预览"
        >
          <h3 className="m-0 text-[1rem]">首次同步：先确认合并预览</h3>
          <p className="m-0 text-[0.78rem] leading-[1.7] text-ink-soft">
            云端已有 {mergePreview.cloudCount} 个视图，本机有 {mergePreview.localCount} 个。两边独有视图会取并集；相同 id
            但内容不同或一方已删除时，需要在下面明确选择，不会静默覆盖或丢掉任一边。
          </p>
          <ul className="m-0 flex list-none flex-col gap-[0.45rem] p-0">
            {mergePreview.items.map((item) => {
              const title =
                item.local?.title ?? item.server?.content?.title ?? item.id;
              return (
                <li
                  key={item.id}
                  className="rounded-[2px] border border-line bg-surface px-[0.7rem] py-[0.5rem] text-[0.79rem] leading-[1.7] text-ink-soft"
                  data-merge-item={item.id}
                  data-merge-status={item.status}
                >
                  <span className="font-semibold text-ink">{title}</span>
                  {item.status === 'same' && (
                    <span className="ml-2 text-muted">两边一致</span>
                  )}
                  {item.status === 'local-only' && (
                    <span className="ml-2 text-muted">仅本机，合并后上传云端</span>
                  )}
                  {item.status === 'cloud-only' && (
                    <span className="ml-2 text-muted">仅云端，合并后加入本机</span>
                  )}
                  {item.status === 'conflict' && (
                    <div className="mt-[0.35rem] flex flex-wrap items-center gap-x-[0.8rem] gap-y-[0.35rem]">
                      {item.reason === 'deleted' ? (
                        <>
                          <span className="text-muted">本机保留过该视图，但云端已删除：</span>
                          <label className="inline-flex min-h-[34px] cursor-pointer items-center gap-[0.35rem]">
                            <input
                              type="radio"
                              name={`merge-${item.id}`}
                              checked={previewChoices[item.id] === 'local'}
                              onChange={() =>
                                setPreviewChoices((prev) => ({ ...prev, [item.id]: 'local' }))
                              }
                            />
                            恢复本机版本
                          </label>
                          <label className="inline-flex min-h-[34px] cursor-pointer items-center gap-[0.35rem]">
                            <input
                              type="radio"
                              name={`merge-${item.id}`}
                              checked={previewChoices[item.id] === 'cloud'}
                              onChange={() =>
                                setPreviewChoices((prev) => ({ ...prev, [item.id]: 'cloud' }))
                              }
                            />
                            保持云端删除
                          </label>
                        </>
                      ) : (
                        <>
                          <span className="text-muted">本机与云端内容不同：</span>
                          <label className="inline-flex min-h-[34px] cursor-pointer items-center gap-[0.35rem]">
                            <input
                              type="radio"
                              name={`merge-${item.id}`}
                              checked={previewChoices[item.id] === 'local'}
                              onChange={() =>
                                setPreviewChoices((prev) => ({ ...prev, [item.id]: 'local' }))
                              }
                            />
                            保留本机版本
                          </label>
                          <label className="inline-flex min-h-[34px] cursor-pointer items-center gap-[0.35rem]">
                            <input
                              type="radio"
                              name={`merge-${item.id}`}
                              checked={previewChoices[item.id] === 'cloud'}
                              onChange={() =>
                                setPreviewChoices((prev) => ({ ...prev, [item.id]: 'cloud' }))
                              }
                            />
                            使用云端版本（{item.server?.content?.title ?? '—'}）
                          </label>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {previewUnresolved > 0 && (
            <p className="m-0 text-[0.76rem] text-danger-strong" role="alert">
              还有 {previewUnresolved} 个冲突需要选择保留哪份。
            </p>
          )}
          {previewError && (
            <p className="m-0 text-[0.76rem] text-danger-strong" role="alert">
              {previewError}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-[0.45rem]">
            <button
              type="button"
              className="btn btn--primary btn--small"
              disabled={previewBusy || previewUnresolved > 0}
              onClick={handleConfirmMerge}
            >
              {previewBusy ? '合并中…' : '确认合并并同步'}
            </button>
            <button
              type="button"
              className="btn btn--outline btn--small"
              disabled={previewBusy}
              onClick={() => {
                setPreview(null);
                setPreviewError(null);
                setSyncStatus('local');
              }}
            >
              稍后合并（保持本机）
            </button>
          </div>
        </section>
      )}

      {managerOpen && (
        <section
          id="view-manager"
          className="mt-[0.9rem] flex flex-col gap-3 rounded-[2px] border border-ink border-l-2 border-l-ink bg-surface-accent px-[1.05rem] py-4"
          aria-label="管理视图"
        >
          <div className="flex flex-wrap items-end gap-x-[1.2rem] gap-y-[0.7rem]">
            <label className="flex min-w-0 flex-[1_1_250px] flex-col gap-1">
              <span className="text-[0.72rem] text-muted">当前视图改名</span>
              <input
                className="text-input min-h-10 w-full rounded-[2px] border border-line bg-surface px-[0.7rem] text-ink focus:border-ink"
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
                  const next = addMissingPresets(state);
                  if (next === state) {
                    setNotice({
                      kind: 'info',
                      text: '默认预置已齐全；已改过的同名预置与自建视图不会被覆盖或删除。',
                    });
                    return;
                  }
                  apply((s) => addMissingPresets(s));
                  setNotice({
                    kind: 'ok',
                    text: '已补齐缺少的默认预置；自建视图与改过的预置保持不变。',
                  });
                }}
              >
                恢复默认预置
              </button>
              <button
                type="button"
                className="btn btn--danger btn--small"
                onClick={() => {
                  if (
                    window.confirm(
                      '全部重置会删除所有自建视图、丢弃已改动的视图并恢复默认三项预置，继续吗？',
                    ) &&
                    window.confirm(
                      auth.authenticated
                        ? '再次确认：本机与云端都会删掉自建视图（云端保留删除墓碑），继续吗？'
                        : '再次确认：本机上的自建视图与修改都会被清空，继续吗？',
                    )
                  ) {
                    apply(() => createDefaultState());
                    setNotice({ kind: 'ok', text: '已全部重置为三个默认预置视图。' });
                  }
                }}
              >
                全部重置
              </button>
            </div>
            <p className="text-[0.72rem] leading-[1.75] text-muted">
              视图、条件与当前视图会自动存到本机浏览器（刷新不丢）；「恢复默认预置」只补齐缺少的预置，不删自建视图。导出 JSON 可备份或迁移到别的设备。
            </p>
          </div>
        </section>
      )}

      {notice && (
        <p
          className={`screener-notice mt-[0.8rem] rounded-[2px] border px-[0.85rem] py-2 text-[0.8rem] leading-[1.65] ${
            notice.kind === 'ok'
              ? 'border-ink bg-notice text-accent-strong'
              : notice.kind === 'error'
                ? 'border-danger-line bg-up-bg text-danger-strong'
                : 'border-line-soft bg-surface-soft text-ink-soft'
          }`}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      )}
      {!storageOk && (
        <p className="screener-notice mt-[0.8rem] rounded-[2px] border border-danger-line bg-up-bg px-[0.85rem] py-2 text-[0.8rem] leading-[1.65] text-danger-strong" role="alert">
          当前浏览器无法写入本地存储，刷新后改动可能丢失。
        </p>
      )}

      <section className="mt-[1.9rem]" aria-labelledby="screener-index-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem] border-b border-line pb-2">
          <h2 id="screener-index-title" className="text-[1.45rem]">指数与均线</h2>
          <p className="text-[0.85rem] text-muted">内置日线 · 勾选要参与条件的 EMA / MA</p>
        </div>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          {INDEX_ORDER.map((id) => {
            const cfg = thisIndex(id);
            return (
              <fieldset
                key={id}
                className={`min-w-0 rounded-[2px] border border-line bg-surface px-[0.95rem] pt-[0.8rem] pb-[0.95rem] ${
                  cfg.enabled ? 'border-l-2 border-l-ink' : 'border-dashed bg-surface/50'
                }`}
              >
                <legend className="mb-[0.35rem] flex w-full items-center justify-between p-0">
                  <label className="inline-flex min-h-[38px] cursor-pointer items-center gap-[0.55rem] font-sans text-[1.15rem]">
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
                      <p className="m-0 flex-[0_0_2.5rem] pt-2 font-mono text-[0.68rem] text-accent-strong">{family.toUpperCase()}</p>
                      <ul
                        className={`m-0 flex list-none flex-wrap gap-1 p-0 ${
                          cfg.enabled ? '' : 'opacity-[0.66]'
                        }`}
                      >
                        {PERIODS.map((period) => (
                          <li key={period}>
                            <label className="inline-flex min-h-[34px] cursor-pointer items-center gap-[0.2rem] rounded-pill border border-line-soft bg-surface-soft px-2 py-[0.15rem] font-mono text-[0.76rem] text-ink-soft has-checked:border-ink has-checked:bg-accent-soft has-checked:text-accent-strong max-md:min-h-[38px] [&>input]:m-0 [&>input]:h-3.5 [&>input]:w-3.5">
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
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem] border-b border-line pb-2">
          <h2 id="screener-mode-title" className="text-[1.45rem]">统计方式</h2>
          <p className="text-[0.85rem] text-muted">切换时各自的条件都保留</p>
        </div>
        <div className="grid grid-cols-[1.15fr_1fr] gap-3 max-tab:grid-cols-1">
          <div className="min-w-0 rounded-[2px] border border-line bg-surface px-[0.95rem] py-[0.8rem]">
            <div className="inline-flex border border-line bg-surface" role="group" aria-label="统计方式">
              <button
                type="button"
                className={`min-h-[38px] cursor-pointer border-0 border-b-2 px-[0.9rem] py-[0.3rem] text-[0.82rem] ${
                  view.mode === 'separate'
                    ? 'border-ink bg-surface-accent font-semibold text-accent-strong'
                    : 'border-transparent bg-transparent text-ink-soft hover:text-accent-strong'
                }`}
                aria-pressed={view.mode === 'separate'}
                onClick={() => apply((s) => setMode(s, view.id, 'separate'))}
              >
                分别统计
              </button>
              <button
                type="button"
                className={`min-h-[38px] cursor-pointer border-0 border-b-2 px-[0.9rem] py-[0.3rem] text-[0.82rem] ${
                  view.mode === 'mixed'
                    ? 'border-ink bg-surface-accent font-semibold text-accent-strong'
                    : 'border-transparent bg-transparent text-ink-soft hover:text-accent-strong'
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

          <div className="min-w-0 rounded-[2px] border border-line bg-surface px-[0.95rem] py-[0.8rem]">
            <p className="mb-[0.3rem] text-[0.72rem] text-muted">满足方式</p>
            {view.mode === 'mixed' ? (
              <label className="mt-[0.3rem] flex items-center gap-[0.55rem] text-[0.82rem]">
                <span className="visually-hidden">混合条件的满足方式</span>
                <select
                  className="max-w-full min-h-[38px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink"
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
                    className="max-w-full min-h-[38px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink"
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
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem] border-b border-line pb-2">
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
                  className="mt-3 rounded-[2px] border border-line bg-surface px-[0.95rem] py-[0.8rem] max-md:p-3"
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
                            className="min-w-0 max-w-full flex-[1_1_0] max-h-none min-h-[38px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink max-md:w-full"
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
                            className="min-w-0 max-w-full min-h-[38px] flex-[0_0_58px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink max-md:w-full"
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
                            className="min-w-0 max-w-full flex-[1_1_0] min-h-[38px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink max-md:w-full"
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
                            className="h-[38px] w-[38px] flex-[0_0_38px] cursor-pointer rounded-[2px] border border-line-soft bg-transparent text-[1.1rem] leading-none text-muted hover:border-danger-border hover:bg-up-bg hover:text-danger"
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
            className="mt-3 rounded-[2px] border border-line bg-surface px-[0.95rem] py-[0.8rem] max-md:p-3"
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
                      className="min-w-0 max-w-full flex-[1_1_0] min-h-[38px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink max-md:w-full"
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
                      className="min-w-0 max-w-full min-h-[38px] flex-[0_0_58px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink max-md:w-full"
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
                      className="min-w-0 max-w-full flex-[1_1_0] min-h-[38px] rounded-[2px] border border-line bg-surface px-[0.45rem] text-[0.82rem] text-ink-soft hover:border-ink max-md:w-full"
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
                      className="h-[38px] w-[38px] flex-[0_0_38px] cursor-pointer rounded-[2px] border border-line-soft bg-transparent text-[1.1rem] leading-none text-muted hover:border-danger-border hover:bg-up-bg hover:text-danger"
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
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.45rem] border-b border-line pb-2">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-[0.35rem]">
            <h2 id="screener-chart-title" className="text-[1.45rem]">年度满足天数</h2>
            <p className="text-[0.85rem] text-muted">按自然年统计 · 折线图</p>
          </div>
          {result.series.length > 0 && activeChartWindow && (
            <div className="inline-flex flex-wrap items-center gap-[0.35rem]" role="group" aria-label="图表缩放与定位">
              <button
                type="button"
                className="min-h-10 min-w-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() =>
                  applyChartWindow(
                    zoomChartWindow(
                      chartWindowRef.current,
                      totalChartYearsRef.current,
                      0.65,
                      MIN_SCREENER_VISIBLE_YEARS,
                    ),
                  )
                }
                disabled={
                  !activeChartWindow ||
                  totalChartYears <= 0 ||
                  activeChartWindow.end - activeChartWindow.start + 1 <=
                    Math.min(MIN_SCREENER_VISIBLE_YEARS, totalChartYears)
                }
                title="放大时间轴（也可在图表上滚轮缩放）"
              >
                放大
              </button>
              <button
                type="button"
                className="min-h-10 min-w-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() =>
                  applyChartWindow(
                    zoomChartWindow(
                      chartWindowRef.current,
                      totalChartYearsRef.current,
                      1.5,
                      MIN_SCREENER_VISIBLE_YEARS,
                    ),
                  )
                }
                disabled={
                  !activeChartWindow ||
                  activeChartWindow.end - activeChartWindow.start + 1 >= totalChartYears
                }
                title="缩小时间轴（也可在图表上滚轮缩放）"
              >
                缩小
              </button>
              <button
                type="button"
                className="min-h-10 cursor-pointer border border-line bg-surface px-[0.7rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() =>
                  applyChartWindow(
                    latestChartWindow(
                      chartWindowRef.current,
                      totalChartYearsRef.current,
                      MIN_SCREENER_VISIBLE_YEARS,
                    ),
                  )
                }
                disabled={!activeChartWindow || activeChartWindow.end >= totalChartYears - 1}
                title="保持当前缩放，跳到最新年份"
              >
                回到最新
              </button>
            </div>
          )}
        </div>
        {result.series.length > 0 && chartOption && activeChartWindow ? (
          <>
            <p className="chart-summary text-[0.84rem] leading-[1.8] text-ink-soft" aria-live="polite">{describeResultForAria(result)}</p>
            <EChart
              option={chartOption}
              className="mt-[0.35rem] h-[400px] max-md:h-[330px]"
              ariaLabel={`年度满足天数折线图（${yearLabels(result, cutoff)[activeChartWindow.start] ?? ''} 至 ${yearLabels(result, cutoff)[activeChartWindow.end] ?? ''}，共 ${activeChartWindow.end - activeChartWindow.start + 1} 年）。${describeResultForAria(result)}`}
              eager={chartEager}
              onReady={(chart) => {
                const previous = chartRef.current;
                if (previous && previous !== chart && chartZoomHandlerRef.current) {
                  previous.off('datazoom', chartZoomHandlerRef.current);
                }
                chartRef.current = chart;
                if (!chart) return;
                chartZoomHandlerRef.current = handleChartZoom;
                chart.on('datazoom', handleChartZoom);
                const current = chartWindowRef.current;
                if (current) {
                  chart.dispatchAction({
                    type: 'dataZoom',
                    startValue: current.start,
                    endValue: current.end,
                  });
                }
                if (pendingPngRef.current) {
                  pendingPngRef.current = false;
                  // 等图表初次渲染 / 入场动画完成后再取 canvas，避免导出半张图。
                  window.setTimeout(exportPng, 450);
                }
              }}
            />
            <p className="screener-chart-hint mt-[0.4rem] text-[0.72rem] leading-[1.7] text-faint">
              显示 {yearLabels(result, cutoff)[activeChartWindow.start] ?? ''} 至 {yearLabels(result, cutoff)[activeChartWindow.end] ?? ''} 年（共 {activeChartWindow.end - activeChartWindow.start + 1} 年）。未满年以 * 标注。当前数据截至 {cutoff}；空值 / 无数据的年份不画 0（折线断开）。图表上滚轮缩放、按住左右拖动平移，底部滑轨可拖动或拉伸；手机双指捏合缩放、单指左右拖动。
            </p>
          </>
        ) : (
          <div
            className="m-0 rounded-[2px] border border-dashed border-line bg-surface px-4 py-6 text-center text-[0.82rem] leading-[1.8] text-muted"
            role="status"
          >
            <p className="mb-1 font-sans text-[1.15rem] text-ink-soft">还没有可统计的结果</p>
            <p>请确认：至少启用一个指数，勾选均线，并有一条有效的条件。</p>
          </div>
        )}
      </section>

      <section className="mt-[1.9rem]" aria-labelledby="screener-table-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.35rem] border-b border-line pb-2">
          <h2 id="screener-table-title" className="text-[1.45rem]">年度明细</h2>
          <p className="text-[0.85rem] text-muted">当前视图 · 单位：天</p>
        </div>
        {result.years.length > 0 ? (
          <div
            className="max-w-full overflow-x-auto rounded-[2px] border border-line bg-surface focus-visible:outline-offset-2 [-webkit-overflow-scrolling:touch]"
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
                    className="sticky top-0 left-0 z-[3] border-r border-b border-line-soft bg-surface-accent px-[0.7rem] py-[0.46rem] text-left text-[0.75rem] font-semibold whitespace-nowrap"
                  >
                    年份
                  </th>
                  {result.series.map((s) => (
                    <th
                      scope="col"
                      key={s.id}
                      className="sticky top-0 z-[1] border-b border-line-soft bg-surface-accent px-[0.7rem] py-[0.46rem] text-right text-[0.75rem] font-semibold whitespace-nowrap"
                    >
                      {s.name}（天）
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="[&>tr:nth-child(even)>td]:bg-surface-soft/55 [&>tr:last-child>th]:border-b-0 [&>tr:last-child>td]:border-b-0">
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
                    className="sticky left-0 z-[2] border-t-2 border-r border-b-0 border-ink border-r-line-soft bg-surface-accent px-[0.7rem] py-[0.46rem] text-left font-semibold whitespace-nowrap"
                  >
                    合计
                  </th>
                  {result.series.map((s) => (
                    <td
                      key={s.id}
                      className="border-t-2 border-b-0 border-ink bg-surface-accent px-[0.7rem] py-[0.46rem] text-right font-semibold whitespace-nowrap"
                    >
                      {s.total}
                    </td>
                  ))}
                </tr>
                <tr>
                  <th
                    scope="row"
                    className="sticky left-0 z-[2] border-t-2 border-r border-b-0 border-ink border-r-line-soft bg-surface-accent px-[0.7rem] py-[0.46rem] text-left font-semibold whitespace-nowrap"
                  >
                    峰值
                  </th>
                  {result.series.map((s) => (
                    <td
                      key={s.id}
                      className="border-t-2 border-b-0 border-ink bg-surface-accent px-[0.7rem] py-[0.46rem] text-right font-semibold whitespace-nowrap"
                    >
                      {s.peakYear === null ? '—' : `${s.peakCount}（${s.peakYear} 年）`}
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <p className="m-0 rounded-[2px] border border-dashed border-line bg-surface px-4 py-6 text-center text-[0.82rem] leading-[1.8] text-muted">当前没有可统计的年度数据。</p>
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
