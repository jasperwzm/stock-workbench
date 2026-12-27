"""极简 HTTP 获取层：只用标准库，失败统一抛 SourceError，便于适配器切换备源。"""
from __future__ import annotations

import time
import urllib.error
import urllib.request
from typing import Dict, Optional


class SourceError(RuntimeError):
    """数据源不可用、响应格式不对或基本字段不合法。"""


DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)


class HttpClient:
    def __init__(
        self,
        timeout: float = 15.0,
        attempts: int = 2,
        backoff: float = 0.4,
        sleep=time.sleep,
    ) -> None:
        self.timeout = timeout
        self.attempts = max(1, attempts)
        self.backoff = backoff
        self._sleep = sleep

    def get(
        self,
        url: str,
        headers: Optional[Dict[str, str]] = None,
        encoding: str = "utf-8",
    ) -> str:
        merged = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "*/*",
            "Connection": "close",
        }
        if headers:
            merged.update(headers)

        last_err: Optional[Exception] = None
        for attempt in range(self.attempts):
            try:
                request = urllib.request.Request(url, headers=merged)
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    body = response.read()
                    status = getattr(response, "status", 200)
                if status < 200 or status >= 300:
                    raise SourceError(f"HTTP {status}")
                return body.decode(encoding)
            except SourceError as exc:
                last_err = exc
            except (urllib.error.URLError, urllib.error.HTTPError, OSError, TimeoutError) as exc:
                last_err = exc
            if attempt + 1 < self.attempts:
                self._sleep(self.backoff * (attempt + 1))
        raise SourceError(f"请求失败 {url}: {last_err}")
