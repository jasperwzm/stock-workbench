"""RPS 计算与快照结构（纯函数，离线可测）。

口径（rps-v1）：
- 窗口 N ∈ {5, 20, 50, 120, 250} 个交易日；
- 区间收益 = 截止日收盘 / N 个市场交易日前收盘 − 1，使用前复权收盘价；
- 横截面百分位 RPS = 排名 / (有效样本数 − 1) × 100，保留 1 位小数，
  并列取平均名次；RPS = 90 表示涨幅高于全市场约 90% 的有效样本；
- 每个窗口只把当日有收盘价、且至少能取到 N 个交易日前收盘的股票计入；
  不足窗口历史或当日停牌 / 无收盘的股票该窗口为 null。
"""
from __future__ import annotations

import bisect
import datetime as _dt
import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

RPS_WINDOWS: Tuple[int, ...] = (5, 20, 50, 120, 250)
DESC_WINDOWS: Tuple[int, ...] = (250, 120, 50, 20, 5)
RPS_COLUMNS: List[str] = (
    ["code", "name"]
    + [f"rps{window}" for window in DESC_WINDOWS]
    + [f"ret{window}" for window in DESC_WINDOWS]
)
STRONG_THRESHOLD = 90.0


class RpsValidationError(ValueError):
    """RPS 快照或输入数据未通过校验。"""


def parse_date(value: Any) -> str:
    text = str(value).strip()
    if len(text) != 10:
        raise RpsValidationError(f"日期必须为 YYYY-MM-DD: {value!r}")
    try:
        parsed = _dt.datetime.strptime(text, "%Y-%m-%d").date()
    except ValueError as exc:
        raise RpsValidationError(f"日期必须为 YYYY-MM-DD: {value!r}") from exc
    if parsed.isoformat() != text:
        raise RpsValidationError(f"日期必须为 YYYY-MM-DD: {value!r}")
    return text


