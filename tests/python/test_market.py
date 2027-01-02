"""行情云端存储离线测试（假 R2 + 假 Parquet 引擎，不连外网）。"""
from __future__ import annotations

import datetime as _dt
import gzip
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Sequence, Tuple
from unittest import mock

from scripts.market.panorama import (
    PANORAMA_PATH,
    PanoramaValidationError,
    build_panorama_history,
    write_panorama_snapshot,
)
from scripts.market.parquet import QFQ_COLUMNS, RAW_COLUMNS
from scripts.market.sector_heatmap import (
    SECTOR_HEATMAP_PATH,
    SectorHeatmapValidationError,
    build_sector_heatmap_snapshot,
    write_sector_heatmap_snapshot,
)
from scripts.market.store import MARKET_ENV_PREFIX, market_env_configured
from scripts.market.sync import (
    META_KEY,
    QFQ_PREFIX,
    RAW_PREFIX,
    UNIVERSE_KEY,
    WINDOW_KEY,
    MarketDataError,
    bootstrap_upload,
    build_market_artifacts_from_cache,
    hydrate_cache_from_store,
    load_meta,
    window_start_date,
)
from scripts.rps.build_snapshot import RpsCoverageError
from scripts.rps.cache import (
    cache_paths,
    read_stock_cache,
    stock_cache_file,
    write_json,
    write_stock_cache,
)
from scripts.rps.fetch_kline import _qfq_has_adjustment
from scripts.rps.update_daily import run_daily_update

CALENDAR = [
    "2026-01-05",
    "2026-01-06",
    "2026-01-07",
    "2026-01-08",
    "2026-01-09",
    "2026-01-12",
]


class FakeSectorClient:
    """极小腾讯板块榜响应：hy / hy2 / gn 各一条，避免离线测试联网。"""

    def get(self, url: str, headers: Any = None, encoding: str = "utf-8") -> str:
        from urllib.parse import parse_qs, urlparse

        board_type = parse_qs(urlparse(url).query)["board_type"][0]
        prefix = {"hy": "pt0180", "hy2": "pt0181", "gn": "pt02GN"}[board_type]
        row = {
            "code": f"{prefix}0001",
            "name": f"{board_type}板块",
            "zdf": "1.23",
            "zdf_d5": "2.34",
            "zdf_d20": "-1.11",
            "zdf_y": "5.67",
            "turnover": "10000",
            "zsz": "200",
            "ltsz": "150",
            "hsl": "1.5",
            "zgb": "10/20",
            "lzg": {"code": "sh600000", "name": "领涨股", "zdf": "10.01"},
        }
        return json.dumps(
            {"code": 0, "msg": "ok", "data": {"total": 1, "offset": 0, "rank_list": [row]}},
            ensure_ascii=False,
        )


class FakeStore:
    def __init__(self) -> None:
        self.objects: Dict[str, bytes] = {}
        self.put_order: List[str] = []

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        self.put_order.append(key)
        self.objects[key] = bytes(data)

    def get_bytes(self, key: str) -> Optional[bytes]:
        return self.objects.get(key)

    def list_keys(self, prefix: str) -> List[str]:
        return sorted(key for key in self.objects if key.startswith(prefix))


class FakeParquetEngine:
    """用 JSON 文件模拟 Parquet 文件，验证存储编排与行数据。"""

    def _write(self, ndjson_path: Path, output_path: Path, kind: str) -> None:
        columns = list(RAW_COLUMNS if kind == "raw" else QFQ_COLUMNS)
        rows: List[List[Any]] = []
        with _open_maybe_gzip(ndjson_path) as handle:
            for line in handle:
                if not line.strip():
                    continue
                obj = json.loads(line)
                row: List[Any] = []
                for column in columns:
                    value = obj.get(column)
                    if column in ("code", "date"):
                        row.append(str(value))
                    elif value is None:
                        row.append(None)
                    else:
                        row.append(float(value))
                rows.append(row)
        rows.sort(key=lambda row: (str(row[0]), str(row[1])))
        output_path.write_bytes(
            json.dumps(
                {"kind": kind, "columns": columns, "rows": rows},
                ensure_ascii=False,
            ).encode("utf-8")
        )

    def write_raw(self, ndjson_path: Path, output_path: Path) -> None:
        self._write(ndjson_path, output_path, "raw")

    def write_qfq(self, ndjson_path: Path, output_path: Path) -> None:
        self._write(ndjson_path, output_path, "qfq")

    def _rows(self, parquet_path: Path) -> List[List[Any]]:
        payload = json.loads(ParquetFile(parquet_path).read_text(encoding="utf-8"))
        return payload["rows"]

    def _iter(self, parquet_path: Path) -> Iterator[Tuple[Any, ...]]:
        for row in self._rows(parquet_path):
            yield tuple(row)

    def iter_raw(self, parquet_path: Path) -> Iterator[Tuple[Any, ...]]:
        return self._iter(parquet_path)

    def iter_qfq(self, parquet_path: Path) -> Iterator[Tuple[Any, ...]]:
        return self._iter(parquet_path)

    def _stats(self, parquet_path: Path) -> Dict[str, Any]:
        rows = self._rows(parquet_path)
        dates = [str(row[1]) for row in rows]
        return {
            "rowCount": len(rows),
            "symbolCount": len({str(row[0]) for row in rows}),
            "dateCount": len(set(dates)),
            "start": min(dates) if dates else None,
            "end": max(dates) if dates else None,
        }

    def stats_raw(self, parquet_path: Path) -> Dict[str, Any]:
        return self._stats(parquet_path)

    def stats_qfq(self, parquet_path: Path) -> Dict[str, Any]:
        return self._stats(parquet_path)


