#!/usr/bin/env python3
"""从本地全市场日 K 缓存生成 RPS 快照 data/snapshots/rps.json。

用法（仓库根目录，先跑 fetch_kline）：
    python3 -m scripts.rps.build_snapshot
    python3 -m scripts.rps.build_snapshot --cache-dir .cache/a-stock --cutoff 2026-12-31
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from scripts.rps.cache import (
    DEFAULT_CACHE_DIR,
    cache_paths,
    read_stock_cache,
    stock_cache_file,
    write_json,
)
from scripts.rps.compute import (
    RPS_WINDOWS,
    RpsValidationError,
    assemble_rps_snapshot,
    calendar_from_bars,
    compute_returns,
)

ROOT = Path(__file__).resolve().parents[2]
SNAPSHOTS_DIR = ROOT / "data" / "snapshots"
RPS_PATH = SNAPSHOTS_DIR / "rps.json"
MANIFEST_PATH = SNAPSHOTS_DIR / "manifest.json"
INDEX_PATH = SNAPSHOTS_DIR / "screener" / "sh000001.json"
BEIJING = _dt.timezone(_dt.timedelta(hours=8))


class RpsCoverageError(RpsValidationError):
    """截止日覆盖不足（上游尚未发布当日行情或数据不完整）。"""


def _iso_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _load_calendar(index_path: Path, cache_dir: Path) -> List[str]:
    if index_path.exists():
        payload = json.loads(index_path.read_text(encoding="utf-8"))
        dates = calendar_from_bars(payload)
        if dates:
            return dates
    # 回退：用缓存里任意股票日期做交易日历（不理想，仅防站内指数快照缺失）。
    universe_path = cache_paths(cache_dir)["universe"]
    if universe_path.exists():
        stocks = json.loads(universe_path.read_text(encoding="utf-8")).get("stocks", [])
        for stock in stocks:
            raw = read_stock_cache(stock_cache_file(cache_dir, "raw", str(stock["code"])))
            if raw and raw.get("bars"):
                return [str(row[0]) for row in raw["bars"]]
    return []


def load_entries(
    cache_dir: Path,
    *,
    calendar: List[str],
    cutoff: str,
) -> tuple[List[Dict[str, Any]], int]:
    universe_path = cache_paths(cache_dir)["universe"]
    if not universe_path.exists():
        raise RpsValidationError(f"缺少股票清单缓存: {universe_path}")
    universe = json.loads(universe_path.read_text(encoding="utf-8"))
    stocks = universe.get("stocks")
    if not isinstance(stocks, list) or not stocks:
        raise RpsValidationError("股票清单缓存为空")
    entries: List[Dict[str, Any]] = []
    for stock in stocks:
        code = str(stock["code"])
        name = str(stock.get("name", "")).strip() or code
        qfq = read_stock_cache(stock_cache_file(cache_dir, "qfq", code))
        if not qfq or not isinstance(qfq.get("bars"), list) or not qfq["bars"]:
            entries.append({"code": code, "name": name, "has_cutoff": False, "returns": {}})
            continue
        has_cutoff, returns = compute_returns(
            qfq["bars"],
            cutoff=cutoff,
            calendar=calendar,
            windows=RPS_WINDOWS,
        )
        entries.append(
            {
                "code": code,
                "name": name,
                "has_cutoff": has_cutoff,
                "returns": returns,
            }
        )
    return entries, len(stocks)


def _update_manifest(snapshot: Dict[str, Any], manifest_path: Optional[Path] = None) -> None:
    manifest_path = manifest_path or MANIFEST_PATH
    manifest: Dict[str, Any] = {}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    files = manifest.get("files")
    if not isinstance(files, list):
        files = []
    entry = {
        "path": "rps.json",
        "kind": "rps-daily",
        "name": "相对强度 RPS（全市场个股动量排行）",
        "date": snapshot["date"],
        "start": snapshot["date"],
        "end": snapshot["date"],
        "rowCount": snapshot["rowCount"],
        "universeCount": snapshot["universeCount"],
        "rankedCount": snapshot["rankedCount"],
        "source": snapshot["source"],
        "asOf": snapshot["asOf"],
        "fetchedAt": snapshot["fetchedAt"],
    }
    replaced = False
    for index, existing in enumerate(files):
        if isinstance(existing, dict) and existing.get("path") == "rps.json":
            files[index] = entry
            replaced = True
            break
    if not replaced:
        files.append(entry)
    manifest["files"] = files
    previous_cutoff = str(manifest.get("dataCutoff") or "")
    manifest["dataCutoff"] = max(previous_cutoff, str(snapshot["date"])) if previous_cutoff else str(snapshot["date"])
    today = _dt.datetime.now(BEIJING).date().isoformat()
    manifest["generatedAt"] = max(str(manifest.get("generatedAt") or ""), today)
    write_json(manifest_path, manifest)


def write_snapshot(
    snapshot: Dict[str, Any],
    *,
    output_path: Path = RPS_PATH,
    manifest_path: Optional[Path] = None,
    update_manifest: bool = True,
) -> None:
    """把已校验的 RPS 快照写入磁盘，可选更新 manifest。"""
    write_json(output_path, snapshot)
    if update_manifest:
        _update_manifest(snapshot, manifest_path or MANIFEST_PATH)


def build_snapshot(
    *,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    cutoff: Optional[str] = None,
    index_path: Path = INDEX_PATH,
    output_path: Path = RPS_PATH,
    manifest_path: Optional[Path] = None,
    update_manifest: bool = True,
    min_coverage: float = 0.0,
    write_output: bool = True,
) -> Dict[str, Any]:
    calendar = _load_calendar(index_path, cache_dir)
    if not calendar:
        raise RpsValidationError("没有交易日历，无法计算 RPS")
    if cutoff is None:
        cutoff = calendar[-1]
    cutoff = str(cutoff)
    entries, universe_count = load_entries(cache_dir, calendar=calendar, cutoff=cutoff)
    active_count = sum(1 for entry in entries if entry.get("has_cutoff"))
    if min_coverage > 0 and universe_count > 0 and active_count / universe_count < min_coverage:
        raise RpsCoverageError(
            f"{cutoff} 只有 {active_count} / {universe_count} 只有收盘"
            f"（覆盖率 {active_count / universe_count:.1%} < {min_coverage:.0%}），"
            "视为上游尚未发布完整行情"
        )
    status_path = cache_paths(cache_dir)["status"]
    fetched_at = _iso_now()
    if status_path.exists():
        try:
            status = json.loads(status_path.read_text(encoding="utf-8"))
            if isinstance(status.get("updatedAt"), str):
                fetched_at = status["updatedAt"]
        except ValueError:
            pass
    snapshot = assemble_rps_snapshot(
        entries,
        cutoff=cutoff,
        source="同花顺日K（前复权收盘价，经 a-stock-data 接口）＋腾讯全市场榜单",
        fetched_at=fetched_at,
        universe_count=universe_count,
        scope="沪深北 A 股（含 ST）；剔除当日无收盘 / 停牌个股，窗口历史不足记 —",
    )
    if min_coverage > 0 and universe_count > 0:
        coverage = snapshot["rankedCount"] / universe_count
        if coverage < min_coverage:
            raise RpsCoverageError(
                f"{cutoff} 只有 {snapshot['rankedCount']} / {universe_count} 只有收盘"
                f"（覆盖率 {coverage:.1%} < {min_coverage:.0%}），视为上游尚未发布完整行情"
            )
    if write_output:
        write_snapshot(
            snapshot,
            output_path=output_path,
            manifest_path=manifest_path,
            update_manifest=update_manifest,
        )
    return snapshot


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--cutoff", default=None, help="截止交易日 YYYY-MM-DD，默认取上证日线快照最后一天")
    parser.add_argument("--no-manifest", action="store_true", help="只写 rps.json，不更新 manifest")
    args = parser.parse_args(argv)
    try:
        snapshot = build_snapshot(
            cache_dir=args.cache_dir.expanduser().resolve(),
            cutoff=args.cutoff,
            update_manifest=not args.no_manifest,
        )
    except (RpsValidationError, ValueError) as exc:
        print(f"生成 RPS 快照失败：{exc}", file=sys.stderr)
        return 1
    print(
        f"已写入 {RPS_PATH.relative_to(ROOT)}：{snapshot['date']} · "
        f"参与排名 {snapshot['rankedCount']} / 全市场 {snapshot['universeCount']} 只 · "
        f"RPS250≥90 {snapshot['strongCounts']['250']} 只"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
