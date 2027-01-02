#!/usr/bin/env python3
"""板块热力图公开快照（sector-heatmap.json）的生成与校验。

口径（sector-heatmap-v1）：
- 范围：A 股板块——申万一级行业（31 个）、申万二级行业（约 124 个）与概念板块（约 800+ 个），
  来自腾讯证券板块榜单 `pt/getRank`；行业分类为腾讯采用的申万口径，与东财行业板块不是同一套。
- 面积口径：板块当日成交额（腾讯 `turnover`，原始单位万元，快照统一换算为元）。
  概念板块成员股彼此重叠，概念成交额直接相加会大于全市场成交额，不用于与市场总额对账。
- 颜色口径：所选周期涨跌幅（当日 / 近 5 日 / 近 20 日 / 今年以来，腾讯 `zdf / zdf_d5 /
  zdf_d20 / zdf_y`），红涨绿跌。
- 快照只保存最新交易日截面，不保存历史序列；截止日跟随站内上证日线快照最后一天
  （腾讯板块榜接口本身不返回交易日期，由自动更新在上证日线确认盘后数据后再抓取）。
- 缺失值记 null，不补造 0；任一抓取 / 校验失败不覆盖旧快照。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlencode

from scripts.rps.cache import write_json

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATA_DIR = ROOT / "data" / "snapshots"
SECTOR_HEATMAP_PATH = "sector-heatmap.json"

SCHEMA_VERSION = 1
KIND = "sector-heatmap"
METHOD_VERSION = "sector-heatmap-v1"

SECTOR_HEATMAP_SOURCE = "腾讯证券板块榜单（申万一级 / 申万二级 / 概念）"
SECTOR_HEATMAP_SCOPE = (
    "A 股板块：申万一级、申万二级与概念；面积 = 板块当日成交额"
    "（概念板块成员重叠会重复计入）"
)

TENCENT_BOARD_RANK_URL = "https://proxy.finance.qq.com/cgi/cgi-bin/rank/pt/getRank"
TENCENT_BOARD_HEADERS = {"Referer": "https://stockapp.finance.qq.com/"}
PAGE_SIZE = 100
MAX_PASSES = 4
OVERLAP_NUM = 4
OVERLAP_DEN = 5

# (快照字段名, 腾讯 board_type, 行业层级, 中文名)
BOARD_GROUPS: Tuple[Tuple[str, str, Optional[int], str], ...] = (
    ("industries", "hy", 1, "申万一级"),
    ("industries2", "hy2", 2, "申万二级"),
    ("concepts", "gn", None, "概念"),
)
GROUP_KEYS: Tuple[str, ...] = tuple(group[0] for group in BOARD_GROUPS)

PERIODS: List[Dict[str, str]] = [
    {"key": "day", "label": "当日", "field": "changePct"},
    {"key": "5d", "label": "近 5 日", "field": "chg5dPct"},
    {"key": "20d", "label": "近 20 日", "field": "chg20dPct"},
    {"key": "ytd", "label": "今年以来", "field": "chgYtdPct"},
]

BEIJING = _dt.timezone(_dt.timedelta(hours=8))


class SectorHeatmapValidationError(ValueError):
    """板块热力图快照或数据源响应不符合口径。"""


def _iso_now() -> str:
    return (
        _dt.datetime.now(_dt.timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def _parse_date(value: Any) -> str:
    text = str(value).strip()
    if len(text) != 10:
        raise SectorHeatmapValidationError(f"日期必须为 YYYY-MM-DD: {value!r}")
    try:
        parsed = _dt.datetime.strptime(text, "%Y-%m-%d").date()
    except ValueError as exc:
        raise SectorHeatmapValidationError(f"日期必须为 YYYY-MM-DD: {value!r}") from exc
    if parsed.isoformat() != text:
        raise SectorHeatmapValidationError(f"日期必须为 YYYY-MM-DD: {value!r}")
    return text


def _finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return value == value and value not in (float("inf"), float("-inf"))


def _text(value: Any) -> Optional[str]:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip()
    return text or None


def _num(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text or text in {"-", "--", "null", "None"}:
            return None
        try:
            number = float(text)
        except ValueError:
            return None
    elif isinstance(value, (int, float)):
        number = float(value)
    else:
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def _round_or_none(value: Optional[float], digits: int) -> Optional[float]:
    if value is None:
        return None
    return round(value, digits)


def _scaled_or_none(value: Optional[float], multiplier: float) -> Optional[int]:
    if value is None:
        return None
    return int(round(value * multiplier))


def _parse_page(text: str) -> Tuple[int, List[Any]]:
    try:
        payload = json.loads(text)
    except ValueError as exc:
        raise SectorHeatmapValidationError(f"腾讯板块榜返回非 JSON: {exc}") from exc
    if not isinstance(payload, dict) or payload.get("code") != 0:
        raise SectorHeatmapValidationError(f"腾讯板块榜返回错误: {str(payload)[:160]}")
    data = payload.get("data")
    if not isinstance(data, dict):
        raise SectorHeatmapValidationError("腾讯板块榜缺少 data")
    total = data.get("total")
    if isinstance(total, bool) or not isinstance(total, int) or total <= 0:
        raise SectorHeatmapValidationError(f"腾讯板块榜 total 非法: {total!r}")
    rows = data.get("rank_list")
    if not isinstance(rows, list):
        raise SectorHeatmapValidationError("腾讯板块榜缺少 rank_list")
    return total, rows


def parse_board_row(rec: Any) -> Dict[str, Any]:
    """把腾讯板块榜的一行转换为快照条目；缺值保留 null。"""
    if not isinstance(rec, dict):
        raise SectorHeatmapValidationError("腾讯板块榜行不是对象")
    code = _text(rec.get("code"))
    name = _text(rec.get("name"))
    if not code or not name:
        raise SectorHeatmapValidationError(f"腾讯板块榜行缺少 code / name: {rec!r}")

    up_count: Optional[int] = None
    total_count: Optional[int] = None
    breadth = re.fullmatch(r"\s*(\d+)\s*/\s*(\d+)\s*", str(rec.get("zgb") or ""))
    if breadth:
        up_count = int(breadth.group(1))
        total_count = int(breadth.group(2))

    leader: Optional[Dict[str, Any]] = None
    leader_raw = rec.get("lzg")
    if isinstance(leader_raw, dict):
        leader_code = _text(leader_raw.get("code"))
        leader_name = _text(leader_raw.get("name"))
        if leader_code and leader_name:
            leader = {
                "code": leader_code,
                "name": leader_name,
                "changePct": _round_or_none(_num(leader_raw.get("zdf")), 2),
            }

    # 腾讯单位：turnover 万元，ltsz / zsz 亿元；快照统一折算成元。
    return {
        "code": code,
        "name": name,
        "changePct": _round_or_none(_num(rec.get("zdf")), 2),
        "chg5dPct": _round_or_none(_num(rec.get("zdf_d5")), 2),
        "chg20dPct": _round_or_none(_num(rec.get("zdf_d20")), 2),
        "chgYtdPct": _round_or_none(_num(rec.get("zdf_y")), 2),
        "amount": _scaled_or_none(_num(rec.get("turnover")), 10_000.0),
        "marketCap": _scaled_or_none(_num(rec.get("zsz")), 100_000_000.0),
        "floatMarketCap": _scaled_or_none(_num(rec.get("ltsz")), 100_000_000.0),
        "turnoverRate": _round_or_none(_num(rec.get("hsl")), 2),
        "upCount": up_count,
        "totalCount": total_count,
        "leader": leader,
    }


def _board_sort_key(item: Dict[str, Any]) -> Tuple[int, float, str]:
    amount = item.get("amount")
    if isinstance(amount, (int, float)) and not isinstance(amount, bool):
        return (0, -float(amount), str(item.get("code")))
    return (1, 0.0, str(item.get("code")))


def _fetch_group(client: Any, board_type: str, label: str) -> List[Dict[str, Any]]:
    """按腾讯榜单翻页取全量；相邻页重叠 20%，按 code 去重并校验条数 = total。"""
    last_error = ""
    for _ in range(MAX_PASSES):
        found: Dict[str, Dict[str, Any]] = {}
        total: Optional[int] = None
        offset = 0
        complete = False
        while total is None or offset < total:
            params = {
                "board_type": board_type,
                "sort_type": "priceRatio",
                "direct": "down",
                "offset": offset,
                "count": PAGE_SIZE,
            }
            url = f"{TENCENT_BOARD_RANK_URL}?{urlencode(params)}"
            try:
                text = client.get(url, headers=TENCENT_BOARD_HEADERS)
            except Exception as exc:
                raise SectorHeatmapValidationError(
                    f"腾讯{label}板块榜请求失败: {exc}"
                ) from exc
            page_total, batch = _parse_page(text)
            if total is None:
                total = page_total
            elif page_total != total:
                last_error = f"{label} 翻页期间 total 变化：{total} -> {page_total}"
                break
            if not batch:
                last_error = f"{label} 在 offset={offset} 返回空列表（total={total}）"
                break
            for rec in batch:
                item = parse_board_row(rec)
                found[item["code"]] = item
            if offset + len(batch) >= total:
                complete = True
                break
            offset += max(1, len(batch) * OVERLAP_NUM // OVERLAP_DEN)
        if complete and total is not None and len(found) == total:
            return sorted(found.values(), key=_board_sort_key)
        if not last_error:
            last_error = f"{label} 实收 {len(found)} 条，来源总数 {total}"
    raise SectorHeatmapValidationError(
        f"腾讯{label}板块榜单扫了 {MAX_PASSES} 遍仍不完整（{last_error}）"
    )


def _validate_board(item: Any, group_key: str) -> None:
    if not isinstance(item, dict):
        raise SectorHeatmapValidationError(f"板块热力图 {group_key} 条目不是对象")
    code = item.get("code")
    name = item.get("name")
    if not isinstance(code, str) or not code.strip():
        raise SectorHeatmapValidationError(f"板块热力图 {group_key} 缺少 code")
    if not isinstance(name, str) or not name.strip():
        raise SectorHeatmapValidationError(f"板块热力图 {group_key} {code} 缺少 name")
    for field in ("changePct", "chg5dPct", "chg20dPct", "chgYtdPct"):
        value = item.get(field)
        if value is not None and not _finite_number(value):
            raise SectorHeatmapValidationError(
                f"板块热力图 {group_key} {code} {field} 非法: {value!r}"
            )
    for field in ("amount", "marketCap", "floatMarketCap", "turnoverRate"):
        value = item.get(field)
        if value is not None and (not _finite_number(value) or float(value) < 0):
            raise SectorHeatmapValidationError(
                f"板块热力图 {group_key} {code} {field} 非法: {value!r}"
            )
    up_count = item.get("upCount")
    total_count = item.get("totalCount")
    for field, value in (("upCount", up_count), ("totalCount", total_count)):
        if value is not None and (
            isinstance(value, bool) or not isinstance(value, int) or value < 0
        ):
            raise SectorHeatmapValidationError(
                f"板块热力图 {group_key} {code} {field} 非法: {value!r}"
            )
    if up_count is not None and total_count is not None and up_count > total_count:
        raise SectorHeatmapValidationError(
            f"板块热力图 {group_key} {code} upCount 不能大于 totalCount"
        )
    leader = item.get("leader")
    if leader is not None:
        if not isinstance(leader, dict):
            raise SectorHeatmapValidationError(f"板块热力图 {group_key} {code} leader 非法")
        if not isinstance(leader.get("code"), str) or not leader["code"].strip():
            raise SectorHeatmapValidationError(f"板块热力图 {group_key} {code} leader.code 非法")
        if not isinstance(leader.get("name"), str) or not leader["name"].strip():
            raise SectorHeatmapValidationError(f"板块热力图 {group_key} {code} leader.name 非法")
        leader_change = leader.get("changePct")
        if leader_change is not None and not _finite_number(leader_change):
            raise SectorHeatmapValidationError(
                f"板块热力图 {group_key} {code} leader.changePct 非法"
            )


def validate_sector_heatmap_snapshot(
    payload: Any, *, max_date: Optional[str] = None
) -> None:
    if not isinstance(payload, dict):
        raise SectorHeatmapValidationError("板块热力图快照不是 JSON 对象")
    if payload.get("schemaVersion") != SCHEMA_VERSION:
        raise SectorHeatmapValidationError("板块热力图快照 schemaVersion 必须为 1")
    if payload.get("kind") != KIND:
        raise SectorHeatmapValidationError(f"板块热力图快照 kind 必须为 {KIND}")
    date = _parse_date(payload.get("date"))
    if _parse_date(payload.get("asOf")) != date:
        raise SectorHeatmapValidationError("板块热力图快照 asOf 必须与 date 一致")
    if max_date and date > str(max_date):
        raise SectorHeatmapValidationError(
            f"板块热力图快照日期 {date} 晚于允许日期 {max_date}"
        )
    for field in ("fetchedAt", "source", "scope"):
        value = payload.get(field)
        if not isinstance(value, str) or not value.strip():
            raise SectorHeatmapValidationError(f"板块热力图快照缺少 {field}")
    method = payload.get("method")
    if not isinstance(method, dict) or method.get("version") != METHOD_VERSION:
        raise SectorHeatmapValidationError("板块热力图快照 method.version 不支持")
    if method.get("area") != "amount":
        raise SectorHeatmapValidationError("板块热力图快照面积口径必须为 amount")

    counts = payload.get("counts")
    if not isinstance(counts, dict):
        raise SectorHeatmapValidationError("板块热力图快照缺少 counts")
    for group_key in GROUP_KEYS:
        boards = payload.get(group_key)
        if not isinstance(boards, list) or not boards:
            raise SectorHeatmapValidationError(f"板块热力图快照 {group_key} 为空")
        count = counts.get(group_key)
        if isinstance(count, bool) or not isinstance(count, int) or count != len(boards):
            raise SectorHeatmapValidationError(
                f"板块热力图快照 counts.{group_key} 与条数不一致"
            )
        seen_codes: set[str] = set()
        for item in boards:
            _validate_board(item, group_key)
            code = item["code"]
            if code in seen_codes:
                raise SectorHeatmapValidationError(
                    f"板块热力图快照 {group_key} 板块代码重复: {code}"
                )
            seen_codes.add(code)


def build_sector_heatmap_snapshot(
    client: Any,
    *,
    date: str,
    fetched_at: Optional[str] = None,
) -> Dict[str, Any]:
    date = _parse_date(date)
    groups: Dict[str, List[Dict[str, Any]]] = {}
    for group_key, board_type, _level, label in BOARD_GROUPS:
        groups[group_key] = _fetch_group(client, board_type, label)
    snapshot: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": KIND,
        "date": date,
        "asOf": date,
        "fetchedAt": fetched_at or _iso_now(),
        "source": SECTOR_HEATMAP_SOURCE,
        "scope": SECTOR_HEATMAP_SCOPE,
        "method": {
            "version": METHOD_VERSION,
            "area": "amount",
            "areaLabel": "当日成交额",
            "areaUnit": "yuan",
            "periods": PERIODS,
            "industryTaxonomy": "申万一级 / 申万二级（腾讯板块榜）",
            "note": (
                "板块涨跌幅与成交额来自腾讯板块榜；概念板块成员重叠，"
                "成交额直接相加会大于全市场成交额，不与市场总额对账。"
            ),
        },
        "counts": {key: len(groups[key]) for key in GROUP_KEYS},
    }
    for key in GROUP_KEYS:
        snapshot[key] = groups[key]
    validate_sector_heatmap_snapshot(snapshot, max_date=date)
    return snapshot


def current_sector_heatmap(
    path: Path, cutoff: str
) -> Optional[Dict[str, Any]]:
    """读取已有快照：已是截止日且校验通过返回快照；旧日 / 损坏返回 None；晚于截止日抛错。"""
    path = Path(path)
    if not path.exists():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    try:
        validate_sector_heatmap_snapshot(payload)
    except SectorHeatmapValidationError:
        return None
    date = str(payload["date"])
    if date > str(cutoff):
        raise SectorHeatmapValidationError(
            f"现有板块热力图快照截止日 {date} 晚于 {cutoff}"
        )
    return payload if date == str(cutoff) else None


def _update_manifest(snapshot: Dict[str, Any], manifest_path: Path) -> None:
    manifest: Dict[str, Any] = {}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    files = manifest.get("files")
    if not isinstance(files, list):
        files = []
    counts = snapshot["counts"]
    entry = {
        "path": SECTOR_HEATMAP_PATH,
        "kind": KIND,
        "name": "板块热力图（申万一级 / 二级 / 概念）",
        "date": snapshot["date"],
        "start": snapshot["date"],
        "end": snapshot["date"],
        "rowCount": sum(int(counts[key]) for key in GROUP_KEYS),
        "source": snapshot["source"],
        "asOf": snapshot["asOf"],
        "fetchedAt": snapshot["fetchedAt"],
    }
    replaced = False
    for index, existing in enumerate(files):
        if isinstance(existing, dict) and existing.get("path") == SECTOR_HEATMAP_PATH:
            files[index] = entry
            replaced = True
            break
    if not replaced:
        files.append(entry)
    manifest["files"] = files
    previous_cutoff = str(manifest.get("dataCutoff") or "")
    manifest["dataCutoff"] = (
        max(previous_cutoff, str(snapshot["date"]))
        if previous_cutoff
        else str(snapshot["date"])
    )
    today = _dt.datetime.now(BEIJING).date().isoformat()
    manifest["generatedAt"] = max(str(manifest.get("generatedAt") or ""), today)
    write_json(manifest_path, manifest)


def write_sector_heatmap_snapshot(
    snapshot: Dict[str, Any],
    *,
    output_path: Path = DEFAULT_DATA_DIR / SECTOR_HEATMAP_PATH,
    manifest_path: Optional[Path] = None,
    update_manifest: bool = True,
) -> None:
    validate_sector_heatmap_snapshot(snapshot)
    output_path = Path(output_path)
    existing = current_sector_heatmap(output_path, str(snapshot["date"]))
    if existing is None and output_path.exists():
        # 若已有合法快照晚于待写日期，current_sector_heatmap 已抛错；其余（旧日 / 损坏）允许覆盖。
        try:
            old = json.loads(output_path.read_text(encoding="utf-8"))
            validate_sector_heatmap_snapshot(old)
        except (OSError, ValueError):
            old = None
        if isinstance(old, dict) and str(old.get("date")) > str(snapshot["date"]):
            raise SectorHeatmapValidationError(
                f"现有板块热力图快照截止日 {old.get('date')} 晚于待写日期 {snapshot['date']}"
            )
    write_json(output_path, snapshot)
    if update_manifest:
        _update_manifest(snapshot, manifest_path or DEFAULT_DATA_DIR / "manifest.json")


def _cutoff_from_index(index_path: Path) -> str:
    if not index_path.exists():
        raise SectorHeatmapValidationError(f"缺少上证日线快照: {index_path}")
    payload = json.loads(index_path.read_text(encoding="utf-8"))
    rows = payload.get("rows")
    if not isinstance(rows, list) or not rows:
        raise SectorHeatmapValidationError("上证日线快照为空，无法确定板块热力图截止日")
    return _parse_date(rows[-1][0])


def main(argv: Optional[Sequence[str]] = None) -> int:
    from scripts.data.http import HttpClient

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--cutoff", default=None)
    parser.add_argument("--force", action="store_true", help="已有当日快照也重新抓取")
    args = parser.parse_args(argv)

    data_dir = args.data_dir.expanduser().resolve()
    output_path = data_dir / SECTOR_HEATMAP_PATH
    manifest_path = data_dir / "manifest.json"
    try:
        cutoff = args.cutoff or _cutoff_from_index(data_dir / "screener" / "sh000001.json")
        cutoff = _parse_date(cutoff)
        if not args.force:
            existing = current_sector_heatmap(output_path, cutoff)
            if existing is not None:
                print(
                    f"[unchanged] sector-heatmap: 已有 {cutoff} 数据"
                    f"（申万一级 {existing['counts']['industries']} / "
                    f"申万二级 {existing['counts']['industries2']} / "
                    f"概念 {existing['counts']['concepts']}）"
                )
                return 0
        snapshot = build_sector_heatmap_snapshot(
            HttpClient(), date=cutoff, fetched_at=_iso_now()
        )
        write_sector_heatmap_snapshot(
            snapshot, output_path=output_path, manifest_path=manifest_path
        )
        print(
            f"[updated] sector-heatmap: {snapshot['date']} · "
            f"申万一级 {snapshot['counts']['industries']} / "
            f"申万二级 {snapshot['counts']['industries2']} / "
            f"概念 {snapshot['counts']['concepts']}"
        )
        return 0
    except (SectorHeatmapValidationError, ValueError, RuntimeError, OSError) as exc:
        print(f"[failed] sector-heatmap: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