class ParquetFile:
    """测试辅助：把假引擎写出的 JSON 文件当普通文本读。"""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)

    def read_text(self, encoding: str = "utf-8") -> str:
        return self.path.read_text(encoding=encoding)


def _open_maybe_gzip(path: Path) -> Any:
    if str(path).endswith(".gz"):
        return gzip.open(path, "rt", encoding="utf-8")
    return path.open("r", encoding="utf-8")


def make_cache(
    root: Path,
    calendar: Sequence[str] = CALENDAR[:-1],
    *,
    stocks: Optional[List[Dict[str, Any]]] = None,
) -> Path:
    cache = root / "cache"
    stock_rows = stocks or [
        {"code": "sh600001", "name": "股票A", "suspended": False, "stock_type": "GP"},
        {"code": "sh600002", "name": "股票B", "suspended": False, "stock_type": "GP"},
    ]
    write_json(
        cache_paths(cache)["universe"],
        {
            "schemaVersion": 1,
            "fetchedAt": "2026-01-09T08:00:00Z",
            "source": "腾讯全市场榜单（aStock + bjs）",
            "scope": "沪深北 A 股（含 ST，不含 B 股 / 指数 / 基金）",
            "count": len(stock_rows),
            "stocks": stock_rows,
        },
    )
    for index, stock in enumerate(stock_rows):
        code = str(stock["code"])
        base = 10.0 + index * 5.0
        qfq_source = "腾讯日K（newfqkline，ST 兜底）" if index == 1 else "同花顺日K（single_kline）"
        raw_source = qfq_source
        qfq_bars = [[day, round(base + day_index, 2)] for day_index, day in enumerate(calendar)]
        raw_bars = [
            [
                day,
                round(base + day_index, 2),
                round(base + day_index + 0.5, 2),
                round(base + day_index - 0.5, 2),
                round(base + day_index + 0.1, 2),
                None if day_index == 0 else 1000.0 * (day_index + 1),
                None if day_index == 0 else 10000.0 * (day_index + 1),
            ]
            for day_index, day in enumerate(calendar)
        ]
        write_stock_cache(
            stock_cache_file(cache, "qfq", code),
            code=code,
            name=str(stock["name"]),
            adjust="qfq",
            columns=["date", "close"],
            bars=qfq_bars,
            source=qfq_source,
            fetched_at="2026-01-09T08:00:00Z",
        )
        write_stock_cache(
            stock_cache_file(cache, "raw", code),
            code=code,
            name=str(stock["name"]),
            adjust="none",
            columns=["date", "open", "high", "low", "close", "volume", "amount"],
            bars=raw_bars,
            source=raw_source,
            fetched_at="2026-01-09T08:00:00Z",
        )
    write_json(
        cache_paths(cache)["status"],
        {
            "schemaVersion": 1,
            "updatedAt": "2026-01-09T08:05:00Z",
            "mode": "incremental",
            "total": len(stock_rows),
            "succeeded": len(stock_rows),
            "failed": 0,
            "errors": [],
        },
    )
    return cache


