"""快照候选合并与校验。

原则：
- 现有快照是历史基线，只允许在末尾追加，不删除、不重写已有行；
- 所有校验失败抛 ValidationError，上层必须保留旧文件不落盘；
- 同一天重复跑返回 unchanged，不产生重复行。
"""
from __future__ import annotations

import copy
import datetime as _dt
import math
from typing import Any, Dict, List, Optional, Sequence, Tuple


class ValidationError(ValueError):
    """候选数据未通过校验。"""


INDEX_COLUMNS = ["date", "close"]
BREADTH_COLUMNS = [
    "date",
    "trading_count",
    "up_count",
    "flat_count",
    "down_count",
    "limit_up_count",
    "limit_down_count",
]


def parse_date(value: Any) -> str:
    text = str(value).strip()
    if len(text) != 10:
        raise ValueError(f"date must be YYYY-MM-DD: {value!r}")
    try:
        parsed = _dt.datetime.strptime(text, "%Y-%m-%d").date()
    except ValueError as exc:
        raise ValueError(f"date must be YYYY-MM-DD: {value!r}") from exc
    if parsed.isoformat() != text:
        raise ValueError(f"date must be YYYY-MM-DD: {value!r}")
    return text


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_not_future(date: str, max_date: Optional[str], label: str) -> None:
    if max_date and date > max_date:
        raise ValidationError(f"{label}: 日期 {date} 晚于今天 {max_date}")


# ---------------------------------------------------------------------------
# 指数日线
# ---------------------------------------------------------------------------


def validate_index_snapshot(payload: Any, expected_code: Optional[str] = None) -> None:
    if not isinstance(payload, dict):
        raise ValidationError("指数快照不是对象")
    if payload.get("schemaVersion") != 1:
        raise ValidationError("指数快照 schemaVersion 必须为 1")
    if expected_code and payload.get("code") != expected_code:
        raise ValidationError(f"指数代码不匹配: expected {expected_code} got {payload.get('code')!r}")
    if payload.get("columns") != INDEX_COLUMNS:
        raise ValidationError("指数快照 columns 必须为 date / close")
    rows = payload.get("rows")
    if not isinstance(rows, list) or not rows:
        raise ValidationError("指数快照 rows 为空")
    if payload.get("rowCount") != len(rows):
        raise ValidationError("指数快照 rowCount 与 rows 长度不一致")
    previous = ""
    for row in rows:
        if not isinstance(row, list) or len(row) != 2:
            raise ValidationError("指数快照行必须为 [date, close]")
        try:
            date = parse_date(row[0])
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        close = row[1]
        if not _is_number(close) or float(close) <= 0:
            raise ValidationError(f"指数快照 {date} close 非法: {close!r}")
        if date <= previous:
            raise ValidationError(f"指数快照日期非严格递增: {previous} -> {date}")
        previous = date
    if payload.get("start") != rows[0][0] or payload.get("end") != rows[-1][0]:
        raise ValidationError("指数快照 start / end 与 rows 首尾不一致")


