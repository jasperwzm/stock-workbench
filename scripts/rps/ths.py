"""a-stock-data 同花顺日 K 与腾讯全市场榜单的最小标准库实现。

只依赖 Python 标准库；接口口径来自仓库内 skill `a-stock-data`：
- 腾讯全市场榜单：分页拿沪深北全部 A 股代码 / 名称 / 停牌状态；
- 同花顺 single_kline：单只股票一次返回全历史日 K（不复权 OHLCV+成交额、前复权收盘价）。

所有解析失败统一抛 SourceError，由调用方决定重试或中断；不在仓库写入密钥。
"""
from __future__ import annotations

import json
import math
import random
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from scripts.data.http import DEFAULT_USER_AGENT, SourceError

TENCENT_RANK_URL = "https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList"
TENCENT_SNAPSHOT_BOARDS = ("aStock", "bjs")
THS_KLINE_URL = "https://quota-h.10jqka.com.cn/fuyao/common_hq_aggr/quote/v1/single_kline"
THS_DATA_FIELDS = ["1", "7", "8", "9", "11", "13", "19"]
BEIJING = timezone(timedelta(hours=8))

# 缓存里日 K 的列顺序
RAW_COLUMNS = ["date", "open", "high", "low", "close", "volume", "amount"]
QFQ_COLUMNS = ["date", "close"]


class FetchError(SourceError):
    """上游接口失败 / 格式变化 / 被限流。"""


def iso_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _request_json(
    url: str,
    *,
    data: Optional[Dict[str, Any]] = None,
    headers: Optional[Dict[str, str]] = None,
    method: str = "GET",
    timeout: float = 30.0,
    attempts: int = 4,
    sleep=time.sleep,
) -> Any:
    merged = {
        "User-Agent": DEFAULT_USER_AGENT,
        "Accept": "*/*",
        "Connection": "close",
    }
    if headers:
        merged.update(headers)
    body = json.dumps(data, ensure_ascii=False).encode("utf-8") if data is not None else None
    if body is not None:
        merged.setdefault("Content-Type", "application/json")

    last_err: Optional[Exception] = None
    for attempt in range(attempts):
        try:
            request = urllib.request.Request(url, data=body, headers=merged, method=method)
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read()
                status = getattr(response, "status", 200)
            if status < 200 or status >= 300:
                raise FetchError(f"HTTP {status}")
            return json.loads(raw.decode("utf-8", errors="strict"))
        except FetchError as exc:
            last_err = exc
        except urllib.error.HTTPError as exc:
            last_err = exc
            if exc.code == 429:
                sleep(min(30.0, 3.0 * (attempt + 1)))
        except (urllib.error.URLError, OSError, TimeoutError, ValueError, UnicodeDecodeError) as exc:
            last_err = exc
        if attempt + 1 < attempts:
            sleep(min(12.0, 0.8 * (2 ** attempt)) + random.uniform(0, 0.4))
    raise FetchError(f"请求失败 {url}: {type(last_err).__name__}: {last_err}")


def _as_float(value: Any, label: str, *, allow_none: bool = False) -> Optional[float]:
    if value is None or value == "":
        if allow_none:
            return None
        raise FetchError(f"{label} 为空")
    if isinstance(value, bool):
        raise FetchError(f"{label} 不是数值: {value!r}")
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise FetchError(f"{label} 不是数值: {value!r}") from exc
    if not math.isfinite(number):
        raise FetchError(f"{label} 不是有限数值: {value!r}")
    return number


def _fmt_date_ms(ms: float) -> str:
    return datetime.fromtimestamp(ms / 1000.0, BEIJING).strftime("%Y-%m-%d")


