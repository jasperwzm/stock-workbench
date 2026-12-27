"""生成备份归档与版本元数据（只读取显式白名单目录，不打包 Secrets）。"""
from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import zipfile
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

BACKUP_SCHEMA_VERSION = 1
ARCHIVE_MTIME = (2026, 1, 1, 0, 0, 0)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _file_entry(arcname: str, data: bytes) -> Dict[str, Any]:
    return {"path": arcname, "size": len(data), "sha256": _sha256(data)}


def _iter_files(root: Path, prefix: str) -> List[Tuple[str, bytes]]:
    """按相对路径稳定排序收集常规文件；跳过软链接，保证归档路径不越界。"""
    if not root.is_dir():
        return []
    items: List[Tuple[str, bytes]] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        rel = path.relative_to(root).as_posix()
        items.append((f"{prefix}/{rel}", path.read_bytes()))
    return items


def _zip_entries(entries: Sequence[Tuple[str, bytes]]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, data in entries:
            info = zipfile.ZipInfo(arcname, date_time=ARCHIVE_MTIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, data)
    return buffer.getvalue()


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8")


def _read_package_version(repo_root: Path) -> str:
    try:
        data = json.loads((repo_root / "package.json").read_text(encoding="utf-8"))
        version = data.get("version")
        if isinstance(version, str) and version:
            return version
    except (OSError, ValueError):
        pass
    return "unknown"


def _git_output(repo_root: Path, args: Sequence[str]) -> Optional[str]:
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), *args],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    value = proc.stdout.strip()
    return value or None


def collect_app_info(repo_root: Path, env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    values = env if env is not None else os.environ
    commit = values.get("GITHUB_SHA", "").strip() or _git_output(repo_root, ["rev-parse", "HEAD"]) or "unknown"
    tag: Optional[str] = None
    if values.get("GITHUB_REF_TYPE") == "tag" and values.get("GITHUB_REF_NAME"):
        tag = values["GITHUB_REF_NAME"].strip() or None
    if tag is None:
        tag = _git_output(repo_root, ["describe", "--tags", "--exact-match"])
    migrations: List[str] = []
    migrations_dir = repo_root / "workers" / "migrations"
    if migrations_dir.is_dir():
        migrations = sorted(
            path.name for path in migrations_dir.iterdir() if path.is_file() and path.suffix == ".sql"
        )
    return {
        "version": _read_package_version(repo_root),
        "commit": commit,
        "tag": tag,
        "d1Migrations": migrations,
        "d1SchemaVersion": len(migrations),
    }


def build_content_archive(
    *,
    repo_root: Path,
    date: str,
    created_at: str,
    app_info: Optional[Dict[str, Any]] = None,
) -> Tuple[bytes, Dict[str, Any]]:
    app = dict(app_info or collect_app_info(repo_root))
    content_entries = _iter_files(repo_root / "content", "content")
    file_manifest = [_file_entry(path, data) for path, data in content_entries]
    meta = {
        "schemaVersion": BACKUP_SCHEMA_VERSION,
        "kind": "content-daily",
        "backupDate": date,
        "createdAt": created_at,
        "app": app,
        "d1SchemaVersion": app.get("d1SchemaVersion"),
        "d1Migrations": app.get("d1Migrations", []),
        "fileCount": len(file_manifest),
        "files": file_manifest,
        # 明确边界：只含已经提交到 Git 的 content/；本机未保存草稿 / 界面偏好不在范围内。
        "scope": "git content/ only; uncommitted browser drafts and device preferences excluded",
    }
    entries = list(content_entries)
    entries.append(("backup-meta.json", _json_bytes(meta)))
    return _zip_entries(entries), meta


def build_monthly_archive(
    *,
    repo_root: Path,
    date: str,
    created_at: str,
    d1_bytes: bytes,
    app_info: Optional[Dict[str, Any]] = None,
) -> Tuple[bytes, Dict[str, Any]]:
    app = dict(app_info or collect_app_info(repo_root))
    content_entries = _iter_files(repo_root / "content", "content")
    data_entries = _iter_files(repo_root / "data" / "snapshots", "data/snapshots") + _iter_files(
        repo_root / "data" / "schema", "data/schema"
    )
    key_data_manifest = [_file_entry(path, data) for path, data in data_entries]
    entries = list(content_entries)
    entries.extend(data_entries)
    entries.append(("d1.sql", d1_bytes))
    entries.append(
        (
            "app-version.json",
            _json_bytes(
                {
                    "schemaVersion": BACKUP_SCHEMA_VERSION,
                    "kind": "monthly-full",
                    "backupDate": date,
                    "createdAt": created_at,
                    "app": app,
                    "d1SchemaVersion": app.get("d1SchemaVersion"),
                    "d1Migrations": app.get("d1Migrations", []),
                    "keyData": key_data_manifest,
                    "contentFileCount": len(content_entries),
                    "scope": "git content/ + data/snapshots + data/schema + D1 export; secrets excluded",
                }
            ),
        )
    )
    entries.append(
        (
            "backup-meta.json",
            _json_bytes(
                {
                    "schemaVersion": BACKUP_SCHEMA_VERSION,
                    "kind": "monthly-full",
                    "backupDate": date,
                    "createdAt": created_at,
                    "app": app,
                    "d1SchemaVersion": app.get("d1SchemaVersion"),
                    "d1Migrations": app.get("d1Migrations", []),
                    "fileCount": len(content_entries) + len(data_entries) + 1,
                    "files": [
                        _file_entry(path, data)
                        for path, data in list(content_entries) + list(data_entries) + [("d1.sql", d1_bytes)]
                    ],
                }
            ),
        )
    )
    return _zip_entries(entries), {
        "contentFileCount": len(content_entries),
        "dataFileCount": len(data_entries),
        "d1Bytes": len(d1_bytes),
        "d1Migrations": app.get("d1Migrations", []),
    }
