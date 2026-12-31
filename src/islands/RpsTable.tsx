import { useEffect, useMemo, useState } from 'react';
import rpsUrl from '../../data/snapshots/rps.json?url';
import {
  RPS_FILTERS,
  RPS_WINDOWS,
  clampPage,
  filterRpsRows,
  formatRetPct,
  formatRps,
  pageCount,
  parseRpsSnapshot,
  retTone,
  rpsTone,
  sortRpsRows,
  type RpsFilterKey,
  type RpsRow,
  type RpsSnapshot,
  type RpsSortKey,
  type RpsWindow,
  type SortDir,
} from '../lib/rps';

const PAGE_SIZES = [50, 100] as const;

const COLUMNS: Array<{ key: RpsSortKey; label: string; align: 'left' | 'right' }> = [
  { key: 'code', label: '代码', align: 'left' },
  { key: 'name', label: '名称', align: 'left' },
  ...RPS_WINDOWS.map((window) => ({
    key: `rps${window}` as RpsSortKey,
    label: `RPS${window}`,
    align: 'right' as const,
  })),
  ...RPS_WINDOWS.map((window) => ({
    key: `ret${window}` as RpsSortKey,
    label: `${window}日涨幅`,
    align: 'right' as const,
  })),
];

function defaultDir(key: RpsSortKey): SortDir {
  return key === 'code' || key === 'name' ? 'asc' : 'desc';
}

function fmtCount(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value);
}

function splitWindow(key: RpsSortKey): { kind: 'rps' | 'ret'; window: RpsWindow } | null {
  const match = /^(rps|ret)(250|120|50|20|5)$/.exec(key);
  if (!match) return null;
  return { kind: match[1] as 'rps' | 'ret', window: Number(match[2]) as RpsWindow };
}

function rpsCellClass(value: number | null): string {
  const tone = rpsTone(value);
  if (tone === 'strong') return 'font-semibold text-up';
  if (tone === 'weak') return 'text-down';
  return 'text-ink-soft';
}

function retCellClass(value: number | null): string {
  const tone = retTone(value);
  if (tone === 'up') return 'text-up';
  if (tone === 'down') return 'text-down';
  return 'text-muted';
}