def fetch_universe(*, attempts: int = 4) -> Tuple[List[Dict[str, Any]], str]:
    """腾讯全市场榜单 → 沪深北 A 股清单；相邻页重叠去重，一遍取齐才返回。"""
    found: Dict[str, Dict[str, Any]] = {}
    for board in TENCENT_SNAPSHOT_BOARDS:
        board_found: Dict[str, Dict[str, Any]] = {}
        total: Optional[int] = None
        for _ in range(4):
            local: Dict[str, Dict[str, Any]] = {}
            offset = 0
            total = None
            complete = False
            while total is None or offset < total:
                payload = _request_json(
                    f"{TENCENT_RANK_URL}?_appver=11.17.0&board_code={board}"
                    f"&sort_type=price&direct=down&offset={offset}&count=200",
                    headers={"Referer": "https://stockapp.finance.qq.com/"},
                    timeout=25.0,
                    attempts=attempts,
                )
                if not isinstance(payload, dict) or payload.get("code") != 0:
                    raise FetchError(f"腾讯榜单 {board} 返回错误: {str(payload)[:160]}")
                data = payload.get("data")
                if not isinstance(data, dict):
                    raise FetchError(f"腾讯榜单 {board} 缺少 data")
                total_value = data.get("total")
                if isinstance(total_value, bool) or not isinstance(total_value, int) or total_value < 0:
                    raise FetchError(f"腾讯榜单 {board} total 非法: {total_value!r}")
                rows = data.get("rank_list")
                if not isinstance(rows, list) or not rows:
                    raise FetchError(f"腾讯榜单 {board} 空页")
                if total is None:
                    total = total_value
                elif total != total_value:
                    break
                for rec in rows:
                    if not isinstance(rec, dict):
                        raise FetchError(f"腾讯榜单 {board} 行格式不对")
                    code = str(rec.get("code", ""))
                    name = str(rec.get("name", "")).strip()
                    if len(code) < 8 or code[:2] not in ("sh", "sz", "bj") or not code[2:].isdigit():
                        raise FetchError(f"腾讯榜单 {board} 出现无法识别的代码 {code!r}")
                    local[code] = {
                        "code": code,
                        "name": name,
                        "suspended": rec.get("state") == "S",
                        "stock_type": str(rec.get("stock_type", "")),
                    }
                if len(local) > total:
                    break
                offset += len(rows) if offset + len(rows) >= total else max(1, len(rows) * 4 // 5)
            else:
                if len(local) == total:
                    board_found = local
                    complete = True
            if complete:
                break
        if not complete:
            raise FetchError(
                f"腾讯榜单 {board} 扫描 4 遍仍不完整（来源总数 {total}，拿到 {len(board_found)} 条）"
            )
        found.update(board_found)

    rows = [found[key] for key in sorted(found)]
    if not rows:
        raise FetchError("腾讯榜单没有返回任何 A 股")
    return rows, TENCENT_RANK_URL


def ths_symbol(code: str) -> Tuple[str, str, str]:
    """带市场前缀的代码（sh600519 / sz000001 / bj920982）→ (6位代码, 同花顺市场号, 统一代码)。"""
    text = str(code).strip().lower()
    if len(text) == 8 and text[:2] in ("sh", "sz", "bj") and text[2:].isdigit():
        market, digits = text[:2], text[2:]
    elif text.isdigit() and len(text) == 6:
        digits = text
        if digits.startswith(("5", "6", "9")):
            market = "sh"
        elif digits.startswith(("4", "8")):
            market = "bj"
        else:
            market = "sz"
    else:
        raise ValueError(f"无法识别的股票代码: {code!r}")
    if market == "bj":
        return digits, "151", f"bj{digits}"
    if market == "sh":
        if digits.startswith("900"):
            return digits, "18", f"sh{digits}"
        if digits.startswith(("600", "601", "603", "605", "688", "689")):
            return digits, "17", f"sh{digits}"
        return digits, "17", f"sh{digits}"
    if digits.startswith("200"):
        return digits, "34", f"sz{digits}"
    return digits, "33", f"sz{digits}"


def parse_ths_kline(
    payload: Any,
    *,
    code: str,
    adjust: str,
    expected_market: Optional[str] = None,
) -> List[List[Any]]:
    """解析同花顺 single_kline 响应。

    adjust='none' 返回 [date, open, high, low, close, volume, amount]；
    adjust='qfq' 返回 [date, close]（只保留前复权收盘价，用于计算区间收益）。
    """
    if not isinstance(payload, dict) or payload.get("status_code") != 0:
        raise FetchError(f"同花顺 K 线返回错误: {str(payload)[:160]}")
    data = payload.get("data")
    if not isinstance(data, dict):
        raise FetchError("同花顺 K 线缺少 data")
    quote = data.get("quote_data")
    if not isinstance(quote, list) or not quote:
        raise FetchError(f"同花顺 {code} 没有返回 quote_data")
    first = quote[0]
    if not isinstance(first, dict):
        raise FetchError("同花顺 quote_data 行格式不对")
    digits, market, symbol = ths_symbol(code)
    returned_code = str(first.get("code", ""))
    returned_market = str(first.get("market", ""))
    if returned_code != digits or returned_market != market:
        raise FetchError(
            f"同花顺返回的是 {returned_market}:{returned_code}，不是请求的 {market}:{digits}"
        )
    if expected_market is not None and market != expected_market:
        raise FetchError(f"内部市场号不一致: {symbol} -> {market}")
    fields = first.get("data_fields")
    if fields is not None and fields != THS_DATA_FIELDS:
        raise FetchError(f"同花顺 K 线列变了: {fields!r}")
    values = first.get("value")
    if not isinstance(values, list) or not values:
        raise FetchError(f"同花顺 {symbol} 没有日 K 数据")

    rows: List[List[Any]] = []
    previous = ""
    for index, bar in enumerate(values):
        if not isinstance(bar, list) or len(bar) != 7:
            raise FetchError(f"同花顺 {symbol} 第 {index} 根行格式改变: {str(bar)[:120]}")
        stamp_ms = _as_float(bar[0], f"{symbol} timestamp")
        assert stamp_ms is not None
        day = _fmt_date_ms(stamp_ms)
        if previous and day <= previous:
            raise FetchError(f"同花顺 {symbol} 日期没有严格递增: {previous} -> {day}")
        previous = day
        open_ = _as_float(bar[1], f"{symbol} {day} open")
        high = _as_float(bar[2], f"{symbol} {day} high")
        low = _as_float(bar[3], f"{symbol} {day} low")
        close = _as_float(bar[4], f"{symbol} {day} close")
        volume = _as_float(bar[5], f"{symbol} {day} volume", allow_none=True)
        amount = _as_float(bar[6], f"{symbol} {day} amount", allow_none=True)
        assert open_ is not None and high is not None and low is not None
        assert close is not None
        if volume is not None and volume < 0:
            raise FetchError(f"同花顺 {symbol} {day} 成交量为负")
        if amount is not None and amount < 0:
            raise FetchError(f"同花顺 {symbol} {day} 成交额非法: {bar[6]!r}")
        if adjust == "none":
            if min(open_, high, low, close) <= 0:
                raise FetchError(f"同花顺 {symbol} {day} 出现非正价格")
            # 早年部分交易日成交额 / 成交量可能缺省，保留 null 不编造 0。
            rows.append([day, open_, high, low, close, volume, amount])
        else:
            # 前复权为等差口径，高分红老股早年会出现 ≤0；保留原始值，计算窗口时跳过非正基准价。
            rows.append([day, close])
    return rows


def fetch_ths_kline(
    code: str,
    *,
    adjust: str,
    start: Optional[str] = None,
    end: Optional[str] = None,
    timeout: float = 45.0,
    attempts: int = 4,
) -> List[List[Any]]:
    """抓取单只股票的日 K。adjust: 'none'（不复权 OHLCV）或 'qfq'（前复权收盘价）。"""
    if adjust not in ("none", "qfq"):
        raise ValueError("adjust 只能是 'none' / 'qfq'")
    digits, market, symbol = ths_symbol(code)
    begin_ms = 0
    if start:
        begin = datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=BEIJING)
        begin_ms = int(begin.timestamp() * 1000)
    if end:
        end_dt = datetime.strptime(end, "%Y-%m-%d").replace(tzinfo=BEIJING) + timedelta(days=1)
    else:
        end_dt = datetime.now(BEIJING).replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=2)
    body = {
        "code_list": [{"codes": [digits], "market": market}],
        "data_fields": THS_DATA_FIELDS,
        "trade_class": "intraday",
        "time_period": "day_1",
        "trade_date": -1,
        "begin_time": begin_ms,
        "end_time": int(end_dt.timestamp() * 1000) - 1,
        "adjust_type": "actual" if adjust == "none" else "forward",
    }
    payload = _request_json(
        THS_KLINE_URL,
        data=body,
        headers={"Referer": "https://stock.10jqka.com.cn/"},
        method="POST",
        timeout=timeout,
        attempts=attempts,
    )
    return parse_ths_kline(payload, code=symbol, adjust=adjust)


