"""阶段二数据源适配器。

统一约定：
- 每个适配器只负责把上游响应整理成标准结构，并附带原始响应（用于按日期留档）；
- 上游异常、字段缺失、结构不对统一抛 SourceError，由上层按主备源顺序切换；
- 不把任何密钥写进仓库；聚变智研公共接口免 Key。
"""
from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import urlencode

from .http import HttpClient, SourceError
from .validate import parse_date


@dataclass
class RawResponse:
    source_key: str
    source_name: str
    source_url: str
    text: str


@dataclass
class IndexFetchResult:
    rows: List[Tuple[str, float]]
    raw: RawResponse


@dataclass
class BreadthCounts:
    trading_count: int
    up: int
    flat: int
    down: int
    limit_up: int
    limit_down: int

    def row(self, date: str) -> List[object]:
        return [
            date,
            self.trading_count,
            self.up,
            self.flat,
            self.down,
            self.limit_up,
            self.limit_down,
        ]


@dataclass
class BreadthFetchResult:
    counts: BreadthCounts
    raw: RawResponse


@dataclass
class FearGreedData:
    value: float
    status: str
    date: str
    price: Optional[float]
    raw: RawResponse


@dataclass
class TradeProbe:
    date: Optional[str]
    timestamp: Optional[str]
    closed: bool


@dataclass
class StockQuote:
    code: str
    name: str
    price: Decimal
    prev_close: Decimal
    volume: Decimal
    limit: Decimal

    @property
    def is_new_listing(self) -> bool:
        return self.name[:1] in ("N", "C")


def _to_decimal(value: Any) -> Optional[Decimal]:
    if value is None:
        return None
    text = str(value).strip()
    if not text or text in ("-", "--"):
        return None
    try:
        number = Decimal(text)
    except InvalidOperation:
        return None
    if not number.is_finite():
        return None
    return number


def _limit_price(prev_close: Decimal, limit: Decimal, direction: int) -> Decimal:
    factor = Decimal("1") + limit * Decimal(direction)
    return (prev_close * factor).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def count_quotes(quotes: Iterable[StockQuote]) -> BreadthCounts:
    """按 4.4 口径把个股行情汇总为广度。
    - 涨 / 平 / 跌：收盘价与前一交易日收盘价比较；
    - 涨停 / 跌停：收盘价封在按板块限制四舍五入后的涨 / 跌停价（主板 10%，创业板 / 科创板 20%，含 ST）；
    - N / C 开头的新股上市初期无涨跌幅限制，计入涨跌家数但不计入涨 / 跌停；
    - 停牌 / 无成交、北交所已在上游调用方剔除。
    """
    up = flat = down = limit_up = limit_down = 0
    for quote in quotes:
        if quote.price <= 0 or quote.prev_close <= 0 or quote.volume <= 0:
            continue
        if quote.price > quote.prev_close:
            up += 1
        elif quote.price < quote.prev_close:
            down += 1
        else:
            flat += 1
        if quote.is_new_listing:
            continue
        if quote.price == _limit_price(quote.prev_close, quote.limit, 1) and quote.price > quote.prev_close:
            limit_up += 1
        if quote.price == _limit_price(quote.prev_close, quote.limit, -1) and quote.price < quote.prev_close:
            limit_down += 1
    trading = up + flat + down
    if trading <= 0:
        raise SourceError("没有任何有效个股行情（可能上游返回为空或停牌）")
    return BreadthCounts(
        trading_count=trading,
        up=up,
        flat=flat,
        down=down,
        limit_up=limit_up,
        limit_down=limit_down,
    )


# ---------------------------------------------------------------------------
# 指数日线
# ---------------------------------------------------------------------------

TENCENT_KLINE_KEY = "tencent_kline"
TENCENT_KLINE_NAME = "腾讯证券指数日线接口"
TENCENT_KLINE_URL = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get"

EASTMONEY_KLINE_KEY = "eastmoney_kline"
EASTMONEY_KLINE_NAME = "东方财富指数日线接口"
EASTMONEY_KLINE_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get"


