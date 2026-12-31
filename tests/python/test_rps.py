"""RPS 数据管道离线测试（纯函数 + 本地临时缓存，不连外网）。"""
from __future__ import annotations

import datetime as _dt
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List
from unittest import mock

from scripts.rps.build_snapshot import RpsCoverageError, build_snapshot
from scripts.rps.cache import (
    cache_paths,
    merge_bars,
    read_stock_cache,
    write_json,
    write_stock_cache,
)
from scripts.rps.compute import (
    RPS_COLUMNS,
    RpsValidationError,
    assemble_rps_snapshot,
    calendar_from_bars,
    compute_percentile_ranks,
    compute_returns,
    validate_rps_snapshot,
)
from scripts.rps.ths import FetchError, QFQ_COLUMNS, RAW_COLUMNS, parse_ths_kline
from scripts.rps.update_daily import run_daily_update

CALENDAR = [
    "2026-01-05",
    "2026-01-06",
    "2026-01-07",
    "2026-01-08",
    "2026-01-09",
    "2026-01-12",
]


def _ms(day: str) -> int:
    base = _dt.datetime.strptime(day, "%Y-%m-%d").replace(
        hour=1, tzinfo=_dt.timezone.utc
    )  # 北京时间 09:00，仍为同一天
    return int(base.timestamp() * 1000)


class ComputeReturnsTests(unittest.TestCase):
    def test_calendar_window_and_suspension_fallback(self) -> None:
        bars = [
            ["2026-01-05", 100.0],
            ["2026-01-06", 101.0],
            ["2026-01-07", 102.0],
            ["2026-01-09", 105.0],
            ["2026-01-12", 110.0],
        ]
        has_cutoff, returns = compute_returns(
            bars, cutoff="2026-01-12", calendar=CALENDAR, windows=(5, 2, 10)
        )
        self.assertTrue(has_cutoff)
        self.assertAlmostEqual(returns[5], 0.10)  # 基准 2026-01-05 100
        self.assertAlmostEqual(returns[2], 110.0 / 102.0 - 1.0)  # 01-08 缺行 → 取之前最近收盘
        self.assertIsNone(returns[10])

    def test_missing_cutoff_or_nonpositive_base_is_none(self) -> None:
        has_cutoff, returns = compute_returns(
            [["2026-01-09", 100.0]],
            cutoff="2026-01-12",
            calendar=CALENDAR,
            windows=(5,),
        )
        self.assertFalse(has_cutoff)
        self.assertIsNone(returns[5])

        has_cutoff, returns = compute_returns(
            [["2026-01-05", -1.0], ["2026-01-12", 10.0]],
            cutoff="2026-01-12",
            calendar=CALENDAR,
            windows=(5,),
        )
        self.assertTrue(has_cutoff)
        self.assertIsNone(returns[5])

    def test_without_calendar_uses_own_bar_count(self) -> None:
        bars = [["2026-01-05", 10.0], ["2026-01-06", 11.0], ["2026-01-07", 12.1]]
        has_cutoff, returns = compute_returns(
            bars, cutoff="2026-01-07", calendar=[], windows=(2, 5)
        )
        self.assertTrue(has_cutoff)
        self.assertAlmostEqual(returns[2], 0.21)
        self.assertIsNone(returns[5])

    def test_calendar_from_bars_dedupes(self) -> None:
        payload = {"rows": [["2026-01-02", 1], ["2026-01-02", 1], ["2026-01-05", 2]]}
        self.assertEqual(calendar_from_bars(payload), ["2026-01-02", "2026-01-05"])
        self.assertEqual(calendar_from_bars({"rows": "bad"}), [])


