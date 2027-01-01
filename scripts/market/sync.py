"""全市场日 K 云端存储（R2）：一次性导入、每日增量同步、读取恢复本机缓存。

R2 对象布局（独立桶 `stock-workbench-market-data`，默认根路径）：
- `kline/raw/YYYY.parquet`    不复权 OHLCV + amount，按年份分片
- `kline/qfq/YYYY.parquet`    前复权收盘价，按年份分片（bootstrap 全量快照；每日同步更新当年分片）
- `window/qfq-latest.parquet` 全市场最近约 300～320 个交易日的前复权收盘价（RPS 日更读取）
- `universe/latest.json`      最新股票清单
- `meta/latest.json`          截止日、来源、分区统计、抓取时间、每只股票来源

原始响应 / 价格口径仍以同花顺日 K 与腾讯全市场榜单为准，不编造缺失值。
"""
from __future__ import annotations

import datetime as _dt
import gzip
import json
import tempfile
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from scripts.market.parquet import (
    QFQ_COLUMNS,
    RAW_COLUMNS,
    ParquetEngine,
    default_engine,
)
from scripts.market.store import MarketStore
from scripts.rps.cache import (
    cache_paths,
    merge_bars,
    read_stock_cache,
    stock_cache_file,
    write_json,
    write_stock_cache,
)
from scripts.rps.ths import iso_now

SCHEMA_VERSION = 1
RAW_PREFIX = "kline/raw/"
QFQ_PREFIX = "kline/qfq/"
WINDOW_KEY = "window/qfq-latest.parquet"
UNIVERSE_KEY = "universe/latest.json"
META_KEY = "meta/latest.json"
WINDOW_TRADING_DAYS = 320
DEFAULT_SOURCE = "同花顺日K（single_kline）"

RAW_CACHE_COLUMNS = list(RAW_COLUMNS[1:])
QFQ_CACHE_COLUMNS = list(QFQ_COLUMNS[1:])

QFQ_PARTITION_NOTE = (
    "前复权价格会随除权除息整体重算；kline/qfq 年份分片为 bootstrap 快照，"
    "每日同步只重写当年分片，RPS 使用 window/qfq-latest.parquet 滚动窗口。"
)
RAW_SOURCE_SUMMARY = "同花顺日K（single_kline）＋腾讯全市场榜单"
UNIVERSE_SCOPE = "沪深北 A 股（含 ST，不含 B 股 / 指数 / 基金）"

JSON_CONTENT_TYPE = "application/json"
PARQUET_CONTENT_TYPE = "application/octet-stream"


class MarketDataError(RuntimeError):
    """行情云端存储配置 / 数据 / 布局错误。"""


def raw_key(year: int) -> str:
    return f"{RAW_PREFIX}{int(year):04d}.parquet"


def qfq_key(year: int) -> str:
    return f"{QFQ_PREFIX}{int(year):04d}.parquet"


def window_start_date(calendar: Sequence[str], cutoff: str, window_days: int) -> str:
    """取截止日（含）往前第 window_days 个市场交易日的日期；不足时取最早交易日。"""
    if window_days < 1:
        raise MarketDataError("window_days 必须 >= 1")
    eligible = [str(day) for day in calendar if str(day) <= str(cutoff)]
    if not eligible:
        raise MarketDataError(f"交易日历中没有不晚于 {cutoff} 的日期")
    if len(eligible) >= window_days:
        return eligible[-window_days]
    return eligible[0]


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def _write_json_line(handle: Any, payload: Dict[str, Any]) -> None:
    handle.write(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    )
    handle.write("\n")


def _open_ndjson(path: Path) -> Any:
    path.parent.mkdir(parents=True, exist_ok=True)
    if str(path).endswith(".gz"):
        return gzip.open(path, "wt", encoding="utf-8", compresslevel=1)
    return path.open("w", encoding="utf-8")


def _load_json_payload(data: Optional[bytes], label: str) -> Dict[str, Any]:
    if not data:
        raise MarketDataError(f"R2 缺少 {label}")
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise MarketDataError(f"{label} 不是合法 JSON: {exc}") from exc
    if not isinstance(payload, dict):
        raise MarketDataError(f"{label} 不是 JSON 对象")
    return payload


