#!/usr/bin/env python3
"""阶段二备份恢复（2D-2）。

由 .github/workflows/restore.yml 手动触发：
- --mode preview：只校验目标备份、兼容性并输出恢复计划，不修改任何数据；
- --mode restore --confirm RESTORE：校验、输出计划并二次确认后执行恢复。

安全顺序：
1. 只读校验归档清单 / 逐文件 sha256 / D1 SQL 本地可导入 / 与当前 Worker 迁移兼容；
2. 打印恢复计划（备份时间、文件数、校验摘要、应用 / D1 版本、将覆盖范围）；
3. 恢复任何数据前先导出当前 D1 并上传恢复前安全备份，必须成功才继续；
4. 先把 D1 恢复 SQL（含 generation 递增、清空登录会话）交给 D1 原子导入并校验，
   再把 content 快照以单个 Git 提交推送到 main；任一步失败则回滚 D1 到恢复前状态。
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from .archive import (
    BACKUP_SCHEMA_VERSION,
    build_monthly_archive,
    collect_app_info,
)
from .run_backup import (
    MONTHLY_PREFIX,
    today_shanghai,
)
from .store import BackupStore

CONFIRM_TOKEN = "RESTORE"
PRE_RESTORE_PREFIX = "pre-restore/"
PRE_RESTORE_LATEST_KEY = "pre-restore/latest.json"
MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024
MAX_ZIP_ENTRIES = 5000

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MONTH_RE = re.compile(r"^\d{4}-(?:0[1-9]|1[0-2])$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
CONTENT_KEY_RE = re.compile(
    r"^daily/content/(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\.zip$"
)
MONTHLY_KEY_RE = re.compile(r"^monthly/full-(\d{4}-(?:0[1-9]|1[0-2]))\.zip$")
PRE_RESTORE_KEY_RE = re.compile(r"^pre-restore/full-(\d{8}T\d{6}Z)(?:-(\d+))?\.zip$")

TX_CONTROL_RE = re.compile(
    r"^(?:BEGIN(?:\s+(?:TRANSACTION|DEFERRED|IMMEDIATE|EXCLUSIVE))?"
    r"|COMMIT(?:\s+TRANSACTION)?"
    r"|END(?:\s+TRANSACTION)?"
    r"|ROLLBACK(?:\s+TRANSACTION)?"
    r"|SAVEPOINT\b.*"
    r"|RELEASE\b.*)$",
    re.IGNORECASE | re.DOTALL,
)
ALLOWED_PRAGMA_RE = re.compile(r"^PRAGMA\s+(?:foreign_keys|defer_foreign_keys)\b", re.IGNORECASE)
ALLOWED_STATEMENTS = {"CREATE", "INSERT", "REPLACE", "UPDATE", "DELETE"}


class RestoreError(RuntimeError):
    """恢复流程中可向操作者解释的失败；出现时不得静默当作成功。"""


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _iso_utc(value: dt.datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_now(value: Optional[str]) -> dt.datetime:
    if not value:
        return dt.datetime.now(dt.timezone.utc)
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError as exc:
        raise RestoreError(f"--now 不是合法的 ISO 8601 时间: {value!r}") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def validate_date(value: Optional[str]) -> str:
    text = (value or "").strip()
    if not DATE_RE.fullmatch(text):
        raise RestoreError(f"目标日期不合法（应为 YYYY-MM-DD）: {value!r}")
    try:
        dt.date.fromisoformat(text)
    except ValueError as exc:
        raise RestoreError(f"目标日期不存在: {value!r}") from exc
    return text


def validate_month(value: Optional[str]) -> str:
    text = (value or "").strip()
    if not MONTH_RE.fullmatch(text):
        raise RestoreError(f"目标月份不合法（应为 YYYY-MM）: {value!r}")
    year, month = int(text[:4]), int(text[5:7])
    if year < 2000 or month < 1 or month > 12:
        raise RestoreError(f"目标月份不合法: {value!r}")
    return text


def _safe_rel_path(name: str) -> str:
    if not name or name.startswith("/") or "\\" in name or "\x00" in name:
        raise RestoreError(f"归档包含不安全的路径: {name!r}")
    parts = name.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise RestoreError(f"归档包含不安全的路径: {name!r}")
    return name


def _parse_json_object(data: bytes, label: str) -> Dict[str, Any]:
    try:
        value = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise RestoreError(f"{label} 不是合法 JSON，备份可能已损坏") from exc
    if not isinstance(value, dict):
        raise RestoreError(f"{label} 格式不正确，备份可能已损坏")
    return value


@dataclass
class BackupBundle:
    archive_key: str
    source_kind: str  # daily | monthly
    archive_kind: str
    backup_date: str
    created_at: str
    meta: Dict[str, Any]
    app: Dict[str, Any]
    content_files: Dict[str, bytes]
    data_file_count: int
    d1_sql: bytes
    d1_sha256: str
    d1_source: str
    archive_sha256: str
    archive_size: int
    content_sha256: str = ""


@dataclass
class D1Inspection:
    statements: List[str]
    tables: List[str]
    views: List[str]
    triggers: List[str]
    row_counts: Dict[str, int]
    generation: int
    sha256: str = ""

    def objects(self) -> List[Tuple[str, str]]:
        return (
            [("trigger", name) for name in self.triggers]
            + [("view", name) for name in self.views]
            + [("table", name) for name in self.tables]
        )


def validate_metadata_app(meta: Dict[str, Any], label: str = "backup-meta.json") -> Dict[str, Any]:
    app = meta.get("app")
    if not isinstance(app, dict):
        raise RestoreError(f"{label} 缺少应用版本信息（app），无法判断兼容性")
    migrations = app.get("d1Migrations")
    if not isinstance(migrations, list) or not all(isinstance(item, str) and item for item in migrations):
        raise RestoreError(f"{label} 缺少 D1 迁移版本标识（app.d1Migrations）")
    schema_version = app.get("d1SchemaVersion")
    if not isinstance(schema_version, int) or isinstance(schema_version, bool) or schema_version != len(migrations):
        raise RestoreError(f"{label} 中的 D1 迁移数量与版本标识不一致")
    for key in ("version", "commit"):
        value = app.get(key)
        if not isinstance(value, str) or not value.strip():
            raise RestoreError(f"{label} 缺少应用版本字段 app.{key}")
    tag = app.get("tag")
    if tag is not None and not isinstance(tag, str):
        raise RestoreError(f"{label} 的 app.tag 格式不正确")
    return app


def _validate_manifest_entries(meta: Dict[str, Any], allowed_prefixes: Sequence[str], label: str) -> Dict[str, Dict[str, Any]]:
    files = meta.get("files")
    if not isinstance(files, list):
        raise RestoreError(f"{label} 缺少文件清单（files）")
    file_count = meta.get("fileCount")
    if not isinstance(file_count, int) or isinstance(file_count, bool) or file_count != len(files):
        raise RestoreError(f"{label} 的文件数与清单不一致（fileCount={file_count!r}, files={len(files)}）")
    manifest: Dict[str, Dict[str, Any]] = {}
    for item in files:
        if not isinstance(item, dict):
            raise RestoreError(f"{label} 的文件清单条目格式不正确")
        path = item.get("path")
        size = item.get("size")
        sha = item.get("sha256")
        if not isinstance(path, str):
            raise RestoreError(f"{label} 的文件清单缺少路径")
        _safe_rel_path(path)
        if not any(path.startswith(prefix) for prefix in allowed_prefixes):
            raise RestoreError(f"备份清单包含范围外的文件: {path!r}")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            raise RestoreError(f"备份清单中 {path} 的大小不合法")
        if not isinstance(sha, str) or not HEX64_RE.fullmatch(sha):
            raise RestoreError(f"备份清单中 {path} 的 sha256 不合法")
        if path in manifest:
            raise RestoreError(f"备份清单包含重复路径: {path}")
        manifest[path] = {"path": path, "size": size, "sha256": sha}
    return manifest


def resolve_target(
    store: BackupStore,
    *,
    target: str,
    date: Optional[str] = None,
    month: Optional[str] = None,
) -> Tuple[str, Optional[str], str, Optional[str], Optional[str]]:
    """返回 archive_key, daily_d1_key, source_kind, expected_date, expected_month。"""
    if target == "latest":
        try:
            keys = store.list_keys(MONTHLY_PREFIX)
        except Exception as exc:
            raise RestoreError(f"读取 R2 月备列表失败: {exc}") from exc
        valid = sorted(key for key in keys if MONTHLY_KEY_RE.fullmatch(key))
        if not valid:
            raise RestoreError("R2 中没有可用的月全量备份（monthly/full-YYYY-MM.zip）")
        key = valid[-1]
        match = MONTHLY_KEY_RE.fullmatch(key)
        assert match is not None
        return key, None, "monthly", None, match.group(1)
    if target == "monthly":
        expected_month = validate_month(month)
        return f"monthly/full-{expected_month}.zip", None, "monthly", None, expected_month
    if target == "daily":
        expected_date = validate_date(date)
        return (
            f"daily/content/{expected_date}.zip",
            f"daily/d1/{expected_date}.sql",
            "daily",
            expected_date,
            None,
        )
    if target == "pre-restore":
        try:
            keys = store.list_keys(PRE_RESTORE_PREFIX)
        except Exception as exc:
            raise RestoreError(f"读取 R2 恢复前安全备份列表失败: {exc}") from exc
        parsed: List[Tuple[Tuple[str, int], str]] = []
        for key in keys:
            match = PRE_RESTORE_KEY_RE.fullmatch(key)
            if match:
                parsed.append(((match.group(1), int(match.group(2) or "1")), key))
        if not parsed:
            raise RestoreError("R2 中没有可用的恢复前安全备份（pre-restore/full-*.zip）")
        parsed.sort()
        return parsed[-1][1], None, "monthly", None, None
    raise RestoreError(f"未知备份目标: {target!r}（应为 latest / daily / monthly / pre-restore）")


def verify_backup_bundle(
    archive_key: str,
    archive_bytes: bytes,
    *,
    source_kind: str,
    external_d1_bytes: Optional[bytes] = None,
    external_d1_source: Optional[str] = None,
    expected_date: Optional[str] = None,
    expected_month: Optional[str] = None,
) -> BackupBundle:
    if len(archive_bytes) > MAX_ARCHIVE_BYTES:
        raise RestoreError(f"备份归档过大（{len(archive_bytes)} bytes），拒绝恢复")
    if len(archive_bytes) < 4:
        raise RestoreError(f"备份归档为空或已损坏: {archive_key}")
    try:
        zf = zipfile.ZipFile(io.BytesIO(archive_bytes))
    except zipfile.BadZipFile as exc:
        raise RestoreError(f"备份归档不是合法 zip: {archive_key}") from exc
    entries: Dict[str, bytes] = {}
    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise RestoreError(f"备份归档文件数过多（{len(infos)}），拒绝恢复")
        total = 0
        for info in infos:
            name = info.filename
            if name.endswith("/"):
                continue
            _safe_rel_path(name)
            if name in entries:
                raise RestoreError(f"备份归档包含重复条目: {name}")
            total += info.file_size
            if total > MAX_UNCOMPRESSED_BYTES:
                raise RestoreError("备份解压后体积过大，拒绝恢复")
            try:
                data = zf.read(info)
            except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
                raise RestoreError(f"读取备份归档条目失败 {name}: {exc}") from exc
            if len(data) != info.file_size:
                raise RestoreError(f"备份归档条目大小不一致: {name}")
            entries[name] = data

    if "backup-meta.json" not in entries:
        raise RestoreError("备份归档缺少 backup-meta.json，无法校验来源与版本")
    meta = _parse_json_object(entries["backup-meta.json"], "backup-meta.json")
    schema_version = meta.get("schemaVersion")
    if schema_version != BACKUP_SCHEMA_VERSION or isinstance(schema_version, bool):
        raise RestoreError(
            f"备份归档 schemaVersion={schema_version!r} 与当前恢复器支持版本 {BACKUP_SCHEMA_VERSION} 不兼容，已停止，未修改任何数据"
        )
    expected_archive_kind = "content-daily" if source_kind == "daily" else "monthly-full"
    archive_kind = meta.get("kind")
    if archive_kind != expected_archive_kind:
        raise RestoreError(f"备份类型不匹配：期望 {expected_archive_kind}，实际 {archive_kind!r}")
    backup_date = validate_date(meta.get("backupDate") if isinstance(meta.get("backupDate"), str) else None)
    if expected_date and backup_date != expected_date:
        raise RestoreError(f"备份日期不一致：目标 {expected_date}，归档 {backup_date}")
    if expected_month and not backup_date.startswith(expected_month + "-"):
        raise RestoreError(f"备份月份不一致：目标 {expected_month}，归档日期 {backup_date}")
    if source_kind == "monthly":
        match = MONTHLY_KEY_RE.fullmatch(archive_key)
        if match and not backup_date.startswith(match.group(1) + "-"):
            raise RestoreError(f"对象 key {archive_key} 与归档日期 {backup_date} 不一致")
    else:
        match = CONTENT_KEY_RE.fullmatch(archive_key)
        if match and backup_date != match.group(1):
            raise RestoreError(f"对象 key {archive_key} 与归档日期 {backup_date} 不一致")

    created_at = meta.get("createdAt")
    if not isinstance(created_at, str) or not created_at.strip():
        raise RestoreError("备份元数据缺少 createdAt")
    try:
        parsed_created = created_at[:-1] + "+00:00" if created_at.endswith("Z") else created_at
        dt.datetime.fromisoformat(parsed_created)
    except ValueError as exc:
        raise RestoreError(f"备份元数据 createdAt 不合法: {created_at!r}") from exc

    app = validate_metadata_app(meta)
    allowed_prefixes: Tuple[str, ...] = ("content/",) if source_kind == "daily" else ("content/", "data/", "d1.sql")
    manifest = _validate_manifest_entries(meta, allowed_prefixes, "backup-meta.json")

    allowed_entry_names = set(manifest) | {"backup-meta.json"}
    if source_kind == "monthly":
        allowed_entry_names.add("app-version.json")
        if "app-version.json" not in entries:
            raise RestoreError("月全量备份缺少 app-version.json")
        version_info = _parse_json_object(entries["app-version.json"], "app-version.json")
        if (
            version_info.get("schemaVersion") != schema_version
            or version_info.get("kind") != archive_kind
            or version_info.get("backupDate") != backup_date
            or version_info.get("app") != app
        ):
            raise RestoreError("app-version.json 与 backup-meta.json 的版本信息不一致")
    actual_names = set(entries)
    if actual_names != allowed_entry_names:
        extra = sorted(actual_names - allowed_entry_names)
        missing = sorted(allowed_entry_names - actual_names)
        raise RestoreError(f"备份归档内容与清单不一致（缺少 {missing[:5]}，多出 {extra[:5]}）")

    for path, item in manifest.items():
        data = entries[path]
        if len(data) != item["size"]:
            raise RestoreError(f"备份文件大小校验失败: {path}")
        if _sha256(data) != item["sha256"]:
            raise RestoreError(f"备份文件 sha256 校验失败: {path}")

    content_files: Dict[str, bytes] = {}
    content_hash_parts: List[str] = []
    data_file_count = 0
    for path in sorted(manifest):
        item = manifest[path]
        content_hash_parts.append(f"{path}:{item['sha256']}")
        if path.startswith("content/"):
            rel = path[len("content/") :]
            _safe_rel_path(rel)
            content_files[rel] = entries[path]
        elif path.startswith("data/"):
            data_file_count += 1
    if not content_files:
        raise RestoreError("备份中没有 content/ 文件，拒绝恢复（避免清空内容）")
    content_sha = _sha256("\n".join(content_hash_parts).encode("utf-8"))

    if source_kind == "monthly":
        d1_sql = entries.get("d1.sql")
        if d1_sql is None:
            raise RestoreError("月全量备份缺少 d1.sql")
        d1_source = f"{archive_key}!/d1.sql"
    else:
        if external_d1_bytes is None:
            raise RestoreError("日备缺少对应的 D1 导出文件，无法恢复")
        d1_sql = external_d1_bytes
        d1_source = external_d1_source or "daily/d1"
    if not d1_sql.strip():
        raise RestoreError("备份中的 D1 导出为空")

    return BackupBundle(
        archive_key=archive_key,
        source_kind=source_kind,
        archive_kind=archive_kind,
        backup_date=backup_date,
        created_at=created_at,
        meta=meta,
        app=app,
        content_files=content_files,
        data_file_count=data_file_count,
        d1_sql=d1_sql,
        d1_sha256=_sha256(d1_sql),
        d1_source=d1_source,
        archive_sha256=_sha256(archive_bytes),
        archive_size=len(archive_bytes),
        content_sha256=content_sha,
    )


def load_bundle(
    store: BackupStore,
    *,
    target: str,
    date: Optional[str] = None,
    month: Optional[str] = None,
) -> BackupBundle:
    archive_key, d1_key, source_kind, expected_date, expected_month = resolve_target(
        store, target=target, date=date, month=month
    )
    try:
        archive_bytes = store.get_bytes(archive_key)
    except Exception as exc:
        raise RestoreError(f"读取 R2 备份 {archive_key} 失败: {exc}") from exc
    if archive_bytes is None:
        raise RestoreError(f"找不到备份对象 {archive_key}，请核对日期 / 月份或 R2 保留策略")
    d1_bytes: Optional[bytes] = None
    if d1_key:
        try:
            d1_bytes = store.get_bytes(d1_key)
        except Exception as exc:
            raise RestoreError(f"读取 R2 D1 导出 {d1_key} 失败: {exc}") from exc
        if d1_bytes is None:
            raise RestoreError(f"找不到对应的 D1 导出 {d1_key}，该日备份不完整")
    return verify_backup_bundle(
        archive_key,
        archive_bytes,
        source_kind=source_kind,
        external_d1_bytes=d1_bytes,
        external_d1_source=d1_key,
        expected_date=expected_date,
        expected_month=expected_month,
    )


def _strip_leading_sql_comments(statement: str) -> str:
    text = statement.lstrip()
    while text:
        if text.startswith("--"):
            newline = text.find("\n")
            if newline == -1:
                return ""
            text = text[newline + 1 :].lstrip()
        elif text.startswith("/*"):
            end = text.find("*/")
            if end == -1:
                return ""
            text = text[end + 2 :].lstrip()
        else:
            break
    return text


def split_sql_statements(text: str) -> List[str]:
    """按 sqlite 语句边界拆分 SQL；字符串 / 注释 / 触发器里的分号不会被误切。"""
    statements: List[str] = []
    buffer: List[str] = []
    for char in text:
        buffer.append(char)
        if char == ";":
            candidate = "".join(buffer)
            if sqlite3.complete_statement(candidate):
                stripped = candidate.strip()
                if stripped:
                    statements.append(stripped)
                buffer = []
    remainder = "".join(buffer).strip()
    if _strip_leading_sql_comments(remainder):
        raise RestoreError("D1 SQL 最后一条语句不完整（缺少分号或语法损坏）")
    return statements


def _normalized_statement(statement: str) -> str:
    text = _strip_leading_sql_comments(statement).strip()
    if text.endswith(";"):
        text = text[:-1].rstrip()
    return text


def filter_d1_statements(text: str) -> List[str]:
    """过滤 D1 导出：去掉事务控制 / 已知 PRAGMA，拒绝危险或意外的语句类型。"""
    if not text.strip():
        raise RestoreError("D1 SQL 为空")
    output: List[str] = []
    for raw in split_sql_statements(text):
        core = _normalized_statement(raw)
        if not core:
            continue
        if TX_CONTROL_RE.fullmatch(core):
            continue
        keyword_match = re.match(r"([A-Za-z]+)", core)
        if not keyword_match:
            raise RestoreError(f"D1 SQL 包含无法识别的语句: {core[:80]!r}")
        keyword = keyword_match.group(1).upper()
        if keyword == "PRAGMA":
            if ALLOWED_PRAGMA_RE.match(core):
                continue
            raise RestoreError(f"D1 SQL 包含不允许的 PRAGMA 语句: {core[:80]!r}")
        if keyword not in ALLOWED_STATEMENTS:
            raise RestoreError(f"D1 SQL 包含不允许的 {keyword} 语句，已拒绝执行: {core[:80]!r}")
        output.append(raw.strip())
    if not output:
        raise RestoreError("D1 SQL 过滤后没有可执行语句")
    return output


def _quote_ident(name: str) -> str:
    if not name or "\x00" in name:
        raise RestoreError(f"非法的 D1 对象名: {name!r}")
    return '"' + name.replace('"', '""') + '"'


def inspect_d1_dump(text: str, *, sha256: str = "") -> D1Inspection:
    statements = filter_d1_statements(text)
    conn = sqlite3.connect(":memory:")
    try:
        for statement in statements:
            try:
                conn.execute(statement)
            except sqlite3.Error as exc:
                raise RestoreError(f"D1 SQL 在本地 SQLite 校验失败: {exc}") from exc
        tables = sorted(
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        )
        views = sorted(
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'view' AND name NOT LIKE 'sqlite_%'"
            )
        )
        triggers = sorted(
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name NOT LIKE 'sqlite_%'"
            )
        )
        row_counts: Dict[str, int] = {}
        for table in tables:
            count = conn.execute(f"SELECT COUNT(*) FROM {_quote_ident(table)}").fetchone()[0]
            row_counts[table] = int(count)
        if "view_sync" not in tables:
            raise RestoreError("D1 备份缺少 view_sync 表，无法安全恢复")
        row = conn.execute("SELECT generation FROM view_sync WHERE id = 1").fetchone()
        if row is None:
            raise RestoreError("D1 备份缺少 view_sync(id=1) 状态行")
        generation = row[0]
        if not isinstance(generation, int) or isinstance(generation, bool) or generation < 1:
            raise RestoreError(f"D1 备份中的 view_sync.generation 不合法: {generation!r}")
        return D1Inspection(
            statements=statements,
            tables=tables,
            views=views,
            triggers=triggers,
            row_counts=row_counts,
            generation=generation,
            sha256=sha256,
        )
    finally:
        conn.close()


def list_repo_migrations(repo_root: Path) -> List[str]:
    migrations_dir = repo_root / "workers" / "migrations"
    if not migrations_dir.is_dir():
        raise RestoreError(f"找不到 D1 迁移目录: {migrations_dir}")
    names = sorted(
        path.name for path in migrations_dir.iterdir() if path.is_file() and path.suffix == ".sql"
    )
    if not names:
        raise RestoreError("workers/migrations 下没有任何迁移文件，无法判断版本兼容性")
    return names


def check_compatibility(
    bundle: BackupBundle,
    *,
    restore_d1: bool,
    current_migrations: Sequence[str],
) -> Dict[str, Any]:
    backup_migrations = list(bundle.app.get("d1Migrations", []))
    current = list(current_migrations)
    report: Dict[str, Any] = {
        "compatible": True,
        "d1Checked": restore_d1,
        "backupMigrations": backup_migrations,
        "currentMigrations": current,
    }
    if restore_d1 and backup_migrations != current:
        missing = [name for name in current if name not in backup_migrations]
        extra = [name for name in backup_migrations if name not in current]
        report["compatible"] = False
        report["missing"] = missing
        report["extra"] = extra
        detail = []
        if missing:
            detail.append("备份缺少当前迁移: " + ", ".join(missing))
        if extra:
            detail.append("备份包含当前仓库没有的迁移: " + ", ".join(extra))
        if not detail:
            detail.append("迁移顺序或名称不一致")
        raise RestoreError(
            "备份 D1 版本与当前 Worker 不兼容，已停止恢复，未修改任何数据："
            f"备份应用 {bundle.app.get('version')} ({str(bundle.app.get('commit'))[:12]})，"
            f"备份 D1 迁移 {len(backup_migrations)} 个 / 当前 {len(current)} 个；"
            + "；".join(detail)
        )
    if not restore_d1 and backup_migrations != current:
        report["note"] = "仅恢复 content，未校验 D1 迁移一致性"
    return report


def merge_d1_objects(*inspections: D1Inspection) -> List[Tuple[str, str]]:
    seen = set()
    merged: List[Tuple[str, str]] = []
    for inspection in inspections:
        for item in inspection.objects():
            if item not in seen:
                seen.add(item)
                merged.append(item)
    return merged


def build_restore_sql(
    inspection: D1Inspection,
    *,
    drop_objects: Sequence[Tuple[str, str]],
    set_generation: Optional[int] = None,
    clear_sessions: bool = False,
) -> str:
    if set_generation is not None and set_generation < 1:
        raise RestoreError("恢复后的 generation 必须 >= 1")
    lines: List[str] = [
        "-- 由 scripts/backup/restore.py 生成：整个文件交给 D1 import 原子执行（失败不留半套数据）。",
        "PRAGMA defer_foreign_keys = TRUE;",
    ]
    order = {"trigger": 0, "view": 1, "table": 2}
    for kind, name in sorted(set(drop_objects), key=lambda item: (order.get(item[0], 9), item[1])):
        quoted = _quote_ident(name)
        if kind == "trigger":
            lines.append(f"DROP TRIGGER IF EXISTS {quoted};")
        elif kind == "view":
            lines.append(f"DROP VIEW IF EXISTS {quoted};")
        elif kind == "table":
            lines.append(f"DROP TABLE IF EXISTS {quoted};")
        else:
            raise RestoreError(f"未知 D1 对象类型: {kind!r}")
    lines.extend(statement.strip() for statement in inspection.statements)
    if set_generation is not None:
        if "view_sync" not in inspection.tables:
            raise RestoreError("恢复的 D1 备份不包含 view_sync，无法更新同步代次")
        lines.append(f"UPDATE view_sync SET generation = {int(set_generation)} WHERE id = 1;")
    if clear_sessions and "sessions" in inspection.tables:
        lines.append("DELETE FROM sessions;")
    return "\n".join(lines) + "\n"


def simulate_restore_sql(
    restore_sql: str,
    *,
    expected_generation: int,
    expected_row_counts: Dict[str, int],
    clear_sessions: bool,
) -> None:
    conn = sqlite3.connect(":memory:")
    try:
        try:
            conn.executescript(restore_sql)
        except sqlite3.Error as exc:
            raise RestoreError(f"生成的恢复 SQL 未能通过本地演练: {exc}") from exc
        row = conn.execute("SELECT generation FROM view_sync WHERE id = 1").fetchone()
        if row is None or int(row[0]) != expected_generation:
            raise RestoreError(
                f"恢复 SQL 演练的 generation 不符：期望 {expected_generation}，实际 {row[0] if row else None}"
            )
        tables = sorted(
            str(item[0])
            for item in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        )
        for table in tables:
            count = int(conn.execute(f"SELECT COUNT(*) FROM {_quote_ident(table)}").fetchone()[0])
            if clear_sessions and table == "sessions":
                expected = 0
            else:
                if table not in expected_row_counts:
                    raise RestoreError(f"恢复 SQL 演练出现意外的表: {table}")
                expected = expected_row_counts[table]
            if count != expected:
                raise RestoreError(f"恢复 SQL 演练中表 {table} 行数不符：期望 {expected}，实际 {count}")
    finally:
        conn.close()


def _parse_wrangler_json(text: str) -> List[Dict[str, Any]]:
    raw = text.strip()
    if not raw:
        raise RestoreError("wrangler d1 execute 没有返回 JSON 输出")
    data: Any = None
    try:
        data = json.loads(raw)
    except ValueError:
        start = raw.find("[")
        end = raw.rfind("]")
        if start != -1 and end > start:
            try:
                data = json.loads(raw[start : end + 1])
            except ValueError:
                data = None
        if data is None:
            start = raw.find("{")
            end = raw.rfind("}")
            if start != -1 and end > start:
                try:
                    data = json.loads(raw[start : end + 1])
                except ValueError:
                    data = None
    if data is None:
        raise RestoreError("无法解析 wrangler d1 的 JSON 输出")

    def extract(value: Any) -> List[Dict[str, Any]]:
        rows: List[Dict[str, Any]] = []
        if isinstance(value, dict):
            results = value.get("results")
            if isinstance(results, list):
                for item in results:
                    if isinstance(item, dict):
                        rows.append(item)
                return rows
            if "result" in value:
                return extract(value["result"])
            rows.append(value)
            return rows
        if isinstance(value, list):
            for block in value:
                rows.extend(extract(block))
            return rows
        return rows

    return extract(data)


class WranglerD1:
    """通过 wrangler CLI 访问远程 D1（导出 / 只读查询 / 原子导入）。"""

    def __init__(
        self,
        repo_root: Path,
        *,
        config_path: str = "workers/wrangler.toml",
        database_name: str = "stock-workbench",
    ) -> None:
        self.repo_root = Path(repo_root)
        self.config_path = config_path
        self.database_name = database_name

    def _run(self, args: Sequence[str]) -> subprocess.CompletedProcess:
        cmd = ["pnpm", "exec", "wrangler", *args]
        env = os.environ.copy()
        env.setdefault("WRANGLER_HIDE_BANNER", "1")
        env.setdefault("GIT_TERMINAL_PROMPT", "0")
        proc = subprocess.run(
            cmd,
            cwd=str(self.repo_root),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip()
            if len(detail) > 1200:
                detail = detail[-1200:]
            raise RestoreError(
                f"wrangler 命令失败（退出码 {proc.returncode}）: {' '.join(args[:3])}；{detail}"
            )
        return proc

    def query_rows(self, sql: str) -> List[Dict[str, Any]]:
        proc = self._run(
            [
                "d1",
                "execute",
                self.database_name,
                "--remote",
                "--config",
                self.config_path,
                "--json",
                "--command",
                sql,
            ]
        )
        return _parse_wrangler_json(proc.stdout)

    def get_generation(self) -> int:
        rows = self.query_rows("SELECT generation FROM view_sync WHERE id = 1")
        if not rows:
            raise RestoreError("当前 D1 缺少 view_sync(id=1) 状态行，无法安全恢复；请先检查迁移")
        value = rows[0].get("generation")
        if isinstance(value, str) and value.strip().isdigit():
            value = int(value.strip())
        if not isinstance(value, int) or isinstance(value, bool) or value < 1:
            raise RestoreError(f"当前 D1 的 view_sync.generation 不合法: {value!r}")
        return value

    def export_remote(self, output: Path) -> bytes:
        out = Path(output)
        out.parent.mkdir(parents=True, exist_ok=True)
        self._run(
            [
                "d1",
                "export",
                self.database_name,
                "--remote",
                "--config",
                self.config_path,
                "--output",
                str(out),
            ]
        )
        if not out.is_file():
            raise RestoreError(f"wrangler d1 export 未生成文件: {out}")
        data = out.read_bytes()
        if not data.strip():
            raise RestoreError("wrangler d1 export 导出的 D1 文件为空，不能当作恢复前安全备份")
        return data

    def import_remote(self, sql_file: Path) -> None:
        self._run(
            [
                "d1",
                "execute",
                self.database_name,
                "--remote",
                "--config",
                self.config_path,
                "--file",
                str(sql_file),
                "--yes",
            ]
        )


def _git(repo_root: Path, args: Sequence[str], *, check: bool = True) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env.setdefault("GIT_TERMINAL_PROMPT", "0")
    proc = subprocess.run(
        ["git", "-C", str(repo_root), *args],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        if len(detail) > 1000:
            detail = detail[-1000:]
        raise RestoreError(f"git {args[0]} 失败（退出码 {proc.returncode}）: {detail}")
    return proc


def sync_main_to_origin(repo_root: Path) -> None:
    _git(repo_root, ["fetch", "origin", "main"])
    _git(repo_root, ["reset", "--hard", "origin/main"])


def _write_content_snapshot(repo_root: Path, content_files: Dict[str, bytes]) -> None:
    staging = Path(tempfile.mkdtemp(prefix="restore-content-"))
    try:
        for rel, data in content_files.items():
            _safe_rel_path(rel)
            target = staging / Path(*rel.split("/"))
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        content_dir = repo_root / "content"
        if content_dir.is_symlink():
            raise RestoreError("仓库 content 是软链接，拒绝替换")
        if content_dir.exists():
            if content_dir.is_dir():
                shutil.rmtree(content_dir)
            else:
                content_dir.unlink()
        shutil.copytree(staging, content_dir)
    except RestoreError:
        raise
    except OSError as exc:
        raise RestoreError(f"写入恢复的 content 快照失败: {exc}") from exc
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _status_paths(repo_root: Path) -> List[str]:
    proc = _git(repo_root, ["status", "--porcelain", "-uall", "--no-renames", "-z"])
    paths: List[str] = []
    for entry in proc.stdout.split("\0"):
        if not entry:
            continue
        if len(entry) < 4 or entry[2] != " ":
            raise RestoreError(f"无法解析 git status 条目: {entry!r}")
        paths.append(entry[3:])
    return paths


def _is_content_path(path: str) -> bool:
    return path == "content" or path.startswith("content/")


def _verify_remote_content(repo_root: Path, commit: str) -> Tuple[bool, str]:
    last_error = ""
    for _ in range(2):
        try:
            _git(repo_root, ["fetch", "origin", "main"])
            commit_tree = _git(repo_root, ["rev-parse", f"{commit}:content"]).stdout.strip()
            remote_tree = _git(repo_root, ["rev-parse", "origin/main:content"]).stdout.strip()
            if commit_tree == remote_tree:
                return True, "已校验 origin/main 的 content 树与恢复快照一致"
            ancestor = _git(repo_root, ["merge-base", "--is-ancestor", commit, "origin/main"], check=False)
            if ancestor.returncode == 0:
                return True, "恢复提交已在 main 上；期间有更新的提交按正常 Git 顺序继续前进"
            return False, "push 返回成功但未能在 origin/main 确认恢复提交，请人工检查"
        except RestoreError as exc:
            last_error = str(exc)
    return False, f"push 返回成功但二次读取 origin/main 校验失败（{last_error}），请人工确认内容是否已经生效"


def apply_content_snapshot(
    repo_root: Path,
    content_files: Dict[str, bytes],
    *,
    source_label: str,
    attempts: int = 3,
) -> Dict[str, Any]:
    last_error = ""
    for attempt in range(1, attempts + 1):
        try:
            sync_main_to_origin(repo_root)
            _write_content_snapshot(repo_root, content_files)
            paths = _status_paths(repo_root)
            if not paths:
                return {
                    "restored": True,
                    "changed": False,
                    "commit": None,
                    "fileCount": len(content_files),
                    "attempts": attempt,
                    "remoteVerified": True,
                    "note": "当前 content/ 已与备份快照一致，无需提交或重新部署",
                }
            outside = [path for path in paths if not _is_content_path(path)]
            if outside:
                raise RestoreError(f"检测到 content/ 之外的改动，拒绝提交: {outside[:5]}")
            _git(repo_root, ["add", "-A", "--", "content"])
            staged_proc = _git(repo_root, ["diff", "--cached", "--name-only", "-z", "--no-renames"])
            staged = [path for path in staged_proc.stdout.split("\0") if path]
            outside_staged = [path for path in staged if not _is_content_path(path)]
            if outside_staged:
                raise RestoreError(f"暂存区出现 content/ 之外的路径，拒绝提交: {outside_staged[:5]}")
            if not staged:
                raise RestoreError("content 快照有改动但未能暂存，已中止")
            _git(repo_root, ["commit", "-m", f"chore(restore): 恢复 content 至备份 {source_label}"])
            commit = _git(repo_root, ["rev-parse", "HEAD"]).stdout.strip()
            push = _git(repo_root, ["push", "origin", "HEAD:main"], check=False)
            if push.returncode == 0:
                verified, note = _verify_remote_content(repo_root, commit)
                return {
                    "restored": True,
                    "changed": True,
                    "commit": commit,
                    "fileCount": len(content_files),
                    "attempts": attempt,
                    "remoteVerified": verified,
                    "note": note,
                }
            last_error = (push.stderr or push.stdout or "").strip()[-500:]
            _git(repo_root, ["reset", "--hard", "origin/main"], check=False)
        except RestoreError as exc:
            last_error = str(exc)
            _git(repo_root, ["reset", "--hard", "origin/main"], check=False)
            # 工作区 / 清单类错误重试也不会自动变好；但网络 fetch 失败可重试。
            if not str(exc).startswith("git fetch"):
                raise
    _git(repo_root, ["reset", "--hard", "origin/main"], check=False)
    raise RestoreError(f"推送恢复提交失败（已重试 {attempts} 次，未 force-push）: {last_error}")


def _fmt_bytes(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size / (1024 * 1024):.2f} MB"


def _short_commit(value: Any) -> str:
    text = str(value or "unknown")
    return text[:12] if text not in ("", "unknown") else text


def _safety_backup(
    store: BackupStore,
    *,
    repo_root: Path,
    pre_d1_bytes: bytes,
    now: dt.datetime,
    bundle: BackupBundle,
    restore_content: bool,
    restore_d1: bool,
) -> Dict[str, Any]:
    app = collect_app_info(repo_root, env={})
    backup_date = today_shanghai(now)
    archive, meta = build_monthly_archive(
        repo_root=repo_root,
        date=backup_date,
        created_at=_iso_utc(now),
        d1_bytes=pre_d1_bytes,
        app_info=app,
    )
    stamp = now.astimezone(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    key = f"{PRE_RESTORE_PREFIX}full-{stamp}.zip"
    suffix = 2
    try:
        while store.get_bytes(key) is not None:
            key = f"{PRE_RESTORE_PREFIX}full-{stamp}-{suffix}.zip"
            suffix += 1
        # 上传前先按恢复校验规则自检，保证这份安全备份本身可用。
        verify_backup_bundle(key, archive, source_kind="monthly")
        store.put_bytes(key, archive, content_type="application/zip")
        persisted = store.get_bytes(key)
    except RestoreError as exc:
        raise RestoreError(
            f"恢复前安全备份校验失败，已中止恢复，未修改任何数据：{exc}"
        ) from exc
    except Exception as exc:
        raise RestoreError(
            f"恢复前安全备份写入失败，已中止恢复，未修改任何数据：{exc}"
        ) from exc
    if persisted != archive:
        raise RestoreError("恢复前安全备份写入后校验不一致，已中止恢复，未修改任何数据")
    digest = _sha256(archive)
    index = {
        "schemaVersion": BACKUP_SCHEMA_VERSION,
        "kind": "pre-restore-index",
        "key": key,
        "sha256": digest,
        "size": len(archive),
        "createdAt": _iso_utc(now),
        "backupDate": backup_date,
        "app": app,
        "restoredFrom": bundle.archive_key,
        "scopes": {
            "content": restore_content,
            "d1": restore_d1,
        },
        "fileCount": meta.get("fileCount"),
    }
    try:
        store.put_bytes(
            PRE_RESTORE_LATEST_KEY,
            json.dumps(index, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8"),
            content_type="application/json",
        )
    except Exception as exc:
        raise RestoreError(
            f"恢复前安全备份索引写入失败，已中止恢复（安全备份对象 {key} 已校验存在）：{exc}"
        ) from exc
    return {
        "key": key,
        "sha256": digest,
        "size": len(archive),
        "createdAt": _iso_utc(now),
        "backupDate": backup_date,
        "indexKey": PRE_RESTORE_LATEST_KEY,
    }


def _verify_d1_state(
    d1: Any,
    inspection: D1Inspection,
    *,
    expected_generation: int,
    clear_sessions: bool,
) -> None:
    actual_generation = d1.get_generation()
    if actual_generation != expected_generation:
        raise RestoreError(
            f"D1 恢复后校验失败：generation 期望 {expected_generation}，实际 {actual_generation}"
        )
    if not inspection.tables:
        raise RestoreError("D1 恢复后校验失败：没有任何表")
    selects = []
    for table in inspection.tables:
        literal = table.replace("'", "''")
        selects.append(f"SELECT '{literal}' AS t, COUNT(*) AS c FROM {_quote_ident(table)}")
    rows = d1.query_rows(" UNION ALL ".join(selects))
    counts: Dict[str, int] = {}
    for row in rows:
        table = row.get("t")
        count = row.get("c")
        if isinstance(count, str) and count.strip().isdigit():
            count = int(count.strip())
        if not isinstance(table, str) or not isinstance(count, int) or isinstance(count, bool):
            raise RestoreError(f"D1 恢复后校验失败：无法解析行数结果 {row!r}")
        counts[table] = count
    for table in inspection.tables:
        expected = 0 if (clear_sessions and table == "sessions") else inspection.row_counts[table]
        actual = counts.get(table)
        if actual != expected:
            raise RestoreError(
                f"D1 恢复后校验失败：表 {table} 期望 {expected} 行，实际 {actual!r} 行"
            )


def _rollback_d1(
    d1: Any,
    *,
    pre_inspection: D1Inspection,
    restored_inspection: D1Inspection,
    sql_dir: Path,
) -> None:
    drop_objects = merge_d1_objects(pre_inspection, restored_inspection)
    sql = build_restore_sql(
        pre_inspection,
        drop_objects=drop_objects,
        set_generation=None,
        clear_sessions=False,
    )
    simulate_restore_sql(
        sql,
        expected_generation=pre_inspection.generation,
        expected_row_counts=pre_inspection.row_counts,
        clear_sessions=False,
    )
    path = sql_dir / "rollback-d1.sql"
    path.write_text(sql, encoding="utf-8")
    d1.import_remote(path)
    _verify_d1_state(
        d1,
        pre_inspection,
        expected_generation=pre_inspection.generation,
        clear_sessions=False,
    )


def render_plan(plan: Dict[str, Any]) -> str:
    b = plan["backup"]
    d1_info = plan["d1"]
    scopes = plan["scopes"]
    compat = plan["compatibility"]
    app = b["app"]
    preview = plan["mode"] == "preview"
    lines: List[str] = []
    if preview:
        lines.append("## 备份恢复预演（不修改任何数据）")
    else:
        lines.append("## 备份恢复计划（执行前确认）")
    lines.append("")
    lines.append(f"- 备份目标：`{b['archiveKey']}`（{b['sourceKind']} / 备份日期 {b['backupDate']}）")
    lines.append(f"- 备份时间：{b['createdAt']}（归档创建时间，UTC）")
    lines.append(
        f"- 文件数：content {b['contentFileCount']} 个；data {b['dataFileCount']} 个；"
        f"归档清单共 {b['manifestFileCount']} 个文件"
    )
    lines.append(
        f"- 归档校验：sha256 `{b['archiveSha256']}`（{_fmt_bytes(b['archiveSize'])}）；"
        "清单逐文件大小 / sha256 校验通过"
    )
    lines.append(
        f"- D1 导出校验：sha256 `{b['d1Sha256']}`（{_fmt_bytes(b['d1Size'])}）；"
        f"本地 SQLite 导入演练通过，备份 generation={d1_info['backupGeneration']}，"
        f"{d1_info['tableCount']} 张表"
    )
    lines.append(
        f"- 备份应用版本：version {app.get('version')} · commit {_short_commit(app.get('commit'))}"
        f" · tag {app.get('tag') or '无'} · D1 迁移 {len(app.get('d1Migrations', []))} 个"
        f"（{', '.join(app.get('d1Migrations', [])[:2])}{'…' if len(app.get('d1Migrations', [])) > 2 else ''}）"
    )
    compat_text = (
        "通过（备份与当前 Worker 的 D1 迁移列表一致）"
        if compat.get("d1Checked")
        else "仅恢复 content，不做 D1 迁移一致性校验"
    )
    lines.append(
        f"- 当前 Worker D1 迁移：{len(compat.get('currentMigrations', []))} 个；兼容性：{compat_text}"
    )
    if compat.get("note"):
        lines.append(f"- 备注：{compat['note']}")
    lines.append("- 恢复范围（按快照整体覆盖，不做合并；未选范围不动）：")
    if scopes.get("content"):
        lines.append(
            f"  - content/：整体替换为备份中的 {b['contentFileCount']} 个文件；"
            "当前多出的文件会被删除，并作为单个提交推送到 main。"
        )
    else:
        lines.append("  - content/：不在本次恢复范围。")
    if scopes.get("d1"):
        cur = d1_info.get("currentGeneration")
        new = d1_info.get("newGeneration")
        lines.append(
            f"  - D1：整体替换为备份快照（{d1_info['tableCount']} 张表）；"
            f"generation {cur} → {new}（备份 {d1_info['backupGeneration']}，"
            f"清空登录会话后所有设备需重新登录）。"
        )
    else:
        lines.append("  - D1：不在本次恢复范围。")
    lines.append(
        "- 恢复前安全备份：执行时会先导出当前 D1，并把当前 content + data + D1 写入 "
        "`pre-restore/full-<UTC时间>.zip`；必须上传并校验成功后才开始覆盖，失败立即中止。"
    )
    if preview:
        lines.append("- 结论：预演通过，未修改任何数据。确认后以 `mode=restore`、`confirm=RESTORE` 运行。")
    else:
        lines.append("- 二次确认：必须输入 `confirm=RESTORE`；未确认不会导出或修改任何数据。")
    return "\n".join(lines)


def render_result(report: Dict[str, Any]) -> str:
    b = report["backup"]
    d1_result = report.get("d1")
    content_result = report.get("content")
    safety = report["preRestore"]
    lines: List[str] = ["## 备份恢复完成（已校验）", ""]
    lines.append(f"- 备份来源：`{b['archiveKey']}` · 备份时间 {b['createdAt']} · 应用 {b['app'].get('version')} ({_short_commit(b['app'].get('commit'))})")
    lines.append(
        f"- 校验摘要：归档 sha256 `{b['archiveSha256']}`；D1 sha256 `{b['d1Sha256']}`；"
        f"content {b['contentFileCount']} 个文件"
    )
    lines.append(
        f"- 恢复前安全备份：`{safety['key']}`（sha256 `{safety['sha256']}`，"
        f"{_fmt_bytes(safety['size'])}，索引 `{safety['indexKey']}`）"
    )
    if content_result is not None:
        if content_result.get("changed"):
            lines.append(
                f"- content：已推送到 main，提交 `{content_result['commit']}`"
                f"（{content_result['fileCount']} 个文件）；{content_result.get('note')}"
            )
        else:
            lines.append(
                f"- content：{content_result.get('note')}（{content_result['fileCount']} 个文件，未产生新提交）"
            )
    else:
        lines.append("- content：未在本次恢复范围，未修改 content/。")
    if d1_result is not None:
        lines.append(
            f"- D1：已恢复并校验通过（{d1_result['tableCount']} 张表，行数核对一致）；"
            f"generation {d1_result['previousGeneration']} → {d1_result['newGeneration']}"
            f"（备份 {d1_result['backupGeneration']}）；登录会话已清空。"
        )
    else:
        lines.append("- D1：未在本次恢复范围，未修改 D1 / generation。")
    lines.append("- 后续事项：")
    if content_result is None:
        lines.append("  - content 不在本次恢复范围、未修改 content/，不需要重新部署 Pages。")
    elif content_result.get("changed"):
        lines.append(
            "  - 本工作流下一步会触发 Deploy to GitHub Pages；请确认该部署工作流成功完成，"
            "才视为公开站点更新完成；若触发失败，请按日志手动运行 deploy.yml。"
        )
    else:
        lines.append("  - content 与备份快照一致、未产生新提交，不需要重新部署 Pages。")
    if d1_result is not None:
        lines.append(
            "  - 所有设备需要重新登录（D1 恢复已清空登录会话）；筛选台设备下次同步发现 generation 变化后，"
            "会先把恢复前的本机视图另存一份本机副本，再接受恢复后的云端快照；请刷新旧标签页。"
        )
    lines.append(
        "  - 恢复按快照整体覆盖选定范围，不会自动并入备份之后的更新。"
    )
    lines.append(
        "  - 如需撤回本次恢复，可再次手动运行恢复工作流，目标选 `pre-restore`（最近恢复前安全备份），"
        "并重新选择范围与确认。"
    )
    if content_result is not None and content_result.get("changed") and not content_result.get("remoteVerified", True):
        lines.append(f"  - 注意：{content_result.get('note')}")
    return "\n".join(lines)


def run_restore(
    *,
    store: BackupStore,
    repo_root: Path,
    d1: Any,
    target: str,
    date: Optional[str] = None,
    month: Optional[str] = None,
    restore_content: bool,
    restore_d1: bool,
    mode: str = "preview",
    confirm: str = "",
    now: Optional[dt.datetime] = None,
    emit: Optional[Callable[[str], None]] = None,
    summary_path: Optional[Path] = None,
    github_output_path: Optional[Path] = None,
) -> Dict[str, Any]:
    if mode not in ("preview", "restore"):
        raise RestoreError(f"未知模式: {mode!r}（应为 preview / restore）")
    if not restore_content and not restore_d1:
        raise RestoreError("至少要选择一个恢复范围：content 和 / 或 D1")
    repo_root = Path(repo_root)
    if not (repo_root / "content").is_dir():
        raise RestoreError(f"仓库缺少 content/ 目录: {repo_root}")
    moment = now or dt.datetime.now(dt.timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=dt.timezone.utc)
    moment = moment.astimezone(dt.timezone.utc)
    summary_file = Path(summary_path) if summary_path else None

    def emit_text(text: str) -> None:
        if emit is not None:
            emit(text)
        else:
            print(text, flush=True)
        if summary_file is not None:
            summary_file.parent.mkdir(parents=True, exist_ok=True)
            with summary_file.open("a", encoding="utf-8") as handle:
                handle.write(text.rstrip() + "\n\n")

    bundle = load_bundle(store, target=target, date=date, month=month)
    try:
        d1_text = bundle.d1_sql.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise RestoreError("D1 导出不是 UTF-8 文本，备份可能已损坏") from exc
    restored_inspection = inspect_d1_dump(d1_text, sha256=bundle.d1_sha256)
    current_migrations = list_repo_migrations(repo_root)
    compatibility = check_compatibility(
        bundle,
        restore_d1=restore_d1,
        current_migrations=current_migrations,
    )

    planned_current_generation: Optional[int] = None
    planned_new_generation: Optional[int] = None
    if restore_d1:
        planned_current_generation = d1.get_generation()
        planned_new_generation = (
            max(planned_current_generation, restored_inspection.generation) + 1
        )
    plan = {
        "mode": mode,
        "target": target,
        "backup": {
            "archiveKey": bundle.archive_key,
            "sourceKind": bundle.source_kind,
            "archiveKind": bundle.archive_kind,
            "backupDate": bundle.backup_date,
            "createdAt": bundle.created_at,
            "archiveSha256": bundle.archive_sha256,
            "archiveSize": bundle.archive_size,
            "contentSha256": bundle.content_sha256,
            "contentFileCount": len(bundle.content_files),
            "dataFileCount": bundle.data_file_count,
            "manifestFileCount": bundle.meta.get("fileCount"),
            "d1Sha256": bundle.d1_sha256,
            "d1Source": bundle.d1_source,
            "d1Size": len(bundle.d1_sql),
            "app": bundle.app,
        },
        "scopes": {"content": restore_content, "d1": restore_d1},
        "compatibility": compatibility,
        "d1": {
            "backupGeneration": restored_inspection.generation,
            "currentGeneration": planned_current_generation,
            "newGeneration": planned_new_generation,
            "tableCount": len(restored_inspection.tables),
            "rowCounts": restored_inspection.row_counts,
            "clearSessions": restore_d1,
        },
        "preRestore": {"required": True, "prefix": PRE_RESTORE_PREFIX},
    }
    emit_text(render_plan(plan))

    if mode == "preview":
        return {
            "ok": True,
            "mode": "preview",
            "mutated": False,
            "plan": plan,
            "backup": plan["backup"],
            "scopes": plan["scopes"],
        }

    if (confirm or "").strip() != CONFIRM_TOKEN:
        raise RestoreError(
            f"未确认恢复：mode=restore 需要 confirm={CONFIRM_TOKEN}；本次未修改任何数据"
        )

    work_dir = Path(tempfile.mkdtemp(prefix="restore-work-"))
    try:
        # 1) 对齐最新 main，导出当前 D1，建立恢复前安全备份（失败即中止，尚未修改目标数据）。
        try:
            sync_main_to_origin(repo_root)
        except RestoreError as exc:
            raise RestoreError(f"对齐 main 失败，未修改任何数据：{exc}") from exc
        pre_d1_path = work_dir / "pre-restore-d1.sql"
        try:
            pre_d1_bytes = d1.export_remote(pre_d1_path)
        except RestoreError as exc:
            raise RestoreError(f"导出当前 D1 失败，已中止恢复，未修改任何数据：{exc}") from exc
        try:
            pre_inspection = inspect_d1_dump(
                pre_d1_bytes.decode("utf-8"), sha256=_sha256(pre_d1_bytes)
            )
        except UnicodeDecodeError as exc:
            raise RestoreError("当前 D1 导出不是 UTF-8 文本，已中止恢复，未修改任何数据") from exc
        except RestoreError as exc:
            raise RestoreError(f"当前 D1 导出无法校验，已中止恢复，未修改任何数据：{exc}") from exc
        actual_current_generation = pre_inspection.generation
        new_generation = (
            max(actual_current_generation, restored_inspection.generation) + 1
            if restore_d1
            else None
        )
        safety = _safety_backup(
            store,
            repo_root=repo_root,
            pre_d1_bytes=pre_d1_bytes,
            now=moment,
            bundle=bundle,
            restore_content=restore_content,
            restore_d1=restore_d1,
        )

        restore_sql_path: Optional[Path] = None
        if restore_d1:
            assert new_generation is not None
            restore_sql = build_restore_sql(
                restored_inspection,
                drop_objects=pre_inspection.objects(),
                set_generation=new_generation,
                clear_sessions=True,
            )
            simulate_restore_sql(
                restore_sql,
                expected_generation=new_generation,
                expected_row_counts=restored_inspection.row_counts,
                clear_sessions=True,
            )
            restore_sql_path = work_dir / "restore-d1.sql"
            restore_sql_path.write_text(restore_sql, encoding="utf-8")

        d1_touched = False
        content_result: Optional[Dict[str, Any]] = None
        try:
            if restore_d1:
                assert restore_sql_path is not None
                assert new_generation is not None
                d1_touched = True
                d1.import_remote(restore_sql_path)
                _verify_d1_state(
                    d1,
                    restored_inspection,
                    expected_generation=new_generation,
                    clear_sessions=True,
                )
            if restore_content:
                content_result = apply_content_snapshot(
                    repo_root,
                    bundle.content_files,
                    source_label=f"{bundle.archive_key}（备份日期 {bundle.backup_date}）",
                )
        except Exception as exc:
            base_message = str(exc) or exc.__class__.__name__
            if restore_d1 and d1_touched:
                try:
                    _rollback_d1(
                        d1,
                        pre_inspection=pre_inspection,
                        restored_inspection=restored_inspection,
                        sql_dir=work_dir,
                    )
                except Exception as rollback_exc:
                    raise RestoreError(
                        f"恢复失败：{base_message}；回滚 D1 也失败：{rollback_exc}。"
                        f"当前 D1 可能不是预期状态；恢复前安全备份是 {safety['key']}，"
                        "请立即人工检查并避免盲目重试。"
                    ) from exc
                raise RestoreError(
                    f"恢复失败，已回滚 D1 到恢复前状态，未留下半套数据：{base_message}"
                ) from exc
            raise RestoreError(f"恢复失败，未修改任何数据：{base_message}") from exc

        d1_result: Optional[Dict[str, Any]] = None
        if restore_d1:
            assert new_generation is not None
            d1_result = {
                "restored": True,
                "verified": True,
                "previousGeneration": actual_current_generation,
                "backupGeneration": restored_inspection.generation,
                "newGeneration": new_generation,
                "clearedSessions": True,
                "tableCount": len(restored_inspection.tables),
                "rowCounts": restored_inspection.row_counts,
            }
        report: Dict[str, Any] = {
            "ok": True,
            "mode": "restore",
            "mutated": True,
            "target": target,
            "backup": plan["backup"],
            "scopes": plan["scopes"],
            "compatibility": compatibility,
            "preRestore": safety,
            "content": content_result,
            "d1": d1_result,
            "verified": True,
        }
        text = render_result(report)
        emit_text(text)
        if github_output_path is not None:
            output_file = Path(github_output_path)
            output_file.parent.mkdir(parents=True, exist_ok=True)
            content_changed = bool(content_result and content_result.get("changed"))
            with output_file.open("a", encoding="utf-8") as handle:
                handle.write(f"content_changed={'true' if content_changed else 'false'}\n")
                handle.write(f"d1_restored={'true' if restore_d1 else 'false'}\n")
        return report
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="从 R2 备份预演 / 恢复 content 与 D1（手动 workflow 用）")
    parser.add_argument("--mode", choices=["preview", "restore"], default="preview")
    parser.add_argument(
        "--target",
        choices=["latest", "daily", "monthly", "pre-restore"],
        required=True,
        help="latest=最近月全量包；daily=指定日期日备；monthly=指定月份全量包；pre-restore=最近恢复前安全备份",
    )
    parser.add_argument("--date", default="", help="target=daily 的 YYYY-MM-DD")
    parser.add_argument("--month", default="", help="target=monthly 的 YYYY-MM")
    parser.add_argument("--content", action="store_true", help="恢复 content/（整体覆盖并推送 main）")
    parser.add_argument("--d1", action="store_true", help="恢复 D1（整体覆盖，generation+1，清空登录会话）")
    parser.add_argument("--confirm", default="", help="mode=restore 时必须为 RESTORE")
    parser.add_argument("--now", default="", help="可选：覆盖当前 UTC 时间（ISO 8601，调试 / 测试用）")
    parser.add_argument(
        "--repo-root",
        default=os.environ.get("RESTORE_REPO_ROOT", "").strip() or str(Path.cwd()),
    )
    parser.add_argument("--database-name", default=os.environ.get("D1_DATABASE_NAME", "").strip() or "stock-workbench")
    parser.add_argument("--wrangler-config", default="workers/wrangler.toml")

    args = parser.parse_args(argv)
    summary_env = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    output_env = os.environ.get("GITHUB_OUTPUT", "").strip()
    summary_path = Path(summary_env) if summary_env else None
    output_path = Path(output_env) if output_env else None

    try:
        from .store import R2Store

        store = R2Store.from_env()
        repo_root = Path(args.repo_root)
        d1 = WranglerD1(
            repo_root,
            config_path=args.wrangler_config,
            database_name=args.database_name,
        )
        run_restore(
            store=store,
            repo_root=repo_root,
            d1=d1,
            target=args.target,
            date=args.date or None,
            month=args.month or None,
            restore_content=args.content,
            restore_d1=args.d1,
            mode=args.mode,
            confirm=args.confirm,
            now=parse_now(args.now or None),
            summary_path=summary_path,
            github_output_path=output_path,
        )
        return 0
    except RestoreError as exc:
        print(f"[restore] 恢复中止：{exc}", file=sys.stderr)
        if summary_path is not None:
            try:
                summary_path.parent.mkdir(parents=True, exist_ok=True)
                with summary_path.open("a", encoding="utf-8") as handle:
                    handle.write(f"## 恢复失败（未当作成功）\n\n{exc}\n")
            except OSError:
                pass
        return 1
    except Exception as exc:  # pragma: no cover - 兜底避免把未知异常当成功
        print(f"[restore] 恢复失败（未预期错误）：{exc}", file=sys.stderr)
        if summary_path is not None:
            try:
                with summary_path.open("a", encoding="utf-8") as handle:
                    handle.write(f"## 恢复失败（未预期错误）\n\n{exc}\n")
            except OSError:
                pass
        return 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())