def fetch_ths_kline_pair(
    code: str,
    *,
    start: Optional[str] = None,
    qfq_start: Optional[str] = None,
) -> Tuple[List[List[Any]], List[List[Any]]]:
    """一次抓取同一只股票的不复权全历史与（可选起点）前复权收盘价。"""
    raw = fetch_ths_kline(code, adjust="none", start=start)
    qfq = fetch_ths_kline(code, adjust="qfq", start=qfq_start)
    return raw, qfq



TENCENT_KLINE_HOSTS = (
    "https://web.ifzq.gtimg.cn",
    "https://proxy.finance.qq.com/ifzqgtimg",
    "https://ifzq.gtimg.cn",
)
_TENCENT_DOWN_UNTIL: Dict[str, float] = {}


def _tencent_kline_payload(symbol: str, adjust: str, count: int = 640) -> Dict[str, Any]:
    path = "/appstock/app/newfqkline/get"
    param = f"{symbol},day,,,{int(count)},{adjust}"
    errors: List[str] = []
    for host in TENCENT_KLINE_HOSTS:
        if _TENCENT_DOWN_UNTIL.get(host, 0) > time.time():
            continue
        try:
            payload = _request_json(
                f"{host}{path}?param={param}",
                headers={"Referer": "https://gu.qq.com/"},
                timeout=25.0,
                attempts=2,
            )
        except FetchError as exc:
            errors.append(f"{host}: {exc}")
            _TENCENT_DOWN_UNTIL[host] = time.time() + 120
            continue
        data = payload.get("data") if isinstance(payload, dict) else None
        node = data.get(symbol) if isinstance(data, dict) else None
        if isinstance(node, dict) and (adjust + "day" in node or "day" in node):
            return node
        errors.append(f"{host}: 空响应或格式变化")
        _TENCENT_DOWN_UNTIL[host] = time.time() + 120
    raise FetchError("腾讯 K 线三个入口均不可用: " + "; ".join(errors))


