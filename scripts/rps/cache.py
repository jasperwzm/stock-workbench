"""全市场日 K 本地缓存：每只股票一个 gzip JSON，断点续跑、按日期合并。

缓存目录默认 `.cache/a-stock`（已 gitignore，不进公开仓库）：
- universe.json        股票清单（来自腾讯全市场榜单）
- raw/<symbol>.json.gz 不复权全历史日 K：date/open/high/low/close/volume/amount
- qfq/<symbol>.json.gz 前复权收盘价：date/close（用于计算区间收益）
- fetch-status.json    最近一次抓取的状态与失败清单
"""
from __future__ import annotations

import gzip
import json
import os
import tempfile
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence

DEFAULT_CACHE_DIR = Path(".cache/a-stock")


def cache_paths(cache_dir: Path) -> Dict[str, Path]:
    return {
        "root": cache_dir,
        "universe": cache_dir / "universe.json",
        "raw": cache_dir / "raw",
        "qfq": cache_dir / "qfq",
        "status": cache_dir / "fetch-status.json",
    }


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        Path(tmp_name).replace(path)
    finally:
        try:
            Path(tmp_name).unlink(missing_ok=True)
        except OSError:
            pass


def write_json(path: Path, payload: Any) -> None:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    _atomic_write_bytes(path, text.encode("utf-8"))


def write_gzip_json(path: Path, payload: Any) -> None:
    # mtime=0 保证同一内容的压缩结果稳定，方便人工比对缓存。
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    _atomic_write_bytes(path, gzip.compress(raw, compresslevel=6, mtime=0))


def read_gzip_json(path: Path) -> Any:
    with gzip.open(path, "rt", encoding="utf-8") as handle:
        return json.load(handle)


def read_stock_cache(path: Path) -> Optional[Dict[str, Any]]:
    if not path.exists():
        return None
    payload = read_gzip_json(path)
    if not isinstance(payload, dict) or not isinstance(payload.get("bars"), list):
        raise ValueError(f"缓存格式不对: {path}")
    return payload


def write_stock_cache(
    path: Path,
    *,
    code: str,
    name: str,
    adjust: str,
    columns: Sequence[str],
    bars: Sequence[Sequence[Any]],
    source: str,
    fetched_at: str,
) -> None:
    write_gzip_json(
        path,
        {
            "schemaVersion": 1,
            "code": code,
            "name": name,
            "adjust": adjust,
            "source": source,
            "fetchedAt": fetched_at,
            "columns": list(columns),
            "rowCount": len(bars),
            "bars": [list(row) for row in bars],
        },
    )


def merge_bars(
    existing: Sequence[Sequence[Any]],
    incoming: Sequence[Sequence[Any]],
) -> List[List[Any]]:
    """按日期合并两份日 K；同一日期以 incoming 为准，结果严格按日期升序。"""
    by_date: Dict[str, List[Any]] = {}
    for row in existing:
        if not isinstance(row, (list, tuple)) or not row:
            continue
        by_date[str(row[0])] = list(row)
    for row in incoming:
        if not isinstance(row, (list, tuple)) or not row:
            continue
        by_date[str(row[0])] = list(row)
    return [by_date[date] for date in sorted(by_date)]


def stock_cache_file(cache_dir: Path, kind: str, code: str) -> Path:
    return cache_paths(cache_dir)[kind] / f"{code}.json.gz"
