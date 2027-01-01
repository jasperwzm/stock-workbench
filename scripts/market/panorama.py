#!/usr/bin/env python3
"""市场全景图公开快照（panorama.json）的生成与每日追加。

口径（panorama-v1）：
- 范围：沪深北 A 股（含 ST），剔除截止日无收盘 / 停牌个股；与情绪面板（不含北交所）略不同。
- 均线之上占比：截止日收盘价高于 N 日均线（N=20/60/120/250）的股票数 / 该日有 N 日
  均线的有效样本数。均线用该股近 N 个有收盘交易日的**前复权收盘价**算术平均，窗口内任一
  收盘非正时该均线无效。
- 上涨家数占比 / 中位数涨幅：收盘价高于该股上一有收盘交易日的比例；区间涨跌幅用前复权
  收盘价计算，中位数保留 2 位小数（百分数）。
- 250 日新高 / 新低：前复权收盘价达到 / 低于近 250 个自身有收盘交易日收盘价最高 / 最低
  （含截止日）的股票家数。
- 成交额：来自不复权 raw 分片的 `amount`，全市场当日有成交额记录股票的合计数；集中度
  为成交额最高的 1% / 10% 股票（向上取整，至少 1 只）占全市场成交额的比例；250 日均值
  为含当日在内的近 250 个交易日全市场成交额算术平均。

历史由 `backfill` 从全量缓存一次性生成（默认 2010-01-04 起），每日云端同步只追加截止日
一行，不重写已有历史；任一校验失败不覆盖旧快照。
"""
from __future__ import annotations

import argparse
import bisect
import copy
import datetime as _dt
import json
import math
import sys
from array import array
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from scripts.rps.cache import (
    cache_paths,
    read_stock_cache,
    stock_cache_file,
    write_json,
)

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATA_DIR = ROOT / "data" / "snapshots"
DEFAULT_CACHE_DIR = ROOT / ".cache" / "a-stock"
INDEX_PATH = "screener/sh000001.json"
PANORAMA_PATH = "panorama.json"
DEFAULT_START = "2010-01-04"

SCHEMA_VERSION = 1
KIND = "market-panorama"
METHOD_VERSION = "panorama-v1"
MA_WINDOWS: Tuple[int, ...] = (20, 60, 120, 250)
NEW_HIGH_LOW_WINDOW = 250
AMOUNT_AVERAGE_WINDOW = 250
TOP_SHARE_PERCENTS: Tuple[int, ...] = (1, 10)

HISTORY_COLUMNS: List[str] = [
    "date",
    "aboveMa20",
    "aboveMa60",
    "aboveMa120",
    "aboveMa250",
    "upRatio",
    "medianReturn",
    "newHigh250",
    "newLow250",
    "totalAmount",
    "amountMa250",
    "amountTop1Share",
    "amountTop10Share",
]
METRIC_COLUMNS: List[str] = HISTORY_COLUMNS[1:]

PANORAMA_SOURCE = "同花顺日K＋腾讯日K兜底（前复权收盘 / 不复权成交额，经 R2 行情桶）"
PANORAMA_SCOPE = "沪深北 A 股（含 ST）；剔除截止日无收盘 / 停牌个股"
BEIJING = _dt.timezone(_dt.timedelta(hours=8))


class PanoramaValidationError(ValueError):
    """市场全景快照或输入数据不符合口径。"""


def _iso_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _parse_date(value: Any) -> str:
    text = str(value).strip()
    if len(text) != 10:
        raise PanoramaValidationError(f"日期必须为 YYYY-MM-DD: {value!r}")
    try:
        parsed = _dt.datetime.strptime(text, "%Y-%m-%d").date()
    except ValueError as exc:
        raise PanoramaValidationError(f"日期必须为 YYYY-MM-DD: {value!r}") from exc
    if parsed.isoformat() != text:
        raise PanoramaValidationError(f"日期必须为 YYYY-MM-DD: {value!r}")
    return text