export default function RpsTable() {
  const [snapshot, setSnapshot] = useState<RpsSnapshot | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [filter, setFilter] = useState<RpsFilterKey>('all');
  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<RpsSortKey>('rps250');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZES[0]);

  useEffect(() => {
    let cancelled = false;
    fetch(rpsUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<unknown>;
      })
      .then((payload) => {
        if (cancelled) return;
        const parsed = parseRpsSnapshot(payload);
        if (!parsed) throw new Error('invalid rps snapshot');
        setSnapshot(parsed);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = useMemo(
    () => (snapshot ? filterRpsRows(snapshot.rows, { filter, query }) : []),
    [snapshot, filter, query],
  );
  const sorted = useMemo(
    () => sortRpsRows(filtered, sortKey, sortDir),
    [filtered, sortKey, sortDir],
  );
  const totalPages = pageCount(sorted.length, pageSize);
  const currentPage = clampPage(page, sorted.length, pageSize);
  const pageRows = useMemo(
    () => sorted.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    [sorted, currentPage, pageSize],
  );

  if (!snapshot) {
    return (
      <div
        className="mt-4 rounded-[2px] border border-line bg-surface px-4 py-6 text-[0.84rem] leading-[1.8] text-muted"
        role={loadError ? 'alert' : 'status'}
      >
        {loadError ? 'RPS 快照加载失败，请检查网络后刷新重试。' : '正在加载 RPS 快照…'}
      </div>
    );
  }

  const handleSort = (key: RpsSortKey) => {
    if (key === sortKey) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(defaultDir(key));
    }
    setPage(1);
  };

  const renderCell = (row: RpsRow, key: RpsSortKey) => {
    if (key === 'code') {
      return (
        <span className="font-mono text-[0.78rem] tabular-nums text-ink" title={row.code}>
          <span className="mr-1 text-[0.64rem] uppercase text-faint">{row.code.slice(0, 2)}</span>
          {row.code.slice(2)}
        </span>
      );
    }
    if (key === 'name') {
      return <span className="whitespace-nowrap font-medium text-ink">{row.name}</span>;
    }
    const parsed = splitWindow(key);
    if (!parsed) return '—';
    if (parsed.kind === 'rps') {
      const value = row.rps[parsed.window];
      return (
        <span className={`font-mono tabular-nums ${rpsCellClass(value)}`}>
          {formatRps(value)}
        </span>
      );
    }
    const value = row.ret[parsed.window];
    return (
      <span className={`font-mono tabular-nums ${retCellClass(value)}`}>
        {formatRetPct(value)}
      </span>
    );
  };

  return (
    <div className="mt-4 flex flex-col gap-[0.9rem]">
      <section aria-labelledby="rps-overview-title">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-[0.3rem]">
          <h3 id="rps-overview-title" className="text-[1.02rem] font-semibold">
            强势股概览 · RPS ≥ 90 的个股家数
          </h3>
          <p className="text-[0.74rem] text-muted">
            截止 <span className="font-mono tabular-nums">{snapshot.date}</span> · 参与排名{' '}
            <span className="font-mono tabular-nums">{fmtCount(snapshot.rankedCount)}</span> / 全市场{' '}
            <span className="font-mono tabular-nums">{fmtCount(snapshot.universeCount)}</span> 只
          </p>
        </div>
        <div className="grid grid-cols-5 gap-px border border-line bg-line max-tab:grid-cols-3 max-md:grid-cols-2">
          {RPS_WINDOWS.map((window) => (
            <div key={window} className="bg-surface px-3 py-[0.7rem]">
              <p className="text-[0.74rem] text-muted">RPS{window} ≥ 90</p>
              <p className="mt-[0.3rem] font-mono text-[1.7rem] leading-none tabular-nums text-ink">
                {fmtCount(snapshot.strongCounts[String(window)] ?? 0)}
              </p>
              <p className="mt-[0.35rem] text-[0.7rem] text-faint">
                有效样本 <span className="font-mono tabular-nums">{fmtCount(snapshot.validCounts[String(window)] ?? 0)}</span> 只
              </p>
            </div>
          ))}
        </div>
      </section>

      <section aria-labelledby="rps-table-title" className="border border-line bg-surface">
        <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-[0.6rem] border-b border-line px-4 py-3">
          <div>
            <h3 id="rps-table-title" className="text-[1.02rem] font-semibold">
              速览表
            </h3>
            <p className="mt-[0.2rem] text-[0.72rem] text-muted">
              点列名排序 · RPS ≥ 90 标红，≤ 10 标绿 · 区间涨幅红涨绿跌
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-[0.5rem]">
            <label htmlFor="rps-search" className="sr-only">
              搜索代码或名称
            </label>
            <input
              id="rps-search"
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(1);
              }}
              placeholder="搜索代码 / 名称"
              className="min-h-10 w-[11.5rem] max-w-full border border-line bg-surface px-[0.65rem] text-[0.82rem] text-ink placeholder:text-faint focus:border-ink focus:outline-none"
            />
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-x-[0.45rem] gap-y-[0.45rem] border-b border-line-soft px-4 py-[0.7rem]">
          <span className="mr-1 text-[0.76rem] text-muted">筛选</span>
          <div className="flex flex-wrap items-center gap-[0.35rem]" role="group" aria-label="RPS 筛选">
            {RPS_FILTERS.map((item) => (
              <button
                key={String(item.key)}
                type="button"
                aria-pressed={filter === item.key}
                className={`min-h-10 cursor-pointer border px-[0.65rem] text-[0.78rem] ${
                  filter === item.key
                    ? 'border-ink bg-surface-accent font-semibold text-accent-strong'
                    : 'border-line bg-surface text-ink-soft hover:border-ink hover:text-accent-strong'
                }`}
                onClick={() => {
                  setFilter(item.key);
                  setPage(1);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div
          className="overflow-x-auto"
          role="region"
          aria-label="RPS 速览表，可横向滚动"
          tabIndex={0}
        >
          <table className="w-full min-w-[980px] border-collapse text-[0.8rem]">
            <caption className="sr-only">
              全市场个股 RPS 与区间涨幅速览表，截止 {snapshot.date}
            </caption>
            <thead>
              <tr className="border-b border-line bg-surface-soft">
                {COLUMNS.map((column) => {
                  const active = sortKey === column.key;
                  return (
                    <th
                      key={column.key}
                      scope="col"
                      aria-sort={
                        active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'
                      }
                      className={`px-0 py-0 font-medium ${column.align === 'right' ? 'text-right' : 'text-left'}`}
                    >
                      <button
                        type="button"
                        className={`inline-flex min-h-10 w-full cursor-pointer items-center gap-1 px-[0.55rem] text-[0.74rem] whitespace-nowrap ${
                          column.align === 'right' ? 'justify-end' : 'justify-start'
                        } ${active ? 'font-semibold text-ink' : 'text-ink-soft hover:text-ink'}`}
                        onClick={() => handleSort(column.key)}
                      >
                        {column.label}
                        <span
                          aria-hidden="true"
                          className={`text-[0.62rem] ${active ? 'text-accent-strong' : 'text-faint'}`}
                        >
                          {active ? (sortDir === 'asc' ? '▲' : '▼') : '↕'}
                        </span>
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {pageRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={COLUMNS.length}
                    className="px-4 py-8 text-center text-[0.84rem] text-muted"
                  >
                    没有符合条件的个股，换个筛选或搜索词试试。
                  </td>
                </tr>
              ) : (
                pageRows.map((row) => (
                  <tr
                    key={row.code}
                    className="border-b border-line-soft last:border-b-0 hover:bg-surface-soft"
                  >
                    {COLUMNS.map((column) => (
                      <td
                        key={column.key}
                        className={`px-[0.55rem] py-[0.55rem] ${
                          column.align === 'right' ? 'text-right' : 'text-left'
                        }`}
                      >
                        {renderCell(row, column.key)}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-x-4 gap-y-[0.5rem] border-t border-line px-4 py-[0.7rem]">
          <p className="text-[0.74rem] text-muted" data-testid="rps-summary">
            共 <span className="font-mono tabular-nums text-ink">{fmtCount(sorted.length)}</span> 只 · 第{' '}
            <span className="font-mono tabular-nums text-ink">{currentPage}</span> /{' '}
            <span className="font-mono tabular-nums text-ink">{totalPages}</span> 页
          </p>
          <div className="flex flex-wrap items-center gap-[0.45rem]">
            <label htmlFor="rps-page-size" className="text-[0.74rem] text-muted">
              每页
            </label>
            <select
              id="rps-page-size"
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}
              className="min-h-10 cursor-pointer border border-line bg-surface px-[0.5rem] text-[0.78rem] text-ink focus:border-ink focus:outline-none"
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size} 只
                </option>
              ))}
            </select>
            <button
              type="button"
              className="min-h-10 min-w-[4.5rem] cursor-pointer border border-line bg-surface px-[0.65rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
              onClick={() => setPage((prev) => clampPage(prev - 1, sorted.length, pageSize))}
              disabled={currentPage <= 1}
            >
              上一页
            </button>
            <button
              type="button"
              className="min-h-10 min-w-[4.5rem] cursor-pointer border border-line bg-surface px-[0.65rem] text-[0.78rem] text-ink-soft hover:border-ink hover:text-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
              onClick={() => setPage((prev) => clampPage(prev + 1, sorted.length, pageSize))}
              disabled={currentPage >= totalPages}
            >
              下一页
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