def fetch_tencent_kline(code: str, *, adjust: str, count: int = 640) -> List[List[Any]]:
    """腾讯 K 线（仅沪深），作为同花顺对部分 ST 股票返回空时的兜底。

    adjust='none' 返回 [date, open, high, low, close, volume(股), amount(元)]；
    adjust='qfq' 返回 [date, close]。
    """
    if adjust not in ("none", "qfq"):
        raise ValueError("adjust 只能是 'none' / 'qfq'")
    text = str(code).strip().lower()
    if len(text) != 8 or text[:2] not in ("sh", "sz"):
        raise FetchError(f"腾讯 K 线仅支持沪深代码: {code!r}")
    symbol = text
    adjust_key = "" if adjust == "none" else "qfq"
    node = _tencent_kline_payload(symbol, adjust_key, count=count)
    items = node.get(adjust_key + "day", node.get("day")) if adjust_key else node.get("day")
    if not isinstance(items, list) or not items:
        raise FetchError(f"腾讯 K 线 {symbol} 返回空")
    rows: List[List[Any]] = []
    previous = ""
    for item in items:
        if not isinstance(item, list) or len(item) < 6:
            raise FetchError(f"腾讯 K 线 {symbol} 行格式变化: {str(item)[:120]}")
        day = str(item[0])
        if len(day) != 10 or (previous and day <= previous):
            raise FetchError(f"腾讯 K 线 {symbol} 日期异常: {previous} -> {day}")
        previous = day
        close = _as_float(item[2], f"{symbol} {day} close")
        assert close is not None
        if adjust == "qfq":
            rows.append([day, close])
            continue
        open_ = _as_float(item[1], f"{symbol} {day} open")
        high = _as_float(item[3], f"{symbol} {day} high")
        low = _as_float(item[4], f"{symbol} {day} low")
        volume_hands = _as_float(item[5], f"{symbol} {day} volume", allow_none=True)
        amount_wan = _as_float(item[8], f"{symbol} {day} amount", allow_none=True) if len(item) > 8 else None
        assert open_ is not None and high is not None and low is not None
        if min(open_, high, low, close) <= 0:
            raise FetchError(f"腾讯 K 线 {symbol} {day} 出现非正价格")
        # 沪深主板 / 创业板 / 科创板日线 volume 单位是手（1 手 = 100 股）；统一换算为股。
        volume = None if volume_hands is None else volume_hands * 100.0
        amount = None if amount_wan is None else round(amount_wan * 10000.0, 2)
        rows.append([day, open_, high, low, close, volume, amount])
    return rows

def universe_codes(stocks: Sequence[Dict[str, Any]]) -> List[str]:
    return [str(row["code"]) for row in stocks]
