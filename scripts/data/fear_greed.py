"""自建 A 股情绪指数（原恐贪指数面板）。

口径（emotion-v1）：
- 上证日线快照与沪深 A 股市场广度快照按日期对齐；
- 四个因子等权（各 25%）：
  1. 市场广度：5 日平均上涨家数占比（up_count / trading_count）；
  2. 涨跌停情绪：5 日平均 (limit_up_count - limit_down_count) / trading_count；
  3. 趋势位置：上证收盘相对 60 日均线的乖离率（close / MA60 - 1）；
  4. 20 日动量：上证 20 个交易日涨跌幅（close / close[-20] - 1）；
- 每个因子取当前值在近 750 个交易日（不足用全部）自身历史中的百分位（0–100），
  按权重合成后四舍五入到 1 位小数；
- 分档：<20 极度恐惧，20–40 恐惧，40–60 中性，60–80 贪婪，≥80 极度贪婪。

该指数是工作台自建口径，与聚变智研、韭圈儿等外部指数不是同一套算法，数值不可直接比较。
"""
from __future__ import annotations

import math
from bisect import bisect_left, bisect_right, insort
from typing import Any, Dict, List, Sequence, Tuple

from .validate import ValidationError

SOURCE_NAME = "Jasper交易工作台自建情绪指数（上证日线＋沪深 A 股广度）"
SCOPE = "A 股 · 自建情绪指数（0–100）"
METHOD_VERSION = "emotion-v1"
LOOKBACK_TRADING_DAYS = 750
SMOOTHING_DAYS = 5
MIN_ALIGNED_DAYS = 60

# (key, 名称, 权重)
FACTORS: Tuple[Tuple[str, str, float], ...] = (
    ("breadth", "市场广度（5 日平均上涨家数占比）", 0.25),
    ("limit", "涨跌停情绪（5 日平均 (涨停−跌停)/交易家数）", 0.25),
    ("trend", "趋势位置（上证收盘相对 60 日均线乖离）", 0.25),
    ("momentum", "20 日动量（上证 20 个交易日涨跌幅）", 0.25),
)

NOTE = (
    "自建口径：四个因子各 25%，按近 750 个交易日滚动百分位合成；"
    "与聚变智研、韭圈儿等外部恐贪指数算法不同，数值不可直接比较。"
)

METHOD: Dict[str, Any] = {
    "version": METHOD_VERSION,
    "lookbackTradingDays": LOOKBACK_TRADING_DAYS,
    "smoothingDays": SMOOTHING_DAYS,
    "weights": {key: weight for key, _, weight in FACTORS},
    "formula": (
        "四个因子等权（各 25%）：5 日平均上涨家数占比、5 日平均 (涨停家数−跌停家数)/交易家数、"
        "上证收盘相对 60 日均线乖离、上证 20 个交易日涨跌幅。每个因子先取当日值在近 750 个交易日"
        "（不足用全部历史）自身序列中的百分位（0–100），按权重平均后保留 1 位小数。"
    ),
    "bands": {
        "extremeFear": "<20",
        "fear": "20–40",
        "neutral": "40–60",
        "greed": "60–80",
        "extremeGreed": "≥80",
    },
}


def status_for_value(value: float) -> str:
    if value < 20:
        return "极度恐惧"
    if value < 40:
        return "恐惧"
    if value < 60:
        return "中性"
    if value < 80:
        return "贪婪"
    return "极度贪婪"


def percentile_rank(window: Sequence[float], current: float) -> float:
    if not window:
        raise ValidationError("百分位计算窗口为空")
    less = sum(1 for item in window if item < current)
    equal = sum(1 for item in window if item == current)
    return (less + 0.5 * equal) / len(window) * 100.0


