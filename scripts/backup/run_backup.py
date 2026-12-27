#!/usr/bin/env python3
"""R2 自动备份入口（日备 content / D1 + 月全量包 + 保留策略 + 状态）。

生产由 .github/workflows/backup.yml 调用：
    python3 -m scripts.backup.run_backup --date 2026-12-27 --d1-file /tmp/d1.sql

规则：
- 每日上传 daily/content/YYYY-MM-DD.zip（content/ 全部文件 + 元数据）、
  daily/d1/YYYY-MM-DD.sql（D1 导出）；每月全量包 monthly/full-YYYY-MM.zip
  （content/ + data/snapshots + data/schema + D1 导出 + 版本信息）按月份覆盖。
- 保留：content 日备 30 份、D1 日备 30 份、月全量包 12 份；只清理匹配规则且
  位于本脚本前缀下的对象，不碰 R2 上其它文件。上传全部成功后才执行清理。
- 每次运行都写 status/latest.json（含失败）；失败时保留旧备份，进程退出码 1，
  不会把失败默默当作成功。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .archive import (
    BACKUP_SCHEMA_VERSION,
    build_content_archive,
    build_monthly_archive,
    collect_app_info,
)
from .store import BackupStore, R2Store

CONTENT_DAILY_PREFIX = "daily/content/"
D1_DAILY_PREFIX = "daily/d1/"
MONTHLY_PREFIX = "monthly/"
STATUS_KEY = "status/latest.json"

DATE_KEY_PART = r"(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))"
MONTH_KEY_PART = r"(\d{4}-(?:0[1-9]|1[0-2]))"
CONTENT_KEY_RE = re.compile(rf"^daily/content/{DATE_KEY_PART}\.zip$")
D1_KEY_RE = re.compile(rf"^daily/d1/{DATE_KEY_PART}\.sql$")
MONTHLY_KEY_RE = re.compile(rf"^monthly/full-{MONTH_KEY_PART}\.zip$")

KEEP_DAILY_CONTENT = 30
KEEP_DAILY_D1 = 30
KEEP_MONTHLY = 12

SHANGHAI_TZ = dt.timezone(dt.timedelta(hours=8))


def content_key(date: str) -> str:
    return f"daily/content/{date}.zip"


def d1_key(date: str) -> str:
    return f"daily/d1/{date}.sql"


def monthly_key(date: str) -> str:
    return f"monthly/full-{date[:7]}.zip"


def _iso(now: Optional[dt.datetime] = None) -> str:
    value = now or dt.datetime.now(dt.timezone.utc)
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def today_shanghai(now: Optional[dt.datetime] = None) -> str:
    value = now or dt.datetime.now(dt.timezone.utc)
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(SHANGHAI_TZ).date().isoformat()


def validate_date(value: str) -> str:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value or ""):
        raise ValueError(f"备份日期不合法（应为 YYYY-MM-DD）: {value!r}")
    try:
        dt.date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"备份日期不存在: {value!r}") from exc
    return value


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8")


def prune_keys(store: BackupStore, prefix: str, pattern: "re.Pattern[str]", keep: int) -> Dict[str, Any]:
    """只保留按 key 中日期 / 月份排序最新 keep 份；匹配不到模式的 key 永不删除。"""
    if keep < 1:
        raise ValueError("保留份数必须 >= 1")
    keys = sorted(key for key in store.list_keys(prefix) if pattern.fullmatch(key))
    stale = keys[:-keep] if len(keys) > keep else []
    if stale:
        store.delete_keys(stale)
    return {"kept": min(len(keys), keep), "deleted": stale}


def _write_status(store: BackupStore, status: Dict[str, Any]) -> None:
    store.put_bytes(STATUS_KEY, _json_bytes(status), content_type="application/json")


def record_failure(
    store: BackupStore,
    *,
    date: str,
    error: str,
    now: Optional[dt.datetime] = None,
    failed_step: str = "workflow",
) -> Dict[str, Any]:
    stamp = _iso(now)
    status: Dict[str, Any] = {
        "schemaVersion": BACKUP_SCHEMA_VERSION,
        "backupDate": date,
        "startedAt": stamp,
        "finishedAt": stamp,
        "ok": False,
        "failedStep": failed_step,
        "error": error,
    }
    try:
        _write_status(store, status)
    except Exception as exc:  # pragma: no cover - 存储不可用时只能让工作流失败
        print(f"[backup] 写入失败状态也失败: {exc}", file=sys.stderr)
    return status


def record_workflow_failure(
    store: BackupStore, *, date: str, error: str
) -> Dict[str, Any]:
    """工作流失败兜底：若脚本已写入同一天的详细失败状态，则不覆盖具体阶段与原因。"""
    try:
        raw = store.get_bytes(STATUS_KEY)
        if raw:
            existing = json.loads(raw.decode("utf-8"))
            if (
                isinstance(existing, dict)
                and existing.get("backupDate") == date
                and existing.get("ok") is False
            ):
                return existing
    except Exception:
        pass
    return record_failure(store, date=date, error=error, failed_step="workflow")


def run_backup(
    store: BackupStore,
    *,
    date: str,
    repo_root: Path,
    d1_file: Path,
    now: Optional[dt.datetime] = None,
    app_info: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    started_at = _iso(now)
    created_at = started_at
    step = "validate"
    base_status: Dict[str, Any] = {
        "schemaVersion": BACKUP_SCHEMA_VERSION,
        "backupDate": date,
        "startedAt": started_at,
        "finishedAt": started_at,
        "ok": False,
    }
    try:
        date = validate_date(date)
        repo_root = Path(repo_root)
        content_dir = repo_root / "content"
        if not content_dir.is_dir():
            raise RuntimeError(f"找不到 content 目录: {content_dir}")
        d1_path = Path(d1_file)
        if not d1_path.is_file():
            raise RuntimeError(f"找不到 D1 导出文件: {d1_path}")
        d1_bytes = d1_path.read_bytes()
        if not d1_bytes.strip():
            raise RuntimeError("D1 导出文件为空")
        app = dict(app_info) if app_info is not None else collect_app_info(repo_root)

        step = "build"
        content_archive, content_meta = build_content_archive(
            repo_root=repo_root, date=date, created_at=created_at, app_info=app
        )
        monthly_archive, monthly_meta = build_monthly_archive(
            repo_root=repo_root,
            date=date,
            created_at=created_at,
            d1_bytes=d1_bytes,
            app_info=app,
        )

        content_obj_key = content_key(date)
        d1_obj_key = d1_key(date)
        monthly_obj_key = monthly_key(date)

        step = "upload-content"
        store.put_bytes(content_obj_key, content_archive, content_type="application/zip")
        step = "upload-d1"
        store.put_bytes(
            d1_obj_key,
            d1_bytes,
            content_type="application/sql; charset=utf-8",
        )
        step = "upload-monthly"
        store.put_bytes(monthly_obj_key, monthly_archive, content_type="application/zip")

        step = "retention"
        prune_content = prune_keys(store, CONTENT_DAILY_PREFIX, CONTENT_KEY_RE, KEEP_DAILY_CONTENT)
        prune_d1 = prune_keys(store, D1_DAILY_PREFIX, D1_KEY_RE, KEEP_DAILY_D1)
        prune_monthly = prune_keys(store, MONTHLY_PREFIX, MONTHLY_KEY_RE, KEEP_MONTHLY)

        finished_at = _iso()
        status: Dict[str, Any] = {
            "schemaVersion": BACKUP_SCHEMA_VERSION,
            "backupDate": date,
            "startedAt": started_at,
            "finishedAt": finished_at,
            "ok": True,
            "failedStep": None,
            "error": None,
            "app": app,
            "latest": {
                "content": {
                    "key": content_obj_key,
                    "size": len(content_archive),
                    "fileCount": content_meta.get("fileCount", 0),
                },
                "d1": {
                    "key": d1_obj_key,
                    "size": len(d1_bytes),
                },
                "monthly": {
                    "key": monthly_obj_key,
                    "size": len(monthly_archive),
                    "contentFileCount": monthly_meta.get("contentFileCount", 0),
                    "dataFileCount": monthly_meta.get("dataFileCount", 0),
                },
            },
            "retention": {
                "contentDaily": prune_content,
                "d1Daily": prune_d1,
                "monthly": prune_monthly,
            },
        }
        step = "status"
        _write_status(store, status)
        return status
    except Exception as exc:
        message = str(exc) or exc.__class__.__name__
        finished_at = _iso()
        failure: Dict[str, Any] = {
            **base_status,
            "finishedAt": finished_at,
            "ok": False,
            "failedStep": step,
            "error": message,
        }
        try:
            _write_status(store, failure)
        except Exception as status_exc:
            print(f"[backup] 写入失败状态失败: {status_exc}", file=sys.stderr)
        print(f"[backup] 备份失败（{step}）: {message}", file=sys.stderr)
        return failure


def _store_from_env() -> BackupStore:
    return R2Store.from_env()


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="R2 日备 / 月备与保留策略")
    parser.add_argument(
        "--date",
        default=os.environ.get("BACKUP_DATE", "").strip() or today_shanghai(),
        help="备份日期 YYYY-MM-DD（默认 Asia/Shanghai 当天）",
    )
    parser.add_argument(
        "--repo-root",
        default=os.environ.get("BACKUP_REPO_ROOT", "").strip() or str(Path.cwd()),
        help="仓库根目录（含 content/ 与 data/）",
    )
    parser.add_argument(
        "--d1-file",
        default="",
        help="wrangler d1 export 输出的 SQL 文件路径",
    )
    parser.add_argument(
        "--fail-status",
        default="",
        metavar="ERROR",
        help="只写入 ok=false 的 status/latest.json（GitHub Actions 失败兜底步骤用）",
    )
    args = parser.parse_args(argv)

    try:
        store = _store_from_env()
    except Exception as exc:
        print(f"[backup] 无法连接 R2: {exc}", file=sys.stderr)
        return 1

    if args.fail_status:
        try:
            date = validate_date(args.date)
        except ValueError as exc:
            print(f"[backup] {exc}", file=sys.stderr)
            return 1
        record_workflow_failure(store, date=date, error=args.fail_status)
        return 0

    if not args.d1_file:
        try:
            date = validate_date(args.date)
        except ValueError:
            date = args.date
        record_failure(store, date=date, error="缺少 --d1-file（D1 导出可能未完成）", failed_step="workflow")
        print("[backup] 缺少 --d1-file；已记录失败状态", file=sys.stderr)
        return 1

    result = run_backup(
        store,
        date=args.date,
        repo_root=Path(args.repo_root),
        d1_file=Path(args.d1_file),
    )
    if not result.get("ok"):
        return 1

    latest = result["latest"]
    print(
        "[backup] 成功："
        f"{latest['content']['key']}（{latest['content']['size']} bytes）、"
        f"{latest['d1']['key']}（{latest['d1']['size']} bytes）、"
        f"{latest['monthly']['key']}（{latest['monthly']['size']} bytes）"
    )
    print(
        "[backup] 保留数量："
        f"content={result['retention']['contentDaily']['kept']}，"
        f"d1={result['retention']['d1Daily']['kept']}，"
        f"monthly={result['retention']['monthly']['kept']}"
    )
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
