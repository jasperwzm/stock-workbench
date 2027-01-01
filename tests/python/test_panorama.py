"""市场全景（panorama.json）离线测试：合成缓存 + 临时目录，不连外网。"""
from __future__ import annotations

import contextlib
import copy
import datetime as _dt
import io
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Sequence

from scripts.market.panorama import (
    HISTORY_COLUMNS,
    PANORAMA_PATH,
    PanoramaValidationError,
    _top_share,
    append_panorama_snapshot,
    build_panorama_history,
    compute_latest_metrics_from_cache,
    main,
    validate_panorama_snapshot,
)
from scripts.rps.cache import (
    cache_paths,
    stock_cache_file,
    write_json,
    write_stock_cache,
)

START = _dt.date(2025, 1, 1)
DATES = [(START + _dt.timedelta(days=i)).isoformat() for i in range(260)]


def _add_stock(
    cache: Path,
    *,
    code: str,
    name: str,
    qfq_bars: Sequence[Sequence[Any]],
    raw_bars: Sequence[Sequence[Any]],
) -> None:
    write_stock_cache(
        stock_cache_file(cache, "qfq", code),
        code=code,
        name=name,
        adjust="qfq",
        columns=["date", "close"],
        bars=qfq_bars,
        source="测试前复权",
        fetched_at="2025-09-18T08:00:00Z",
    )
    write_stock_cache(
        stock_cache_file(cache, "raw", code),
        code=code,
        name=name,
        adjust="none",
        columns=["date", "open", "high", "low", "close", "volume", "amount"],
        bars=raw_bars,
        source="测试不复权",
        fetched_at="2025-09-18T08:00:00Z",
    )


def _make_cache(root: Path, *, extra_universe: Sequence[str] = ()) -> Path:
    cache = root / "cache"
    stocks = [
        {"code": "sh600001", "name": "股票A", "suspended": False, "stock_type": "GP"},
        {"code": "sh600002", "name": "股票B", "suspended": False, "stock_type": "GP"},
        {"code": "sh600003", "name": "停牌股C", "suspended": True, "stock_type": "GP"},
    ]
    stocks.extend(
        {"code": code, "name": code, "suspended": False, "stock_type": "GP"}
        for code in extra_universe
    )
    write_json(
        cache_paths(cache)["universe"],
        {
            "schemaVersion": 1,
            "fetchedAt": "2025-09-18T08:00:00Z",
            "source": "测试清单",
            "scope": "测试范围",
            "count": len(stocks),
            "stocks": stocks,
        },
    )

    # A：前 259 日收盘 10，截止日 10.1（+1%，站上所有均线，创 250 日新高）。
    qfq_a = [[day, 10.1 if i == len(DATES) - 1 else 10.0] for i, day in enumerate(DATES)]
    raw_a = [
        [day, 10.0, 10.2, 9.9, row[1], 1000.0, 100.0]
        for day, row in zip(DATES, qfq_a)
    ]
    # B：前 259 日收盘 20，截止日 19.6（-2%，跌破所有均线，创 250 日新低）。
    qfq_b = [[day, 19.6 if i == len(DATES) - 1 else 20.0] for i, day in enumerate(DATES)]
    raw_b = [
        [day, 20.0, 20.2, 19.5, row[1], 1000.0, 300.0]
        for day, row in zip(DATES, qfq_b)
    ]
    _add_stock(cache, code="sh600001", name="股票A", qfq_bars=qfq_a, raw_bars=raw_a)
    _add_stock(cache, code="sh600002", name="股票B", qfq_bars=qfq_b, raw_bars=raw_b)

    # C：只在最初 6 个交易日有数据，之后停牌；截止日不计入活跃样本。
    stale_dates = DATES[:6]
    _add_stock(
        cache,
        code="sh600003",
        name="停牌股C",
        qfq_bars=[[day, 5.0] for day in stale_dates],
        raw_bars=[[day, 5.0, 5.1, 4.9, 5.0, 100.0, 50.0] for day in stale_dates],
    )
    return cache