def _parse_ascending_date_close(rows: List[Tuple[str, float]], label: str) -> List[Tuple[str, float]]:
    if not rows:
        raise SourceError(f"{label}: empty rows")
    previous = ""
    for date, close in rows:
        try:
            parse_date(date)
        except ValueError as exc:
            raise SourceError(f"{label}: invalid date {date!r}") from exc
        if close is None or not math.isfinite(close) or close <= 0:
            raise SourceError(f"{label}: invalid close at {date}")
        if date <= previous:
            raise SourceError(f"{label}: dates not strictly ascending at {date}")
        previous = date
    return rows


def fetch_tencent_kline(
    client: HttpClient,
    code: str,
    start_date: str,
    end_date: str,
) -> IndexFetchResult:
    query = urlencode(
        {
            "param": f"{code},day,{start_date},{end_date},640,qfq",
        },
        safe=",",
    )
    url = f"{TENCENT_KLINE_URL}?{query}"
    text = client.get(url, headers={"Referer": "https://gu.qq.com/"})
    try:
        payload = json.loads(text)
    except ValueError as exc:
        raise SourceError(f"腾讯日线返回非 JSON: {text[:80]!r}") from exc
    if payload.get("code") != 0:
        raise SourceError(f"腾讯日线返回错误: code={payload.get('code')!r} msg={payload.get('msg')!r}")
    data = payload.get("data")
    node = data.get(code) if isinstance(data, dict) else None
    series = None
    if isinstance(node, dict):
        for key in ("day", "qfqday", "hfqday"):
            if isinstance(node.get(key), list):
                series = node[key]
                break
    if not isinstance(series, list) or not series:
        raise SourceError(f"腾讯日线缺少 {code} 日线序列")
    rows: List[Tuple[str, float]] = []
    for item in series:
        if not isinstance(item, list) or len(item) < 6:
            raise SourceError(f"腾讯日线 {code} 行结构不对")
        date = str(item[0]).strip()
        try:
            close = float(item[2])
        except (TypeError, ValueError) as exc:
            raise SourceError(f"腾讯日线 {code} 收盘价非数字: {item[2]!r}") from exc
        rows.append((date, close))
    rows = _parse_ascending_date_close(rows, f"腾讯日线 {code}")
    return IndexFetchResult(
        rows=rows,
        raw=RawResponse(TENCENT_KLINE_KEY, TENCENT_KLINE_NAME, url, text),
    )


def fetch_eastmoney_kline(
    client: HttpClient,
    code: str,
    start_date: str,
    end_date: str,
) -> IndexFetchResult:
    if code.startswith("sh"):
        secid = f"1.{code[2:]}"
    elif code.startswith("sz"):
        secid = f"0.{code[2:]}"
    else:
        raise SourceError(f"不支持的指数代码: {code}")
    params = {
        "secid": secid,
        "klt": "101",
        "fqt": "0",
        "beg": start_date.replace("-", ""),
        "end": end_date.replace("-", "") if end_date else "20500101",
        "fields1": "f1,f2,f3,f4,f5,f6",
        "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
    }
    url = f"{EASTMONEY_KLINE_URL}?{urlencode(params, safe=',')}"
    text = client.get(
        url,
        headers={"Referer": "https://quote.eastmoney.com/"},
    )
    try:
        payload = json.loads(text)
    except ValueError as exc:
        raise SourceError(f"东财日线返回非 JSON: {text[:80]!r}") from exc
    if payload.get("rc") not in (0, None):
        raise SourceError(f"东财日线返回错误: rc={payload.get('rc')!r}")
    data = payload.get("data")
    if not isinstance(data, dict):
        raise SourceError("东财日线缺少 data")
    expected_code = code[2:]
    if str(data.get("code", "")).zfill(6) != expected_code:
        raise SourceError(f"东财日线代码不匹配: expected {expected_code} got {data.get('code')!r}")
    klines = data.get("klines")
    if not isinstance(klines, list) or not klines:
        raise SourceError(f"东财日线缺少 klines: {code}")
    rows: List[Tuple[str, float]] = []
    for line in klines:
        if not isinstance(line, str):
            raise SourceError("东财日线 kline 非字符串")
        parts = line.split(",")
        if len(parts) < 11:
            raise SourceError(f"东财日线字段不足: {line[:60]!r}")
        try:
            close = float(parts[2])
        except ValueError as exc:
            raise SourceError(f"东财日线收盘价非数字: {parts[2]!r}") from exc
        rows.append((parts[0].strip(), close))
    rows = _parse_ascending_date_close(rows, f"东财日线 {code}")
    return IndexFetchResult(
        rows=rows,
        raw=RawResponse(EASTMONEY_KLINE_KEY, EASTMONEY_KLINE_NAME, url, text),
    )