def merge_index(
    existing: Dict[str, Any],
    fetched_rows: Sequence[Tuple[str, float]],
    *,
    code: str,
    fetched_at: str,
    max_date: Optional[str],
    source_name: str,
    source_url: Optional[str] = None,
) -> Tuple[Dict[str, Any], bool]:
    validate_index_snapshot(existing, code)
    if not fetched_rows:
        raise ValidationError(f"{code}: 抓取结果为空")

    existing_rows: List[List[Any]] = existing["rows"]
    by_date = {row[0]: float(row[1]) for row in existing_rows}
    existing_end = existing["end"]
    existing_start = existing["start"]

    new_rows: List[List[Any]] = []
    previous_date: Optional[str] = None
    previous_close: Optional[float] = None
    for raw_date, raw_close in fetched_rows:
        try:
            date = parse_date(raw_date)
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        if not _is_number(raw_close) or float(raw_close) <= 0:
            raise ValidationError(f"{code}: {date} 收盘价非法: {raw_close!r}")
        close = float(raw_close)
        if previous_date is not None and date <= previous_date:
            raise ValidationError(f"{code}: 抓取日期非严格递增: {previous_date} -> {date}")
        if previous_close is not None and abs(close / previous_close - 1) > 0.25:
            raise ValidationError(f"{code}: {date} 抓取单日涨跌幅超出 ±25%")
        previous_date = date
        previous_close = close

        if date <= existing_end:
            if date < existing_start:
                continue
            if date in by_date:
                if abs(by_date[date] - close) > 0.05:
                    raise ValidationError(
                        f"{code}: 重叠日期 {date} 收盘价与现有快照不一致（{by_date[date]} vs {close}）"
                    )
            elif date < existing_end:
                raise ValidationError(f"{code}: 抓取结果缺少现有区间内日期 {date}")
            else:
                # 等于现有截止日：只要求数值接近，不重写已有行。
                if abs(by_date[date] - close) > 0.05:
                    raise ValidationError(
                        f"{code}: 现有截止日 {date} 收盘价与上游不一致（{by_date[date]} vs {close}）"
                    )
            continue

        _check_not_future(date, max_date, f"{code}")
        if not (10 <= close <= 100_000):
            raise ValidationError(f"{code}: {date} 收盘价超出合理范围: {close}")
        new_rows.append([date, close])

    if not new_rows:
        return existing, False

    # 追加首行时相对现有末尾的跳变也纳入 ±25% 检查。
    last_existing_close = float(existing_rows[-1][1])
    first_new_close = float(new_rows[0][1])
    if abs(first_new_close / last_existing_close - 1) > 0.25:
        raise ValidationError(f"{code}: 新增首日 {new_rows[0][0]} 相对前收盘涨跌超出 ±25%")

    merged = copy.deepcopy(existing)
    merged["rows"] = [list(row) for row in existing_rows] + new_rows
    merged["rowCount"] = len(merged["rows"])
    merged["end"] = merged["rows"][-1][0]
    merged["asOf"] = merged["end"]
    merged["fetchedAt"] = fetched_at
    merged["source"] = source_name
    if source_url:
        merged["sourceUrl"] = source_url
    validate_index_snapshot(merged, code)
    return merged, True


# ---------------------------------------------------------------------------
# 市场广度
# ---------------------------------------------------------------------------


def validate_breadth_snapshot(payload: Any) -> None:
    if not isinstance(payload, dict):
        raise ValidationError("广度快照不是对象")
    if payload.get("schemaVersion") != 1:
        raise ValidationError("广度快照 schemaVersion 必须为 1")
    if payload.get("columns") != BREADTH_COLUMNS:
        raise ValidationError("广度快照 columns 与约定不一致")
    rows = payload.get("rows")
    if not isinstance(rows, list) or not rows:
        raise ValidationError("广度快照 rows 为空")
    if payload.get("rowCount") != len(rows):
        raise ValidationError("广度快照 rowCount 与 rows 长度不一致")
    previous = ""
    for row in rows:
        if not isinstance(row, list) or len(row) != 7:
            raise ValidationError("广度快照行必须有 7 列")
        try:
            date = parse_date(row[0])
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        if date <= previous:
            raise ValidationError(f"广度快照日期非严格递增: {previous} -> {date}")
        numbers = row[1:]
        if not all(_is_int(value) and value >= 0 for value in numbers):
            raise ValidationError(f"广度快照 {date} 家数必须为非负整数")
        trading, up, flat, down, limit_up, limit_down = numbers
        if trading != up + flat + down:
            raise ValidationError(f"广度快照 {date} trading_count != up+flat+down")
        if limit_up > up or limit_down > down:
            raise ValidationError(f"广度快照 {date} 涨跌停家数超过涨跌家数")
        if trading <= 0 or trading > 10_000:
            raise ValidationError(f"广度快照 {date} 交易家数超出合理范围: {trading}")
        previous = date
    if payload.get("start") != rows[0][0] or payload.get("end") != rows[-1][0]:
        raise ValidationError("广度快照 start / end 与 rows 首尾不一致")


