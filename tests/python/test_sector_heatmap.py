"""板块热力图（sector-heatmap.json）离线测试：假板块榜响应，不连外网。"""
from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest import mock
from urllib.parse import parse_qs, urlparse

from scripts.market.sector_heatmap import (
    SECTOR_HEATMAP_PATH,
    SectorHeatmapValidationError,
    build_sector_heatmap_snapshot,
    current_sector_heatmap,
    main,
    parse_board_row,
    validate_sector_heatmap_snapshot,
    write_sector_heatmap_snapshot,
)


def _board_row(
    board_type: str,
    index: int,
    *,
    amount_wan: Optional[float] = None,
    change: Optional[float] = None,
) -> Dict[str, Any]:
    prefix = {"hy": "pt0180", "hy2": "pt0181", "gn": "pt02GN"}[board_type]
    code = f"{prefix}{index:04d}"
    name = f"{board_type}板块{index:03d}"
    amount = float(index + 1) * 1000.0 if amount_wan is None else amount_wan
    zdf = round((index - 2) * 0.37, 2) if change is None else change
    return {
        "code": code,
        "name": name,
        "zdf": str(zdf),
        "zdf_d5": str(round(zdf * 1.1, 2)),
        "zdf_d20": str(round(zdf * 1.5, 2)),
        "zdf_y": str(round(zdf * 2.0, 2)),
        "turnover": str(amount),
        "zsz": "12.34",
        "ltsz": "10.56",
        "hsl": "1.23",
        "zgb": f"{index + 1}/{index + 3}",
        "lzg": {
            "code": f"sh600{index:03d}",
            "name": f"领涨{index}",
            "zdf": str(round(zdf + 1.0, 2)),
        },
    }


class FakeSectorClient:
    """按 board_type 生成腾讯板块榜分页响应；gn 默认 130 条以覆盖翻页重叠。"""

    def __init__(
        self,
        totals: Optional[Dict[str, int]] = None,
        *,
        fail_after: Optional[int] = None,
        drift_total: bool = False,
    ) -> None:
        self.totals = {"hy": 2, "hy2": 1, "gn": 130}
        if totals:
            self.totals.update(totals)
        self.calls: List[Dict[str, Any]] = []
        self.fail_after = fail_after
        self.drift_total = drift_total
        self._gn_calls = 0

    def get(self, url: str, headers: Any = None, encoding: str = "utf-8") -> str:
        parsed = urlparse(url)
        query = parse_qs(parsed.query)
        board_type = query["board_type"][0]
        offset = int(query["offset"][0])
        count = int(query["count"][0])
        self.calls.append({"board_type": board_type, "offset": offset, "count": count, "headers": headers})
        if self.fail_after is not None and len(self.calls) > self.fail_after:
            raise RuntimeError("模拟板块榜请求失败")
        total = self.totals[board_type]
        if self.drift_total and board_type == "gn":
            self._gn_calls += 1
            total += self._gn_calls % 2
        rows = [
            _board_row(board_type, index)
            for index in range(offset, min(offset + count, self.totals[board_type]))
        ]
        return json.dumps(
            {"code": 0, "msg": "ok", "data": {"total": total, "offset": offset, "rank_list": rows}},
            ensure_ascii=False,
        )


class SectorParseTests(unittest.TestCase):
    def test_parse_row_units_and_missing_fields(self) -> None:
        row = parse_board_row(
            {
                "code": "pt01801750",
                "name": "计算机",
                "zdf": "6.16",
                "zdf_d5": "5.26",
                "zdf_d20": "2.15",
                "zdf_y": "-18.80",
                "turnover": "18587333",
                "zsz": "39814.72",
                "ltsz": "35373.56",
                "hsl": "5.66",
                "zgb": "326/334",
                "lzg": {"code": "sz300768", "name": "迪普科技", "zdf": "20.01"},
            }
        )
        self.assertEqual(row["code"], "pt01801750")
        self.assertEqual(row["name"], "计算机")
        self.assertEqual(row["changePct"], 6.16)
        self.assertEqual(row["chg5dPct"], 5.26)
        self.assertEqual(row["chg20dPct"], 2.15)
        self.assertEqual(row["chgYtdPct"], -18.8)
        self.assertEqual(row["amount"], 185873330000)
        self.assertEqual(row["marketCap"], 3981472000000)
        self.assertEqual(row["floatMarketCap"], 3537356000000)
        self.assertEqual(row["turnoverRate"], 5.66)
        self.assertEqual(row["upCount"], 326)
        self.assertEqual(row["totalCount"], 334)
        self.assertEqual(
            row["leader"],
            {"code": "sz300768", "name": "迪普科技", "changePct": 20.01},
        )

        missing = parse_board_row({"code": "x", "name": "缺值", "zdf": "--", "zgb": "bad"})
        self.assertIsNone(missing["changePct"])
        self.assertIsNone(missing["amount"])
        self.assertIsNone(missing["upCount"])
        self.assertIsNone(missing["leader"])

        with self.assertRaises(SectorHeatmapValidationError):
            parse_board_row({"name": "无代码"})
        with self.assertRaises(SectorHeatmapValidationError):
            parse_board_row({"code": "x", "name": ""})