class PanoramaBuildTests(unittest.TestCase):
    def test_build_history_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            root = Path(tmp_name)
            cache = _make_cache(root)
            snapshot = build_panorama_history(
                cache,
                calendar=DATES,
                cutoff=DATES[-1],
                start=DATES[0],
                fetched_at="2025-09-18T09:00:00Z",
            )
            validate_panorama_snapshot(snapshot)
            self.assertEqual(snapshot["date"], DATES[-1])
            self.assertEqual(snapshot["asOf"], DATES[-1])
            self.assertEqual(snapshot["kind"], "market-panorama")
            self.assertEqual(snapshot["universeCount"], 3)
            self.assertEqual(snapshot["activeCount"], 2)
            self.assertEqual(snapshot["method"]["version"], "panorama-v1")
            self.assertEqual(snapshot["history"]["columns"], HISTORY_COLUMNS)

            rows = snapshot["history"]["rows"]
            self.assertEqual(len(rows), len(DATES))
            self.assertEqual(rows[0][0], DATES[0])
            self.assertEqual(rows[-1][0], DATES[-1])
            # 第 249 行（250 个交易日）开始有 MA250 / 新高新低 / 250 日均值；第 248 行为空。
            self.assertIsNone(rows[248][4])  # aboveMa250
            self.assertIsNone(rows[248][7])  # newHigh250
            self.assertIsNone(rows[248][10])  # amountMa250
            self.assertIsNotNone(rows[249][4])
            self.assertIsNotNone(rows[249][7])
            self.assertIsNotNone(rows[249][10])

            last = rows[-1]
            # 均线之上：A 站上、B 跌破 → 50%；上涨占比 50%；中位数 (+1% - 2%) / 2 = -0.5%。
            self.assertEqual(last[1:5], [50.0, 50.0, 50.0, 50.0])
            self.assertEqual(last[5], 50.0)
            self.assertEqual(last[6], -0.5)
            # A 创 250 日新高、B 创 250 日新低。
            self.assertEqual(last[7:9], [1, 1])
            # 成交额 A 100 + B 300 = 400；2 只样本下前 1% / 10% 至少 1 只，均为 300 / 400。
            self.assertEqual(last[9:11], [400, 400])
            self.assertEqual(last[11:13], [75.0, 75.0])

            latest = snapshot["latest"]
            self.assertEqual(latest["date"], DATES[-1])
            for index, column in enumerate(HISTORY_COLUMNS[1:], 1):
                self.assertEqual(latest[column], last[index], column)
            self.assertEqual(
                latest["samples"],
                {
                    "active": 2,
                    "upPairs": 2,
                    "ma20": 2,
                    "ma60": 2,
                    "ma120": 2,
                    "ma250": 2,
                    "newHighLow": 2,
                    "amount": 2,
                },
            )

    def test_top_share_rounds_up_and_at_least_one(self) -> None:
        self.assertEqual(_top_share([100.0, 300.0], 400.0, 1.0), 75.0)
        self.assertEqual(_top_share([100.0, 300.0], 400.0, 10.0), 75.0)
        values = [float(value) for value in range(1, 12)]  # 1..11，共 66
        self.assertAlmostEqual(_top_share(values, 66.0, 10.0), (11.0 + 10.0) / 66.0 * 100.0)
        self.assertIsNone(_top_share([], 0.0, 10.0))

    def test_compute_latest_tolerates_missing_qfq_and_requires_raw_for_active(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            root = Path(tmp_name)
            cache = _make_cache(root, extra_universe=["sh600004"])
            metrics = compute_latest_metrics_from_cache(cache, cutoff=DATES[-1])
            # D 没有缓存文件（长期停牌 / 退市），按截止日无收盘处理，不报错。
            self.assertEqual(metrics["universeCount"], 4)
            self.assertEqual(metrics["samples"]["active"], 2)
            self.assertEqual(metrics["row"]["aboveMa20"], 50.0)
            self.assertEqual(metrics["row"]["upRatio"], 50.0)
            self.assertEqual(metrics["row"]["medianReturn"], -0.5)
            self.assertEqual(metrics["row"]["newHigh250"], 1)
            self.assertEqual(metrics["row"]["newLow250"], 1)
            self.assertEqual(metrics["row"]["totalAmount"], 400)
            self.assertIsNone(metrics["row"]["amountMa250"])

            # 活跃股缺少截止日不复权缓存时不能悄悄少算成交额。
            stock_cache_file(cache, "raw", "sh600001").unlink()
            with self.assertRaises(PanoramaValidationError):
                compute_latest_metrics_from_cache(cache, cutoff=DATES[-1])

    def test_validation_rejects_invalid_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            root = Path(tmp_name)
            cache = _make_cache(root)
            snapshot = build_panorama_history(
                cache,
                calendar=DATES,
                cutoff=DATES[-1],
                start=DATES[0],
                fetched_at="2025-09-18T09:00:00Z",
            )

            bad = copy.deepcopy(snapshot)
            bad["latest"]["aboveMa20"] = 99.0
            with self.assertRaises(PanoramaValidationError):
                validate_panorama_snapshot(bad)

            bad = copy.deepcopy(snapshot)
            bad["history"]["rows"][-1][5] = 120.0
            with self.assertRaises(PanoramaValidationError):
                validate_panorama_snapshot(bad)

            bad = copy.deepcopy(snapshot)
            bad["history"]["rows"][1][0] = bad["history"]["rows"][0][0]
            with self.assertRaises(PanoramaValidationError):
                validate_panorama_snapshot(bad)

            bad = copy.deepcopy(snapshot)
            bad["history"]["rows"] = bad["history"]["rows"][:-1]
            with self.assertRaises(PanoramaValidationError):
                validate_panorama_snapshot(bad)

            with self.assertRaises(PanoramaValidationError):
                validate_panorama_snapshot(snapshot, max_date="2025-01-01")

            bad = copy.deepcopy(snapshot)
            bad["latest"]["samples"]["active"] = -1
            with self.assertRaises(PanoramaValidationError):
                validate_panorama_snapshot(bad)

            bad = copy.deepcopy(snapshot)
            bad["kind"] = "other"
            with self.assertRaises(PanoramaValidationError):
                validate_panorama_snapshot(bad)


class PanoramaAppendTests(unittest.TestCase):
    def _baseline(self, cache: Path) -> Dict[str, Any]:
        return build_panorama_history(
            cache,
            calendar=DATES,
            cutoff=DATES[-2],
            start=DATES[0],
            fetched_at="2025-09-17T09:00:00Z",
        )

    def test_append_adds_one_row_and_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            root = Path(tmp_name)
            cache = _make_cache(root)
            existing = self._baseline(cache)
            self.assertEqual(len(existing["history"]["rows"]), len(DATES) - 1)

            updated, changed = append_panorama_snapshot(
                existing,
                cache_dir=cache,
                cutoff=DATES[-1],
                fetched_at="2025-09-18T09:00:00Z",
            )
            self.assertTrue(changed)
            self.assertEqual(existing["date"], DATES[-2])
            self.assertEqual(len(existing["history"]["rows"]), len(DATES) - 1)
            self.assertEqual(updated["date"], DATES[-1])
            self.assertEqual(updated["asOf"], DATES[-1])
            self.assertEqual(updated["fetchedAt"], "2025-09-18T09:00:00Z")
            self.assertEqual(updated["activeCount"], 2)
            self.assertEqual(updated["universeCount"], 3)
            rows = updated["history"]["rows"]
            self.assertEqual(len(rows), len(DATES))
            self.assertEqual(rows[-1][0], DATES[-1])
            self.assertEqual(rows[-1][1:5], [50.0, 50.0, 50.0, 50.0])
            self.assertEqual(rows[-1][5:7], [50.0, -0.5])
            self.assertEqual(rows[-1][7:9], [1, 1])
            self.assertEqual(rows[-1][9:11], [400, 400])
            self.assertEqual(rows[-1][11:13], [75.0, 75.0])
            self.assertEqual(updated["latest"]["date"], DATES[-1])
            for index, column in enumerate(HISTORY_COLUMNS[1:], 1):
                self.assertEqual(updated["latest"][column], rows[-1][index], column)
            validate_panorama_snapshot(updated)

            again, changed_again = append_panorama_snapshot(
                updated,
                cache_dir=cache,
                cutoff=DATES[-1],
                fetched_at="2025-09-18T10:00:00Z",
            )
            self.assertFalse(changed_again)
            self.assertIs(again, updated)
            self.assertEqual(again["fetchedAt"], "2025-09-18T09:00:00Z")

            # 现有快照比请求截止日更新时拒绝回退。
            with self.assertRaises(PanoramaValidationError):
                append_panorama_snapshot(
                    updated, cache_dir=cache, cutoff=DATES[-2]
                )

    def test_cli_update_missing_or_invalid_snapshot_does_not_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            root = Path(tmp_name)
            cache = _make_cache(root)
            data_dir = root / "snapshots"
            write_json(
                data_dir / "screener" / "sh000001.json",
                {
                    "schemaVersion": 1,
                    "code": "sh000001",
                    "columns": ["date", "close"],
                    "rowCount": len(DATES),
                    "rows": [[day, 3000.0] for day in DATES],
                },
            )
            output_path = data_dir / PANORAMA_PATH

            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    main(
                        [
                            "update",
                            "--cache-dir",
                            str(cache),
                            "--data-dir",
                            str(data_dir),
                            "--cutoff",
                            DATES[-1],
                        ]
                    ),
                    1,
                )
            self.assertFalse(output_path.exists())

            baseline = self._baseline(cache)
            write_json(output_path, baseline)
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    main(
                        [
                            "update",
                            "--cache-dir",
                            str(cache),
                            "--data-dir",
                            str(data_dir),
                            "--cutoff",
                            DATES[-1],
                        ]
                    ),
                    0,
                )
            updated = json.loads(output_path.read_text(encoding="utf-8"))
            self.assertEqual(updated["date"], DATES[-1])
            self.assertEqual(len(updated["history"]["rows"]), len(DATES))
            manifest = json.loads((data_dir / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["dataCutoff"], DATES[-1])
            entry = next(item for item in manifest["files"] if item["path"] == PANORAMA_PATH)
            self.assertEqual(entry["kind"], "market-panorama")
            self.assertEqual(entry["date"], DATES[-1])
            self.assertEqual(entry["rowCount"], len(DATES))
            self.assertEqual(entry["start"], DATES[0])
            self.assertEqual(entry["end"], DATES[-1])

            before_bytes = output_path.read_bytes()
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    main(
                        [
                            "update",
                            "--cache-dir",
                            str(cache),
                            "--data-dir",
                            str(data_dir),
                            "--cutoff",
                            DATES[-1],
                        ]
                    ),
                    0,
                )
            self.assertEqual(output_path.read_bytes(), before_bytes)

            # 非法快照不覆盖原文件。
            invalid = copy.deepcopy(baseline)
            invalid["date"] = "not-a-date"
            output_path.write_text(json.dumps(invalid, ensure_ascii=False), encoding="utf-8")
            invalid_bytes = output_path.read_bytes()
            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    main(
                        [
                            "update",
                            "--cache-dir",
                            str(cache),
                            "--data-dir",
                            str(data_dir),
                            "--cutoff",
                            DATES[-1],
                        ]
                    ),
                    1,
                )
            self.assertEqual(output_path.read_bytes(), invalid_bytes)


if __name__ == "__main__":
    unittest.main()