def merge_breadth(
    existing: Dict[str, Any],
    counts: Any,
    *,
    date: str,
    source_key: str,
    source_name: str,
    fetched_at: str,
    max_date: Optional[str],
) -> Tuple[Dict[str, Any], bool]:
    """counts 至少包含 row(date) -> 7 列数组。"""
    validate_breadth_snapshot(existing)
    try:
        date = parse_date(date)
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc
    _check_not_future(date, max_date, "breadth")
    new_row = list(counts.row(date))
    if len(new_row) != 7:
        raise ValidationError("广度候选行列数不对")

    existing_rows: List[List[Any]] = existing["rows"]
    existing_end = existing["end"]
    if date < existing_end:
        raise ValidationError(f"广度上游日期 {date} 早于现有快照截止日 {existing_end}")
    if date == existing_end:
        if new_row == existing_rows[-1]:
            return existing, False
        raise ValidationError(f"广度同日 {date} 数值与现有快照不一致，拒绝覆盖历史行")

    trading, up, flat, down, limit_up, limit_down = new_row[1:]
    if not (1000 <= trading <= 8000):
        raise ValidationError(f"广度 {date} 交易家数超出合理范围: {trading}")
    if limit_up > up or limit_down > down:
        raise ValidationError(f"广度 {date} 涨跌停家数超过涨跌家数")
    prev_trading = existing_rows[-1][1]
    if abs(trading - prev_trading) > max(600, int(prev_trading * 0.2)):
        raise ValidationError(f"广度 {date} 交易家数较前一日跳变过大: {prev_trading} -> {trading}")

    merged = copy.deepcopy(existing)
    merged["rows"] = [list(row) for row in existing_rows] + [new_row]
    merged["rowCount"] = len(merged["rows"])
    merged["end"] = date
    merged["asOf"] = date
    merged["fetchedAt"] = fetched_at
    merged["source"] = source_name
    merged.setdefault("latestSourceKey", source_key)
    merged["latestSourceKey"] = source_key

    sources = merged.get("sources")
    if not isinstance(sources, list):
        sources = []
    previous_row_date = str(existing_rows[-1][0])
    last_segment = sources[-1] if sources and isinstance(sources[-1], dict) else None
    if last_segment and last_segment.get("raw") == source_key and last_segment.get("to") == previous_row_date:
        last_segment["to"] = date
    else:
        sources.append(
            {
                "from": date,
                "to": date,
                "name": source_name,
                "raw": source_key,
            }
        )
    merged["sources"] = sources
    validate_breadth_snapshot(merged)
    return merged, True


# ---------------------------------------------------------------------------
# 恐贪最新值
# ---------------------------------------------------------------------------


def _validate_components(components: Any) -> None:
    if not isinstance(components, list) or not components:
        raise ValidationError("恐贪快照 components 必须是非空数组")
    weight_sum = 0.0
    for item in components:
        if not isinstance(item, dict):
            raise ValidationError("恐贪快照 component 不是对象")
        for key in ("key", "name"):
            if not isinstance(item.get(key), str) or not item[key].strip():
                raise ValidationError(f"恐贪快照 component 缺 {key}")
        weight = item.get("weight")
        if not _is_number(weight) or not 0 < float(weight) <= 1:
            raise ValidationError(f"恐贪快照 component 权重非法: {weight!r}")
        weight_sum += float(weight)
        if not _is_number(item.get("raw")):
            raise ValidationError("恐贪快照 component raw 非法")
        score = item.get("score")
        if not _is_number(score) or not 0 <= float(score) <= 100:
            raise ValidationError(f"恐贪快照 component score 超出 0–100: {score!r}")
    if abs(weight_sum - 1.0) > 1e-6:
        raise ValidationError(f"恐贪快照 component 权重合计必须为 1，实际 {weight_sum}")


def _validate_method(method: Any) -> None:
    if not isinstance(method, dict):
        raise ValidationError("恐贪快照 method 不是对象")
    version = method.get("version")
    if not isinstance(version, str) or not version.strip():
        raise ValidationError("恐贪快照 method 缺 version")
    formula = method.get("formula")
    if not isinstance(formula, str) or not formula.strip():
        raise ValidationError("恐贪快照 method 缺 formula")
    weights = method.get("weights")
    if not isinstance(weights, dict) or not weights:
        raise ValidationError("恐贪快照 method 缺 weights")
    for key, weight in weights.items():
        if not isinstance(key, str) or not _is_number(weight) or not 0 < float(weight) <= 1:
            raise ValidationError(f"恐贪快照 method 权重非法: {key!r}={weight!r}")
    if abs(sum(float(value) for value in weights.values()) - 1.0) > 1e-6:
        raise ValidationError("恐贪快照 method 权重合计必须为 1")


def _validate_history_rows(history: Any) -> List[List[Any]]:
    if not isinstance(history, list) or not history:
        raise ValidationError("恐贪快照 history 必须是非空数组")
    rows: List[List[Any]] = []
    previous = ""
    for row in history:
        if not isinstance(row, list) or len(row) != 2:
            raise ValidationError("恐贪快照 history 行必须为 [date, value]")
        try:
            date = parse_date(row[0])
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        value = row[1]
        if not _is_number(value) or not 0 <= float(value) <= 100:
            raise ValidationError(f"恐贪快照 history {date} 读数超出 0–100: {value!r}")
        if date <= previous:
            raise ValidationError(f"恐贪快照 history 日期非严格递增: {previous} -> {date}")
        previous = date
        rows.append([date, round(float(value), 2)])
    return rows