def _is_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _finite(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _positive(value: Any) -> Optional[float]:
    number = _finite(value)
    return number if number is not None and number > 0 else None


def _median(values: Sequence[float]) -> Optional[float]:
    if not values:
        return None
    ordered = sorted(values)
    count = len(ordered)
    middle = count // 2
    if count % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2.0


def _round_or_none(value: Optional[float], digits: int) -> Optional[float]:
    if value is None or not math.isfinite(value):
        return None
    return round(value, digits)


def _round_int_or_none(value: Optional[float]) -> Optional[int]:
    if value is None or not math.isfinite(value):
        return None
    return int(round(value))


def _column_positions(payload: Dict[str, Any], expected: Sequence[str], label: str) -> List[int]:
    columns = payload.get("columns")
    if not isinstance(columns, list):
        columns = list(expected)
    positions: List[int] = []
    for name in expected:
        if name not in columns:
            raise PanoramaValidationError(f"{label} 缺少列 {name}: {columns!r}")
        positions.append(columns.index(name))
    return positions


def _read_universe(cache_dir: Path) -> List[Dict[str, Any]]:
    path = cache_paths(cache_dir)["universe"]
    if not path.exists():
        raise PanoramaValidationError(f"缺少股票清单缓存: {path}")
    payload = json.loads(path.read_text(encoding="utf-8"))
    stocks = payload.get("stocks")
    if not isinstance(stocks, list) or not stocks:
        raise PanoramaValidationError("股票清单缓存为空")
    return [stock for stock in stocks if isinstance(stock, dict) and stock.get("code")]


def load_calendar(data_dir: Path) -> List[str]:
    path = data_dir / INDEX_PATH
    if not path.exists():
        raise PanoramaValidationError(f"缺少上证日线快照: {path}")
    payload = json.loads(path.read_text(encoding="utf-8"))
    rows = payload.get("rows")
    if not isinstance(rows, list) or not rows:
        raise PanoramaValidationError("上证日线快照为空，无法确定交易日历")
    dates: List[str] = []
    for row in rows:
        if isinstance(row, (list, tuple)) and row:
            date = str(row[0])
            if not dates or date > dates[-1]:
                dates.append(date)
    if not dates:
        raise PanoramaValidationError("上证日线快照没有可用交易日")
    return dates


def _top_share(amounts: Sequence[float], total: float, percent: float) -> Optional[float]:
    if not amounts or total <= 0:
        return None
    count = max(1, int(math.ceil(len(amounts) * percent / 100.0)))
    ordered = sorted(amounts, reverse=True)
    return sum(ordered[:count]) / total * 100.0


def _amount_metrics(amounts: Sequence[float]) -> Tuple[Optional[int], Optional[float], Optional[float]]:
    if not amounts:
        return None, None, None
    total = float(sum(amounts))
    if total <= 0:
        return int(round(total)), None, None
    return (
        int(round(total)),
        _top_share(amounts, total, float(TOP_SHARE_PERCENTS[0])),
        _top_share(amounts, total, float(TOP_SHARE_PERCENTS[1])),
    )


def _attach_amount_average(rows: List[Dict[str, Any]]) -> None:
    """给每行补 amountMa250（含当日的近 250 个交易日全市场成交额均值）。"""
    queue: deque = deque()
    total = 0.0
    missing = 0

    def _add(value: Optional[float]) -> None:
        nonlocal total, missing
        if value is None:
            missing += 1
        else:
            total += value

    def _remove(value: Optional[float]) -> None:
        nonlocal total, missing
        if value is None:
            missing -= 1
        else:
            total -= value

    for row in rows:
        value = row.get("totalAmount")
        queue.append(value)
        _add(value)
        if len(queue) > AMOUNT_AVERAGE_WINDOW:
            _remove(queue.popleft())
        if len(queue) == AMOUNT_AVERAGE_WINDOW and missing == 0:
            row["amountMa250"] = int(round(total / AMOUNT_AVERAGE_WINDOW))
        else:
            row["amountMa250"] = None


def _history_row(row: Dict[str, Any]) -> List[Any]:
    return [
        row["date"],
        row["aboveMa20"],
        row["aboveMa60"],
        row["aboveMa120"],
        row["aboveMa250"],
        row["upRatio"],
        row["medianReturn"],
        row["newHigh250"],
        row["newLow250"],
        row["totalAmount"],
        row["amountMa250"],
        row["amountTop1Share"],
        row["amountTop10Share"],
    ]


def _latest_payload(row: Dict[str, Any], samples: Dict[str, int]) -> Dict[str, Any]:
    latest = {"date": row["date"]}
    for column in METRIC_COLUMNS:
        latest[column] = row[column]
    latest["samples"] = samples
    return latest


def validate_panorama_snapshot(payload: Any, *, max_date: Optional[str] = None) -> None:
    if not isinstance(payload, dict):
        raise PanoramaValidationError("市场全景快照不是 JSON 对象")
    if payload.get("schemaVersion") != SCHEMA_VERSION:
        raise PanoramaValidationError("市场全景快照 schemaVersion 必须为 1")
    if payload.get("kind") != KIND:
        raise PanoramaValidationError(f"市场全景快照 kind 必须为 {KIND}")
    date = _parse_date(payload.get("date"))
    if _parse_date(payload.get("asOf")) != date:
        raise PanoramaValidationError("市场全景快照 asOf 必须与 date 一致")
    if max_date and date > str(max_date):
        raise PanoramaValidationError(f"市场全景快照日期 {date} 晚于允许日期 {max_date}")
    history = payload.get("history")
    if not isinstance(history, dict):
        raise PanoramaValidationError("市场全景快照缺少 history")
    if history.get("columns") != HISTORY_COLUMNS:
        raise PanoramaValidationError("市场全景快照 history.columns 与约定不一致")
    rows = history.get("rows")
    if not isinstance(rows, list) or not rows:
        raise PanoramaValidationError("市场全景快照 history.rows 为空")

    previous = ""
    for row in rows:
        if not isinstance(row, list) or len(row) != len(HISTORY_COLUMNS):
            raise PanoramaValidationError("市场全景快照历史行长度与列数不一致")
        try:
            row_date = _parse_date(row[0])
        except PanoramaValidationError:
            raise
        if row_date <= previous:
            raise PanoramaValidationError(f"市场全景快照日期非严格递增: {previous} -> {row_date}")
        if max_date and row_date > str(max_date):
            raise PanoramaValidationError(f"市场全景快照历史日期 {row_date} 晚于允许日期 {max_date}")
        for value in row[1:5]:
            if value is not None and (not _is_number(value) or not (0 <= float(value) <= 100)):
                raise PanoramaValidationError(f"市场全景快照 {row_date} 均线占比非法: {value!r}")
        for value in row[5:6]:
            if value is not None and (not _is_number(value) or not (0 <= float(value) <= 100)):
                raise PanoramaValidationError(f"市场全景快照 {row_date} 上涨占比非法: {value!r}")
        median = row[6]
        if median is not None and not _is_number(median):
            raise PanoramaValidationError(f"市场全景快照 {row_date} 中位数涨幅非法: {median!r}")
        for value in row[7:9]:
            if value is not None and (not isinstance(value, int) or isinstance(value, bool) or value < 0):
                raise PanoramaValidationError(f"市场全景快照 {row_date} 新高新低家数非法: {value!r}")
        for value in row[9:11]:
            if value is not None and (not _is_number(value) or float(value) < 0):
                raise PanoramaValidationError(f"市场全景快照 {row_date} 成交额非法: {value!r}")
        for value in row[11:13]:
            if value is not None and (not _is_number(value) or not (0 <= float(value) <= 100)):
                raise PanoramaValidationError(f"市场全景快照 {row_date} 成交额集中度非法: {value!r}")
        previous = row_date

    if previous != date:
        raise PanoramaValidationError("市场全景快照 date 与 history 末行日期不一致")
    if not isinstance(payload.get("fetchedAt"), str) or not payload.get("fetchedAt"):
        raise PanoramaValidationError("市场全景快照缺少 fetchedAt")

    latest = payload.get("latest")
    if not isinstance(latest, dict):
        raise PanoramaValidationError("市场全景快照缺少 latest")
    if latest.get("date") != date:
        raise PanoramaValidationError("市场全景快照 latest.date 与 date 不一致")
    last_row = rows[-1]
    for index, column in enumerate(METRIC_COLUMNS, 1):
        if latest.get(column) != last_row[index]:
            raise PanoramaValidationError(f"市场全景快照 latest.{column} 与历史末行不一致")
    samples = latest.get("samples")
    if not isinstance(samples, dict):
        raise PanoramaValidationError("市场全景快照 latest.samples 缺失")
    for key in ("active", "upPairs", "ma20", "ma60", "ma120", "ma250", "newHighLow", "amount"):
        value = samples.get(key)
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise PanoramaValidationError(f"市场全景快照样本数 {key} 非法: {value!r}")
    universe_count = payload.get("universeCount")
    active_count = payload.get("activeCount")
    if not isinstance(universe_count, int) or isinstance(universe_count, bool) or universe_count <= 0:
        raise PanoramaValidationError("市场全景快照 universeCount 非法")
    if not isinstance(active_count, int) or isinstance(active_count, bool) or active_count < 0:
        raise PanoramaValidationError("市场全景快照 activeCount 非法")
    if active_count > universe_count:
        raise PanoramaValidationError("市场全景快照 activeCount 不能大于 universeCount")
    method = payload.get("method")
    if not isinstance(method, dict) or method.get("version") != METHOD_VERSION:
        raise PanoramaValidationError("市场全景快照 method.version 不支持")


def build_panorama_history(
    cache_dir: Path,
    *,
    calendar: Sequence[str],
    cutoff: str,
    start: str = DEFAULT_START,
    fetched_at: Optional[str] = None,
) -> Dict[str, Any]:
    """从全量本地缓存一次性生成市场全景历史快照（较慢，仅初始化 / 回填用）。"""
    cache_dir = Path(cache_dir)
    cutoff = _parse_date(cutoff)
    start = _parse_date(start)
    if start > cutoff:
        raise PanoramaValidationError(f"起始日 {start} 晚于截止日 {cutoff}")
    out_dates = [str(day) for day in calendar if start <= str(day) <= cutoff]
    if not out_dates:
        raise PanoramaValidationError("交易日历在指定区间内为空")
    date_to_idx = {day: index for index, day in enumerate(out_dates)}
    day_count = len(out_dates)
    stocks = _read_universe(cache_dir)

    active_count = array("I", [0]) * day_count
    ma_valid = [array("I", [0]) * day_count for _ in MA_WINDOWS]
    ma_above = [array("I", [0]) * day_count for _ in MA_WINDOWS]
    up_count = array("I", [0]) * day_count
    pair_count = array("I", [0]) * day_count
    new_high = array("I", [0]) * day_count
    new_low = array("I", [0]) * day_count
    hl_valid = array("I", [0]) * day_count
    returns_by_date = [array("d") for _ in range(day_count)]
    amounts_by_date = [array("d") for _ in range(day_count)]

    for index, stock in enumerate(stocks, 1):
        code = str(stock["code"])
        qfq = read_stock_cache(stock_cache_file(cache_dir, "qfq", code))
        raw = read_stock_cache(stock_cache_file(cache_dir, "raw", code))
        if qfq is None or raw is None:
            raise PanoramaValidationError(f"缺少 {code} 的不复权 / 前复权缓存文件")

        qfq_pos = _column_positions(qfq, ("date", "close"), f"{code} qfq")
        bars = qfq.get("bars") or []
        closes: List[Optional[float]] = []
        dates: List[str] = []
        for bar in bars:
            if not isinstance(bar, (list, tuple)) or len(bar) <= max(qfq_pos):
                continue
            dates.append(str(bar[qfq_pos[0]]))
            closes.append(_positive(bar[qfq_pos[1]]))
        bar_count = len(dates)
        if bar_count == 0:
            continue

        prefix_sum = [0.0] * (bar_count + 1)
        prefix_bad = [0] * (bar_count + 1)
        for i, close in enumerate(closes):
            if close is None:
                prefix_sum[i + 1] = prefix_sum[i]
                prefix_bad[i + 1] = prefix_bad[i] + 1
            else:
                prefix_sum[i + 1] = prefix_sum[i] + close
                prefix_bad[i + 1] = prefix_bad[i]

        max_queue: deque = deque()
        min_queue: deque = deque()
        invalid_indices: deque = deque()
        previous_close: Optional[float] = None

        for i, close in enumerate(closes):
            idx = date_to_idx.get(dates[i])
            if close is None:
                invalid_indices.append(i)
                max_queue.clear()
                min_queue.clear()
            else:
                while invalid_indices and invalid_indices[0] < i - NEW_HIGH_LOW_WINDOW + 1:
                    invalid_indices.popleft()
                min_index = i - NEW_HIGH_LOW_WINDOW + 1
                while max_queue and max_queue[0][0] < min_index:
                    max_queue.popleft()
                while min_queue and min_queue[0][0] < min_index:
                    min_queue.popleft()
                while max_queue and max_queue[-1][1] <= close:
                    max_queue.pop()
                max_queue.append((i, close))
                while min_queue and min_queue[-1][1] >= close:
                    min_queue.pop()
                min_queue.append((i, close))

            if idx is None:
                previous_close = close
                continue
            if close is None:
                previous_close = None
                continue

            active_count[idx] += 1
            if previous_close is not None:
                pair_count[idx] += 1
                if close > previous_close:
                    up_count[idx] += 1
                returns_by_date[idx].append(close / previous_close - 1.0)
            previous_close = close

            for window_index, window in enumerate(MA_WINDOWS):
                if i + 1 < window:
                    continue
                window_start = i + 1 - window
                if prefix_bad[i + 1] - prefix_bad[window_start] != 0:
                    continue
                average = (prefix_sum[i + 1] - prefix_sum[window_start]) / window
                ma_valid[window_index][idx] += 1
                if close > average:
                    ma_above[window_index][idx] += 1

            if i + 1 >= NEW_HIGH_LOW_WINDOW and not invalid_indices and max_queue and min_queue:
                hl_valid[idx] += 1
                if close >= max_queue[0][1]:
                    new_high[idx] += 1
                if close <= min_queue[0][1]:
                    new_low[idx] += 1

        raw_pos = _column_positions(
            raw, ("date", "open", "high", "low", "close", "volume", "amount"), f"{code} raw"
        )
        for bar in raw.get("bars") or []:
            if not isinstance(bar, (list, tuple)) or len(bar) <= max(raw_pos):
                continue
            day = str(bar[raw_pos[0]])
            idx = date_to_idx.get(day)
            if idx is None:
                continue
            amount = _finite(bar[raw_pos[6]])
            if amount is not None and amount >= 0:
                amounts_by_date[idx].append(amount)

        if index % 500 == 0 or index == len(stocks):
            print(f"[panorama] 已处理 {index}/{len(stocks)} 只股票", file=sys.stderr)

    rows: List[Dict[str, Any]] = []
    for idx, day in enumerate(out_dates):
        above = []
        for window_index in range(len(MA_WINDOWS)):
            valid = ma_valid[window_index][idx]
            above.append(
                round(ma_above[window_index][idx] / valid * 100.0, 1) if valid else None
            )
        pairs = pair_count[idx]
        up_ratio = round(up_count[idx] / pairs * 100.0, 1) if pairs else None
        median_value = _median(returns_by_date[idx])
        median_return = _round_or_none(
            None if median_value is None else median_value * 100.0, 2
        )
        high_low_valid = hl_valid[idx]
        total_amount, top1, top10 = _amount_metrics(amounts_by_date[idx])
        row: Dict[str, Any] = {
            "date": day,
            "aboveMa20": above[0],
            "aboveMa60": above[1],
            "aboveMa120": above[2],
            "aboveMa250": above[3],
            "upRatio": up_ratio,
            "medianReturn": median_return,
            "newHigh250": int(new_high[idx]) if high_low_valid else None,
            "newLow250": int(new_low[idx]) if high_low_valid else None,
            "totalAmount": total_amount,
            "amountMa250": None,
            "amountTop1Share": _round_or_none(top1, 1),
            "amountTop10Share": _round_or_none(top10, 1),
        }
        rows.append(row)

    _attach_amount_average(rows)
    last = rows[-1]
    samples = {
        "active": int(active_count[-1]),
        "upPairs": int(pair_count[-1]),
        "ma20": int(ma_valid[0][-1]),
        "ma60": int(ma_valid[1][-1]),
        "ma120": int(ma_valid[2][-1]),
        "ma250": int(ma_valid[3][-1]),
        "newHighLow": int(hl_valid[-1]),
        "amount": len(amounts_by_date[-1]),
    }
    snapshot = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": KIND,
        "date": cutoff,
        "asOf": cutoff,
        "fetchedAt": fetched_at or _iso_now(),
        "source": PANORAMA_SOURCE,
        "scope": PANORAMA_SCOPE,
        "universeCount": len(stocks),
        "activeCount": samples["active"],
        "method": {
            "version": METHOD_VERSION,
            "maWindows": list(MA_WINDOWS),
            "newHighLowWindow": NEW_HIGH_LOW_WINDOW,
            "amountAverageWindow": AMOUNT_AVERAGE_WINDOW,
            "topSharePercent": list(TOP_SHARE_PERCENTS),
        },
        "latest": _latest_payload(last, samples),
        "history": {
            "columns": list(HISTORY_COLUMNS),
            "rows": [_history_row(row) for row in rows],
        },
    }
    validate_panorama_snapshot(snapshot, max_date=cutoff)
    return snapshot


