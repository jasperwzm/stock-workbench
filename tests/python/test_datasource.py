"""阶段二数据源适配器 / 校验 / 更新流程离线测试（不连外网）。

运行：python3 -m unittest discover -s tests/python -v
兼容 pytest。
"""
from __future__ import annotations

import copy
import datetime as dt
import json
import tempfile
import unittest
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Tuple

from scripts.data.http import SourceError
from scripts.data.sources import (
    BreadthCounts,
    FearGreedSource,
    fetch_eastmoney_clist,
    fetch_eastmoney_kline,
    fetch_fear_greed,
    fetch_tencent_kline,
    fetch_tencent_rank,
    fetch_trade_probe,
)
from scripts.data.update_snapshots import run_update
from scripts.data.validate import (
    ValidationError,
    merge_breadth,
    merge_fear_greed,
    merge_index,
    validate_breadth_snapshot,
    validate_fear_greed_snapshot,
    validate_index_snapshot,
)

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests" / "fixtures" / "datasource"
SNAPSHOTS = ROOT / "data" / "snapshots"


def fixture_text(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


class FakeClient:
    def __init__(self, routes: List[Tuple[str, Any]]) -> None:
        self.routes = routes
        self.calls: List[str] = []

    def get(self, url: str, headers: Any = None, encoding: str = "utf-8") -> str:
        self.calls.append(url)
        for needle, value in self.routes:
            if needle in url:
                if isinstance(value, Exception):
                    raise value
                if callable(value):
                    return value(url)
                return value
        raise SourceError(f"unexpected URL in offline test: {url}")


def load_snapshot(rel: str) -> Dict[str, Any]:
    return json.loads((SNAPSHOTS / rel).read_text(encoding="utf-8"))


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def make_trimmed_snapshots(data_dir: Path, end: str = "2026-12-24") -> None:
    """把现有公开快照截到 2026-12-24，模拟次一交易日更新前的旧版本。"""
    assert end == "2026-12-24"
    sh = load_snapshot("screener/sh000001.json")
    sz = load_snapshot("screener/sz399006.json")
    for code, payload in (("sh000001", sh), ("sz399006", sz)):
        assert payload["rows"][-1][0] == "2026-12-25"
        payload["rows"] = payload["rows"][:-1]
        payload["rowCount"] = len(payload["rows"])
        payload["end"] = end
        write_json(data_dir / "screener" / f"{code}.json", payload)

    sentiment = load_snapshot("sentiment.json")
    assert sentiment["rows"][-1][0] == "2026-12-25"
    sentiment["rows"] = sentiment["rows"][:-1]
    sentiment["rowCount"] = len(sentiment["rows"])
    sentiment["end"] = end
    for segment in sentiment.get("sources", []):
        if segment.get("to") == "2026-12-25":
            segment["to"] = end
    write_json(data_dir / "sentiment.json", sentiment)

    fear = load_snapshot("fear-greed.json")
    fear["date"] = end
    fear["value"] = 50.0
    fear["status"] = "中性"
    write_json(data_dir / "fear-greed.json", fear)

    manifest = load_snapshot("manifest.json")
    manifest["dataCutoff"] = end
    manifest["generatedAt"] = "2026-12-26"
    for entry in manifest.get("files", []):
        if entry.get("path") in ("screener/sh000001.json", "screener/sz399006.json", "sentiment.json"):
            entry["end"] = end
            if entry.get("rowCount"):
                entry["rowCount"] -= 1
        if entry.get("path") == "fear-greed.json":
            entry["date"] = end
    write_json(data_dir / "manifest.json", manifest)


def snapshot_bytes(data_dir: Path) -> Dict[str, bytes]:
    rels = [
        "screener/sh000001.json",
        "screener/sz399006.json",
        "sentiment.json",
        "fear-greed.json",
        "manifest.json",
    ]
    return {rel: (data_dir / rel).read_bytes() for rel in rels}


@lru_cache(maxsize=1)
def realistic_tencent_rank() -> str:
    """离线生成一份规模接近真实市场的腾讯榜单响应（5200 只，含涨跌停 / 平盘）。"""
    rows: List[Dict[str, str]] = []
    index = 0

    def add(count: int, price: str, change: str, pct: str) -> None:
        nonlocal index
        for _ in range(count):
            code = f"sh{600000 + index:06d}" if index % 2 == 0 else f"sz{2000 + index:06d}"
            rows.append(
                {
                    "code": code,
                    "name": f"测试股{index:04d}",
                    "stock_type": "GP-A",
                    "zxj": price,
                    "zd": change,
                    "zdf": pct,
                    "volume": "10000.00",
                    "state": "",
                }
            )
            index += 1

    add(30, "11.00", "1.00", "10.00")   # 涨停（主板 10%）
    add(2970, "10.10", "0.10", "1.00")
    add(400, "10.00", "0.00", "0.00")
    add(20, "9.00", "-1.00", "-10.00")  # 跌停
    add(1780, "9.90", "-0.10", "-1.00")
    assert len(rows) == 5200
    return json.dumps(
        {"code": 0, "msg": "ok", "data": {"rank_list": rows, "offset": 0, "total": 5200}},
        ensure_ascii=False,
        separators=(",", ":"),
    )


def probe_text(date: str = "2026-12-25", time: str = "16:14:27") -> str:
    base = fixture_text("tencent_quote_sh000001.txt")
    stamp = f"{date.replace('-', '')}{time.replace(':', '')}"
    return base.replace("20261225161427", stamp)


class AdapterTests(unittest.TestCase):
    def test_tencent_and_eastmoney_kline_fixtures(self) -> None:
        client = FakeClient(
            [
                ("param=sh000001,day", fixture_text("tencent_kline_sh000001.json")),
                ("param=sz399006,day", fixture_text("tencent_kline_sz399006.json")),
                ("secid=1.000001", fixture_text("eastmoney_kline_sh000001.json")),
                ("secid=0.399006", fixture_text("eastmoney_kline_sz399006.json")),
            ]
        )
        sh_tx = fetch_tencent_kline(client, "sh000001", "2026-11-20", "2026-12-25")
        self.assertEqual(len(sh_tx.rows), 26)
        self.assertEqual(sh_tx.rows[-1], ("2026-12-25", 3557.74))
        self.assertEqual(sh_tx.rows[0][0], "2026-11-20")
        self.assertEqual(sh_tx.raw.source_key, "tencent_kline")

        sz_tx = fetch_tencent_kline(client, "sz399006", "2026-11-20", "2026-12-25")
        self.assertEqual(sz_tx.rows[-1], ("2026-12-25", 2189.33))

        sh_em = fetch_eastmoney_kline(client, "sh000001", "2026-12-11", "2026-12-25")
        self.assertEqual(len(sh_em.rows), 5)
        self.assertEqual(sh_em.rows[-1], ("2026-12-25", 3557.74))
        self.assertEqual(sh_em.raw.source_key, "eastmoney_kline")

        sz_em = fetch_eastmoney_kline(client, "sz399006", "2026-12-11", "2026-12-25")
        self.assertEqual(sz_em.rows[-1], ("2026-12-25", 2189.33))

    def test_eastmoney_kline_rejects_wrong_code(self) -> None:
        client = FakeClient([("secid=1.000001", fixture_text("eastmoney_kline_sz399006.json"))])
        with self.assertRaises(SourceError):
            fetch_eastmoney_kline(client, "sh000001", "2026-12-11", "2026-12-25")

    def test_tencent_kline_rejects_bad_payload(self) -> None:
        client = FakeClient([("param=sh000001,day", '{"code":0,"data":[]}')])
        with self.assertRaises(SourceError):
            fetch_tencent_kline(client, "sh000001", "2026-12-01", "2026-12-25")

    def test_breadth_adapters_fixture_counts(self) -> None:
        client = FakeClient(
            [
                ("getBoardRankList", fixture_text("tencent_rank.json")),
                ("clist/get", fixture_text("eastmoney_clist.json")),
            ]
        )
        tx = fetch_tencent_rank(client)
        self.assertEqual(
            tx.counts,
            BreadthCounts(trading_count=20, up=9, flat=2, down=9, limit_up=4, limit_down=3),
        )
        self.assertEqual(tx.raw.source_key, "tencent_rank_snapshot")

        em = fetch_eastmoney_clist(client)
        self.assertEqual(
            em.counts,
            BreadthCounts(trading_count=10, up=6, flat=1, down=3, limit_up=3, limit_down=2),
        )
        self.assertEqual(em.raw.source_key, "eastmoney_clist_snapshot")

    def test_breadth_tencent_new_listings_excluded_from_limits_but_counted(self) -> None:
        client = FakeClient([("getBoardRankList", fixture_text("tencent_rank.json"))])
        counts = fetch_tencent_rank(client).counts
        # 新股 N羲禾 (+197.07%)、C优邦科技 (-9.30%) 计入涨跌，但不计涨跌停。
        # 创业板 *ST 开元 20% 涨停与科创板 ST 跌停都按板块限制判断。
        self.assertEqual(counts.trading_count, 20)
        self.assertEqual(counts.limit_up, 4)
        self.assertEqual(counts.limit_down, 3)

    def test_breadth_rejects_incomplete_coverage(self) -> None:
        payload = json.loads(fixture_text("tencent_rank.json"))
        payload["data"]["total"] = 9999
        client = FakeClient([("getBoardRankList", json.dumps(payload, ensure_ascii=False))])
        with self.assertRaises(SourceError):
            fetch_tencent_rank(client)

    def test_fear_greed_public_fixture(self) -> None:
        client = FakeClient([("fusionintel.net", fixture_text("fusionintel_latest.json"))])
        data = fetch_fear_greed(
            client,
            FearGreedSource(
                "fusionintel_public",
                "聚变智研 FusionIntel 公共接口",
                "https://api.fusionintel.net/v1/public/feargreed/a_stock_macro/latest",
            ),
        )
        self.assertEqual(data.value, 52.8)
        self.assertEqual(data.status, "中性")
        self.assertEqual(data.date, "2026-12-25")
        self.assertEqual(data.raw.source_key, "fusionintel_public")

    def test_fear_greed_rejects_stale_or_out_of_range(self) -> None:
        base = json.loads(fixture_text("fusionintel_latest.json"))
        for mutate in (
            lambda p: p.update({"feargreed_index": 101}),
            lambda p: p.update({"is_stale": True}),
            lambda p: p.update({"code": "sp500"}),
            lambda p: p.update({"sentiment_label": ""}),
            lambda p: p.update({"latest_date": "2026/12/25"}),
        ):
            payload = copy.deepcopy(base)
            mutate(payload)
            client = FakeClient([("fusionintel.net", json.dumps(payload, ensure_ascii=False))])
            with self.assertRaises(SourceError):
                fetch_fear_greed(
                    client,
                    FearGreedSource("fusionintel_public", "聚变智研", "https://api.fusionintel.net/x"),
                )

    def test_trade_probe_parses_timestamp_and_closed(self) -> None:
        client = FakeClient([("qt.gtimg.cn", fixture_text("tencent_quote_sh000001.txt"))])
        probe = fetch_trade_probe(client)
        self.assertEqual(probe.date, "2026-12-25")
        self.assertEqual(probe.timestamp, "2026-12-25 16:14:27")
        self.assertTrue(probe.closed)

        early = FakeClient([("qt.gtimg.cn", probe_text(time="11:30:00"))])
        self.assertFalse(fetch_trade_probe(early).closed)


class ValidationTests(unittest.TestCase):
    def test_index_validation_and_merge_rules(self) -> None:
        sh = load_snapshot("screener/sh000001.json")
        validate_index_snapshot(sh, "sh000001")

        # 现有快照被改坏 → 校验失败
        bad = copy.deepcopy(sh)
        bad["rowCount"] = len(bad["rows"]) + 1
        with self.assertRaises(ValidationError):
            validate_index_snapshot(bad, "sh000001")
        with self.assertRaises(ValidationError):
            validate_index_snapshot(sh, "sz399006")

        fetched = fetch_tencent_kline(
            FakeClient([("param=sh000001,day", fixture_text("tencent_kline_sh000001.json"))]),
            "sh000001",
            "2026-11-20",
            "2026-12-25",
        ).rows

        # 重叠日期数值大幅不一致 → 拒绝
        broken = [("2026-12-25", 3999.99)]
        with self.assertRaises(ValidationError):
            merge_index(
                sh,
                broken,
                code="sh000001",
                fetched_at="2026-12-26T00:00:00Z",
                max_date="2026-12-26",
                source_name="测试",
            )
        # 未来日期 → 拒绝
        with self.assertRaises(ValidationError):
            merge_index(
                sh,
                fetched + [("2027-01-04", 3600.0)],
                code="sh000001",
                fetched_at="2026-12-26T00:00:00Z",
                max_date="2026-12-26",
                source_name="测试",
            )
        # 单日暴涨 > 25% → 拒绝
        with self.assertRaises(ValidationError):
            merge_index(
                sh,
                [("2026-12-28", 5000.0)],
                code="sh000001",
                fetched_at="2026-12-26T00:00:00Z",
                max_date="2026-12-28",
                source_name="测试",
            )

        # 现有截止日一致 → unchanged，不重写
        merged, changed = merge_index(
            sh,
            fetched,
            code="sh000001",
            fetched_at="2026-12-26T00:00:00Z",
            max_date="2026-12-26",
            source_name="测试源",
        )
        self.assertFalse(changed)
        self.assertEqual(merged["rowCount"], sh["rowCount"])

        # 截到 12-24 后追加 12-25，保留原行并更新元数据
        trimmed = copy.deepcopy(sh)
        trimmed["rows"] = trimmed["rows"][:-1]
        trimmed["rowCount"] = len(trimmed["rows"])
        trimmed["end"] = "2026-12-24"
        merged, changed = merge_index(
            trimmed,
            fetched,
            code="sh000001",
            fetched_at="2026-12-26T00:00:00Z",
            max_date="2026-12-26",
            source_name="测试源",
            source_url="https://example.invalid/kline",
        )
        self.assertTrue(changed)
        self.assertEqual(merged["rows"][-1], ["2026-12-25", 3557.74])
        self.assertEqual(merged["rowCount"], len(sh["rows"]))
        self.assertEqual(merged["end"], "2026-12-25")
        self.assertEqual(merged["asOf"], "2026-12-25")
        self.assertEqual(merged["fetchedAt"], "2026-12-26T00:00:00Z")
        self.assertEqual(merged["source"], "测试源")

    def test_breadth_validation_merge_and_idempotence(self) -> None:
        sentiment = load_snapshot("sentiment.json")
        validate_breadth_snapshot(sentiment)

        bad = copy.deepcopy(sentiment)
        bad["rows"][-1][1] += 1
        with self.assertRaises(ValidationError):
            validate_breadth_snapshot(bad)

        counts = BreadthCounts(5217, 713, 54, 4450, 29, 94)
        merged, changed = merge_breadth(
            sentiment,
            counts,
            date="2026-12-25",
            source_key="test_source",
            source_name="测试源",
            fetched_at="2026-12-26T00:00:00Z",
            max_date="2026-12-26",
        )
        self.assertFalse(changed)
        self.assertEqual(merged["rowCount"], sentiment["rowCount"])

        # 同日不同数值 → 拒绝覆盖历史
        with self.assertRaises(ValidationError):
            merge_breadth(
                sentiment,
                BreadthCounts(5217, 714, 53, 4450, 29, 94),
                date="2026-12-25",
                source_key="test_source",
                source_name="测试源",
                fetched_at="2026-12-26T00:00:00Z",
                max_date="2026-12-26",
            )

        # 明显不合理的交易家数 / 跳变 → 拒绝
        with self.assertRaises(ValidationError):
            merge_breadth(
                sentiment,
                BreadthCounts(50, 20, 10, 20, 1, 1),
                date="2026-12-28",
                source_key="test_source",
                source_name="测试源",
                fetched_at="2026-12-28T00:00:00Z",
                max_date="2026-12-28",
            )
        with self.assertRaises(ValidationError):
            merge_breadth(
                sentiment,
                BreadthCounts(3000, 1000, 500, 1500, 10, 10),
                date="2026-12-28",
                source_key="test_source",
                source_name="测试源",
                fetched_at="2026-12-28T00:00:00Z",
                max_date="2026-12-28",
            )
        # 早于现有截止日 → 拒绝
        with self.assertRaises(ValidationError):
            merge_breadth(
                sentiment,
                counts,
                date="2026-12-24",
                source_key="test_source",
                source_name="测试源",
                fetched_at="2026-12-26T00:00:00Z",
                max_date="2026-12-26",
            )

        # 追加新交易日：追加来源分段、sources 与 asOf
        trimmed = copy.deepcopy(sentiment)
        trimmed["rows"] = trimmed["rows"][:-1]
        trimmed["rowCount"] = len(trimmed["rows"])
        trimmed["end"] = "2026-12-24"
        for segment in trimmed["sources"]:
            if segment["to"] == "2026-12-25":
                segment["to"] = "2026-12-24"
        appended, changed = merge_breadth(
            trimmed,
            counts,
            date="2026-12-25",
            source_key="tencent_rank_snapshot",
            source_name="腾讯证券沪深 A 股榜单快照（收盘）",
            fetched_at="2026-12-26T00:00:00Z",
            max_date="2026-12-26",
        )
        self.assertTrue(changed)
        self.assertEqual(appended["rowCount"], sentiment["rowCount"])
        self.assertEqual(appended["rows"][-1], ["2026-12-25", 5217, 713, 54, 4450, 29, 94])
        self.assertEqual(appended["sources"][-1]["raw"], "tencent_rank_snapshot")
        self.assertEqual(appended["sources"][-1]["from"], "2026-12-25")
        self.assertEqual(appended["asOf"], "2026-12-25")

    def test_fear_greed_validation_rules(self) -> None:
        fear = load_snapshot("fear-greed.json")
        validate_fear_greed_snapshot(fear)

        for payload in (
            {**fear, "value": 100.1},
            {**fear, "status": " "},
            {**fear, "date": "2026-13-01"},
            {**fear, "source": ""},
        ):
            with self.assertRaises(ValidationError):
                validate_fear_greed_snapshot(payload)

        unchanged, changed = merge_fear_greed(
            fear,
            value=52.8,
            status="中性",
            date="2026-12-25",
            source="聚变智研 FusionIntel 公共接口",
            source_url="https://fusionintel.net/docs",
            fetched_at="2026-12-26T00:00:00Z",
            max_date="2026-12-26",
        )
        self.assertFalse(changed)
        self.assertEqual(unchanged, fear)

        updated, changed = merge_fear_greed(
            fear,
            value=61.2,
            status="贪婪",
            date="2026-12-28",
            source="聚变智研 FusionIntel 公共接口",
            source_url="https://fusionintel.net/docs",
            fetched_at="2026-12-28T00:00:00Z",
            max_date="2026-12-28",
        )
        self.assertTrue(changed)
        self.assertEqual(updated["value"], 61.2)
        self.assertEqual(updated["status"], "贪婪")
        self.assertEqual(updated["asOf"], "2026-12-28")

        with self.assertRaises(ValidationError):
            merge_fear_greed(
                fear,
                value=52.8,
                status="中性",
                date="2026-12-24",
                source="聚变智研",
                source_url="https://fusionintel.net/docs",
                fetched_at="2026-12-26T00:00:00Z",
                max_date="2026-12-26",
            )


class PipelineTests(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 26, 12, 0, tzinfo=dt.timezone.utc)

    def _client(self, *, kline_fail: bool = False, rank_text: str = None, fear_fail: bool = False) -> FakeClient:
        routes: List[Tuple[str, Any]] = [
            ("qt.gtimg.cn", fixture_text("tencent_quote_sh000001.txt")),
            (
                "param=sh000001,day",
                SourceError("腾讯日线不可用") if kline_fail else fixture_text("tencent_kline_sh000001.json"),
            ),
            (
                "param=sz399006,day",
                SourceError("腾讯日线不可用") if kline_fail else fixture_text("tencent_kline_sz399006.json"),
            ),
            ("secid=1.000001", fixture_text("eastmoney_kline_sh000001.json")),
            ("secid=0.399006", fixture_text("eastmoney_kline_sz399006.json")),
            ("getBoardRankList", realistic_tencent_rank() if rank_text is None else rank_text),
            ("clist/get", fixture_text("eastmoney_clist.json")),
            (
                "fusionintel.net",
                SourceError("恐贪不可用") if fear_fail else fixture_text("fusionintel_latest.json"),
            ),
        ]
        return FakeClient(routes)

    def test_full_update_fallback_raw_archive_and_idempotent_rerun(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "snapshots"
            raw_dir = Path(tmp) / "raw"
            make_trimmed_snapshots(data_dir)
            before = snapshot_bytes(data_dir)

            # 腾讯日线主源失败 → 自动切东财备源；广度走腾讯榜单，恐贪走公共接口。
            client = self._client(kline_fail=True)
            report = run_update(
                data_dir,
                client,
                now=self.NOW,
                slot="1830",
                raw_dir=raw_dir,
            )
            self.assertEqual(report.exit_code, 0, [item.__dict__ for item in report.results])
            self.assertEqual(
                set(report.changed_files),
                {
                    "screener/sh000001.json",
                    "screener/sz399006.json",
                    "sentiment.json",
                    "fear-greed.json",
                    "manifest.json",
                },
            )
            self.assertNotEqual(before["screener/sh000001.json"], (data_dir / "screener/sh000001.json").read_bytes())

            sh = load_snapshot_from(data_dir, "screener/sh000001.json")
            self.assertEqual(sh["end"], "2026-12-25")
            self.assertEqual(sh["rows"][-1], ["2026-12-25", 3557.74])
            self.assertIn("东方财富", sh["source"])
            self.assertEqual(sh["asOf"], "2026-12-25")
            self.assertEqual(sh["fetchedAt"], "2026-12-26T12:00:00Z")

            sentiment = load_snapshot_from(data_dir, "sentiment.json")
            self.assertEqual(sentiment["end"], "2026-12-25")
            self.assertEqual(sentiment["rows"][-1], ["2026-12-25", 5200, 3000, 400, 1800, 30, 20])
            self.assertIn("腾讯证券", sentiment["source"])
            self.assertEqual(sentiment["sources"][-1]["raw"], "tencent_rank_snapshot")

            fear = load_snapshot_from(data_dir, "fear-greed.json")
            self.assertEqual(fear["date"], "2026-12-25")
            self.assertEqual(fear["value"], 52.8)
            self.assertEqual(fear["status"], "中性")
            self.assertIn("聚变智研", fear["source"])
            self.assertEqual(fear["asOf"], "2026-12-25")

            manifest = load_snapshot_from(data_dir, "manifest.json")
            self.assertEqual(manifest["dataCutoff"], "2026-12-25")
            self.assertEqual(manifest["generatedAt"], "2026-12-26")
            by_path = {item["path"]: item for item in manifest["files"]}
            self.assertEqual(by_path["screener/sh000001.json"]["asOf"], "2026-12-25")
            self.assertIn("东方财富", by_path["screener/sh000001.json"]["source"])
            self.assertEqual(by_path["sentiment.json"]["asOf"], "2026-12-25")
            self.assertEqual(by_path["fear-greed.json"]["fetchedAt"], "2026-12-26T12:00:00Z")

            raw_files = sorted(
                str(path.relative_to(raw_dir)).replace("\\", "/")
                for path in raw_dir.rglob("*.json")
            )
            self.assertIn("eastmoney_kline/2026-12-26/sh000001.json", raw_files)
            self.assertIn("eastmoney_kline/2026-12-26/sz399006.json", raw_files)
            self.assertIn("tencent_rank_snapshot/2026-12-26/sentiment.json", raw_files)
            self.assertIn("fusionintel_public/2026-12-26/fear-greed.json", raw_files)

            after_first = snapshot_bytes(data_dir)

            # 同一天重复跑：四份已是当日数据 → 幂等返回，不联网抓取数据、不改文件。
            rerun_client = FakeClient(
                [
                    ("qt.gtimg.cn", fixture_text("tencent_quote_sh000001.txt")),
                ]
            )
            rerun = run_update(data_dir, rerun_client, now=self.NOW, slot="1830")
            self.assertEqual(rerun.exit_code, 0)
            self.assertEqual(rerun.changed_files, [])
            self.assertTrue(all(item.status == "unchanged" for item in rerun.results))
            self.assertEqual(len(rerun_client.calls), 1)  # 仅探针
            self.assertEqual(snapshot_bytes(data_dir), after_first)

    def test_failure_keeps_old_snapshots_untouched(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "snapshots"
            make_trimmed_snapshots(data_dir)
            before = snapshot_bytes(data_dir)

            # 广度主备源都不可用（腾讯覆盖不完整 → 东财 fixture 交易家数太少校验不过）
            broken_rank = json.dumps(
                {"code": 0, "msg": "ok", "data": {"rank_list": [], "offset": 0, "total": 5585}},
                ensure_ascii=False,
            )
            client = self._client(rank_text=broken_rank)
            report = run_update(data_dir, client, now=self.NOW, slot="1830")
            self.assertEqual(report.exit_code, 1)
            failed_keys = {item.key for item in report.failed}
            self.assertIn("sentiment", failed_keys)
            self.assertEqual(snapshot_bytes(data_dir), before)

    def test_slot_pending_vs_strict_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "snapshots"
            make_trimmed_snapshots(data_dir)
            before = snapshot_bytes(data_dir)
            # 探针显示 2026-12-28 已收盘，但上游日线 / 广度 / 恐贪仍停在 12-25（尚未发布）
            new_probe = probe_text(date="2026-12-28")
            now = dt.datetime(2026, 12, 28, 12, 0, tzinfo=dt.timezone.utc)
            client = FakeClient(
                [
                    ("qt.gtimg.cn", new_probe),
                    ("param=sh000001,day", fixture_text("tencent_kline_sh000001.json")),
                    ("param=sz399006,day", fixture_text("tencent_kline_sz399006.json")),
                    ("secid=1.000001", fixture_text("eastmoney_kline_sh000001.json")),
                    ("secid=0.399006", fixture_text("eastmoney_kline_sz399006.json")),
                    ("getBoardRankList", realistic_tencent_rank()),
                    ("fusionintel.net", fixture_text("fusionintel_latest.json")),
                ]
            )
            pending = run_update(data_dir, client, now=now, slot="1630")
            self.assertEqual(pending.exit_code, 0, [item.__dict__ for item in pending.results])
            by_key = {item.key: item for item in pending.results}
            self.assertEqual(by_key["sh000001"].status, "pending")
            self.assertEqual(by_key["fear-greed"].status, "pending")
            self.assertEqual(pending.changed_files, [])
            self.assertEqual(snapshot_bytes(data_dir), before)

            strict = run_update(data_dir, client, now=now, slot="1830")
            self.assertEqual(strict.exit_code, 1)
            self.assertIn("sh000001", {item.key for item in strict.failed})
            self.assertEqual(strict.changed_files, [])
            self.assertEqual(snapshot_bytes(data_dir), before)

    def test_market_not_closed_skips_writes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "snapshots"
            make_trimmed_snapshots(data_dir)
            before = snapshot_bytes(data_dir)
            client = FakeClient([("qt.gtimg.cn", probe_text(time="11:30:00"))])
            report = run_update(data_dir, client, now=self.NOW, slot="1830")
            self.assertEqual(report.exit_code, 0)
            self.assertEqual(report.changed_files, [])
            self.assertTrue(all(item.status == "pending" for item in report.results))
            self.assertEqual(len(client.calls), 1)
            self.assertEqual(snapshot_bytes(data_dir), before)

    def test_fear_greed_mirror_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "snapshots"
            make_trimmed_snapshots(data_dir)
            client = FakeClient(
                [
                    ("qt.gtimg.cn", fixture_text("tencent_quote_sh000001.txt")),
                    ("param=sh000001,day", fixture_text("tencent_kline_sh000001.json")),
                    ("param=sz399006,day", fixture_text("tencent_kline_sz399006.json")),
                    ("getBoardRankList", realistic_tencent_rank()),
                    ("mirror.example.invalid", fixture_text("fusionintel_latest.json")),
                    ("api.fusionintel.net", SourceError("主源超时")),
                ]
            )
            report = run_update(
                data_dir,
                client,
                now=self.NOW,
                slot="1830",
                fear_sources=[
                    FearGreedSource(
                        "fusionintel_public",
                        "聚变智研 FusionIntel 公共接口",
                        "https://api.fusionintel.net/v1/public/feargreed/a_stock_macro/latest",
                    ),
                    FearGreedSource(
                        "fusionintel_mirror",
                        "聚变智研 FusionIntel 镜像接口",
                        "https://mirror.example.invalid/feargreed/latest",
                    ),
                ],
            )
            self.assertEqual(report.exit_code, 0, [item.__dict__ for item in report.results])
            fear = load_snapshot_from(data_dir, "fear-greed.json")
            self.assertIn("镜像", fear["source"])
            self.assertEqual(fear["sourceUrl"], "https://mirror.example.invalid/feargreed/latest")
            self.assertEqual(fear["date"], "2026-12-25")


def load_snapshot_from(data_dir: Path, rel: str) -> Dict[str, Any]:
    return json.loads((data_dir / rel).read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
