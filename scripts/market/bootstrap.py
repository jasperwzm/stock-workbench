#!/usr/bin/env python3
"""把本机全市场日 K 缓存一次性导入 R2 行情桶（Parquet 分片）。

用法（仓库根目录）：
    python3 -m scripts.market.bootstrap
    python3 -m scripts.market.bootstrap --cache-dir .cache/a-stock --window-days 320

需要先在环境变量配置独立行情桶凭据（只放 Actions Secrets / 本机环境，不进仓库）：
    MARKET_R2_ACCOUNT_ID
    MARKET_R2_ACCESS_KEY_ID
    MARKET_R2_SECRET_ACCESS_KEY
    MARKET_R2_BUCKET_NAME
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, List, Optional

from scripts.market.store import market_store_from_env
from scripts.market.sync import WINDOW_TRADING_DAYS, MarketDataError, bootstrap_upload
from scripts.rps.cache import DEFAULT_CACHE_DIR
from scripts.rps.compute import calendar_from_bars

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_INDEX = ROOT / "data" / "snapshots" / "screener" / "sh000001.json"


def _load_calendar(index_path: Path) -> List[str]:
    if not index_path.is_file():
        raise MarketDataError(f"缺少指数日线快照，无法取得交易日历: {index_path}")
    payload: Any = json.loads(index_path.read_text(encoding="utf-8"))
    return calendar_from_bars(payload)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--index", type=Path, default=DEFAULT_INDEX)
    parser.add_argument("--window-days", type=int, default=WINDOW_TRADING_DAYS)
    args = parser.parse_args(argv)
    try:
        store = market_store_from_env()
        calendar = _load_calendar(args.index.expanduser().resolve())
        meta = bootstrap_upload(
            args.cache_dir.expanduser().resolve(),
            store,
            calendar=calendar,
            window_days=args.window_days,
            progress=lambda message: print(f"[bootstrap] {message}", flush=True),
        )
    except (MarketDataError, RuntimeError, ValueError, OSError) as exc:
        print(f"[failed] market bootstrap: {exc}", file=sys.stderr)
        return 1
    print(
        f"[bootstrap] 完成：截止 {meta['asOf']}，股票 {meta['universe']['count']} 只，"
        f"不复权 {meta['raw']['totalRows']} 行 / {len(meta['raw']['partitions'])} 个年份分片，"
        f"前复权 {meta['qfq']['totalRows']} 行，窗口 {meta['window']['rowCount']} 行"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
