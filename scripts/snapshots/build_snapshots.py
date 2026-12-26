#!/usr/bin/env python3
"""把本机现有的 a-stock-data 日线 / 广度 CSV 转成随站发布的紧凑 JSON 快照。

一期是手工快照：只有需要更新数据时手动跑，不做定时任务。

用法（在仓库根目录）：
    python3 scripts/snapshots/build_snapshots.py --source /path/to/data/a-stock/daily

--source 目录需要包含：
    sh000001_daily_full.csv
    sz399006_daily_full.csv
    market_breadth_hs_a_2010_2026.csv
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "data" / "snapshots"

INDEX_FILES = {
    "sh000001": {"name": "上证指数", "short": "上证", "file": "sh000001_daily_full.csv"},
    "sz399006": {"name": "创业板指", "short": "创业板", "file": "sz399006_daily_full.csv"},
}
BREADTH_FILE = "market_breadth_hs_a_2010_2026.csv"

BREADTH_COLUMNS = [
    "date",
    "trading_count",
    "up_count",
    "flat_count",
    "down_count",
    "limit_up_count",
    "limit_down_count",
]

BREADTH_SOURCE_NAMES = {
    "baostock_snapshot_FREE_DATA_v0": "baostock 全市场快照（FREE_DATA_v0）",
    "tdx_daily_package": "通达信日线盘后包",
}


def read_csv(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8-sig", newline="") as fh:
        return list(csv.DictReader(fh))


def build_index(source: Path, code: str, meta: dict) -> dict:
    rows = read_csv(source / meta["file"])
    out_rows: list[list[object]] = []
    for r in rows:
        date = r["date"].strip()
        close = r["close"].strip()
        if not date or not close:
            raise ValueError(f"{meta['file']}: {date or '?'} missing date/close")
        out_rows.append([date, float(close)])

    for prev, cur in zip(out_rows, out_rows[1:]):
        if cur[0] <= prev[0]:
            raise ValueError(f"{meta['file']}: dates not strictly ascending at {prev[0]}")

    return {
        "schemaVersion": 1,
        "code": code,
        "name": meta["name"],
        "short": meta["short"],
        "start": out_rows[0][0],
        "end": out_rows[-1][0],
        "rowCount": len(out_rows),
        "columns": ["date", "close"],
        "rows": out_rows,
        "note": "只带 date / close；MA、EMA 由前端 lib/screener/indicators 按数据字典口径计算。",
    }


def build_breadth(source: Path) -> tuple[dict, str]:
    rows = read_csv(source / BREADTH_FILE)
    out_rows: list[list[object]] = []
    sources: list[dict[str, str]] = []

    for r in rows:
        date = r["date"].strip()
        if not date:
            raise ValueError("breadth: empty date")
        if out_rows and date <= str(out_rows[-1][0]):
            raise ValueError(f"breadth: dates not strictly ascending at {date}")
        values: list[object] = [date]
        for col in BREADTH_COLUMNS[1:]:
            raw = r[col].strip()
            if raw == "":
                raise ValueError(f"breadth: {date} empty {col}")
            values.append(int(float(raw)))
        out_rows.append(values)

        src = r["breadth_source"].strip()
        if sources and sources[-1]["raw"] == src and sources[-1]["to"] == str(out_rows[-2][0]):
            sources[-1]["to"] = date
        elif sources and sources[-1]["raw"] == src:
            # non-contiguous range — keep a separate span
            sources.append({"raw": src, "from": date, "to": date})
        else:
            sources.append({"raw": src, "from": date, "to": date})

    for s in sources:
        s["name"] = BREADTH_SOURCE_NAMES.get(s["raw"], s["raw"])

    payload = {
        "schemaVersion": 1,
        "start": out_rows[0][0],
        "end": out_rows[-1][0],
        "rowCount": len(out_rows),
        "scope": "沪深 A 股（含 ST；不含北交所；剔除停牌）",
        "unit": "家",
        "columns": BREADTH_COLUMNS,
        "sources": [
            {"from": s["from"], "to": s["to"], "name": s["name"], "raw": s["raw"]}
            for s in sources
        ],
        "definition": (
            "涨 / 平 / 跌：交易股票收盘价与上一交易日收盘价比较；"
            "平盘为收盘价等于前收盘价。涨停 / 跌停为收盘封板口径，"
            "按各板块当日适用的涨跌幅限制计算；含 ST。"
        ),
        "rows": out_rows,
    }
    return payload, out_rows[-1][0]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--source", required=True, type=Path, help="存放源 CSV 的目录")
    args = ap.parse_args()
    source: Path = args.source.expanduser().resolve()

    for meta in INDEX_FILES.values():
        if not (source / meta["file"]).exists():
            print(f"missing: {source / meta['file']}", file=sys.stderr)
            return 1
    if not (source / BREADTH_FILE).exists():
        print(f"missing: {source / BREADTH_FILE}", file=sys.stderr)
        return 1

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "screener").mkdir(parents=True, exist_ok=True)

    for code, meta in INDEX_FILES.items():
        payload = build_index(source, code, meta)
        dest = OUT / "screener" / f"{code}.json"
        dest.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"wrote {dest.relative_to(ROOT)}: {payload['rowCount']} rows, {payload['start']} → {payload['end']}")

    breadth, cut = build_breadth(source)
    dest = OUT / "sentiment.json"
    dest.write_text(json.dumps(breadth, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {dest.relative_to(ROOT)}: {breadth['rowCount']} rows, {breadth['start']} → {cut}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