def validate_fear_greed_snapshot(payload: Any) -> None:
    if not isinstance(payload, dict):
        raise ValidationError("恐贪快照不是对象")
    if payload.get("schemaVersion") != 1:
        raise ValidationError("恐贪快照 schemaVersion 必须为 1")
    value = payload.get("value")
    if not _is_number(value) or not 0 <= float(value) <= 100:
        raise ValidationError(f"恐贪读数超出 0–100: {value!r}")
    try:
        date = parse_date(payload.get("date"))
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc
    status = payload.get("status")
    if not isinstance(status, str) or not status.strip():
        raise ValidationError("恐贪状态文字为空")
    source = payload.get("source")
    if not isinstance(source, str) or not source.strip():
        raise ValidationError("恐贪快照缺 source")
    if "components" in payload:
        _validate_components(payload.get("components"))
    if "method" in payload:
        _validate_method(payload.get("method"))
    history = _validate_history_rows(payload.get("history"))
    if history[-1][0] != date:
        raise ValidationError(f"恐贪快照 history 最后日期 {history[-1][0]} 与 date {date} 不一致")
    if abs(history[-1][1] - float(value)) > 1e-6:
        raise ValidationError(f"恐贪快照 history 最后读数 {history[-1][1]} 与 value {value} 不一致")


def merge_fear_greed(
    existing: Dict[str, Any],
    *,
    value: float,
    status: str,
    date: str,
    source: str,
    fetched_at: str,
    max_date: Optional[str],
    source_url: Optional[str] = None,
    components: Optional[List[Dict[str, Any]]] = None,
    method: Optional[Dict[str, Any]] = None,
    note: Optional[str] = None,
    history: Optional[List[List[Any]]] = None,
) -> Tuple[Dict[str, Any], bool]:
    validate_fear_greed_snapshot(existing)
    try:
        date = parse_date(date)
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc
    _check_not_future(date, max_date, "fear-greed")
    if not _is_number(value) or not 0 <= float(value) <= 100:
        raise ValidationError(f"恐贪读数超出 0–100: {value!r}")
    if not isinstance(status, str) or not status.strip():
        raise ValidationError("恐贪状态文字为空")
    if components is not None:
        _validate_components(components)
    if method is not None:
        _validate_method(method)
    existing_date = str(existing["date"])
    if date < existing_date:
        raise ValidationError(f"恐贪上游日期 {date} 早于现有快照 {existing_date}")

    existing_history = _validate_history_rows(existing.get("history"))
    if history is None:
        if date > existing_date:
            raise ValidationError("恐贪快照更新到新交易日时必须提供 history")
        merged_history = existing_history
    else:
        incoming_history = _validate_history_rows(history)
        if incoming_history[-1][0] != date:
            raise ValidationError(f"恐贪快照 history 最后日期 {incoming_history[-1][0]} 与 date {date} 不一致")
        if abs(incoming_history[-1][1] - round(float(value), 2)) > 1e-6:
            raise ValidationError("恐贪快照 history 最后一行与最新值不一致")
        if date == existing_date:
            if len(incoming_history) != len(existing_history):
                raise ValidationError("恐贪快照同日更新 history 行数不一致")
            if incoming_history[:-1] != existing_history[:-1]:
                raise ValidationError("恐贪快照 history 与现有快照不一致，拒绝重写历史")
            merged_history = incoming_history
        else:
            if len(incoming_history) <= len(existing_history):
                raise ValidationError("恐贪快照 history 缺少新交易日")
            if incoming_history[: len(existing_history)] != existing_history:
                raise ValidationError("恐贪快照 history 与现有快照不一致，拒绝重写历史")
            merged_history = incoming_history

    if (
        date == existing_date
        and abs(float(existing["value"]) - float(value)) < 1e-9
        and existing["status"] == status
        and existing.get("source") == source
        and (components is None or existing.get("components") == components)
        and (method is None or existing.get("method") == method)
        and (history is None or merged_history == existing_history)
    ):
        return existing, False

    merged = copy.deepcopy(existing)
    merged["value"] = round(float(value), 2)
    merged["status"] = status.strip()
    merged["date"] = date
    merged["asOf"] = date
    merged["fetchedAt"] = fetched_at
    merged["source"] = source
    if source_url:
        merged["sourceUrl"] = source_url
    else:
        merged.pop("sourceUrl", None)
    if components is not None:
        merged["components"] = copy.deepcopy(components)
    if method is not None:
        merged["method"] = copy.deepcopy(method)
    if note is not None:
        merged["note"] = note
    merged["history"] = copy.deepcopy(merged_history)
    validate_fear_greed_snapshot(merged)
    return merged, True