# ---------------------------------------------------------------------------
# 市场广度
# ---------------------------------------------------------------------------

TENCENT_RANK_KEY = "tencent_rank_snapshot"
TENCENT_RANK_NAME = "腾讯证券沪深 A 股榜单快照（收盘）"
TENCENT_RANK_URL = "https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList"

EASTMONEY_CLIST_KEY = "eastmoney_clist_snapshot"
EASTMONEY_CLIST_NAME = "东方财富沪深 A 股全市场快照（收盘）"
EASTMONEY_CLIST_URL = "https://push2.eastmoney.com/api/qt/clist/get"


def _tencent_limit(stock_type: str) -> Decimal:
    if stock_type in ("GP-A-CYB", "GP-A-KCB"):
        return Decimal("0.20")
    return Decimal("0.10")


def _parse_tencent_rank_rows(rows: List[Dict[str, Any]]) -> List[StockQuote]:
    quotes: List[StockQuote] = []
    for row in rows:
        if not isinstance(row, dict):
            raise SourceError("腾讯榜单行不是对象")
        stock_type = str(row.get("stock_type") or "")
        if stock_type not in ("GP-A", "GP-A-CYB", "GP-A-KCB"):
            # GP 是北交所；不在沪深广度的统计范围内。
            continue
        code = str(row.get("code") or "").strip()
        if code.startswith("bj"):
            continue
        name = str(row.get("name") or "").strip()
        price = _to_decimal(row.get("zxj"))
        change = _to_decimal(row.get("zd"))
        volume = _to_decimal(row.get("volume"))
        if price is None or change is None or volume is None:
            continue
        prev_close = price - change
        quotes.append(
            StockQuote(
                code=code,
                name=name,
                price=price,
                prev_close=prev_close,
                volume=volume,
                limit=_tencent_limit(stock_type),
            )
        )
    return quotes