class SectorBuildTests(unittest.TestCase):
    def test_build_groups_paginates_and_sorts_by_amount(self) -> None:
        client = FakeSectorClient()
        snapshot = build_sector_heatmap_snapshot(
            client, date="2026-12-31", fetched_at="2027-01-01T09:00:00Z"
        )
        validate_sector_heatmap_snapshot(snapshot)
        self.assertEqual(snapshot["kind"], "sector-heatmap")
        self.assertEqual(snapshot["date"], "2026-12-31")
        self.assertEqual(snapshot["asOf"], "2026-12-31")
        self.assertEqual(snapshot["method"]["version"], "sector-heatmap-v1")
        self.assertEqual(snapshot["counts"], {"industries": 2, "industries2": 1, "concepts": 130})
        self.assertEqual(len(snapshot["industries"]), 2)
        self.assertEqual(len(snapshot["industries2"]), 1)
        self.assertEqual(len(snapshot["concepts"]), 130)
        # 翻页重叠 20%，按 code 去重后正好等于来源总数；gn 两页完成（0 / 80）。
        gn_offsets = [call["offset"] for call in client.calls if call["board_type"] == "gn"]
        self.assertEqual(gn_offsets, [0, 80])
        # 按成交额降序：索引越大成交额越大。
        self.assertEqual(snapshot["industries"][0]["name"], "hy板块001")
        self.assertGreater(
            snapshot["industries"][0]["amount"], snapshot["industries"][1]["amount"]
        )
        # 所有请求都带 Referer。
        self.assertTrue(all(call["headers"] == {"Referer": "https://stockapp.finance.qq.com/"} for call in client.calls))

    def test_build_retries_when_total_drifts_then_fails_after_max_passes(self) -> None:
        client = FakeSectorClient(drift_total=True)
        with self.assertRaises(SectorHeatmapValidationError):
            build_sector_heatmap_snapshot(
                client, date="2026-12-31", fetched_at="2027-01-01T09:00:00Z"
            )
        # 每遍 gn 在第二页发现 total 变化中断，4 遍各 2 次请求。
        self.assertEqual(len([c for c in client.calls if c["board_type"] == "gn"]), 8)

    def test_build_rejects_error_payload_and_empty_total(self) -> None:
        class BadClient:
            def __init__(self, text: str) -> None:
                self.text = text

            def get(self, url: str, headers: Any = None, encoding: str = "utf-8") -> str:
                return self.text

        with self.assertRaises(SectorHeatmapValidationError):
            build_sector_heatmap_snapshot(
                BadClient('{"code":1,"msg":"fail"}'), date="2026-12-31"
            )
        with self.assertRaises(SectorHeatmapValidationError):
            build_sector_heatmap_snapshot(
                BadClient('{"code":0,"data":{"total":0,"rank_list":[]}}'), date="2026-12-31"
            )
        with self.assertRaises(SectorHeatmapValidationError):
            build_sector_heatmap_snapshot(BadClient("not json"), date="2026-12-31")

    def test_validation_rejects_bad_snapshot(self) -> None:
        snapshot = build_sector_heatmap_snapshot(
            FakeSectorClient(), date="2026-12-31", fetched_at="2027-01-01T09:00:00Z"
        )

        bad = copy.deepcopy(snapshot)
        bad["counts"]["concepts"] = 999
        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(bad)

        bad = copy.deepcopy(snapshot)
        bad["industries"][0]["amount"] = -1
        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(bad)

        bad = copy.deepcopy(snapshot)
        bad["industries"][0]["upCount"] = 999
        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(bad)

        bad = copy.deepcopy(snapshot)
        bad["industries"][1]["code"] = bad["industries"][0]["code"]
        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(bad)

        bad = copy.deepcopy(snapshot)
        bad["kind"] = "other"
        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(bad)

        bad = copy.deepcopy(snapshot)
        bad["method"]["area"] = "marketCap"
        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(bad)

        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(snapshot, max_date="2026-12-30")

        bad = copy.deepcopy(snapshot)
        bad["concepts"] = []
        with self.assertRaises(SectorHeatmapValidationError):
            validate_sector_heatmap_snapshot(bad)