def compute_latest_metrics_from_cache(
    cache_dir: Path,
    *,
    cutoff: str,
) -> Dict[str, Any]:
    """从日更临时缓存（qfq 窗口 + 当年 raw）计算截止日一行的全景指标。"""
    cache_dir = Path(cache_dir)
    cutoff = _parse_date(cutoff)
    stocks = _read_universe(cache_dir)
    returns: List[float] = []
    ma_valid = [0] * len(MA_WINDOWS)
    ma_above = [0] * len(MA_WINDOWS)
    high_count = 0
    low_count = 0
    hl_valid = 0
    amounts: List[float] = []
    active_count = 0

    for stock in stocks:
        code = str(stock["code"])
        qfq = read_stock_cache(stock_cache_file(cache_dir, "qfq", code))
        # 日更临时缓存只恢复 R2 前复权滚动窗口；窗口内无行情的长期停牌 / 退市股
        # 没有本地缓存文件，按截止日无收盘处理，不视为错误。
        if qfq is None:
            continue
        qfq_pos = _column_positions(qfq, ("date", "close"), f"{code} qfq")
        bars = [
            bar
            for bar in (qfq.get("bars") or [])
            if isinstance(bar, (list, tuple)) and len(bar) > max(qfq_pos)
        ]
        if not bars:
            continue
        dates = [str(bar[qfq_pos[0]]) for bar in bars]
        end = bisect.bisect_right(dates, cutoff)
        if end == 0:
            continue
        last_bar = bars[end - 1]
        if str(last_bar[qfq_pos[0]]) != cutoff:
            continue
        latest_close = _positive(last_bar[qfq_pos[1]])
        if latest_close is None:
            continue
        active_count += 1

        if end >= 2:
            previous_close = _positive(bars[end - 2][qfq_pos[1]])
            if previous_close is not None:
                returns.append(latest_close / previous_close - 1.0)

        tail = bars[max(0, end - NEW_HIGH_LOW_WINDOW):end]
        closes = [_positive(bar[qfq_pos[1]]) for bar in tail]
        for window_index, window in enumerate(MA_WINDOWS):
            if len(closes) < window:
                continue
            window_closes = closes[-window:]
            if any(value is None for value in window_closes):
                continue
            average = sum(window_closes) / window  # type: ignore[arg-type]
            ma_valid[window_index] += 1
            if latest_close > average:
                ma_above[window_index] += 1
        if len(closes) >= NEW_HIGH_LOW_WINDOW and all(value is not None for value in closes):
            hl_valid += 1
            numeric = [float(value) for value in closes if value is not None]
            if latest_close >= max(numeric):
                high_count += 1
            if latest_close <= min(numeric):
                low_count += 1

        raw = read_stock_cache(stock_cache_file(cache_dir, "raw", code))
        if raw is None:
            raise PanoramaValidationError(f"缺少 {code} 的不复权缓存文件")
        raw_pos = _column_positions(raw, ("date", "amount"), f"{code} raw")
        raw_bars = [
            bar
            for bar in (raw.get("bars") or [])
            if isinstance(bar, (list, tuple)) and len(bar) > max(raw_pos)
        ]
        raw_dates = [str(bar[raw_pos[0]]) for bar in raw_bars]
        raw_end = bisect.bisect_right(raw_dates, cutoff)
        if raw_end == 0 or str(raw_bars[raw_end - 1][raw_pos[0]]) != cutoff:
            raise PanoramaValidationError(f"{code} 缺少截止日 {cutoff} 的不复权缓存")
        amount = _finite(raw_bars[raw_end - 1][raw_pos[1]])
        if amount is not None and amount >= 0:
            amounts.append(amount)

    median_value = _median(returns)
    total_amount, top1, top10 = _amount_metrics(amounts)
    row = {
        "date": cutoff,
        "aboveMa20": round(ma_above[0] / ma_valid[0] * 100.0, 1) if ma_valid[0] else None,
        "aboveMa60": round(ma_above[1] / ma_valid[1] * 100.0, 1) if ma_valid[1] else None,
        "aboveMa120": round(ma_above[2] / ma_valid[2] * 100.0, 1) if ma_valid[2] else None,
        "aboveMa250": round(ma_above[3] / ma_valid[3] * 100.0, 1) if ma_valid[3] else None,
        "upRatio": (
            round(sum(1 for value in returns if value > 0) / len(returns) * 100.0, 1)
            if returns
            else None
        ),
        "medianReturn": _round_or_none(
            None if median_value is None else median_value * 100.0, 2
        ),
        "newHigh250": high_count if hl_valid else None,
        "newLow250": low_count if hl_valid else None,
        "totalAmount": total_amount,
        "amountMa250": None,
        "amountTop1Share": _round_or_none(top1, 1),
        "amountTop10Share": _round_or_none(top10, 1),
    }
    samples = {
        "active": active_count,
        "upPairs": len(returns),
        "ma20": ma_valid[0],
        "ma60": ma_valid[1],
        "ma120": ma_valid[2],
        "ma250": ma_valid[3],
        "newHighLow": hl_valid,
        "amount": len(amounts),
    }
    return {
        "row": row,
        "samples": samples,
        "universeCount": len(stocks),
    }


