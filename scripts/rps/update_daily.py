#!/usr/bin/env python3
"""每个交易日盘后更新 RPS 快照（供 GitHub Actions 自动取数调用）。

- 截止日取站内上证日线快照的最后一天（由 scripts.data.update_snapshots 先更新）；
- 若现有 rps.json 已是该截止日且校验通过，直接跳过（幂等，不联网）；
- 默认（`--store r2`）从独立行情 R2 桶读取股票清单、前复权滚动窗口与当年不复权分片到临时缓存，
  只抓取增量日 K（前复权短窗口，检测到除权除息重算时自动回补 420 天），校验通过后把当日
  raw / qfq / window / universe / meta 写回 R2，再生成 data/snapshots/rps.json 并更新 manifest；
- 未配置行情 R2 时（本机开发 `--store auto` / `local`）沿用临时缓存抓取近 700 天前复权收盘价；
- --slot 1630 时若当日行情覆盖不足（上游尚未发布）按「等待 18:30 补跑」处理：退出码 0、保留旧快照与旧 R2 数据；
  --slot 1830 仍覆盖不足视为失败，退出码 1。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

from scripts.data.http import HttpClient
from scripts.market.panorama import (
    PANORAMA_PATH,
    PanoramaValidationError,
    append_panorama_snapshot,
    validate_panorama_snapshot,
    write_panorama_snapshot,
)
from scripts.market.sector_heatmap import (
    SECTOR_HEATMAP_PATH,
    build_sector_heatmap_snapshot,
    current_sector_heatmap,
    validate_sector_heatmap_snapshot,
    write_sector_heatmap_snapshot,
)
from scripts.market.parquet import ParquetEngine, default_engine
from scripts.market.store import (
    MarketStore,
    market_env_configured,
    market_store_from_env,
)
from scripts.market.sync import (
    WINDOW_TRADING_DAYS,
    build_market_artifacts_from_cache,
    hydrate_cache_from_store,
    load_meta,
    upload_artifacts,
)
from scripts.rps.build_snapshot import (
    BEIJING,
    RpsCoverageError,
    build_snapshot,
    write_snapshot,
)
from scripts.rps.compute import RpsValidationError, calendar_from_bars, validate_rps_snapshot
from scripts.rps.fetch_kline import _add_days, run_fetch

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATA_DIR = ROOT / "data" / "snapshots"


def _cutoff_from_index(index_path: Path) -> str:
    if not index_path.exists():
        raise RpsValidationError(f"缺少上证日线快照: {index_path}")
    payload = json.loads(index_path.read_text(encoding="utf-8"))
    rows = payload.get("rows")
    if not isinstance(rows, list) or not rows:
        raise RpsValidationError("上证日线快照为空，无法确定 RPS 截止日")
    return str(rows[-1][0])


def _calendar_from_index(index_path: Path) -> List[str]:
    if not index_path.exists():
        raise RpsValidationError(f"缺少上证日线快照: {index_path}")
    payload = json.loads(index_path.read_text(encoding="utf-8"))
    calendar = calendar_from_bars(payload)
    if not calendar:
        raise RpsValidationError("上证日线快照没有可用交易日历")
    return calendar


def _existing_is_current(path: Path, cutoff: str) -> bool:
    if not path.exists():
        return False
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        validate_rps_snapshot(payload)
    except (ValueError, RpsValidationError):
        return False
    return str(payload.get("date")) == cutoff


def _panorama_is_current(path: Path, cutoff: str) -> bool:
    if not path.exists():
        return False
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        validate_panorama_snapshot(payload, max_date=cutoff)
    except (ValueError, OSError):
        return False
    return str(payload.get("date")) == cutoff


def _sector_heatmap_is_current(path: Path, cutoff: str) -> bool:
    try:
        return current_sector_heatmap(path, cutoff) is not None
    except (ValueError, OSError):
        return False


def _resolve_store(store: Optional[MarketStore], cloud_mode: str) -> Optional[MarketStore]:
    if store is not None:
        return store
    if cloud_mode == "local":
        return None
    if cloud_mode == "r2":
        return market_store_from_env()
    if cloud_mode == "auto":
        if market_env_configured():
            return market_store_from_env()
        return None
    raise ValueError(f"未知的 --store 模式: {cloud_mode!r}")


def _snapshot_message(snapshot: Dict[str, Any], cutoff: str) -> str:
    return (
        f"更新至 {cutoff}：参与排名 {snapshot['rankedCount']} / 全市场 "
        f"{snapshot['universeCount']} 只，RPS250≥90 {snapshot['strongCounts']['250']} 只"
    )


def _run_local(
    cache: Path,
    *,
    data_dir: Path,
    cutoff: str,
    index_path: Path,
    rps_path: Path,
    start: str,
    workers: int,
    limit: Optional[int],
    slot: str,
    min_coverage: float,
) -> Dict[str, Any]:
    rc = run_fetch(
        cache,
        workers=workers,
        limit=limit,
        start=start,
        reuse_universe=False,
        qfq_only=True,
        incremental=True,
    )
    if rc != 0:
        raise RuntimeError(f"全市场日 K 抓取未全部成功，保留旧 RPS 快照（{cache / 'fetch-status.json'}）")
    try:
        snapshot = build_snapshot(
            cache_dir=cache,
            cutoff=cutoff,
            index_path=index_path,
            output_path=rps_path,
            manifest_path=data_dir / "manifest.json",
            update_manifest=True,
            min_coverage=min_coverage,
        )
    except RpsCoverageError as exc:
        if slot == "1630":
            return {
                "changed": False,
                "date": cutoff,
                "message": f"{exc}；等待 18:30 补跑",
            }
        raise
    return {
        "changed": True,
        "date": cutoff,
        "message": _snapshot_message(snapshot, cutoff),
    }


def _run_cloud(
    cache: Path,
    *,
    store: MarketStore,
    engine: ParquetEngine,
    data_dir: Path,
    cutoff: str,
    index_path: Path,
    rps_path: Path,
    workers: int,
    limit: Optional[int],
    slot: str,
    min_coverage: float,
    window_days: int,
    qfq_refresh_days: int,
    sector_client: Optional[Any] = None,
) -> Dict[str, Any]:
    meta = load_meta(store)
    calendar = _calendar_from_index(index_path)
    year = int(str(cutoff)[:4])
    hydrate_cache_from_store(cache, store, year=year, meta=meta, engine=engine)
    rc = run_fetch(
        cache,
        workers=workers,
        limit=limit,
        start=None,
        reuse_universe=False,
        qfq_only=False,
        incremental=True,
        qfq_refresh_days=qfq_refresh_days,
    )
    if rc != 0:
        raise RuntimeError(
            f"全市场日 K 抓取未全部成功，保留旧 RPS 快照与 R2 数据（{cache / 'fetch-status.json'}）"
        )
    try:
        snapshot = build_snapshot(
            cache_dir=cache,
            cutoff=cutoff,
            index_path=index_path,
            output_path=rps_path,
            manifest_path=data_dir / "manifest.json",
            update_manifest=True,
            min_coverage=min_coverage,
            write_output=False,
        )
    except RpsCoverageError as exc:
        if slot == "1630":
            return {
                "changed": False,
                "date": cutoff,
                "message": f"{exc}；等待 18:30 补跑",
            }
        raise

    # 市场全景图依赖同一份日更缓存（前复权窗口 + 当年 raw），在写盘前先校验候选追加行。
    panorama_path = data_dir / PANORAMA_PATH
    if not panorama_path.exists():
        raise PanoramaValidationError(
            f"缺少市场全景快照 {panorama_path}，请先运行 python3 -m scripts.market.panorama backfill"
        )
    existing_panorama = json.loads(panorama_path.read_text(encoding="utf-8"))
    validate_panorama_snapshot(existing_panorama, max_date=cutoff)
    panorama_snapshot, panorama_changed = append_panorama_snapshot(
        existing_panorama,
        cache_dir=cache,
        cutoff=cutoff,
        fetched_at=snapshot["fetchedAt"],
    )

    # 板块热力图是独立外部接口抓取的当日截面；先抓取校验，失败则不写 R2、不写任何快照。
    sector_path = data_dir / SECTOR_HEATMAP_PATH
    sector_snapshot: Optional[Dict[str, Any]] = None
    sector_changed = False
    if not _sector_heatmap_is_current(sector_path, cutoff):
        sector_snapshot = build_sector_heatmap_snapshot(
            sector_client or HttpClient(),
            date=cutoff,
            fetched_at=str(snapshot["fetchedAt"]),
        )
        validate_sector_heatmap_snapshot(sector_snapshot, max_date=cutoff)
        sector_changed = True

    # 校验通过后才生成并上传 R2 对象，最后才把 RPS / 市场全景 / 板块热力图快照写到仓库工作区。
    built = build_market_artifacts_from_cache(
        cache,
        calendar=calendar,
        cutoff=cutoff,
        existing_meta=meta,
        engine=engine,
        window_days=window_days,
    )
    upload_artifacts(store, built["artifacts"])
    write_snapshot(
        snapshot,
        output_path=rps_path,
        manifest_path=data_dir / "manifest.json",
        update_manifest=True,
    )
    if panorama_changed:
        write_panorama_snapshot(
            panorama_snapshot,
            output_path=panorama_path,
            manifest_path=data_dir / "manifest.json",
            update_manifest=True,
        )
    if sector_changed and sector_snapshot is not None:
        write_sector_heatmap_snapshot(
            sector_snapshot,
            output_path=sector_path,
            manifest_path=data_dir / "manifest.json",
            update_manifest=True,
        )
    return {
        "changed": True,
        "date": cutoff,
        "message": _snapshot_message(snapshot, cutoff),
        "market": built["meta"],
        "panoramaChanged": panorama_changed,
        "sectorHeatmapChanged": sector_changed,
    }


def run_daily_update(
    data_dir: Path,
    *,
    cache_dir: Optional[Path] = None,
    workers: int = 8,
    start_days: int = 700,
    limit: Optional[int] = None,
    slot: str = "1830",
    min_coverage: float = 0.9,
    store: Optional[MarketStore] = None,
    engine: Optional[ParquetEngine] = None,
    cloud_mode: str = "auto",
    window_days: int = WINDOW_TRADING_DAYS,
    qfq_refresh_days: int = 14,
    sector_client: Optional[Any] = None,
) -> Dict[str, Any]:
    index_path = data_dir / "screener" / "sh000001.json"
    cutoff = _cutoff_from_index(index_path)
    rps_path = data_dir / "rps.json"
    resolved_store = _resolve_store(store, cloud_mode)
    # 云端日更同时维护 RPS 与市场全景；只有两者都已到截止日才整批跳过，
    # 避免某次写入中断后旧 RPS 导致市场全景永远不再追加。
    panorama_current = resolved_store is None or _panorama_is_current(
        data_dir / PANORAMA_PATH, cutoff
    )
    sector_current = resolved_store is None or _sector_heatmap_is_current(
        data_dir / SECTOR_HEATMAP_PATH, cutoff
    )
    if _existing_is_current(rps_path, cutoff) and panorama_current and sector_current:
        return {"changed": False, "date": cutoff, "message": f"已有 {cutoff} 数据"}
    start = _add_days(cutoff, -start_days)

    if resolved_store is None:
        def _run_local_dir(cache: Path) -> Dict[str, Any]:
            return _run_local(
                cache,
                data_dir=data_dir,
                cutoff=cutoff,
                index_path=index_path,
                rps_path=rps_path,
                start=start,
                workers=workers,
                limit=limit,
                slot=slot,
                min_coverage=min_coverage,
            )

        if cache_dir is not None:
            return _run_local_dir(cache_dir.expanduser().resolve())
        with tempfile.TemporaryDirectory(prefix="rps-daily-") as tmp:
            return _run_local_dir(Path(tmp))

    resolved_engine = engine or default_engine()

    def _run_cloud_dir(cache: Path) -> Dict[str, Any]:
        return _run_cloud(
            cache,
            store=resolved_store,
            engine=resolved_engine,
            data_dir=data_dir,
            cutoff=cutoff,
            index_path=index_path,
            rps_path=rps_path,
            workers=workers,
            limit=limit,
            slot=slot,
            min_coverage=min_coverage,
            window_days=window_days,
            qfq_refresh_days=qfq_refresh_days,
            sector_client=sector_client,
        )

    if cache_dir is not None:
        return _run_cloud_dir(cache_dir.expanduser().resolve())
    with tempfile.TemporaryDirectory(prefix="rps-cloud-") as tmp:
        return _run_cloud_dir(Path(tmp))


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--cache-dir", type=Path, default=None)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--start-days", type=int, default=700)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--slot", choices=("1630", "1830"), default="1830")
    parser.add_argument(
        "--store",
        choices=("auto", "local", "r2"),
        default="auto",
        help="行情历史存储：auto=有 MARKET_R2_* 时用 R2，否则临时缓存；local=只用临时缓存；r2=强制 R2",
    )
    parser.add_argument("--window-days", type=int, default=WINDOW_TRADING_DAYS)
    parser.add_argument("--qfq-refresh-days", type=int, default=14)
    args = parser.parse_args(argv)
    try:
        result = run_daily_update(
            args.data_dir.expanduser().resolve(),
            cache_dir=args.cache_dir,
            workers=args.workers,
            start_days=args.start_days,
            limit=args.limit,
            slot=args.slot,
            cloud_mode=args.store,
            window_days=args.window_days,
            qfq_refresh_days=args.qfq_refresh_days,
        )
    except (RpsValidationError, RuntimeError, ValueError, OSError) as exc:
        print(f"[failed] rps: {exc}", file=sys.stderr)
        return 1
    status = "updated" if result["changed"] else "unchanged"
    print(f"[{status}] rps: {result['message']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
