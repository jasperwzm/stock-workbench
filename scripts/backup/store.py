"""R2 对象存储适配器。

生产实现按需导入 boto3，避免本地离线测试依赖网络或 SDK；测试用同样的
put_bytes / list_keys / delete_keys 接口的内存实现。
"""
from __future__ import annotations

import os
from typing import Any, Dict, List, Optional, Sequence

try:  # Python 3.8+ typing.Protocol
    from typing import Protocol as _Protocol
except ImportError:  # pragma: no cover
    _Protocol = object  # type: ignore


class BackupStore(_Protocol):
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

    def delete_keys(self, keys: Sequence[str]) -> None:
        ...


class R2Store:
    """Cloudflare R2（S3 API）最小封装。"""

    def __init__(self, client: Any, bucket_name: str) -> None:
        self.client = client
        self.bucket_name = bucket_name

    @classmethod
    def from_env(
        cls,
        env: Optional[Dict[str, str]] = None,
        *,
        env_prefix: str = "R2_",
    ) -> "R2Store":
        values = env if env is not None else os.environ
        account_name = f"{env_prefix}ACCOUNT_ID"
        access_name = f"{env_prefix}ACCESS_KEY_ID"
        secret_name = f"{env_prefix}SECRET_ACCESS_KEY"
        bucket_key = f"{env_prefix}BUCKET_NAME"
        endpoint_name = f"{env_prefix}ENDPOINT_URL"
        account = values.get(account_name, "").strip()
        access_key = values.get(access_name, "").strip()
        secret_key = values.get(secret_name, "").strip()
        bucket_name = values.get(bucket_key, "").strip()
        missing = [
            name
            for name, value in (
                (account_name, account),
                (access_name, access_key),
                (secret_name, secret_key),
                (bucket_key, bucket_name),
            )
            if not value
        ]
        if missing:
            raise RuntimeError("缺少 R2 配置: " + ", ".join(missing))
        try:
            import boto3  # type: ignore
        except ImportError as exc:  # pragma: no cover - 仅在未安装 requirements 时出现
            raise RuntimeError("缺少 boto3，请先安装 scripts/requirements.txt") from exc
        endpoint = values.get(endpoint_name, "").strip() or (
            f"https://{account}.r2.cloudflarestorage.com"
        )
        client = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name="auto",
        )
        return cls(client, bucket_name)

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        self.client.put_object(
            Bucket=self.bucket_name,
            Key=key,
            Body=data,
            ContentType=content_type,
        )

    def get_bytes(self, key: str) -> Optional[bytes]:
        try:
            response = self.client.get_object(Bucket=self.bucket_name, Key=key)
        except Exception as exc:
            code = getattr(exc, "response", {}).get("Error", {}).get("Code") if hasattr(exc, "response") else None
            if code in ("NoSuchKey", "404"):
                return None
            raise
        body = response.get("Body")
        if body is None:
            return b""
        return body.read()

    def list_keys(self, prefix: str) -> List[str]:
        keys: List[str] = []
        token: Optional[str] = None
        while True:
            kwargs: Dict[str, Any] = {"Bucket": self.bucket_name, "Prefix": prefix}
            if token:
                kwargs["ContinuationToken"] = token
            page = self.client.list_objects_v2(**kwargs)
            for item in page.get("Contents") or []:
                key = item.get("Key")
                if isinstance(key, str):
                    keys.append(key)
            if not page.get("IsTruncated"):
                break
            token = page.get("NextContinuationToken")
            if not token:
                break
        return keys

    def delete_keys(self, keys: Sequence[str]) -> None:
        batch: List[Dict[str, str]] = [{"Key": key} for key in keys if key]
        for start in range(0, len(batch), 1000):
            chunk = batch[start : start + 1000]
            if not chunk:
                continue
            self.client.delete_objects(
                Bucket=self.bucket_name,
                Delete={"Objects": chunk, "Quiet": True},
            )
