import { useEffect, useMemo, useState } from 'react';
import EChart from './EChart';
import { useTheme } from './useTheme';
import sectorHeatmapUrl from '../../data/snapshots/sector-heatmap.json?url';
import { chartPalette } from '../lib/theme';
import {
  SECTOR_GROUPS,
  SECTOR_PERIODS,
  boardChange,
  buildHeatmapItems,
  buildSectorTreemapOption,
  parseSectorHeatmapSnapshot,
  sectorGroup,
  sectorPeriod,
  summarizeSectorBoards,
  type SectorGroupKey,
  type SectorHeatmapSnapshot,
  type SectorPeriodKey,
} from '../lib/sector-heatmap';
import { fmtSignedPct } from '../lib/panorama';

interface Props {
  cutoff: string;
}

export default function SectorHeatmap({ cutoff }: Props) {
  const [snapshot, setSnapshot] = useState<SectorHeatmapSnapshot | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [group, setGroup] = useState<SectorGroupKey>('industries');
  const [period, setPeriod] = useState<SectorPeriodKey>('day');
  const theme = useTheme();
  const palette = chartPalette(theme);

  useEffect(() => {
    let cancelled = false;
    fetch(sectorHeatmapUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<unknown>;
      })
      .then((payload) => {
        if (cancelled) return;
        const parsed = parseSectorHeatmapSnapshot(payload);
        if (!parsed || parsed.date > cutoff) throw new Error('sector heatmap snapshot invalid');
        if (parsed.date !== cutoff) throw new Error('sector heatmap snapshot cutoff mismatch');
        setSnapshot(parsed);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [cutoff]);

  const boards = useMemo(() => (snapshot ? snapshot[group] : []), [snapshot, group]);
  const items = useMemo(
    () => (snapshot ? buildHeatmapItems(boards, period, palette) : []),
    [snapshot, boards, period, palette],
  );
  const summary = useMemo(() => summarizeSectorBoards(boards, period), [boards, period]);
  const option = useMemo(
    () =>
      snapshot
        ? buildSectorTreemapOption({ snapshot, group, period, palette })
        : null,
    [snapshot, group, period, palette],
  );

  const groupMeta = sectorGroup(group);
  const periodMeta = sectorPeriod(period);
  const groupLabel = groupMeta.label;
  const periodLabel = periodMeta.label;

  if (!snapshot || !option) {
    return (
      <div
        className="rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted"
        role={loadError ? 'alert' : 'status'}
      >
        {loadError
          ? '板块热力图快照加载失败，请检查网络后刷新重试。'
          : '正在加载板块热力图快照…'}
      </div>
    );
  }

  const leadingBoard = items.length > 0 ? items[0].board : null;
  const topChange = leadingBoard ? boardChange(leadingBoard, period) : null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 rounded-[2px] border border-line bg-surface px-4 py-3">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="板块分类">
            <span className="text-[0.72rem] text-muted">分类</span>
            <div className="inline-flex flex-wrap items-center gap-1">
              {SECTOR_GROUPS.map((item) => {
                const active = item.key === group;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`min-h-9 cursor-pointer border border-transparent border-t-2 px-[0.75rem] py-[0.28rem] text-[0.8rem] ${
                      active
                        ? 'border-ink border-t-ink bg-surface-accent font-semibold text-accent-strong'
                        : 'bg-transparent text-ink-soft hover:text-accent-strong'
                    }`}
                    aria-pressed={active}
                    onClick={() => setGroup(item.key)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="涨跌幅周期">
            <span className="text-[0.72rem] text-muted">周期</span>
            <div className="inline-flex flex-wrap items-center gap-1">
              {SECTOR_PERIODS.map((item) => {
                const active = item.key === period;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`min-h-9 cursor-pointer border border-transparent border-t-2 px-[0.75rem] py-[0.28rem] text-[0.8rem] ${
                      active
                        ? 'border-ink border-t-ink bg-surface-accent font-semibold text-accent-strong'
                        : 'bg-transparent text-ink-soft hover:text-accent-strong'
                    }`}
                    aria-pressed={active}
                    onClick={() => setPeriod(item.key)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="flex min-w-0 flex-col items-start gap-1 max-md:items-start">
          <div className="flex items-center gap-2 text-[0.72rem] text-muted">
            <span aria-hidden="true" className="font-mono text-down">
              跌 -{periodMeta.scale}%
            </span>
            <span
              aria-hidden="true"
              className="inline-block h-[10px] w-[140px] border border-line"
              style={{
                background: `linear-gradient(90deg, ${palette.down}, ${palette.neutral}, ${palette.up})`,
              }}
            />
            <span aria-hidden="true" className="font-mono text-up">
              涨 +{periodMeta.scale}%
            </span>
          </div>
          <p className="text-[0.72rem] leading-[1.6] text-muted">
            色块面积 = {snapshot.method.areaLabel} · 颜色 = {periodLabel}涨跌幅（红涨绿跌，超出端点按端点色）
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[0.76rem] text-muted">
        <p className="sector-heatmap__summary">
          {groupLabel} · {periodLabel} · 共 <span className="font-mono tabular-nums text-ink">{summary.total}</span> 个板块 ·
          上涨 <span className="font-mono tabular-nums text-up">{summary.up}</span> · 下跌{' '}
          <span className="font-mono tabular-nums text-down">{summary.down}</span> · 平盘{' '}
          <span className="font-mono tabular-nums text-ink">{summary.flat}</span>
          {summary.missing > 0 ? (
            <>
              {' '}
              · 缺失 <span className="font-mono tabular-nums">{summary.missing}</span>
            </>
          ) : null}
        </p>
        <p className="font-mono text-[0.72rem] tabular-nums text-muted">数据截止 {snapshot.date}</p>
      </div>

      <section className="border border-line bg-surface px-2 pt-2 pb-1" aria-labelledby="sector-heatmap-chart-title">
        <h3 id="sector-heatmap-chart-title" className="sr-only">
          {groupLabel}板块热力图
        </h3>
        <EChart
          option={option}
          className="h-[560px] max-tab:h-[480px] max-md:h-[430px]"
          ariaLabel={`${groupLabel}板块热力图（${periodLabel}，按${snapshot.method.areaLabel}，红涨绿跌，共 ${items.length} 个板块）`}
        />
      </section>

      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[0.72rem] leading-[1.7] text-muted">
        <p>
          {groupMeta.note}
          {leadingBoard ? (
            <>
              {' '}
              · 成交额最大：{leadingBoard.name}{' '}
              <span className="font-mono tabular-nums">{fmtSignedPct(topChange, 2)}</span>
            </>
          ) : null}
        </p>
        <p>
          点击色块可放大查看，点击图内面包屑返回；悬停或点按色块查看成交额、市值、涨跌家数与领涨股。
          缺失值显示「—」，不补造 0。
        </p>
      </div>
    </div>
  );
}