def fetch_tencent_rank(client: HttpClient) -> BreadthFetchResult:
    page_size = 200
    pages_raw: List[Any] = []
    collected: List[Dict[str, Any]] = []
    seen_codes = set()
    offset = 0
    total: Optional[int] = None
    for _ in range(100):
        query = urlencode(
            {
                "_appver": "11.17.0",
                "board_code": "aStock",
                "sort_type": "PriceRatio",
                "direct": "down",
                "offset": str(offset),
                "count": str(page_size),
            }
        )
        url = f"{TENCENT_RANK_URL}?{query}"
        text = client.get(url, headers={"Referer": "https://stockapp.finance.qq.com/"})
        try:
            payload = json.loads(text)
        except ValueError as exc:
            raise SourceError(f"腾讯榜单返回非 JSON: {text[:80]!r}") from exc
        if payload.get("code") != 0:
            raise SourceError(f"腾讯榜单返回错误: {payload.get('msg')!r}")
        data = payload.get("data")
        if not isinstance(data, dict):
            raise SourceError("腾讯榜单缺少 data")
        if total is None:
            raw_total = data.get("total")
            if not isinstance(raw_total, int) or isinstance(raw_total, bool) or raw_total <= 0:
                raise SourceError(f"腾讯榜单 total 非正整数: {raw_total!r}")
            total = raw_total
        rank_list = data.get("rank_list")
        if not isinstance(rank_list, list):
            raise SourceError("腾讯榜单缺少 rank_list")
        pages_raw.append(payload)
        for item in rank_list:
            if not isinstance(item, dict):
                raise SourceError("腾讯榜单行不是对象")
            code = str(item.get("code") or "")
            if code and code in seen_codes:
                continue
            if code:
                seen_codes.add(code)
            collected.append(item)
        offset += len(rank_list)
        if not rank_list or offset >= total:
            break
    else:
        raise SourceError("腾讯榜单分页超过上限")

    if total is None or len(collected) != total:
        raise SourceError(f"腾讯榜单覆盖不完整: total={total} collected={len(collected)}")
    quotes = _parse_tencent_rank_rows(collected)
    counts = count_quotes(quotes)
    raw_payload = json.dumps(
        {"url": TENCENT_RANK_URL, "pages": pages_raw},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return BreadthFetchResult(
        counts=counts,
        raw=RawResponse(TENCENT_RANK_KEY, TENCENT_RANK_NAME, TENCENT_RANK_URL, raw_payload),
    )


def _eastmoney_limit(code: str) -> Decimal:
    if code.startswith(("300", "301", "688", "689")):
        return Decimal("0.20")
    return Decimal("0.10")


def fetch_eastmoney_clist(client: HttpClient) -> BreadthFetchResult:
    page_size = 200
    pages_raw: List[Any] = []
    collected: List[Dict[str, Any]] = []
    seen_codes = set()
    total: Optional[int] = None
    page = 1
    for _ in range(100):
        # 保留 API 需要的逗号 / 冒号 / 加号，不额外转义。
        url = (
            f"{EASTMONEY_CLIST_URL}?pn={page}&pz={page_size}&po=1&np=1"
            "&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f12"
            "&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23"
            "&fields=f2,f3,f5,f12,f13,f14,f15,f16,f18"
        )
        text = client.get(url, headers={"Referer": "https://quote.eastmoney.com/"})
        try:
            payload = json.loads(text)
        except ValueError as exc:
            raise SourceError(f"东财快照返回非 JSON: {text[:80]!r}") from exc
        if payload.get("rc") != 0:
            raise SourceError(f"东财快照返回错误: rc={payload.get('rc')!r}")
        data = payload.get("data")
        if not isinstance(data, dict):
            raise SourceError("东财快照缺少 data")
        if total is None:
            raw_total = data.get("total")
            if not isinstance(raw_total, int) or isinstance(raw_total, bool) or raw_total <= 0:
                raise SourceError(f"东财快照 total 非正整数: {raw_total!r}")
            total = raw_total
        diff = data.get("diff")
        if not isinstance(diff, list):
            raise SourceError("东财快照缺少 diff")
        pages_raw.append(payload)
        for item in diff:
            if not isinstance(item, dict):
                raise SourceError("东财快照行不是对象")
            code = str(item.get("f12") or "")
            if code and code in seen_codes:
                continue
            if code:
                seen_codes.add(code)
            collected.append(item)
        if not diff or page * page_size >= total:
            break
        page += 1
    else:
        raise SourceError("东财快照分页超过上限")

    if total is None or len(collected) != total:
        raise SourceError(f"东财快照覆盖不完整: total={total} collected={len(collected)}")

    quotes: List[StockQuote] = []
    for row in collected:
        code = str(row.get("f12") or "").strip()
        if not code or code.startswith(("4", "8", "92")):
            continue
        name = str(row.get("f14") or "").strip()
        price = _to_decimal(row.get("f2"))
        prev_close = _to_decimal(row.get("f18"))
        volume = _to_decimal(row.get("f5"))
        if price is None or prev_close is None or volume is None:
            continue
        quotes.append(
            StockQuote(
                code=code,
                name=name,
                price=price,
                prev_close=prev_close,
                volume=volume,
                limit=_eastmoney_limit(code),
            )
        )
    counts = count_quotes(quotes)
    raw_payload = json.dumps(
        {"url": EASTMONEY_CLIST_URL, "pages": pages_raw},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return BreadthFetchResult(
        counts=counts,
        raw=RawResponse(EASTMONEY_CLIST_KEY, EASTMONEY_CLIST_NAME, EASTMONEY_CLIST_URL, raw_payload),
    )


# ---------------------------------------------------------------------------
# 聚变智研恐贪最新值
# ---------------------------------------------------------------------------

FEAR_GREED_PRIMARY_KEY = "fusionintel_public"
FEAR_GREED_PRIMARY_NAME = "聚变智研 FusionIntel 公共接口"
FEAR_GREED_SOURCE_URL = "https://fusionintel.net/docs"
FEAR_GREED_PUBLIC_URL = "https://api.fusionintel.net/v1/public/feargreed/a_stock_macro/latest"


@dataclass
class FearGreedSource:
    key: str
    name: str
    url: str


def default_fear_greed_sources() -> List[FearGreedSource]:
    """主源为聚变智研公开接口；可选镜像通过环境变量 FEAR_GREED_FALLBACK_URL 配置。
    不自动切到韭圈儿等不同口径来源，避免数值混用。
    """
    sources = [FearGreedSource(FEAR_GREED_PRIMARY_KEY, FEAR_GREED_PRIMARY_NAME, FEAR_GREED_PUBLIC_URL)]
    mirror = os.environ.get("FEAR_GREED_FALLBACK_URL", "").strip()
    if mirror:
        sources.append(
            FearGreedSource(
                "fusionintel_mirror",
                "聚变智研 FusionIntel 镜像接口",
                mirror,
            )
        )
    return sources


def fetch_fear_greed(client: HttpClient, source: FearGreedSource) -> FearGreedData:
    text = client.get(source.url)
    try:
        payload = json.loads(text)
    except ValueError as exc:
        raise SourceError(f"恐贪接口返回非 JSON: {text[:80]!r}") from exc
    if not isinstance(payload, dict):
        raise SourceError("恐贪接口响应不是对象")
    if payload.get("code") != "shi_feargreedindex" or payload.get("category") != "a_stock_macro":
        raise SourceError(
            f"恐贪接口代码 / 分类不对: code={payload.get('code')!r} category={payload.get('category')!r}"
        )
    raw_date = payload.get("latest_date")
    if not isinstance(raw_date, str):
        raise SourceError("恐贪接口缺 latest_date")
    try:
        date = parse_date(raw_date)
    except ValueError as exc:
        raise SourceError(f"恐贪接口日期非法: {raw_date!r}") from exc
    if payload.get("is_stale") is True:
        raise SourceError("恐贪接口标记数据已过期（is_stale=true）")
    value = payload.get("feargreed_index")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SourceError(f"恐贪读数非数字: {value!r}")
    if not math.isfinite(float(value)) or not 0 <= float(value) <= 100:
        raise SourceError(f"恐贪读数超出 0–100: {value!r}")
    label = payload.get("sentiment_label")
    if not isinstance(label, str) or not label.strip():
        raise SourceError("恐贪接口缺状态文字 sentiment_label")
    price = payload.get("price")
    price_value: Optional[float] = None
    if price is not None:
        if isinstance(price, bool) or not isinstance(price, (int, float)) or not math.isfinite(float(price)) or price <= 0:
            raise SourceError(f"恐贪接口价格非法: {price!r}")
        price_value = float(price)
    return FearGreedData(
        value=round(float(value), 2),
        status=label.strip(),
        date=date,
        price=price_value,
        raw=RawResponse(source.key, source.name, source.url, text),
    )


# ---------------------------------------------------------------------------
# 交易日期探针（不用工作日替代交易日）
# ---------------------------------------------------------------------------

TENCENT_QUOTE_URL = "https://qt.gtimg.cn/q=sh000001"
_TENCENT_QUOTE_RE = re.compile(r'v_sh000001="([^"]*)"')
_TIMESTAMP_RE = re.compile(r"^(20\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$")


def fetch_trade_probe(client: HttpClient) -> TradeProbe:
    text = client.get(TENCENT_QUOTE_URL, headers={"Referer": "https://gu.qq.com/"}, encoding="gb18030")
    match = _TENCENT_QUOTE_RE.search(text)
    if not match:
        raise SourceError("腾讯行情快照缺少 sh000001 数据")
    fields = match.group(1).split("~")
    for field in fields:
        ts = _TIMESTAMP_RE.match(field.strip())
        if not ts:
            continue
        year, month, day, hour, minute, second = (int(part) for part in ts.groups())
        timestamp = f"{year:04d}-{month:02d}-{day:02d} {hour:02d}:{minute:02d}:{second:02d}"
        try:
            date = parse_date(f"{year:04d}-{month:02d}-{day:02d}")
        except ValueError as exc:
            raise SourceError(f"腾讯行情快照时间戳日期非法: {timestamp}") from exc
        closed = (hour, minute, second) >= (15, 0, 0)
        return TradeProbe(date=date, timestamp=timestamp, closed=closed)
    raise SourceError("腾讯行情快照缺少时间戳")


# 主源 / 备源顺序（主源失败或校验不过时自动切换）
def index_sources(code: str) -> List[Tuple[str, Any]]:
    return [
        ("tencent", lambda client, start, end: fetch_tencent_kline(client, code, start, end)),
        ("eastmoney", lambda client, start, end: fetch_eastmoney_kline(client, code, start, end)),
    ]


def breadth_sources() -> List[Tuple[str, Any]]:
    return [
        ("tencent", fetch_tencent_rank),
        ("eastmoney", fetch_eastmoney_clist),
    ]