def _append_amount_average(
    history_rows: Sequence[Sequence[Any]], new_total: Optional[int]
) -> Optional[int]:
    if new_total is None:
        return None
    totals: List[Optional[int]] = []
    target = AMOUNT_AVERAGE_WINDOW - 1
    if target > 0:
        if len(history_rows) < target:
            return None
        for row in history_rows[-target:]:
            totals.append(row[9] if isinstance(row[9], int) else None)
    totals.append(new_total)
    if len(totals) != AMOUNT_AVERAGE_WINDOW or any(value is None for value in totals):
        return None
    return int(round(sum(value for value in totals if value is not None) / AMOUNT_AVERAGE_WINDOW))


def append_panorama_snapshot(
    existing: Dict[str, Any],
    *,
    cache_dir: Path,
    cutoff: str,
    fetched_at: Optional[str] = None,
) -> Tuple[Dict[str, Any], bool]:
    """在既有市场全景快照末尾追加截止日一行；已存在当日则幂等返回。"""
    cutoff = _parse_date(cutoff)
    validate_panorama_snapshot(existing, max_date=cutoff)
    if existing["date"] == cutoff:
        return existing, False
    if existing["date"] > cutoff:
        raise PanoramaValidationError(
            f"现有市场全景快照截止日 {existing['date']} 晚于 {cutoff}"
        )
    metrics = compute_latest_metrics_from_cache(cache_dir, cutoff=cutoff)
    row = dict(metrics["row"])
    history_rows = [list(row) for row in existing["history"]["rows"]]
    row["amountMa250"] = _append_amount_average(history_rows, row["totalAmount"])
    history_rows.append(_history_row(row))
    updated = copy.deepcopy(existing)
    updated["date"] = cutoff
    updated["asOf"] = cutoff
    updated["fetchedAt"] = fetched_at or _iso_now()
    updated["universeCount"] = int(metrics["universeCount"])
    updated["activeCount"] = int(metrics["samples"]["active"])
    updated["latest"] = _latest_payload(row, metrics["samples"])
    updated["history"]["rows"] = history_rows
    validate_panorama_snapshot(updated, max_date=cutoff)
    return updated, True