class SectorWriteAndCliTests(unittest.TestCase):
    def _snapshot(self, date: str = "2026-12-31") -> Dict[str, Any]:
        return build_sector_heatmap_snapshot(
            FakeSectorClient(), date=date, fetched_at="2027-01-01T09:00:00Z"
        )

    def test_write_updates_manifest_and_current_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            data_dir = Path(tmp_name)
            manifest_path = data_dir / "manifest.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "generatedAt": "2026-12-31",
                        "dataCutoff": "2026-12-31",
                        "files": [{"path": "rps.json", "kind": "rps-daily"}],
                    }
                ),
                encoding="utf-8",
            )
            output = data_dir / SECTOR_HEATMAP_PATH
            snapshot = self._snapshot()
            write_sector_heatmap_snapshot(
                snapshot, output_path=output, manifest_path=manifest_path, update_manifest=True
            )
            write_sector_heatmap_snapshot(
                snapshot, output_path=output, manifest_path=manifest_path, update_manifest=True
            )
            on_disk = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(on_disk["date"], "2026-12-31")
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            entries = [item for item in manifest["files"] if item["path"] == SECTOR_HEATMAP_PATH]
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["kind"], "sector-heatmap")
            self.assertEqual(entries[0]["rowCount"], 133)
            self.assertEqual(entries[0]["date"], "2026-12-31")
            self.assertEqual(manifest["dataCutoff"], "2026-12-31")
            self.assertEqual(
                [item["path"] for item in manifest["files"]],
                ["rps.json", SECTOR_HEATMAP_PATH],
            )

            self.assertIsNotNone(current_sector_heatmap(output, "2026-12-31"))
            self.assertIsNone(current_sector_heatmap(output, "2027-01-01"))
            with self.assertRaises(SectorHeatmapValidationError):
                current_sector_heatmap(output, "2026-12-30")

    def test_cli_failure_keeps_old_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            data_dir = Path(tmp_name)
            index_path = data_dir / "screener" / "sh000001.json"
            index_path.parent.mkdir(parents=True)
            index_path.write_text(
                json.dumps({"rows": [["2026-12-30", 1], ["2026-12-31", 2]]}),
                encoding="utf-8",
            )
            manifest_path = data_dir / "manifest.json"
            manifest_path.write_text(
                json.dumps({"schemaVersion": 1, "generatedAt": "2026-12-30", "dataCutoff": "2026-12-30", "files": []}),
                encoding="utf-8",
            )
            output = data_dir / SECTOR_HEATMAP_PATH
            old_snapshot = self._snapshot("2026-12-30")
            write_sector_heatmap_snapshot(
                old_snapshot, output_path=output, manifest_path=manifest_path, update_manifest=True
            )
            before_snapshot = output.read_bytes()
            before_manifest = manifest_path.read_bytes()

            failing_client = FakeSectorClient(fail_after=1)
            with mock.patch("scripts.data.http.HttpClient", return_value=failing_client):
                rc = main(["--data-dir", str(data_dir), "--cutoff", "2026-12-31"])
            self.assertEqual(rc, 1)
            self.assertEqual(output.read_bytes(), before_snapshot)
            self.assertEqual(manifest_path.read_bytes(), before_manifest)

    def test_cli_skips_when_current_without_fetching_and_updates_otherwise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_name:
            data_dir = Path(tmp_name)
            index_path = data_dir / "screener" / "sh000001.json"
            index_path.parent.mkdir(parents=True)
            index_path.write_text(
                json.dumps({"rows": [["2026-12-31", 2]]}), encoding="utf-8"
            )
            manifest_path = data_dir / "manifest.json"
            manifest_path.write_text(json.dumps({"files": []}), encoding="utf-8")
            output = data_dir / SECTOR_HEATMAP_PATH
            write_sector_heatmap_snapshot(
                self._snapshot("2026-12-31"),
                output_path=output,
                manifest_path=manifest_path,
                update_manifest=True,
            )
            before = output.read_bytes()
            with mock.patch("scripts.data.http.HttpClient", side_effect=AssertionError("不应联网")):
                rc = main(["--data-dir", str(data_dir), "--cutoff", "2026-12-31"])
            self.assertEqual(rc, 0)
            self.assertEqual(output.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