def _finite_number(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def calendar_from_bars(payload: Any) -> List[str]:
    """从站内指数快照（columns 含 date）提取交易日历。"""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("rows")
    if not isinstance(rows, list):
        return []
    dates: List[str] = []
    for row in rows:
        if isinstance(row, (list, tuple)) and row:
            date = str(row[0])
            if dates and date <= dates[-1]:
                continue
            dates.append(date)
    return dates


def compute_returns(
    bars: Sequence[Sequence[Any]],
    *,
    cutoff: str,
    calendar: Sequence[str],
    windows: Sequence[int] = RPS_WINDOWS,
) -> Tuple[bool, Dict[int, Optional[float]]]:
    """返回 (该股截止日是否有收盘, {window: 区间收益率或 None})。

    bars 为前复权收盘价序列 [[date, close], ...]（升序）。
    - 截止日没有收盘（停牌 / 退市 / 数据未更新）→ has_cutoff=False；
    - 有交易日历时按市场交易日回溯 N 天，目标日没有收盘则取目标日前最近收盘；
    - 没有交易日历时退化为按该股自己的第 N 根 K 线回溯。
    """
    if not bars:
        return False, {window: None for window in windows}
    dates = [str(row[0]) for row in bars]
    closes = [_finite_number(row[1]) for row in bars]
    if dates[-1] != cutoff:
        return False, {window: None for window in windows}
    latest_close = closes[-1]
    if latest_close is None or latest_close <= 0:
        return False, {window: None for window in windows}

    calendar_index = None
    if calendar:
        calendar_index = bisect.bisect_left(list(calendar), cutoff)
        if calendar_index >= len(calendar) or calendar[calendar_index] != cutoff:
            calendar_index = None

    result: Dict[int, Optional[float]] = {}
    for window in windows:
        base_close: Optional[float] = None
        if calendar_index is not None:
            target_index = calendar_index - window
            if target_index >= 0:
                target_date = calendar[target_index]
                base_pos = bisect.bisect_right(dates, target_date) - 1
                if base_pos >= 0:
                    base_close = closes[base_pos]
            elif len(bars) >= window + 1:
                base_close = closes[-1 - window]
        else:
            if len(bars) >= window + 1:
                base_close = closes[-1 - window]
        if base_close is None or base_close <= 0:
            result[window] = None
        else:
            result[window] = latest_close / base_close - 1.0
    return True, result


def compute_percentile_ranks(values: Dict[int, float]) -> Dict[int, float]:
    """横截面百分位排名（0–100，保留 1 位小数）；并列取平均名次。"""
    if not values:
        return {}
    ordered = sorted(values.items(), key=lambda item: (item[1], item[0]))
    count = len(ordered)
    ranks: Dict[int, float] = {}
    if count == 1:
        only_key = ordered[0][0]
        ranks[only_key] = 50.0
        return ranks
    start = 0
    while start < count:
        end = start + 1
        while end < count and ordered[end][1] == ordered[start][1]:
            end += 1
        # 该组占据 [start, end) 名次（0 起），取平均名次。
        average_rank = (start + end - 1) / 2.0
        score = round(average_rank / (count - 1) * 100.0, 1)
        for pos in range(start, end):
            ranks[ordered[pos][0]] = max(0.0, min(100.0, score))
        start = end
    return ranks


def assemble_rps_snapshot(
    entries: Sequence[Dict[str, Any]],
    *,
    cutoff: str,
    source: str,
    fetched_at: str,
    universe_count: Optional[int] = None,
    scope: str = "沪深北 A 股（含 ST）；剔除当日无收盘 / 停牌个股",
    method: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """把各股票的区间收益组装为 rps.json 快照。

    entries 行格式：{code, name, has_cutoff, returns: {5: float|None, ...}}。
    """
    cutoff = parse_date(cutoff)
    active = [entry for entry in entries if entry.get("has_cutoff")]
    active.sort(key=lambda item: str(item["code"]))
    valid_counts: Dict[str, int] = {}
    strong_counts: Dict[str, int] = {}
    rps_by_stock: List[Dict[int, Optional[float]]] = [dict() for _ in active]

    for window in RPS_WINDOWS:
        values: Dict[int, float] = {}
        for index, entry in enumerate(active):
            returns = entry.get("returns") or {}
            value = _finite_number(returns.get(window, returns.get(str(window))))
            if value is not None:
                values[index] = value
        ranks = compute_percentile_ranks(values)
        valid_counts[str(window)] = len(values)
        strong_counts[str(window)] = sum(1 for score in ranks.values() if score >= STRONG_THRESHOLD)
        for index in range(len(active)):
            rps_by_stock[index][window] = ranks.get(index)

    rows: List[List[Any]] = []
    for index, entry in enumerate(active):
        returns = entry.get("returns") or {}
        row: List[Any] = [str(entry["code"]), str(entry["name"])]
        for window in DESC_WINDOWS:
            row.append(rps_by_stock[index].get(window))
        for window in DESC_WINDOWS:
            value = _finite_number(returns.get(window, returns.get(str(window))))
            row.append(None if value is None else round(value * 100.0, 2))
        rows.append(row)

    payload: Dict[str, Any] = {
        "schemaVersion": 1,
        "kind": "rps-daily",
        "date": cutoff,
        "asOf": cutoff,
        "fetchedAt": fetched_at,
        "source": source,
        "scope": scope,
        "windows": list(DESC_WINDOWS),
        "columns": list(RPS_COLUMNS),
        "rowCount": len(rows),
        "universeCount": int(universe_count if universe_count is not None else len(entries)),
        "rankedCount": len(active),
        "validCounts": valid_counts,
        "strongCounts": strong_counts,
        "method": method
        or {
            "version": "rps-v1",
            "returns": "N 日涨幅 = 截止日前复权收盘 / N 个市场交易日前收盘 − 1",
            "rps": "横截面百分位（0–100，保留 1 位小数），RPS=90 表示涨幅高于全市场约 90% 的有效样本",
            "windows": list(DESC_WINDOWS),
            "minWindow": min(RPS_WINDOWS),
            "strongThreshold": STRONG_THRESHOLD,
        },
        "rows": rows,
    }
    validate_rps_snapshot(payload)
    return payload


def validate_rps_snapshot(payload: Any) -> None:
    if not isinstance(payload, dict):
        raise RpsValidationError("RPS 快照不是对象")
    if payload.get("schemaVersion") != 1:
        raise RpsValidationError("RPS 快照 schemaVersion 必须为 1")
    date = parse_date(payload.get("date"))
    if payload.get("asOf") != date:
        raise RpsValidationError("RPS 快照 asOf 必须等于 date")
    if payload.get("columns") != RPS_COLUMNS:
        raise RpsValidationError("RPS 快照 columns 不符合约定")
    rows = payload.get("rows")
    if not isinstance(rows, list) or not rows:
        raise RpsValidationError("RPS 快照 rows 为空")
    if payload.get("rowCount") != len(rows):
        raise RpsValidationError("RPS 快照 rowCount 与 rows 长度不一致")
    if payload.get("columns") and len(rows[0]) != len(RPS_COLUMNS):
        raise RpsValidationError("RPS 快照行列数不一致")

    seen = set()
    previous_code = ""
    rps_positions = {window: 2 + index for index, window in enumerate(DESC_WINDOWS)}
    ret_positions = {
        window: 2 + len(DESC_WINDOWS) + index for index, window in enumerate(DESC_WINDOWS)
    }
    valid_counts = {str(window): 0 for window in DESC_WINDOWS}
    strong_counts = {str(window): 0 for window in DESC_WINDOWS}

    for row in rows:
        if not isinstance(row, list) or len(row) != len(RPS_COLUMNS):
            raise RpsValidationError("RPS 快照行格式不对")
        code = str(row[0])
        name = str(row[1]).strip()
        if not code or not name:
            raise RpsValidationError("RPS 快照缺少代码或名称")
        if code in seen:
            raise RpsValidationError(f"RPS 快照代码重复: {code}")
        if previous_code and code < previous_code:
            raise RpsValidationError("RPS 快照 rows 需按代码升序")
        seen.add(code)
        previous_code = code
        for window in DESC_WINDOWS:
            rps = row[rps_positions[window]]
            if rps is not None:
                value = _finite_number(rps)
                if value is None or value < 0 or value > 100:
                    raise RpsValidationError(f"{code} rps{window} 超出 0–100: {rps!r}")
                valid_counts[str(window)] += 1
                if value >= STRONG_THRESHOLD:
                    strong_counts[str(window)] += 1
            ret = row[ret_positions[window]]
            if ret is not None and _finite_number(ret) is None:
                raise RpsValidationError(f"{code} ret{window} 不是数值: {ret!r}")

    if payload.get("validCounts") != valid_counts:
        raise RpsValidationError("RPS 快照 validCounts 与 rows 不一致")
    if payload.get("strongCounts") != strong_counts:
        raise RpsValidationError("RPS 快照 strongCounts 与 rows 不一致")
    if payload.get("rankedCount") != len(rows):
        raise RpsValidationError("RPS 快照 rankedCount 与 rows 不一致")
    if not isinstance(payload.get("source"), str) or not payload["source"].strip():
        raise RpsValidationError("RPS 快照缺少 source")
    if not isinstance(payload.get("fetchedAt"), str) or not payload["fetchedAt"].strip():
        raise RpsValidationError("RPS 快照缺少 fetchedAt")
    if not isinstance(payload.get("scope"), str) or not payload["scope"].strip():
        raise RpsValidationError("RPS 快照缺少 scope")