def _aligned_factor_rows(
    index_payload: Dict[str, Any],
    breadth_payload: Dict[str, Any],
    date: str,
) -> List[Tuple[str, Dict[str, float]]]:
    index_rows = index_payload.get("rows")
    breadth_rows = breadth_payload.get("rows")
    if not isinstance(index_rows, list) or not index_rows:
        raise ValidationError("自建情绪指数：上证日线快照 rows 为空")
    if not isinstance(breadth_rows, list) or not breadth_rows:
        raise ValidationError("自建情绪指数：广度快照 rows 为空")

    closes = {str(row[0]): float(row[1]) for row in index_rows if isinstance(row, list) and len(row) >= 2}
    aligned: List[Tuple[str, float, List[Any]]] = []
    for row in breadth_rows:
        if not isinstance(row, list) or len(row) < 7:
            continue
        row_date = str(row[0])
        if row_date > date:
            break
        close = closes.get(row_date)
        if close is None:
            continue
        aligned.append((row_date, close, row))

    if not aligned or aligned[-1][0] != date:
        raise ValidationError(f"自建情绪指数：{date} 缺少对齐的上证日线或广度数据")

    result: List[Tuple[str, Dict[str, float]]] = []
    for pos, (row_date, close, _) in enumerate(aligned):
        if pos + 1 < MIN_ALIGNED_DAYS:
            continue
        window = aligned[pos - SMOOTHING_DAYS + 1 : pos + 1]
        breadth = 0.0
        limit = 0.0
        for _, _, item in window:
            trading = int(item[1])
            if trading <= 0:
                raise ValidationError(f"自建情绪指数：{row_date} 交易家数非法")
            breadth += int(item[2]) / trading
            limit += (int(item[5]) - int(item[6])) / trading
        breadth /= len(window)
        limit /= len(window)
        sma60 = sum(item[1] for item in aligned[pos - 59 : pos + 1]) / 60.0
        trend = close / sma60 - 1.0
        momentum = close / aligned[pos - 20][1] - 1.0
        for value in (breadth, limit, trend, momentum):
            if not math.isfinite(value):
                raise ValidationError(f"自建情绪指数：{row_date} 因子值非有限数")
        result.append(
            (
                row_date,
                {
                    "breadth": breadth,
                    "limit": limit,
                    "trend": trend,
                    "momentum": momentum,
                },
            )
        )
    if not result or result[-1][0] != date:
        raise ValidationError(f"自建情绪指数：{date} 对齐后的历史不足 {MIN_ALIGNED_DAYS} 个交易日")
    return result


def _rolling_percentiles(values: Sequence[float], lookback: int = LOOKBACK_TRADING_DAYS) -> List[float]:
    """对序列逐日计算近 lookback 个交易日窗口内的百分位（0–100）。"""
    if lookback <= 0 or not values:
        return []
    window: List[float] = []
    scores: List[float] = []
    for pos, current in enumerate(values):
        if pos >= lookback:
            old = values[pos - lookback]
            remove_at = bisect_left(window, old)
            if remove_at < len(window) and window[remove_at] == old:
                window.pop(remove_at)
        insort(window, current)
        less = bisect_left(window, current)
        right = bisect_right(window, current)
        equal = right - less
        scores.append((less + 0.5 * equal) / len(window) * 100.0)
    return scores


def _history_rows(factor_rows: Sequence[Tuple[str, Dict[str, float]]]) -> List[List[Any]]:
    percentiles: Dict[str, List[float]] = {}
    for key, _, _ in FACTORS:
        values = [row[1][key] for row in factor_rows]
        percentiles[key] = _rolling_percentiles(values, LOOKBACK_TRADING_DAYS)
    history: List[List[Any]] = []
    for pos, (row_date, _) in enumerate(factor_rows):
        total = 0.0
        for key, _, weight in FACTORS:
            total += percentiles[key][pos] * weight
        history.append([row_date, round(total, 1)])
    return history


def compute_fear_greed_history(
    index_payload: Dict[str, Any],
    breadth_payload: Dict[str, Any],
    *,
    date: str,
) -> List[List[Any]]:
    """按同一口径回算截至 date 的每日 A 股情绪指数序列。"""
    return _history_rows(_aligned_factor_rows(index_payload, breadth_payload, date))


def compute_fear_greed(
    index_payload: Dict[str, Any],
    breadth_payload: Dict[str, Any],
    *,
    date: str,
    fetched_at: str,
) -> Dict[str, Any]:
    """按自建口径计算某一交易日的 A 股情绪指数快照候选（含每日历史序列）。"""
    factor_rows = _aligned_factor_rows(index_payload, breadth_payload, date)
    history = _history_rows(factor_rows)
    lookback = factor_rows[-LOOKBACK_TRADING_DAYS:]
    current = factor_rows[-1][1]

    components: List[Dict[str, Any]] = []
    total = 0.0
    for key, name, weight in FACTORS:
        window = [row[1][key] for row in lookback]
        score = percentile_rank(window, current[key])
        total += score * weight
        components.append(
            {
                "key": key,
                "name": name,
                "weight": weight,
                "raw": round(current[key], 6),
                "score": round(score, 1),
            }
        )

    value = round(total, 1)
    return {
        "schemaVersion": 1,
        "scope": SCOPE,
        "value": value,
        "status": status_for_value(value),
        "date": date,
        "source": SOURCE_NAME,
        "fetchedAt": fetched_at,
        "asOf": date,
        "note": NOTE,
        "method": METHOD,
        "components": components,
        "history": history,
    }