def make_data_dir(root: Path, calendar: Sequence[str] = CALENDAR) -> Path:
    data_dir = root / "snapshots"
    write_json(
        data_dir / "screener" / "sh000001.json",
        {
            "schemaVersion": 1,
            "code": "sh000001",
            "columns": ["date", "close"],
            "rowCount": len(calendar),
            "rows": [[day, 3000.0 + index] for index, day in enumerate(calendar)],
        },
    )
    write_json(
        data_dir / "manifest.json",
        {
            "schemaVersion": 1,
            "generatedAt": "2026-01-09",
            "dataCutoff": calendar[0],
            "files": [{"path": "screener/sh000001.json", "kind": "index-daily"}],
        },
    )
    return data_dir


def read_store_parquet(engine: FakeParquetEngine, store: FakeStore, key: str, kind: str) -> List[Tuple[Any, ...]]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "x.parquet"
        path.write_bytes(store.objects[key])
        return list(engine.iter_raw(path) if kind == "raw" else engine.iter_qfq(path))


class WindowAndBootstrapTests(unittest.TestCase):
    def test_window_start_date_uses_market_calendar(self) -> None:
        self.assertEqual(window_start_date(CALENDAR, CALENDAR[-1], 3), "2026-01-08")
        self.assertEqual(window_start_date(CALENDAR, "2026-01-07", 3), "2026-01-05")
        self.assertEqual(window_start_date(CALENDAR, CALENDAR[-1], 99), CALENDAR[0])
        with self.assertRaises(MarketDataError):
            window_start_date(CALENDAR, CALENDAR[-1], 0)
        with self.assertRaises(MarketDataError):
            window_start_date([], CALENDAR[-1], 3)

    def test_bootstrap_uploads_partitions_window_universe_and_meta(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp)
            store = FakeStore()
            engine = FakeParquetEngine()
            meta = bootstrap_upload(
                cache,
                store,
                calendar=CALENDAR[:-1],
                window_days=3,
                engine=engine,
                now=_dt.datetime(2026, 1, 10, 1, 2, 3, tzinfo=_dt.timezone.utc),
            )
            self.assertEqual(
                store.put_order,
                [
                    "kline/raw/2026.parquet",
                    "kline/qfq/2026.parquet",
                    WINDOW_KEY,
                    UNIVERSE_KEY,
                    META_KEY,
                ],
            )
            self.assertEqual(meta["schemaVersion"], 1)
            self.assertEqual(meta["kind"], "market-data")
            self.assertEqual(meta["asOf"], "2026-01-09")
            self.assertEqual(meta["universe"]["count"], 2)
            self.assertEqual(meta["window"]["requestedTradingDays"], 3)
            self.assertEqual(meta["window"]["rowCount"], 6)  # 2 只 × 最近 3 天
            self.assertEqual(meta["window"]["start"], "2026-01-07")
            self.assertEqual(meta["window"]["end"], "2026-01-09")
            self.assertEqual(meta["raw"]["totalRows"], 10)
            self.assertEqual(meta["qfq"]["totalRows"], 10)
            self.assertEqual(meta["raw"]["partitions"][0]["key"], "kline/raw/2026.parquet")
            self.assertIn("腾讯", meta["sources"]["sh600002"]["qfq"])
            self.assertEqual(
                store.objects[UNIVERSE_KEY], (cache / "universe.json").read_bytes()
            )
            self.assertEqual(
                json.loads(store.objects[META_KEY].decode("utf-8")), meta
            )

            window_rows = read_store_parquet(engine, store, WINDOW_KEY, "qfq")
            self.assertEqual(len(window_rows), 6)
            self.assertEqual(window_rows[0][1], "2026-01-07")
            self.assertEqual(window_rows[-1][1], "2026-01-09")

            raw_rows = read_store_parquet(engine, store, "kline/raw/2026.parquet", "raw")
            self.assertEqual(len(raw_rows), 10)
            self.assertIsNone(raw_rows[0][6])  # 缺失成交量 / 成交额保留 None
            self.assertIsNone(raw_rows[0][7])
            self.assertEqual(raw_rows[1][6], 2000.0)
            self.assertEqual(raw_rows[1][7], 20000.0)

    def test_hydrate_restores_universe_window_raw_and_sources(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp)
            store = FakeStore()
            engine = FakeParquetEngine()
            bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            target = tmp / "restored-cache"
            result = hydrate_cache_from_store(
                target, store, year=2026, engine=engine
            )
            self.assertEqual(result["universeCount"], 2)
            self.assertEqual(result["qfqCached"], 2)
            self.assertEqual(result["rawCached"], 2)
            universe = json.loads((target / "universe.json").read_text(encoding="utf-8"))
            self.assertEqual(universe["count"], 2)
            qfq = read_stock_cache(stock_cache_file(target, "qfq", "sh600001"))
            self.assertIsNotNone(qfq)
            assert qfq is not None
            # 窗口提供最近 3 个交易日，再并入当年 qfq 分片补全更早的当年历史。
            self.assertEqual([bar[0] for bar in qfq["bars"]], CALENDAR[:5])
            qfq_tencent = read_stock_cache(stock_cache_file(target, "qfq", "sh600002"))
            assert qfq_tencent is not None
            self.assertIn("腾讯", qfq_tencent["source"])
            raw = read_stock_cache(stock_cache_file(target, "raw", "sh600001"))
            assert raw is not None
            self.assertEqual(len(raw["bars"]), 5)
            self.assertEqual(raw["bars"][0][0], "2026-01-05")

    def test_hydrate_missing_meta_or_window_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            store = FakeStore()
            with self.assertRaises(MarketDataError):
                load_meta(store)
            with self.assertRaises(MarketDataError):
                hydrate_cache_from_store(tmp / "cache", store, year=2026, engine=FakeParquetEngine())

    def test_daily_artifacts_replace_current_year_partitions_and_update_meta(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            existing_meta = bootstrap_upload(
                cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine
            )
            restored = tmp / "restored"
            hydrate_cache_from_store(restored, store, year=2026, engine=engine)
            # 模拟抓取后的新交易日：两只股票都追加截止日 2026-01-12。
            for code in ("sh600001", "sh600002"):
                qfq_path = stock_cache_file(restored, "qfq", code)
                qfq_payload = read_stock_cache(qfq_path)
                raw_path = stock_cache_file(restored, "raw", code)
                raw_payload = read_stock_cache(raw_path)
                assert qfq_payload is not None and raw_payload is not None
                last_close = float(qfq_payload["bars"][-1][1])
                qfq_payload["bars"].append(["2026-01-12", round(last_close + 1.0, 2)])
                raw_payload["bars"].append(
                    ["2026-01-12", 11.0, 12.0, 10.0, round(last_close + 1.0, 2), 2000.0, 20000.0]
                )
                write_stock_cache(
                    qfq_path,
                    code=code,
                    name=qfq_payload["name"],
                    adjust="qfq",
                    columns=["date", "close"],
                    bars=qfq_payload["bars"],
                    source=qfq_payload["source"],
                    fetched_at="2026-01-12T08:00:00Z",
                )
                write_stock_cache(
                    raw_path,
                    code=code,
                    name=raw_payload["name"],
                    adjust="none",
                    columns=["date", "open", "high", "low", "close", "volume", "amount"],
                    bars=raw_payload["bars"],
                    source=raw_payload["source"],
                    fetched_at="2026-01-12T08:00:00Z",
                )
            write_json(
                cache_paths(restored)["status"],
                {"updatedAt": "2026-01-12T08:05:00Z"},
            )
            built = build_market_artifacts_from_cache(
                restored,
                calendar=CALENDAR,
                cutoff="2026-01-12",
                existing_meta=existing_meta,
                engine=engine,
                window_days=3,
                now=_dt.datetime(2026, 1, 12, 8, 6, 0, tzinfo=_dt.timezone.utc),
            )
            keys = [item[0] for item in built["artifacts"]]
            self.assertEqual(
                keys,
                [
                    "kline/raw/2026.parquet",
                    "kline/qfq/2026.parquet",
                    WINDOW_KEY,
                    UNIVERSE_KEY,
                    META_KEY,
                ],
            )
            meta = built["meta"]
            self.assertEqual(meta["asOf"], "2026-01-12")
            self.assertEqual(meta["lastSync"]["cutoff"], "2026-01-12")
            self.assertEqual(meta["lastSync"]["fetchedAt"], "2026-01-12T08:05:00Z")
            self.assertEqual(len(meta["raw"]["partitions"]), 1)  # 当年分片被替换而非重复追加
            self.assertEqual(meta["raw"]["partitions"][0]["rowCount"], 12)
            self.assertEqual(meta["qfq"]["partitions"][0]["rowCount"], 12)
            self.assertEqual(meta["window"]["rowCount"], 6)
            self.assertEqual(meta["window"]["start"], "2026-01-08")
            self.assertEqual(meta["window"]["end"], "2026-01-12")
            self.assertEqual(meta["raw"]["totalRows"], 12)
            self.assertTrue(meta["qfq"]["note"].startswith("前复权价格"))

    def test_daily_artifacts_missing_cache_file_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            meta = bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            stock_cache_file(cache, "raw", "sh600001").unlink()
            with self.assertRaises(MarketDataError):
                build_market_artifacts_from_cache(
                    cache,
                    calendar=CALENDAR,
                    cutoff="2026-01-09",
                    existing_meta=meta,
                    engine=engine,
                )


class DailyCloudFlowTests(unittest.TestCase):
    def _write_panorama_baseline(self, data_dir: Path, cache: Path) -> None:
        snapshot = build_panorama_history(
            cache,
            calendar=CALENDAR[:-1],
            cutoff=CALENDAR[-2],
            start=CALENDAR[0],
            fetched_at="2026-01-09T08:05:00Z",
        )
        write_panorama_snapshot(
            snapshot,
            output_path=data_dir / PANORAMA_PATH,
            manifest_path=data_dir / "manifest.json",
            update_manifest=True,
        )

    def _append_cutoff_day(self, cache_dir: Path, cutoff: str) -> None:
        universe = json.loads((cache_dir / "universe.json").read_text(encoding="utf-8"))
        for stock in universe["stocks"]:
            code = str(stock["code"])
            qfq_path = stock_cache_file(cache_dir, "qfq", code)
            raw_path = stock_cache_file(cache_dir, "raw", code)
            qfq_payload = read_stock_cache(qfq_path)
            raw_payload = read_stock_cache(raw_path)
            assert qfq_payload is not None and raw_payload is not None
            if str(qfq_payload["bars"][-1][0]) != cutoff:
                close = float(qfq_payload["bars"][-1][1]) + 1.0
                qfq_payload["bars"].append([cutoff, round(close, 2)])
                raw_payload["bars"].append(
                    [cutoff, 11.0, 12.0, 10.0, round(close, 2), 1500.0, 15000.0]
                )
                write_stock_cache(
                    qfq_path,
                    code=code,
                    name=qfq_payload["name"],
                    adjust="qfq",
                    columns=["date", "close"],
                    bars=qfq_payload["bars"],
                    source=qfq_payload["source"],
                    fetched_at="2026-01-12T08:00:00Z",
                )
                write_stock_cache(
                    raw_path,
                    code=code,
                    name=raw_payload["name"],
                    adjust="none",
                    columns=["date", "open", "high", "low", "close", "volume", "amount"],
                    bars=raw_payload["bars"],
                    source=raw_payload["source"],
                    fetched_at="2026-01-12T08:00:00Z",
                )
        write_json(
            cache_paths(cache_dir)["status"],
            {"schemaVersion": 1, "updatedAt": "2026-01-12T08:05:00Z"},
        )

    def test_cloud_daily_fetches_from_r2_writes_r2_then_rps_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            data_dir = make_data_dir(tmp, CALENDAR)
            self._write_panorama_baseline(data_dir, cache)
            seen: Dict[str, Any] = {}

            def fake_fetch(cache_dir: Path, **kwargs: Any) -> int:
                seen.update(kwargs)
                self._append_cutoff_day(cache_dir, "2026-01-12")
                return 0

            with mock.patch("scripts.rps.update_daily.run_fetch", side_effect=fake_fetch):
                result = run_daily_update(
                    data_dir,
                    store=store,
                    engine=engine,
                    slot="1830",
                    min_coverage=0.9,
                    window_days=3,
                    sector_client=FakeSectorClient(),
                )
            self.assertTrue(result["changed"])
            self.assertTrue(result["panoramaChanged"])
            self.assertTrue(result["sectorHeatmapChanged"])
            self.assertEqual(result["date"], "2026-01-12")
            self.assertIn("参与排名 2 / 全市场 2", result["message"])
            self.assertFalse(seen["qfq_only"])
            self.assertTrue(seen["incremental"])
            self.assertEqual(seen["qfq_refresh_days"], 14)
            self.assertIsNone(seen["start"])
            snapshot = json.loads((data_dir / "rps.json").read_text(encoding="utf-8"))
            self.assertEqual(snapshot["date"], "2026-01-12")
            panorama = json.loads((data_dir / PANORAMA_PATH).read_text(encoding="utf-8"))
            self.assertEqual(panorama["date"], "2026-01-12")
            self.assertEqual(panorama["activeCount"], 2)
            self.assertEqual(len(panorama["history"]["rows"]), 6)
            self.assertEqual(panorama["history"]["rows"][-1][0], "2026-01-12")
            self.assertEqual(panorama["latest"]["date"], "2026-01-12")
            self.assertEqual(panorama["latest"]["totalAmount"], 30000)
            self.assertEqual(panorama["latest"]["samples"]["active"], 2)
            sector = json.loads(
                (data_dir / SECTOR_HEATMAP_PATH).read_text(encoding="utf-8")
            )
            self.assertEqual(sector["date"], "2026-01-12")
            self.assertEqual(sector["counts"], {"industries": 1, "industries2": 1, "concepts": 1})
            self.assertEqual(sector["fetchedAt"], snapshot["fetchedAt"])
            manifest = json.loads((data_dir / "manifest.json").read_text(encoding="utf-8"))
            by_path = {item["path"]: item for item in manifest["files"]}
            self.assertEqual(by_path["rps.json"]["date"], "2026-01-12")
            self.assertEqual(by_path[PANORAMA_PATH]["date"], "2026-01-12")
            self.assertEqual(by_path[PANORAMA_PATH]["rowCount"], 6)
            self.assertEqual(by_path[SECTOR_HEATMAP_PATH]["date"], "2026-01-12")
            self.assertEqual(manifest["dataCutoff"], "2026-01-12")
            meta = json.loads(store.objects[META_KEY].decode("utf-8"))
            self.assertEqual(meta["asOf"], "2026-01-12")
            self.assertEqual(meta["window"]["end"], "2026-01-12")
            self.assertEqual(meta["window"]["rowCount"], 6)
            self.assertEqual(meta["raw"]["partitions"][0]["rowCount"], 12)
            raw_rows = read_store_parquet(engine, store, "kline/raw/2026.parquet", "raw")
            self.assertEqual(raw_rows[-1][1], "2026-01-12")

    def test_1630_pending_and_1830_failure_do_not_write_r2_or_rps(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            before = dict(store.objects)
            before_order = list(store.put_order)
            data_dir = make_data_dir(tmp, CALENDAR)
            self._write_panorama_baseline(data_dir, cache)
            before_panorama = (data_dir / PANORAMA_PATH).read_bytes()
            with mock.patch("scripts.rps.update_daily.run_fetch", return_value=0):
                pending = run_daily_update(
                    data_dir,
                    store=store,
                    engine=engine,
                    slot="1630",
                    min_coverage=0.9,
                )
                self.assertFalse(pending["changed"])
                self.assertIn("18:30", pending["message"])
                self.assertEqual(store.objects, before)
                self.assertEqual(store.put_order, before_order)
                self.assertFalse((data_dir / "rps.json").exists())
                with self.assertRaises(RpsCoverageError):
                    run_daily_update(
                        data_dir,
                        store=store,
                        engine=engine,
                        slot="1830",
                        min_coverage=0.9,
                    )
            self.assertEqual(store.objects, before)
            self.assertEqual(store.put_order, before_order)
            self.assertFalse((data_dir / "rps.json").exists())
            self.assertEqual((data_dir / PANORAMA_PATH).read_bytes(), before_panorama)

    def test_cloud_skips_when_snapshot_already_current(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            data_dir = make_data_dir(tmp, CALENDAR)
            # 先跑一次成功生成 rps.json 与市场全景追加行，再跑应直接跳过（不触碰 store）。
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            self._write_panorama_baseline(data_dir, cache)

            def fake_fetch(cache_dir: Path, **kwargs: Any) -> int:
                self._append_cutoff_day(cache_dir, "2026-01-12")
                return 0

            with mock.patch("scripts.rps.update_daily.run_fetch", side_effect=fake_fetch):
                first = run_daily_update(
                    data_dir, store=store, engine=engine, sector_client=FakeSectorClient()
                )
            self.assertTrue(first["changed"])
            self.assertTrue(first["panoramaChanged"])
            self.assertTrue(first["sectorHeatmapChanged"])
            panorama = json.loads((data_dir / PANORAMA_PATH).read_text(encoding="utf-8"))
            self.assertEqual(panorama["date"], "2026-01-12")
            puts = len(store.put_order)
            with mock.patch("scripts.rps.update_daily.run_fetch") as fetch_mock:
                second = run_daily_update(data_dir, store=store, engine=engine)
            self.assertFalse(second["changed"])
            fetch_mock.assert_not_called()
            self.assertEqual(len(store.put_order), puts)

    def test_cloud_missing_panorama_fails_without_writing_r2_or_rps(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            before = dict(store.objects)
            before_order = list(store.put_order)
            data_dir = make_data_dir(tmp, CALENDAR)

            def fake_fetch(cache_dir: Path, **kwargs: Any) -> int:
                self._append_cutoff_day(cache_dir, "2026-01-12")
                return 0

            with mock.patch("scripts.rps.update_daily.run_fetch", side_effect=fake_fetch):
                with self.assertRaises(PanoramaValidationError):
                    run_daily_update(
                        data_dir,
                        store=store,
                        engine=engine,
                        slot="1830",
                        min_coverage=0.9,
                        window_days=3,
                    )
            self.assertEqual(store.objects, before)
            self.assertEqual(store.put_order, before_order)
            self.assertFalse((data_dir / "rps.json").exists())
            self.assertFalse((data_dir / PANORAMA_PATH).exists())

    def test_cloud_sector_fetch_failure_keeps_old_snapshots_and_r2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            data_dir = make_data_dir(tmp, CALENDAR)
            self._write_panorama_baseline(data_dir, cache)
            before_panorama = (data_dir / PANORAMA_PATH).read_bytes()
            # 先放一份旧日板块快照，模拟接口故障时必须保留。
            old_sector = build_sector_heatmap_snapshot(
                FakeSectorClient(), date=CALENDAR[-2], fetched_at="2026-01-09T08:05:00Z"
            )
            write_sector_heatmap_snapshot(
                old_sector,
                output_path=data_dir / SECTOR_HEATMAP_PATH,
                manifest_path=data_dir / "manifest.json",
                update_manifest=True,
            )
            before_sector = (data_dir / SECTOR_HEATMAP_PATH).read_bytes()
            before_store = dict(store.objects)
            before_order = list(store.put_order)

            class FailingSectorClient:
                def get(self, url: str, headers: Any = None, encoding: str = "utf-8") -> str:
                    raise RuntimeError("模拟腾讯板块榜不可用")

            def fake_fetch(cache_dir: Path, **kwargs: Any) -> int:
                self._append_cutoff_day(cache_dir, "2026-01-12")
                return 0

            with mock.patch("scripts.rps.update_daily.run_fetch", side_effect=fake_fetch):
                with self.assertRaises(SectorHeatmapValidationError):
                    run_daily_update(
                        data_dir,
                        store=store,
                        engine=engine,
                        slot="1830",
                        min_coverage=0.9,
                        window_days=3,
                        sector_client=FailingSectorClient(),
                    )
            self.assertEqual(store.objects, before_store)
            self.assertEqual(store.put_order, before_order)
            self.assertFalse((data_dir / "rps.json").exists())
            self.assertEqual((data_dir / PANORAMA_PATH).read_bytes(), before_panorama)
            self.assertEqual((data_dir / SECTOR_HEATMAP_PATH).read_bytes(), before_sector)

    def test_cloud_does_not_skip_when_panorama_is_stale(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            cache = make_cache(tmp, CALENDAR[:-1])
            store = FakeStore()
            engine = FakeParquetEngine()
            bootstrap_upload(cache, store, calendar=CALENDAR[:-1], window_days=3, engine=engine)
            data_dir = make_data_dir(tmp, CALENDAR)
            baseline = build_panorama_history(
                cache,
                calendar=CALENDAR[:-1],
                cutoff=CALENDAR[-2],
                start=CALENDAR[0],
                fetched_at="2026-01-09T08:05:00Z",
            )
            write_panorama_snapshot(
                baseline,
                output_path=data_dir / PANORAMA_PATH,
                manifest_path=data_dir / "manifest.json",
                update_manifest=True,
            )

            def fake_fetch(cache_dir: Path, **kwargs: Any) -> int:
                self._append_cutoff_day(cache_dir, "2026-01-12")
                return 0

            with mock.patch("scripts.rps.update_daily.run_fetch", side_effect=fake_fetch):
                first = run_daily_update(
                    data_dir, store=store, engine=engine, sector_client=FakeSectorClient()
                )
            self.assertTrue(first["changed"])
            # 人为把市场全景回退到上一日，而 RPS 已是截止日：下一次必须重跑并补齐全景，不能直接跳过。
            write_json(data_dir / PANORAMA_PATH, baseline)
            with mock.patch("scripts.rps.update_daily.run_fetch", side_effect=fake_fetch) as fetch_mock:
                second = run_daily_update(data_dir, store=store, engine=engine)
            fetch_mock.assert_called_once()
            self.assertTrue(second["changed"])
            self.assertTrue(second["panoramaChanged"])
            panorama = json.loads((data_dir / PANORAMA_PATH).read_text(encoding="utf-8"))
            self.assertEqual(panorama["date"], "2026-01-12")


class QfqAdjustmentAndStoreEnvTests(unittest.TestCase):
    def test_qfq_adjustment_detection(self) -> None:
        existing = [["2026-01-05", 10.0], ["2026-01-06", 11.0]]
        self.assertFalse(_qfq_has_adjustment(existing, [["2026-01-06", 11.0], ["2026-01-07", 12.0]]))
        self.assertTrue(_qfq_has_adjustment(existing, [["2026-01-06", 10.5], ["2026-01-07", 12.0]]))
        self.assertTrue(_qfq_has_adjustment([["2026-01-05", 10.0]], [["2026-01-05", None]]))
        self.assertFalse(_qfq_has_adjustment(existing, [["2026-01-07", 12.0]]))

    def test_market_env_prefix_is_separate_from_backup_bucket(self) -> None:
        self.assertFalse(market_env_configured({}))
        self.assertTrue(market_env_configured({f"{MARKET_ENV_PREFIX}BUCKET_NAME": "x"}))
        self.assertFalse(market_env_configured({"R2_BUCKET_NAME": "stock-workbench-backups"}))
        with self.assertRaises(RuntimeError) as ctx:
            from scripts.backup.store import R2Store

            R2Store.from_env({"R2_BUCKET_NAME": "backups"}, env_prefix=MARKET_ENV_PREFIX)
        self.assertIn("MARKET_R2_ACCOUNT_ID", str(ctx.exception))


class RequirementsTests(unittest.TestCase):
    def test_cloud_market_dependencies_are_declared(self) -> None:
        root = Path(__file__).resolve().parents[2]
        text = (root / "scripts" / "requirements.txt").read_text(encoding="utf-8")
        self.assertIn("boto3>=1.34,<2", text)
        self.assertIn("duckdb>=1.1,<2", text)


class DuckDbParquetEngineIntegrationTests(unittest.TestCase):
    def test_real_duckdb_parquet_roundtrip(self) -> None:
        try:
            import duckdb  # noqa: F401
        except ImportError:
            self.skipTest("duckdb 未安装（离线标准库环境跳过；Actions 安装 requirements 后会执行）")
        from scripts.market.parquet import DuckDbParquetEngine

        engine = DuckDbParquetEngine()
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            ndjson = tmp / "raw.ndjson.gz"
            with gzip.open(ndjson, "wt", encoding="utf-8") as handle:
                handle.write(
                    json.dumps(
                        {
                            "code": "sh600000",
                            "date": "2026-01-06",
                            "open": 10.2,
                            "high": 10.8,
                            "low": 10.0,
                            "close": 10.6,
                            "volume": 1000,
                            "amount": None,
                        }
                    )
                    + "\n"
                )
                handle.write(
                    json.dumps(
                        {
                            "code": "sh600000",
                            "date": "2026-01-05",
                            "open": 10.0,
                            "high": 10.5,
                            "low": 9.8,
                            "close": 10.2,
                            "volume": None,
                            "amount": 10500,
                        }
                    )
                    + "\n"
                )
            out = tmp / "raw.parquet"
            engine.write_raw(ndjson, out)
            self.assertEqual(out.read_bytes()[:4], b"PAR1")
            rows = list(engine.iter_raw(out))
            self.assertEqual([row[1] for row in rows], ["2026-01-05", "2026-01-06"])
            self.assertIsNone(rows[0][6])
            self.assertEqual(rows[0][7], 10500.0)
            self.assertIsNone(rows[1][7])
            stats = engine.stats_raw(out)
            self.assertEqual(stats["rowCount"], 2)
            self.assertEqual(stats["symbolCount"], 1)
            self.assertEqual(stats["dateCount"], 2)
            self.assertEqual(stats["start"], "2026-01-05")
            self.assertEqual(stats["end"], "2026-01-06")

            qfq_nd = tmp / "qfq.ndjson.gz"
            with gzip.open(qfq_nd, "wt", encoding="utf-8") as handle:
                handle.write(
                    json.dumps({"code": "sh600000", "date": "2026-01-05", "close": -2.5})
                    + "\n"
                )
            qfq_out = tmp / "qfq.parquet"
            engine.write_qfq(qfq_nd, qfq_out)
            self.assertEqual(list(engine.iter_qfq(qfq_out)), [("sh600000", "2026-01-05", -2.5)])


if __name__ == "__main__":
    unittest.main()
