"""行情数据 R2 存储适配器（独立桶 + MARKET_R2_* 凭据）。

复用 `scripts.backup.store.R2Store` 的 S3 API 封装，但使用独立环境变量前缀，
避免行情数据与内容 / D1 备份共用桶或密钥。离线测试注入内存 FakeStore，不依赖 boto3。
"""
from __future__ import annotations

import os
from typing import Dict, List, Optional, Sequence

from scripts.backup.store import R2Store

try:  # Python 3.8+ typing.Protocol
    from typing import Protocol as _Protocol
except ImportError:  # pragma: no cover
    _Protocol = object  # type: ignore

MARKET_ENV_PREFIX = "MARKET_R2_"


class MarketStore(_Protocol):
    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        ...

    def get_bytes(self, key: str) -> Optional[bytes]:
        ...

    def list_keys(self, prefix: str) -> List[str]:
        ...


def market_env_configured(env: Optional[Dict[str, str]] = None) -> bool:
    values = env if env is not None else os.environ
    return any(
        values.get(f"{MARKET_ENV_PREFIX}{name}", "").strip()
        for name in ("ACCOUNT_ID", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY", "BUCKET_NAME")
    )


def market_store_from_env(env: Optional[Dict[str, str]] = None) -> R2Store:
    """按 MARKET_R2_* 环境变量构造独立桶的 R2Store；缺项时抛出可读错误。"""
    return R2Store.from_env(env, env_prefix=MARKET_ENV_PREFIX)