class PercentileAndSnapshotTests(unittest.TestCase):
    def test_percentile_ties_and_bounds(self) -> None:
        self.assertEqual(compute_percentile_ranks({}), {})
        self.assertEqual(compute_percentile_ranks({0: 0.1}), {0: 50.0})
        ranks = compute_percentile_ranks({0: 1.0, 1: 2.0, 2: 2.0, 3: 3.0})
        self.assertEqual(ranks[0], 0.0)
        self.assertEqual(ranks[1], 50.0)
        self.assertEqual(ranks[2], 50.0)
        self.assertEqual(ranks[3], 100.0)

    def _entries(self) -> List[Dict[str, Any]]:
        return [
            {
                "code": "sh600002",
                "name": "股票B",
                "has_cutoff": True,
                "returns": {5: 0.05, 20: None, 50: None, 120: None, 250: None},
            },
            {
                "code": "sh600001",
                "name": "股票A",
                "has_cutoff": True,
                "returns": {5: 0.20, 20: 0.10, 50: None, 120: None, 250: None},
            },
            {
                "code": "sh600003",
                "name": "停牌股",
                "has_cutoff": False,
                "returns": {},
            },
        ]

    def test_assemble_snapshot_rows_and_counts(self) -> None:
        snapshot = assemble_rps_snapshot(
            self._entries(),
            cutoff="2026-01-12",
            source="测试源",
            fetched_at="2026-01-12T08:00:00Z",
            universe_count=3,
        )
        self.assertEqual(snapshot["columns"], RPS_COLUMNS)
        self.assertEqual(snapshot["rankedCount"], 2)
        self.assertEqual(snapshot["universeCount"], 3)
        self.assertEqual([row[0] for row in snapshot["rows"]], ["sh600001", "sh600002"])
        # 5 日窗口两只均有值：股票A 100.0，股票B 0.0；20 日窗口只有股票A 单样本 → 50.0
        self.assertEqual(snapshot["validCounts"]["5"], 2)
        self.assertEqual(snapshot["strongCounts"]["5"], 1)
        self.assertEqual(snapshot["validCounts"]["20"], 1)
        row_a = snapshot["rows"][0]
        self.assertIsNone(row_a[2])  # rps250 无值
        self.assertEqual(row_a[6], 100.0)  # rps5
        self.assertEqual(row_a[5], 50.0)  # rps20 单样本
        self.assertEqual(row_a[11], 20.0)  # ret5（百分比）
        self.assertIsNone(row_a[7])  # ret250 无值
        validate_rps_snapshot(snapshot)

    def test_validation_rejects_bad_rows(self) -> None:
        snapshot = assemble_rps_snapshot(
            self._entries(),
            cutoff="2026-01-12",
            source="测试源",
            fetched_at="2026-01-12T08:00:00Z",
        )
        broken = json.loads(json.dumps(snapshot))
        broken["rows"][0][0] = "sh600002"
        with self.assertRaises(RpsValidationError):
            validate_rps_snapshot(broken)
        broken = json.loads(json.dumps(snapshot))
        broken["rows"][0][6] = 101
        with self.assertRaises(RpsValidationError):
            validate_rps_snapshot(broken)
        broken = json.loads(json.dumps(snapshot))
        broken["strongCounts"]["5"] = 99
        with self.assertRaises(RpsValidationError):
            validate_rps_snapshot(broken)


class CacheAndParserTests(unittest.TestCase):
    def test_merge_bars_incoming_wins_and_sorted(self) -> None:
        merged = merge_bars(
            [["2026-01-02", 10], ["2026-01-05", 11]],
            [["2026-01-05", 12], ["2026-01-06", 13]],
        )
        self.assertEqual(merged, [["2026-01-02", 10], ["2026-01-05", 12], ["2026-01-06", 13]])

    def _ths_payload(self, values: List[List[Any]]) -> Dict[str, Any]:
        return {
            "status_code": 0,
            "data": {
                "quote_data": [
                    {
                        "code": "600000",
                        "market": "17",
                        "data_fields": ["1", "7", "8", "9", "11", "13", "19"],
                        "value": values,
                    }
                ]
            },
        }

    def test_parse_ths_allows_missing_amount_and_negative_qfq(self) -> None:
        values = [
            [_ms("2026-01-05"), 10.0, 10.5, 9.8, 10.2, None, None],
            [_ms("2026-01-06"), 10.2, 10.8, 10.0, 10.6, 1000, 10500.0],
        ]
        raw = parse_ths_kline(self._ths_payload(values), code="sh600000", adjust="none")
        self.assertEqual(raw[0], ["2026-01-05", 10.0, 10.5, 9.8, 10.2, None, None])
        self.assertEqual(raw[1][5], 1000.0)
        self.assertEqual(RAW_COLUMNS, ["date", "open", "high", "low", "close", "volume", "amount"])

        negative = [
            [_ms("2026-01-05"), -2.5, -2.4, -2.6, -2.45, 10, 100],
            [_ms("2026-01-06"), 10.2, 10.8, 10.0, 10.6, 1000, 10500.0],
        ]
        qfq = parse_ths_kline(self._ths_payload(negative), code="sh600000", adjust="qfq")
        self.assertEqual(qfq[0], ["2026-01-05", -2.45])
        self.assertEqual(QFQ_COLUMNS, ["date", "close"])

        bad = [[_ms("2026-01-05"), -1.0, 1.0, -2.0, 0.5, 10, 100]]
        with self.assertRaises(FetchError):
            parse_ths_kline(self._ths_payload(bad), code="sh600000", adjust="none")


