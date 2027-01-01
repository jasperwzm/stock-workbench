#!/usr/bin/env python3
"""抓取全市场 A 股日 K 到本地缓存（断点续跑，可增量）。

用法（仓库根目录）：
    python3 -m scripts.rps.fetch_kline                 # 首次全量：全历史不复权日 K + 前复权收盘价
    python3 -m scripts.rps.fetch_kline --incremental   # 之后刷新：保留全历史，只补新日期 / 刷新近 420 天前复权
    python3 -m scripts.rps.fetch_kline --limit 20      # 试跑少量股票

缓存目录默认 `.cache/a-stock`（gitignore）：每只股票一份 gzip JSON；中断后重跑只补缺失文件。
数据源与 a-stock-data skill 一致：腾讯全市场榜单（股票清单）＋同花顺 single_kline（日 K）。
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as _dt
import json
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from scripts.rps.cache import (
    DEFAULT_CACHE_DIR,
    cache_paths,
    merge_bars,
    read_stock_cache,
    stock_cache_file,
    write_json,
    write_stock_cache,
)
from scripts.rps.ths import (
    BEIJING,
    FetchError,
    QFQ_COLUMNS,
    RAW_COLUMNS,
    fetch_tencent_kline,
    fetch_ths_kline,
    fetch_universe,
    iso_now,
)

SOURCE_NAME = "同花顺日K（single_kline）"
TENCENT_SOURCE_NAME = "腾讯日K（newfqkline，ST 兜底）"
RECENT_QFQ_DAYS = 420
# 云端滚动窗口保留约 320 个交易日（约 450～470 个自然日）；检测到除权除息重算时
# 回补 520 个自然日，确保窗口内每一行前复权价都来自同一复权基准。
CLOUD_QFQ_REFILL_DAYS = 520


def _load_universe(cache_dir: Path) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    path = cache_paths(cache_dir)["universe"]
    if not path.exists():
        raise FetchError(f"缺少股票清单缓存 {path}，请先不带 --reuse-universe 运行")
    payload = json.loads(path.read_text(encoding="utf-8"))
    stocks = payload.get("stocks")
    if not isinstance(stocks, list) or not stocks:
        raise FetchError(f"股票清单缓存为空: {path}")
    return stocks, payload


def save_universe(cache_dir: Path, stocks: List[Dict[str, Any]], fetched_at: str) -> None:
    write_json(
        cache_paths(cache_dir)["universe"],
        {
            "schemaVersion": 1,
            "fetchedAt": fetched_at,
            "source": "腾讯全市场榜单（aStock + bjs）",
            "scope": "沪深北 A 股（含 ST，不含 B 股 / 指数 / 基金）",
            "count": len(stocks),
            "stocks": stocks,
        },
    )


def _add_days(date: str, days: int) -> str:
    base = _dt.datetime.strptime(date, "%Y-%m-%d").date()
    return (base + _dt.timedelta(days=days)).isoformat()


def _qfq_has_adjustment(
    existing: Sequence[Sequence[Any]],
    incoming: Sequence[Sequence[Any]],
) -> bool:
    """检测重叠日期上前复权价是否变化（除权除息会导致历史前复权整体重算）。"""
    existing_by_date: Dict[str, Any] = {}
    for row in existing:
        if isinstance(row, (list, tuple)) and len(row) >= 2:
            existing_by_date[str(row[0])] = row[1]
    for row in incoming:
        if not isinstance(row, (list, tuple)) or len(row) < 2:
            continue
        day = str(row[0])
        if day not in existing_by_date:
            continue
        old, new = existing_by_date[day], row[1]
        if old is None or new is None:
            if old is not new:
                return True
            continue
        try:
            oldf, newf = float(old), float(new)
        except (TypeError, ValueError):
            continue
        if abs(oldf - newf) > max(1e-9, 1e-6 * max(abs(oldf), abs(newf))):
            return True
    return False


def _fetch_one(
    cache_dir: Path,
    stock: Dict[str, Any],
    *,
    refresh: bool,
    incremental: bool,
    start: Optional[str],
    qfq_only: bool = False,
    qfq_refresh_days: Optional[int] = None,
) -> Tuple[str, Optional[str]]:
    code = str(stock["code"])
    name = str(stock.get("name", ""))
    raw_path = stock_cache_file(cache_dir, "raw", code)
    qfq_path = stock_cache_file(cache_dir, "qfq", code)
    fetched_at = iso_now()
    try:
        existing_raw = None if (refresh or qfq_only) else read_stock_cache(raw_path)
        existing_qfq = None if refresh else read_stock_cache(qfq_path)

        def load_bars(
            adjust: str,
            existing: Optional[Dict[str, Any]],
            *,
            force_tencent: bool = False,
        ) -> Tuple[List[List[Any]], str]:
            has_existing = existing is not None and bool(existing.get("bars"))
            use_tencent = force_tencent or "腾讯" in str((existing or {}).get("source", ""))
            if incremental and has_existing:
                existing_bars = existing["bars"]  # type: ignore[index]
                last_date = str(existing_bars[-1][0])
                if use_tencent:
                    # 腾讯兜底只保留最近 640 根；每次刷新最近段，前复权变化也能同步。
                    incoming = fetch_tencent_kline(code, adjust=adjust, count=640)
                    return merge_bars(existing_bars, incoming), TENCENT_SOURCE_NAME
                if adjust == "qfq" and qfq_refresh_days is not None and qfq_refresh_days < RECENT_QFQ_DAYS:
                    # 云端日常同步：先只取短窗口；若重叠日前复权价被重算，再回补最近 420 天窗口。
                    incoming = fetch_ths_kline(
                        code,
                        adjust=adjust,
                        start=_add_days(last_date, -max(0, qfq_refresh_days)),
                    )
                    if _qfq_has_adjustment(existing_bars, incoming):
                        today = _dt.datetime.now(BEIJING).date().isoformat()
                        refill = fetch_ths_kline(
                            code,
                            adjust=adjust,
                            start=_add_days(today, -CLOUD_QFQ_REFILL_DAYS),
                        )
                        incoming = merge_bars(incoming, refill)
                    return merge_bars(existing_bars, incoming), SOURCE_NAME
                raw_start = _add_days(last_date, -14)
                if adjust == "qfq":
                    today = _dt.datetime.now(BEIJING).date().isoformat()
                    raw_start = min(raw_start, _add_days(today, -RECENT_QFQ_DAYS))
                merged = merge_bars(existing_bars, fetch_ths_kline(code, adjust=adjust, start=raw_start))
                return merged, SOURCE_NAME
            if not refresh and has_existing:
                return list(existing["bars"]), str(existing.get("source") or SOURCE_NAME)  # type: ignore[index]
            try:
                return fetch_ths_kline(code, adjust=adjust, start=start), SOURCE_NAME
            except FetchError as exc:
                if "没有返回 quote_data" not in str(exc) and "没有日 K 数据" not in str(exc):
                    raise
                if code[:2] == "bj":
                    raise
                return fetch_tencent_kline(code, adjust=adjust, count=640), TENCENT_SOURCE_NAME

        qfq_bars, qfq_source = load_bars("qfq", existing_qfq)
        old_qfq_bars = existing_qfq["bars"] if existing_qfq and existing_qfq.get("bars") else None
        qfq_changed = refresh or old_qfq_bars != qfq_bars
        if qfq_changed:
            write_stock_cache(
                qfq_path,
                code=code,
                name=name,
                adjust="qfq",
                columns=QFQ_COLUMNS,
                bars=qfq_bars,
                source=qfq_source,
                fetched_at=fetched_at,
            )
        if not qfq_only:
            raw_bars, raw_source = load_bars(
                "none",
                existing_raw,
                force_tencent="腾讯" in qfq_source,
            )
            old_raw_bars = existing_raw["bars"] if existing_raw and existing_raw.get("bars") else None
            raw_changed = refresh or old_raw_bars != raw_bars
            if raw_changed:
                write_stock_cache(
                    raw_path,
                    code=code,
                    name=name,
                    adjust="none",
                    columns=RAW_COLUMNS,
                    bars=raw_bars,
                    source=raw_source,
                    fetched_at=fetched_at,
                )
        return code, None
    except Exception as exc:  # noqa: BLE001 - 单只失败记录后继续，重跑会补
        return code, f"{type(exc).__name__}: {exc}"


def run_fetch(
    cache_dir: Path,
    *,
    workers: int = 6,
    limit: Optional[int] = None,
    refresh: bool = False,
    incremental: bool = False,
    start: Optional[str] = None,
    reuse_universe: bool = False,
    qfq_only: bool = False,
    qfq_refresh_days: Optional[int] = None,
) -> int:
    started = time.time()
    paths = cache_paths(cache_dir)
    fetched_at = iso_now()
    if reuse_universe and paths["universe"].exists():
        stocks, _ = _load_universe(cache_dir)
    else:
        stocks, _ = fetch_universe()
        save_universe(cache_dir, stocks, fetched_at)
        print(f"股票清单：{len(stocks)} 只（沪深北 A 股）", flush=True)
    if limit is not None:
        stocks = stocks[: max(0, limit)]
    if not stocks:
        print("没有待抓取的股票", file=sys.stderr)
        return 1

    errors: List[Dict[str, str]] = []
    done = 0
    total = len(stocks)
    print(
        f"开始抓取 {total} 只 · workers={max(1, workers)} · "
        f"模式={'增量' if incremental else ('全量刷新' if refresh else ('全量补缺' if not qfq_only else '仅前复权'))}",
        flush=True,
    )
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        future_map = {
            pool.submit(
                _fetch_one,
                cache_dir,
                stock,
                refresh=refresh,
                incremental=incremental,
                start=start,
                qfq_only=qfq_only,
                qfq_refresh_days=qfq_refresh_days,
            ): stock
            for stock in stocks
        }
        for future in concurrent.futures.as_completed(future_map):
            stock = future_map[future]
            try:
                code, error = future.result()
            except Exception as exc:  # noqa: BLE001
                code = str(stock.get("code"))
                error = f"{type(exc).__name__}: {exc}"
            done += 1
            if error:
                errors.append({"code": code, "name": str(stock.get("name", "")), "error": error})
            if done % 100 == 0 or done == total:
                elapsed = time.time() - started
                rate = done / elapsed if elapsed > 0 else 0
                print(
                    f"进度 {done}/{total} · 失败 {len(errors)} · "
                    f"{rate:.1f} 只/秒 · 已用 {elapsed:.0f}s",
                    flush=True,
                )

    status = {
        "schemaVersion": 1,
        "updatedAt": iso_now(),
        "mode": (
            "qfq-only"
            if qfq_only and not incremental and not refresh
            else ("incremental" if incremental else ("refresh" if refresh else "fill"))
        ),
        "total": total,
        "succeeded": total - len(errors),
        "failed": len(errors),
        "errors": errors,
        "elapsedSeconds": round(time.time() - started, 1),
    }
    write_json(paths["status"], status)
    if errors:
        print(f"完成但有 {len(errors)} 只失败（重跑同一命令会只补缺失文件）", file=sys.stderr)
        for item in errors[:10]:
            print(f"  {item['code']} {item['name']}: {item['error']}", file=sys.stderr)
        if len(errors) > 10:
            print(f"  ... 其余 {len(errors) - 10} 条见 {paths['status']}", file=sys.stderr)
        return 1
    print(f"完成：{total} 只全部写入 {cache_dir}（{time.time() - started:.0f}s）", flush=True)
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--start", default=None, help="仅首次抓取时限制起始日期 YYYY-MM-DD")
    parser.add_argument("--refresh", action="store_true", help="忽略已有缓存，全部重抓")
    parser.add_argument("--incremental", action="store_true", help="只补新日期并刷新近 420 天前复权")
    parser.add_argument("--reuse-universe", action="store_true", help="复用已有 universe.json")
    parser.add_argument("--qfq-only", action="store_true", help="只抓前复权收盘价（RPS 计算用，不抓全历史 OHLCV）")
    parser.add_argument(
        "--qfq-refresh-days",
        type=int,
        default=None,
        help="增量抓取前复权时先刷新的天数；发现前复权价重算会自动回补 420 天（默认 420 天全刷）",
    )
    args = parser.parse_args(argv)
    cache_dir = args.cache_dir.expanduser().resolve()
    return run_fetch(
        cache_dir,
        workers=args.workers,
        limit=args.limit,
        refresh=args.refresh,
        incremental=args.incremental,
        start=args.start,
        reuse_universe=args.reuse_universe,
        qfq_only=args.qfq_only,
        qfq_refresh_days=args.qfq_refresh_days,
    )


if __name__ == "__main__":
    raise SystemExit(main())