def _update_manifest(snapshot: Dict[str, Any], manifest_path: Path) -> None:
    manifest: Dict[str, Any] = {}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    files = manifest.get("files")
    if not isinstance(files, list):
        files = []
    rows = snapshot["history"]["rows"]
    entry = {
        "path": PANORAMA_PATH,
        "kind": KIND,
        "name": "市场全景图（市场宽度与成交额）",
        "date": snapshot["date"],
        "start": rows[0][0],
        "end": rows[-1][0],
        "rowCount": len(rows),
        "source": snapshot["source"],
        "asOf": snapshot["asOf"],
        "fetchedAt": snapshot["fetchedAt"],
    }
    replaced = False
    for index, item in enumerate(files):
        if isinstance(item, dict) and item.get("path") == PANORAMA_PATH:
            files[index] = entry
            replaced = True
            break
    if not replaced:
        files.append(entry)
    manifest["files"] = files
    previous_cutoff = str(manifest.get("dataCutoff") or "")
    manifest["dataCutoff"] = (
        max(previous_cutoff, str(snapshot["date"])) if previous_cutoff else str(snapshot["date"])
    )
    today = _dt.datetime.now(BEIJING).date().isoformat()
    manifest["generatedAt"] = max(str(manifest.get("generatedAt") or ""), today)
    write_json(manifest_path, manifest)