class BuildSnapshotPipelineTests(unittest.TestCase):
    def _prepare(self, root: Path) -> tuple[Path, Path]:
        data_dir = root / "snapshots"
        cache_dir = root / "cache"
        (data_dir / "screener").mkdir(parents=True)
        write_json(
            data_dir / "screener" / "sh000001.json",
            {
                "schemaVersion": 1,
                "code": "sh000001",
                "columns": ["date", "close"],
                "rowCount": len(CALENDAR),
                "rows": [[day, 3000.0 + i] for i, day in enumerate(CALENDAR)],
            },
        )
        write_json(cache_paths(cache_dir)["universe"], {
            "schemaVersion": 1,
            "stocks": [
                {"code": "sh600001", "name": "股票A"},
                {"code": "sh600002", "name": "股票B"},
            ],
        })
        for code, base in (("sh600001", 10.0), ("sh600002", 20.0)):
            bars = [[day, base + i] for i, day in enumerate(CALENDAR)]
            write_stock_cache(
                cache_paths(cache_dir)["qfq"] / f"{code}.json.gz",
                code=code,
                name=f"股票{code[-1]}",
                adjust="qfq",
                columns=QFQ_COLUMNS,
                bars=bars,
                source="测试源",
                fetched_at="2026-01-12T08:00:00Z",
            )
        write_json(data_dir / "manifest.json", {
            "schemaVersion": 1,
            "generatedAt": "2026-01-11",
            "dataCutoff": "2026-01-09",
            "files": [
                {"path": "screener/sh000001.json", "kind": "index-daily"},
                {"path": "rps.json", "kind": "rps-daily", "date": "2026-01-09"},
            ],
        })
        return data_dir, cache_dir

    def test_build_snapshot_and_daily_skip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir, cache_dir = self._prepare(Path(tmp))
            snapshot = build_snapshot(
                cache_dir=cache_dir,
                index_path=data_dir / "screener" / "sh000001.json",
                output_path=data_dir / "rps.json",
                manifest_path=data_dir / "manifest.json",
                update_manifest=True,
            )
            self.assertEqual(snapshot["date"], CALENDAR[-1])
            self.assertEqual(snapshot["rankedCount"], 2)
            self.assertEqual(snapshot["validCounts"]["5"], 2)
            self.assertEqual(read_stock_cache(cache_paths(cache_dir)["qfq"] / "sh600001.json.gz")["bars"][-1][0], CALENDAR[-1])

            manifest = json.loads((data_dir / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["dataCutoff"], CALENDAR[-1])
            by_path = {item["path"]: item for item in manifest["files"]}
            self.assertEqual(by_path["rps.json"]["date"], CALENDAR[-1])
            self.assertEqual(by_path["rps.json"]["rowCount"], 2)
            self.assertEqual(by_path["screener/sh000001.json"]["kind"], "index-daily")

            # 当日已有合法快照时跳过，不触发抓取（这里给出不存在的缓存目录也不会报错）。
            result = run_daily_update(data_dir, cache_dir=Path(tmp) / "missing-cache")
            self.assertFalse(result["changed"])
            self.assertEqual(result["date"], CALENDAR[-1])

    def test_coverage_guard_and_1630_pending(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_dir, cache_dir = self._prepare(root)
            # 让缓存停在上一交易日（模拟上游尚未发布截止日行情）。
            for code in ("sh600001", "sh600002"):
                path = cache_paths(cache_dir)["qfq"] / f"{code}.json.gz"
                payload = read_stock_cache(path)
                assert payload is not None
                payload["bars"] = payload["bars"][:-1]
                write_stock_cache(
                    path,
                    code=code,
                    name=payload["name"],
                    adjust="qfq",
                    columns=QFQ_COLUMNS,
                    bars=payload["bars"],
                    source=payload["source"],
                    fetched_at=payload["fetchedAt"],
                )
            with self.assertRaises(RpsCoverageError):
                build_snapshot(
                    cache_dir=cache_dir,
                    index_path=data_dir / "screener" / "sh000001.json",
                    output_path=data_dir / "rps.json",
                    manifest_path=data_dir / "manifest.json",
                    min_coverage=0.9,
                )
            self.assertFalse((data_dir / "rps.json").exists())

            with mock.patch("scripts.rps.update_daily.run_fetch", return_value=0):
                pending = run_daily_update(data_dir, cache_dir=cache_dir, slot="1630")
                self.assertFalse(pending["changed"])
                self.assertIn("18:30", pending["message"])
                self.assertFalse((data_dir / "rps.json").exists())
                with self.assertRaises(RpsCoverageError):
                    run_daily_update(data_dir, cache_dir=cache_dir, slot="1830")
            self.assertFalse((data_dir / "rps.json").exists())


if __name__ == "__main__":
    unittest.main()