def _universe_stocks(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    stocks = payload.get("stocks")
    if not isinstance(stocks, list) or not stocks:
        raise MarketDataError("股票清单为空或格式不对")
    cleaned: List[Dict[str, Any]] = []
    for stock in stocks:
        if not isinstance(stock, dict) or not stock.get("code"):
            raise MarketDataError("股票清单中存在缺少 code 的记录")
        cleaned.append(stock)
    cleaned.sort(key=lambda item: str(item["code"]))
    return cleaned


def _column_positions(payload: Dict[str, Any], expected: Sequence[str], label: str) -> List[int]:
    columns = payload.get("columns")
    if not isinstance(columns, list):
        columns = list(expected)
    positions: List[int] = []
    for name in expected:
        if name not in columns:
            raise MarketDataError(f"{label} 缺少列 {name}: {columns!r}")
        positions.append(columns.index(name))
    return positions


def load_meta(store: MarketStore) -> Dict[str, Any]:
    meta = _load_json_payload(store.get_bytes(META_KEY), META_KEY)
    if meta.get("schemaVersion") != SCHEMA_VERSION:
        raise MarketDataError(
            f"{META_KEY} schemaVersion 不支持: {meta.get('schemaVersion')!r}"
        )
    return meta


def _sources_map(meta: Dict[str, Any]) -> Dict[str, Dict[str, str]]:
    raw = meta.get("sources")
    sources: Dict[str, Dict[str, str]] = {}
    if isinstance(raw, dict):
        for code, item in raw.items():
            if not isinstance(item, dict):
                continue
            entry: Dict[str, str] = {}
            for kind in ("raw", "qfq"):
                value = item.get(kind)
                if isinstance(value, str) and value.strip():
                    entry[kind] = value
            if entry:
                sources[str(code)] = entry
    return sources


def _year_ndjson_path(root: Path, prefix: str, year: str) -> Path:
    return root / f"{prefix}-{year}.ndjson.gz"


def bootstrap_upload(
    cache_dir: Path,
    store: MarketStore,
    *,
    calendar: Sequence[str],
    window_days: int = WINDOW_TRADING_DAYS,
    engine: Optional[ParquetEngine] = None,
    now: Optional[_dt.datetime] = None,
    progress: Optional[Any] = None,
) -> Dict[str, Any]:
    """把本机全市场缓存（universe + raw + qfq）整理成 Parquet 分片上传 R2。"""
    cache_dir = Path(cache_dir)
    paths = cache_paths(cache_dir)
    if not paths["universe"].is_file():
        raise MarketDataError(f"缺少股票清单缓存: {paths['universe']}")
    universe_payload = _load_json_payload(paths["universe"].read_bytes(), "universe.json")
    stocks = _universe_stocks(universe_payload)
    if not calendar:
        raise MarketDataError("交易日历为空，无法切分前复权窗口")
    engine = engine or default_engine()
    stamp = _iso(now)

    def _report(message: str) -> None:
        if progress is not None:
            progress(message)

    with tempfile.TemporaryDirectory(prefix="market-bootstrap-") as tmp_name:
        tmp = Path(tmp_name)
        raw_handles: Dict[str, Any] = {}
        qfq_handles: Dict[str, Any] = {}
        sources: Dict[str, Dict[str, str]] = {}
        max_raw_date = ""
        max_qfq_date = ""
        raw_row_count = 0
        qfq_row_count = 0
        try:
            for index, stock in enumerate(stocks, 1):
                code = str(stock["code"])
                raw_payload = read_stock_cache(stock_cache_file(cache_dir, "raw", code))
                qfq_payload = read_stock_cache(stock_cache_file(cache_dir, "qfq", code))
                if raw_payload is None or qfq_payload is None:
                    raise MarketDataError(f"缺少 {code} 的不复权 / 前复权缓存文件")
                raw_pos = _column_positions(raw_payload, RAW_CACHE_COLUMNS, f"{code} raw")
                qfq_pos = _column_positions(qfq_payload, QFQ_CACHE_COLUMNS, f"{code} qfq")
                sources[code] = {
                    "raw": str(raw_payload.get("source") or DEFAULT_SOURCE),
                    "qfq": str(qfq_payload.get("source") or DEFAULT_SOURCE),
                }

                for bar in raw_payload.get("bars") or []:
                    day = str(bar[raw_pos[0]])
                    if day > max_raw_date:
                        max_raw_date = day
                    year = day[:4]
                    handle = raw_handles.get(year)
                    if handle is None:
                        handle = _open_ndjson(_year_ndjson_path(tmp, "raw", year))
                        raw_handles[year] = handle
                    _write_json_line(
                        handle,
                        {
                            "code": code,
                            "date": day,
                            "open": bar[raw_pos[1]],
                            "high": bar[raw_pos[2]],
                            "low": bar[raw_pos[3]],
                            "close": bar[raw_pos[4]],
                            "volume": bar[raw_pos[5]],
                            "amount": bar[raw_pos[6]],
                        },
                    )
                    raw_row_count += 1

                for bar in qfq_payload.get("bars") or []:
                    day = str(bar[qfq_pos[0]])
                    if day > max_qfq_date:
                        max_qfq_date = day
                    year = day[:4]
                    handle = qfq_handles.get(year)
                    if handle is None:
                        handle = _open_ndjson(_year_ndjson_path(tmp, "qfq", year))
                        qfq_handles[year] = handle
                    _write_json_line(
                        handle,
                        {"code": code, "date": day, "close": bar[qfq_pos[1]]},
                    )
                    qfq_row_count += 1

                if index % 500 == 0 or index == len(stocks):
                    _report(f"已整理 {index}/{len(stocks)} 只股票缓存")
        finally:
            for handle in list(raw_handles.values()) + list(qfq_handles.values()):
                handle.close()

        if not raw_row_count or not qfq_row_count:
            raise MarketDataError("本机缓存为空，无法上传")
        if not max_qfq_date:
            raise MarketDataError("前复权缓存没有可用日期")

        threshold = window_start_date(calendar, max_qfq_date, window_days)
        window_ndjson = tmp / "window-qfq.ndjson.gz"
        window_rows = 0
        with _open_ndjson(window_ndjson) as window_handle:
            for stock in stocks:
                code = str(stock["code"])
                qfq_payload = read_stock_cache(stock_cache_file(cache_dir, "qfq", code))
                if qfq_payload is None:
                    raise MarketDataError(f"缺少 {code} 的前复权缓存文件")
                qfq_pos = _column_positions(qfq_payload, QFQ_CACHE_COLUMNS, f"{code} qfq")
                for bar in qfq_payload.get("bars") or []:
                    day = str(bar[qfq_pos[0]])
                    if day < threshold or day > max_qfq_date:
                        continue
                    _write_json_line(
                        window_handle,
                        {"code": code, "date": day, "close": bar[qfq_pos[1]]},
                    )
                    window_rows += 1
        if window_rows <= 0:
            raise MarketDataError("前复权窗口为空")

        raw_parts: List[Dict[str, Any]] = []
        for year in sorted(raw_handles):
            part = _encode_and_upload(
                engine,
                store,
                "raw",
                _year_ndjson_path(tmp, "raw", year),
                tmp / f"raw-{year}.parquet",
                raw_key(int(year)),
            )
            raw_parts.append({"year": int(year), **part})
            _report(f"已上传不复权分片 {year}（{part['rowCount']} 行）")

        qfq_parts: List[Dict[str, Any]] = []
        for year in sorted(qfq_handles):
            part = _encode_and_upload(
                engine,
                store,
                "qfq",
                _year_ndjson_path(tmp, "qfq", year),
                tmp / f"qfq-{year}.parquet",
                qfq_key(int(year)),
            )
            qfq_parts.append({"year": int(year), **part})
            _report(f"已上传前复权分片 {year}（{part['rowCount']} 行）")

        window_part = _encode_and_upload(
            engine,
            store,
            "qfq",
            window_ndjson,
            tmp / "window-qfq.parquet",
            WINDOW_KEY,
        )
        _report(f"已上传前复权窗口（{window_part['rowCount']} 行）")

        store.put_bytes(UNIVERSE_KEY, paths["universe"].read_bytes(), content_type=JSON_CONTENT_TYPE)

        meta: Dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "kind": "market-data",
            "updatedAt": stamp,
            "asOf": max(max_raw_date, max_qfq_date),
            "source": RAW_SOURCE_SUMMARY,
            "scope": UNIVERSE_SCOPE,
            "windowTradingDays": int(window_days),
            "universe": {
                "key": UNIVERSE_KEY,
                "count": len(stocks),
                "fetchedAt": str(universe_payload.get("fetchedAt") or ""),
                "source": str(universe_payload.get("source") or ""),
            },
            "window": {
                "key": WINDOW_KEY,
                "requestedTradingDays": int(window_days),
                **window_part,
            },
            "raw": {
                "partitionBy": "year",
                "totalRows": sum(int(item["rowCount"]) for item in raw_parts),
                "partitions": raw_parts,
            },
            "qfq": {
                "partitionBy": "year",
                "totalRows": sum(int(item["rowCount"]) for item in qfq_parts),
                "partitions": qfq_parts,
                "note": QFQ_PARTITION_NOTE,
            },
            "sources": sources,
            "lastSync": {"mode": "bootstrap", "at": stamp},
        }
        store.put_bytes(META_KEY, _json_bytes(meta), content_type=JSON_CONTENT_TYPE)
        return meta