def write_panorama_snapshot(
    snapshot: Dict[str, Any],
    *,
    output_path: Path = DEFAULT_DATA_DIR / PANORAMA_PATH,
    manifest_path: Optional[Path] = None,
    update_manifest: bool = True,
) -> None:
    validate_panorama_snapshot(snapshot)
    write_json(output_path, snapshot)
    if update_manifest:
        _update_manifest(snapshot, manifest_path or DEFAULT_DATA_DIR / "manifest.json")


def _load_existing(path: Path) -> Dict[str, Any]:
    if not path.exists():
        raise PanoramaValidationError(f"缺少既有市场全景快照: {path}（请先运行 backfill）")
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise PanoramaValidationError(f"现有市场全景快照不是合法 JSON: {exc}") from exc
    validate_panorama_snapshot(payload)
    return payload


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    backfill = subparsers.add_parser("backfill", help="从全量缓存生成历史快照（一次性 / 回填）")
    backfill.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    backfill.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    backfill.add_argument("--start", default=DEFAULT_START)
    backfill.add_argument("--cutoff", default=None)

    update = subparsers.add_parser("update", help="在既有快照末尾追加截止日一行")
    update.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    update.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    update.add_argument("--cutoff", default=None)

    args = parser.parse_args(argv)
    cache_dir = args.cache_dir.expanduser().resolve()
    data_dir = args.data_dir.expanduser().resolve()
    output_path = data_dir / PANORAMA_PATH
    manifest_path = data_dir / "manifest.json"
    try:
        calendar = load_calendar(data_dir)
        cutoff = args.cutoff or calendar[-1]
        if args.command == "backfill":
            fetched_at = _iso_now()
            snapshot = build_panorama_history(
                cache_dir,
                calendar=calendar,
                cutoff=cutoff,
                start=args.start,
                fetched_at=fetched_at,
            )
            write_panorama_snapshot(
                snapshot, output_path=output_path, manifest_path=manifest_path
            )
            rows = snapshot["history"]["rows"]
            shown = (
                output_path.relative_to(ROOT)
                if hasattr(output_path, "is_relative_to") and output_path.is_relative_to(ROOT)
                else output_path
            )
            print(
                f"[panorama] 已写入 {shown}："
                f"{snapshot['date']} · {len(rows)} 个交易日（{rows[0][0]} → {rows[-1][0]}）· "
                f"全市场 {snapshot['universeCount']} 只 / 截止日有收盘 {snapshot['activeCount']} 只"
            )
            return 0
        existing = _load_existing(output_path)
        updated, changed = append_panorama_snapshot(
            existing, cache_dir=cache_dir, cutoff=cutoff, fetched_at=_iso_now()
        )
        if changed:
            write_panorama_snapshot(
                updated, output_path=output_path, manifest_path=manifest_path
            )
            print(f"[updated] panorama: 追加至 {cutoff}")
        else:
            print(f"[unchanged] panorama: 已有 {cutoff} 数据")
        return 0
    except (PanoramaValidationError, ValueError, OSError) as exc:
        print(f"[failed] panorama: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
