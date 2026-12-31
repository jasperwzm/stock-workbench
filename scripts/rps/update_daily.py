#!/usr/bin/env python3
"""每个交易日盘后更新 RPS 快照（供 GitHub Actions 自动取数调用）。

- 截止日取站内上证日线快照的最后一天（由 scripts.data.update_snapshots 先更新）；
- 若现有 rps.json 已是该截止日且校验通过，直接跳过（幂等，不联网）；
- 否则用临时缓存抓取全市场近 700 天前复权收盘价（只抓 RPS 需要的最近窗口，不把全量历史写进仓库），
  生成 data/snapshots/rps.json 并更新 manifest 对应条目；
- --slot 1630 时若当日行情覆盖不足（上游尚未发布）按「等待 18:30 补跑」处理：退出码 0、保留旧快照；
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

from scripts.rps.build_snapshot import BEIJING, RpsCoverageError, build_snapshot
from scripts.rps.compute import RpsValidationError, validate_rps_snapshot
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


def _existing_is_current(path: Path, cutoff: str) -> bool:
    if not path.exists():
        return False
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        validate_rps_snapshot(payload)
    except (ValueError, RpsValidationError):
        return False
    return str(payload.get("date")) == cutoff


def run_daily_update(
    data_dir: Path,
    *,
    cache_dir: Optional[Path] = None,
    workers: int = 8,
    start_days: int = 700,
    limit: Optional[int] = None,
    slot: str = "1830",
    min_coverage: float = 0.9,
) -> Dict[str, Any]:
    index_path = data_dir / "screener" / "sh000001.json"
    cutoff = _cutoff_from_index(index_path)
    rps_path = data_dir / "rps.json"
    if _existing_is_current(rps_path, cutoff):
        return {"changed": False, "date": cutoff, "message": f"已有 {cutoff} 数据"}
    start = _add_days(cutoff, -start_days)

    def _run(cache: Path) -> Dict[str, Any]:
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
            "message": (
                f"更新至 {cutoff}：参与排名 {snapshot['rankedCount']} / 全市场 "
                f"{snapshot['universeCount']} 只，RPS250≥90 {snapshot['strongCounts']['250']} 只"
            ),
        }

    if cache_dir is not None:
        return _run(cache_dir.expanduser().resolve())
    with tempfile.TemporaryDirectory(prefix="rps-daily-") as tmp:
        return _run(Path(tmp))


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--cache-dir", type=Path, default=None)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--start-days", type=int, default=700)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--slot", choices=("1630", "1830"), default="1830")
    args = parser.parse_args(argv)
    try:
        result = run_daily_update(
            args.data_dir.expanduser().resolve(),
            cache_dir=args.cache_dir,
            workers=args.workers,
            start_days=args.start_days,
            limit=args.limit,
            slot=args.slot,
        )
    except (RpsValidationError, RuntimeError, ValueError) as exc:
        print(f"[failed] rps: {exc}", file=sys.stderr)
        return 1
    status = "updated" if result["changed"] else "unchanged"
    print(f"[{status}] rps: {result['message']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