def _encode_and_upload(
    engine: ParquetEngine,
    store: MarketStore,
    kind: str,
    ndjson_path: Path,
    output_path: Path,
    key: str,
) -> Dict[str, Any]:
    if kind == "raw":
        engine.write_raw(ndjson_path, output_path)
        stats = engine.stats_raw(output_path)
    else:
        engine.write_qfq(ndjson_path, output_path)
        stats = engine.stats_qfq(output_path)
    if int(stats.get("rowCount") or 0) <= 0:
        raise MarketDataError(f"{key} 没有数据行")
    data = output_path.read_bytes()
    store.put_bytes(key, data, content_type=PARQUET_CONTENT_TYPE)
    return {
        "key": key,
        **stats,
        "bytes": len(data),
    }


def _iso(now: Optional[_dt.datetime] = None) -> str:
    if now is None:
        return iso_now()
    value = now
    if value.tzinfo is None:
        value = value.replace(tzinfo=_dt.timezone.utc)
    return value.astimezone(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _write_cache_rows(
    cache_dir: Path,
    *,
    kind: str,
    parquet_path: Path,
    engine: ParquetEngine,
    names: Dict[str, str],
    sources: Dict[str, Dict[str, str]],
    fetched_at: str,
    date_filter: Optional[Any] = None,
    merge_existing: bool = False,
) -> List[str]:
    wrote_codes: List[str] = []
    current_code: Optional[str] = None
    current_bars: List[List[Any]] = []

    def _flush() -> None:
        if current_code is None or not current_bars:
            return
        source = (sources.get(current_code) or {}).get(kind) or DEFAULT_SOURCE
        cache_file = stock_cache_file(cache_dir, kind, current_code)
        bars: List[List[Any]] = current_bars
        if merge_existing:
            existing = read_stock_cache(cache_file)
            if existing and existing.get("bars"):
                bars = merge_bars(existing["bars"], bars)
        write_stock_cache(
            cache_file,
            code=current_code,
            name=names.get(current_code, ""),
            adjust="qfq" if kind == "qfq" else "none",
            columns=QFQ_CACHE_COLUMNS if kind == "qfq" else RAW_CACHE_COLUMNS,
            bars=bars,
            source=source,
            fetched_at=fetched_at,
        )
        wrote_codes.append(current_code)

    iterator = engine.iter_qfq(parquet_path) if kind == "qfq" else engine.iter_raw(parquet_path)
    for row in iterator:
        code = str(row[0])
        day = str(row[1])
        if date_filter is not None and not date_filter(day):
            continue
        if code != current_code:
            _flush()
            current_code = code
            current_bars = []
        current_bars.append(list(row[1:]))
    _flush()
    return wrote_codes


def hydrate_cache_from_store(
    cache_dir: Path,
    store: MarketStore,
    *,
    year: int,
    meta: Optional[Dict[str, Any]] = None,
    engine: Optional[ParquetEngine] = None,
) -> Dict[str, Any]:
    """从 R2 读取股票清单、前复权窗口与当年（或上年底）不复权分片，写入临时缓存。"""
    cache_dir = Path(cache_dir)
    paths = cache_paths(cache_dir)
    meta = meta or load_meta(store)
    engine = engine or default_engine()
    universe_payload = _load_json_payload(store.get_bytes(UNIVERSE_KEY), UNIVERSE_KEY)
    stocks = _universe_stocks(universe_payload)
    write_json(paths["universe"], universe_payload)
    names = {str(stock["code"]): str(stock.get("name", "")) for stock in stocks}
    sources = _sources_map(meta)
    fetched_at = str(meta.get("updatedAt") or iso_now())

    window_bytes = store.get_bytes(WINDOW_KEY)
    if not window_bytes:
        raise MarketDataError(f"R2 缺少 {WINDOW_KEY}，请先运行 python3 -m scripts.market.bootstrap")

    raw_bytes = store.get_bytes(raw_key(year))
    raw_filter = None
    if raw_bytes is None and year > 1970:
        previous = store.get_bytes(raw_key(year - 1))
        if previous is not None:
            raw_bytes = previous
            carry_start = f"{year - 1}-11-01"
            raw_filter = lambda day: day >= carry_start

    qfq_year_bytes = store.get_bytes(qfq_key(year))
    with tempfile.TemporaryDirectory(prefix="market-hydrate-") as tmp_name:
        tmp = Path(tmp_name)
        window_path = tmp / "window.parquet"
        window_path.write_bytes(window_bytes)
        qfq_codes = set(
            _write_cache_rows(
                cache_dir,
                kind="qfq",
                parquet_path=window_path,
                engine=engine,
                names=names,
                sources=sources,
                fetched_at=fetched_at,
            )
        )
        if qfq_year_bytes:
            qfq_year_path = tmp / "qfq-year.parquet"
            qfq_year_path.write_bytes(qfq_year_bytes)
            qfq_codes.update(
                _write_cache_rows(
                    cache_dir,
                    kind="qfq",
                    parquet_path=qfq_year_path,
                    engine=engine,
                    names=names,
                    sources=sources,
                    fetched_at=fetched_at,
                    date_filter=lambda day: day.startswith(f"{year:04d}-"),
                    merge_existing=True,
                )
            )
        raw_files = 0
        if raw_bytes:
            raw_path = tmp / "raw.parquet"
            raw_path.write_bytes(raw_bytes)
            raw_files = len(
                set(
                    _write_cache_rows(
                        cache_dir,
                        kind="raw",
                        parquet_path=raw_path,
                        engine=engine,
                        names=names,
                        sources=sources,
                        fetched_at=fetched_at,
                        date_filter=raw_filter,
                    )
                )
            )
    return {
        "universeCount": len(stocks),
        "qfqCached": len(qfq_codes),
        "rawCached": raw_files,
        "meta": meta,
    }


def _replace_partition(
    partitions: Iterable[Any], year: int, entry: Dict[str, Any]
) -> List[Dict[str, Any]]:
    merged: List[Dict[str, Any]] = []
    for item in partitions:
        if not isinstance(item, dict):
            continue
        if int(item.get("year", -1)) == int(year):
            continue
        merged.append(dict(item))
    merged.append(entry)
    merged.sort(key=lambda item: int(item.get("year", 0)))
    return merged


def build_market_artifacts_from_cache(
    cache_dir: Path,
    *,
    calendar: Sequence[str],
    cutoff: str,
    existing_meta: Dict[str, Any],
    engine: Optional[ParquetEngine] = None,
    window_days: int = WINDOW_TRADING_DAYS,
    now: Optional[_dt.datetime] = None,
) -> Dict[str, Any]:
    """从每日抓取后的本机缓存生成待上传 R2 的全部对象（不直接写 R2）。"""
    cache_dir = Path(cache_dir)
    if existing_meta.get("schemaVersion") != SCHEMA_VERSION:
        raise MarketDataError("R2 meta/latest.json 缺失或 schemaVersion 不支持，请先运行 bootstrap")
    if not calendar:
        raise MarketDataError("交易日历为空")
    try:
        _dt.date.fromisoformat(str(cutoff))
    except ValueError as exc:
        raise MarketDataError(f"截止日不合法: {cutoff!r}") from exc
    year = int(str(cutoff)[:4])
    engine = engine or default_engine()
    threshold = window_start_date(calendar, str(cutoff), window_days)

    paths = cache_paths(cache_dir)
    if not paths["universe"].is_file():
        raise MarketDataError(f"缺少股票清单缓存: {paths['universe']}")
    universe_bytes = paths["universe"].read_bytes()
    universe_payload = _load_json_payload(universe_bytes, "universe.json")
    stocks = _universe_stocks(universe_payload)
    existing_sources = _sources_map(existing_meta)
    new_sources: Dict[str, Dict[str, str]] = {}
    stamp = _iso(now)

    with tempfile.TemporaryDirectory(prefix="market-daily-") as tmp_name:
        tmp = Path(tmp_name)
        raw_ndjson = tmp / "raw-year.ndjson.gz"
        qfq_ndjson = tmp / "qfq-year.ndjson.gz"
        window_ndjson = tmp / "window-qfq.ndjson.gz"
        raw_count = 0
        qfq_year_count = 0
        window_count = 0
        year_prefix = f"{year:04d}-"
        raw_pos_default = list(RAW_CACHE_COLUMNS)
        qfq_pos_default = list(QFQ_CACHE_COLUMNS)

        with _open_ndjson(raw_ndjson) as raw_out, _open_ndjson(qfq_ndjson) as qfq_out, _open_ndjson(
            window_ndjson
        ) as window_out:
            for stock in stocks:
                code = str(stock["code"])
                qfq_payload = read_stock_cache(stock_cache_file(cache_dir, "qfq", code))
                raw_payload = read_stock_cache(stock_cache_file(cache_dir, "raw", code))
                if qfq_payload is None:
                    raise MarketDataError(f"缺少 {code} 的前复权缓存文件")
                if raw_payload is None:
                    raise MarketDataError(f"缺少 {code} 的不复权缓存文件")
                qfq_pos = _column_positions(qfq_payload, qfq_pos_default, f"{code} qfq")
                raw_pos = _column_positions(raw_payload, raw_pos_default, f"{code} raw")
                old = existing_sources.get(code) or {}
                raw_source = str(raw_payload.get("source") or old.get("raw") or DEFAULT_SOURCE)
                qfq_source = str(qfq_payload.get("source") or old.get("qfq") or DEFAULT_SOURCE)
                new_sources[code] = {"raw": raw_source, "qfq": qfq_source}

                for bar in qfq_payload.get("bars") or []:
                    day = str(bar[qfq_pos[0]])
                    if day > cutoff:
                        continue
                    if day >= threshold:
                        _write_json_line(
                            window_out,
                            {"code": code, "date": day, "close": bar[qfq_pos[1]]},
                        )
                        window_count += 1
                    if day.startswith(year_prefix):
                        _write_json_line(
                            qfq_out,
                            {"code": code, "date": day, "close": bar[qfq_pos[1]]},
                        )
                        qfq_year_count += 1

                for bar in raw_payload.get("bars") or []:
                    day = str(bar[raw_pos[0]])
                    if not day.startswith(year_prefix) or day > cutoff:
                        continue
                    _write_json_line(
                        raw_out,
                        {
                            "code": code,
                            "date": day,
                            "open": bar[raw_pos[1]],
                            "high": bar[raw_pos[2]],
                            "low": bar[raw_pos[3]],
                            "close": bar[raw_pos[4]],
                            "volume": bar[raw_pos[5]],
                            "amount": bar[raw_pos[6]],
                        },
                    )
                    raw_count += 1

        if raw_count <= 0 or qfq_year_count <= 0 or window_count <= 0:
            raise MarketDataError(
                f"待上传行情为空（raw={raw_count}, qfq={qfq_year_count}, window={window_count}）"
            )

        raw_path = tmp / f"raw-{year}.parquet"
        qfq_path = tmp / f"qfq-{year}.parquet"
        window_path = tmp / "window-qfq.parquet"
        engine.write_raw(raw_ndjson, raw_path)
        engine.write_qfq(qfq_ndjson, qfq_path)
        engine.write_qfq(window_ndjson, window_path)
        raw_stats = engine.stats_raw(raw_path)
        qfq_stats = engine.stats_qfq(qfq_path)
        window_stats = engine.stats_qfq(window_path)
        raw_bytes = raw_path.read_bytes()
        qfq_bytes = qfq_path.read_bytes()
        window_bytes = window_path.read_bytes()

    raw_entry = {"year": year, "key": raw_key(year), **raw_stats, "bytes": len(raw_bytes)}
    qfq_entry = {"year": year, "key": qfq_key(year), **qfq_stats, "bytes": len(qfq_bytes)}
    raw_section = dict(existing_meta.get("raw") or {})
    raw_parts = _replace_partition(raw_section.get("partitions") or [], year, raw_entry)
    raw_section.update(
        {
            "partitionBy": "year",
            "totalRows": sum(int(item.get("rowCount") or 0) for item in raw_parts),
            "partitions": raw_parts,
        }
    )
    qfq_section = dict(existing_meta.get("qfq") or {})
    qfq_parts = _replace_partition(qfq_section.get("partitions") or [], year, qfq_entry)
    qfq_section.update(
        {
            "partitionBy": "year",
            "totalRows": sum(int(item.get("rowCount") or 0) for item in qfq_parts),
            "partitions": qfq_parts,
            "note": qfq_section.get("note") or QFQ_PARTITION_NOTE,
        }
    )

    status_path = paths["status"]
    fetched_at = stamp
    if status_path.is_file():
        try:
            status_payload = json.loads(status_path.read_text(encoding="utf-8"))
            if isinstance(status_payload.get("updatedAt"), str):
                fetched_at = status_payload["updatedAt"]
        except (ValueError, OSError):
            pass

    meta: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": "market-data",
        "updatedAt": stamp,
        "asOf": str(cutoff),
        "source": RAW_SOURCE_SUMMARY,
        "scope": UNIVERSE_SCOPE,
        "windowTradingDays": int(window_days),
        "universe": {
            "key": UNIVERSE_KEY,
            "count": len(stocks),
            "fetchedAt": str(universe_payload.get("fetchedAt") or ""),
            "source": str(universe_payload.get("source") or ""),
        },
        "window": {
            "key": WINDOW_KEY,
            "requestedTradingDays": int(window_days),
            **window_stats,
            "bytes": len(window_bytes),
        },
        "raw": raw_section,
        "qfq": qfq_section,
        "sources": new_sources,
        "lastSync": {"mode": "daily", "cutoff": str(cutoff), "at": stamp, "fetchedAt": fetched_at},
    }

    artifacts: List[Tuple[str, bytes, str]] = [
        (raw_key(year), raw_bytes, PARQUET_CONTENT_TYPE),
        (qfq_key(year), qfq_bytes, PARQUET_CONTENT_TYPE),
        (WINDOW_KEY, window_bytes, PARQUET_CONTENT_TYPE),
        (UNIVERSE_KEY, universe_bytes, JSON_CONTENT_TYPE),
        (META_KEY, _json_bytes(meta), JSON_CONTENT_TYPE),
    ]
    return {"artifacts": artifacts, "meta": meta}


def upload_artifacts(store: MarketStore, artifacts: Sequence[Tuple[str, bytes, str]]) -> None:
    for key, data, content_type in artifacts:
        store.put_bytes(key, data, content_type=content_type)
