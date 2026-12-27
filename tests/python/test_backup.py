"""备份脚本离线测试：归档内容 / 保留策略 / 幂等 / 失败状态（不连 R2）。

运行：python3 -m unittest discover -s tests/python -v
兼容 pytest。
"""
from __future__ import annotations

import datetime as dt
import hashlib
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

from scripts.backup.archive import BACKUP_SCHEMA_VERSION, collect_app_info
from scripts.backup.run_backup import (
    BACKUP_SCHEMA_VERSION as RUN_SCHEMA,
    CONTENT_DAILY_PREFIX,
    D1_DAILY_PREFIX,
    MONTHLY_PREFIX,
    STATUS_KEY,
    content_key,
    d1_key,
    monthly_key,
    prune_keys,
    record_failure,
    record_workflow_failure,
    run_backup,
    validate_date,
)
from scripts.backup.store import R2Store

ROOT = Path(__file__).resolve().parents[2]


class FakeStore:
    def __init__(self) -> None:
        self.objects: Dict[str, bytes] = {}
        self.put_order: List[str] = []
        self.deleted: List[str] = []
        self.fail_keys: set = set()
        self.list_error: Optional[Exception] = None

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        if key in self.fail_keys:
            raise RuntimeError(f"模拟上传失败: {key}")
        self.put_order.append(key)
        self.objects[key] = data

    def get_bytes(self, key: str) -> Optional[bytes]:
        return self.objects.get(key)

    def list_keys(self, prefix: str) -> List[str]:
        if self.list_error is not None:
            raise self.list_error
        return sorted(key for key in self.objects if key.startswith(prefix))

    def delete_keys(self, keys: Sequence[str]) -> None:
        for key in keys:
            self.deleted.append(key)
            self.objects.pop(key, None)

    def get_status(self) -> Dict[str, Any]:
        return json.loads(self.objects[STATUS_KEY].decode("utf-8"))


def make_repo(tmp: Path) -> Path:
    (tmp / "content" / "review").mkdir(parents=True, exist_ok=True)
    (tmp / "content" / "review" / "2026-12-27.md").write_text(
        "---\ntitle: 复盘\n---\n\n正文\n", encoding="utf-8"
    )
    (tmp / "content" / "bookshelf.md").write_text("# 书单\n", encoding="utf-8")
    (tmp / "content" / "notes" / "示例书").mkdir(parents=True, exist_ok=True)
    (tmp / "content" / "notes" / "示例书" / "01-篇.md").write_text("笔记\n", encoding="utf-8")
    (tmp / "data" / "snapshots" / "screener").mkdir(parents=True, exist_ok=True)
    (tmp / "data" / "snapshots" / "manifest.json").write_text(
        json.dumps({"dataCutoff": "2026-12-25"}), encoding="utf-8"
    )
    (tmp / "data" / "snapshots" / "screener" / "sh000001.json").write_text(
        '{"rows":[[1]]}', encoding="utf-8"
    )
    (tmp / "data" / "schema").mkdir(parents=True, exist_ok=True)
    (tmp / "data" / "schema" / "snapshots.md").write_text("# 口径\n", encoding="utf-8")
    (tmp / "workers" / "migrations").mkdir(parents=True, exist_ok=True)
    for name in ("0001_auth.sql", "0002_content_ops_context.sql", "0003_views_sync.sql"):
        (tmp / "workers" / "migrations" / name).write_text("-- migration\n", encoding="utf-8")
    (tmp / "package.json").write_text(json.dumps({"version": "0.1.0"}), encoding="utf-8")
    (tmp / "d1.sql").write_text("-- D1 export\nCREATE TABLE views (id TEXT);\n", encoding="utf-8")
    return tmp


def read_zip(data: bytes) -> Dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        return {name: zf.read(name) for name in zf.namelist()}


class BackupArchiveTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = make_repo(Path(self.tmp.name))
        self.app = collect_app_info(
            self.repo,
            {"GITHUB_SHA": "abc123def", "GITHUB_REF_TYPE": "tag", "GITHUB_REF_NAME": "v0.1.0"},
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_content_archive_contains_content_and_version_metadata(self) -> None:
        store = FakeStore()
        result = run_backup(
            store,
            date="2026-12-27",
            repo_root=self.repo,
            d1_file=self.repo / "d1.sql",
            now=dt.datetime(2026, 12, 27, 1, 2, 3, tzinfo=dt.timezone.utc),
            app_info=self.app,
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["failedStep"], None)
        self.assertEqual(
            sorted(store.objects),
            sorted(
                [
                    content_key("2026-12-27"),
                    d1_key("2026-12-27"),
                    monthly_key("2026-12-27"),
                    STATUS_KEY,
                ]
            ),
        )

        entries = read_zip(store.objects[content_key("2026-12-27")])
        self.assertIn("content/review/2026-12-27.md", entries)
        self.assertIn("content/bookshelf.md", entries)
        self.assertIn("content/notes/示例书/01-篇.md", entries)
        meta = json.loads(entries["backup-meta.json"].decode("utf-8"))
        self.assertEqual(meta["schemaVersion"], BACKUP_SCHEMA_VERSION)
        self.assertEqual(meta["kind"], "content-daily")
        self.assertEqual(meta["backupDate"], "2026-12-27")
        self.assertEqual(meta["fileCount"], 3)
        self.assertEqual(meta["app"]["commit"], "abc123def")
        self.assertEqual(meta["app"]["tag"], "v0.1.0")
        self.assertEqual(meta["app"]["version"], "0.1.0")
        self.assertEqual(meta["d1Migrations"], [p.name for p in sorted((self.repo / "workers" / "migrations").iterdir())])
        for item in meta["files"]:
            self.assertEqual(item["sha256"], hashlib.sha256(entries[item["path"]]).hexdigest())
        self.assertEqual(meta["fileCount"], len(meta["files"]))

        # 状态文件不泄露任何凭据 / 正文；记录了最近成功项与保留数量。
        status_text = store.objects[STATUS_KEY].decode("utf-8")
        status = store.get_status()
        self.assertTrue(status["ok"])
        self.assertEqual(status["backupDate"], "2026-12-27")
        self.assertEqual(status["latest"]["content"]["fileCount"], 3)
        self.assertEqual(status["latest"]["content"]["key"], content_key("2026-12-27"))
        self.assertEqual(status["latest"]["d1"]["key"], d1_key("2026-12-27"))
        self.assertEqual(status["latest"]["monthly"]["key"], monthly_key("2026-12-27"))
        self.assertEqual(status["retention"]["contentDaily"]["kept"], 1)
        self.assertNotIn("CREATE TABLE", status_text)

    def test_monthly_full_archive_contains_data_and_d1_and_no_secrets(self) -> None:
        store = FakeStore()
        result = run_backup(
            store,
            date="2026-12-27",
            repo_root=self.repo,
            d1_file=self.repo / "d1.sql",
            now=dt.datetime(2026, 12, 27, 1, 2, 3, tzinfo=dt.timezone.utc),
            app_info=self.app,
        )
        self.assertTrue(result["ok"])
        archive = store.objects[monthly_key("2026-12-27")]
        entries = read_zip(archive)
        self.assertIn("content/review/2026-12-27.md", entries)
        self.assertIn("data/snapshots/manifest.json", entries)
        self.assertIn("data/snapshots/screener/sh000001.json", entries)
        self.assertIn("data/schema/snapshots.md", entries)
        self.assertIn("d1.sql", entries)
        version = json.loads(entries["app-version.json"].decode("utf-8"))
        self.assertEqual(version["kind"], "monthly-full")
        self.assertEqual(version["app"]["commit"], "abc123def")
        meta = json.loads(entries["backup-meta.json"].decode("utf-8"))
        self.assertEqual(meta["kind"], "monthly-full")
        self.assertEqual(meta["fileCount"], len(meta["files"]))
        self.assertEqual(meta["files"][-1]["path"], "d1.sql")
        self.assertEqual(meta["d1SchemaVersion"], 3)
        # 归档只来自显式白名单目录； Secrets / .env 等不在其中。
        joined = "\n".join(entries)
        for forbidden in (".env", "R2_SECRET", "ADMIN_PASSWORD", "d1-export"):
            self.assertNotIn(forbidden, joined)

    def test_retention_keeps_30_30_12_and_ignores_unrelated_keys(self) -> None:
        store = FakeStore()
        base = dt.date(2026, 10, 1)
        for offset in range(35):
            day = (base + dt.timedelta(days=offset)).isoformat()
            store.objects[content_key(day)] = b"old-content"
            store.objects[d1_key(day)] = b"old-d1"
        for month_index in range(13):
            year = 2025 + (month_index // 12)
            month = (month_index % 12) + 1
            store.objects[f"monthly/full-{year:04d}-{month:02d}.zip"] = b"old-monthly"
        store.objects["daily/content/notes.txt"] = b"keep"
        store.objects["daily/content/2026-99-99.zip"] = b"keep-invalid-date"
        store.objects["raw/other.bin"] = b"keep-other"
        store.objects["status/other.json"] = b"keep-status"

        result = run_backup(
            store,
            date="2026-11-30",
            repo_root=self.repo,
            d1_file=self.repo / "d1.sql",
            now=dt.datetime(2026, 11, 30, 1, 0, 0, tzinfo=dt.timezone.utc),
            app_info=self.app,
        )
        self.assertTrue(result["ok"])
        contents = [k for k in store.objects if k.startswith(CONTENT_DAILY_PREFIX) and k.endswith(".zip")]
        d1s = [k for k in store.objects if k.startswith(D1_DAILY_PREFIX) and k.endswith(".sql")]
        monthlies = [k for k in store.objects if k.startswith(MONTHLY_PREFIX) and k.endswith(".zip")]
        self.assertEqual(len([k for k in contents if "daily/content/notes" not in k and "99-99" not in k]), 30)
        self.assertEqual(len(d1s), 30)
        self.assertEqual(len(monthlies), 12)
        self.assertIn("raw/other.bin", store.objects)
        self.assertIn("status/other.json", store.objects)
        self.assertIn("daily/content/notes.txt", store.objects)
        self.assertIn("daily/content/2026-99-99.zip", store.objects)
        self.assertIn(content_key("2026-11-30"), store.objects)
        self.assertIn(monthly_key("2026-11-30"), store.objects)
        self.assertNotIn(content_key("2026-10-01"), store.objects)
        self.assertNotIn(d1_key("2026-10-01"), store.objects)
        self.assertEqual(result["retention"]["contentDaily"]["kept"], 30)
        self.assertEqual(result["retention"]["monthly"]["kept"], 12)
        self.assertEqual(len(result["retention"]["contentDaily"]["deleted"]), 6)
        self.assertEqual(len(store.deleted), 6 + 6 + 2)

    def test_same_day_rerun_is_idempotent_same_keys(self) -> None:
        store = FakeStore()
        for i in range(2):
            result = run_backup(
                store,
                date="2026-12-27",
                repo_root=self.repo,
                d1_file=self.repo / "d1.sql",
                now=dt.datetime(2026, 12, 27, 1, 2, 3 + i, tzinfo=dt.timezone.utc),
                app_info=self.app,
            )
            self.assertTrue(result["ok"])
        self.assertEqual(
            sorted(store.objects),
            sorted(
                [
                    content_key("2026-12-27"),
                    d1_key("2026-12-27"),
                    monthly_key("2026-12-27"),
                    STATUS_KEY,
                ]
            ),
        )
        self.assertEqual(len(store.deleted), 0)

    def test_upload_failure_writes_failed_status_preserves_old_backups_and_skips_retention(self) -> None:
        store = FakeStore()
        base = dt.date(2026, 10, 1)
        for offset in range(31):
            day = (base + dt.timedelta(days=offset)).isoformat()
            store.objects[content_key(day)] = b"old-content"
            store.objects[d1_key(day)] = b"old-d1"
        before = dict(store.objects)
        store.fail_keys.add(content_key("2026-12-27"))
        result = run_backup(
            store,
            date="2026-12-27",
            repo_root=self.repo,
            d1_file=self.repo / "d1.sql",
            app_info=self.app,
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["failedStep"], "upload-content")
        self.assertIn("模拟上传失败", result["error"])
        status = store.get_status()
        self.assertFalse(status["ok"])
        self.assertEqual(status["failedStep"], "upload-content")
        self.assertEqual(status["backupDate"], "2026-12-27")
        # 旧的 31 份未被清理，也没有半套月备 / D1 上传。
        self.assertEqual(store.deleted, [])
        self.assertEqual(set(store.objects) - {STATUS_KEY}, set(before))
        self.assertNotIn(monthly_key("2026-12-27"), store.objects)

    def test_missing_d1_file_records_failure_and_retention_error_marks_failed(self) -> None:
        store = FakeStore()
        result = run_backup(
            store,
            date="2026-12-27",
            repo_root=self.repo,
            d1_file=self.repo / "missing.sql",
            app_info=self.app,
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["failedStep"], "validate")
        self.assertFalse(store.get_status()["ok"])
        self.assertNotIn(content_key("2026-12-27"), store.objects)

        store2 = FakeStore()
        store2.list_error = RuntimeError("R2 list failed")
        result2 = run_backup(
            store2,
            date="2026-12-27",
            repo_root=self.repo,
            d1_file=self.repo / "d1.sql",
            app_info=self.app,
        )
        self.assertFalse(result2["ok"])
        self.assertEqual(result2["failedStep"], "retention")
        self.assertFalse(store2.get_status()["ok"])

    def test_validate_date_and_record_failure_and_empty_env(self) -> None:
        self.assertEqual(validate_date("2026-12-27"), "2026-12-27")
        with self.assertRaises(ValueError):
            validate_date("2026-02-30")
        with self.assertRaises(ValueError):
            validate_date("../../etc")
        store = FakeStore()
        status = record_failure(store, date="2026-12-27", error="工作流失败", failed_step="workflow")
        self.assertFalse(status["ok"])
        self.assertEqual(store.get_status()["error"], "工作流失败")
        with self.assertRaises(RuntimeError) as ctx:
            R2Store.from_env({})
        self.assertIn("R2_ACCOUNT_ID", str(ctx.exception))

    def test_workflow_failure_does_not_overwrite_detailed_failure_status(self) -> None:
        store = FakeStore()
        store.fail_keys.add(content_key("2026-12-27"))
        run_backup(
            store,
            date="2026-12-27",
            repo_root=self.repo,
            d1_file=self.repo / "d1.sql",
            app_info=self.app,
        )
        detailed = store.get_status()
        self.assertEqual(detailed["failedStep"], "upload-content")
        self.assertIn("模拟上传失败", detailed["error"])

        kept = record_workflow_failure(
            store,
            date="2026-12-27",
            error="工作流兜底失败",
        )
        self.assertEqual(kept["failedStep"], "upload-content")
        self.assertEqual(store.get_status(), detailed)

        # 其它日期 / 没有失败状态时才写工作流兜底失败。
        fallback = record_workflow_failure(
            store,
            date="2026-12-28",
            error="工作流兜底失败",
        )
        self.assertFalse(fallback["ok"])
        self.assertEqual(fallback["failedStep"], "workflow")
        self.assertEqual(store.get_status()["backupDate"], "2026-12-28")

    def test_prune_keys_only_deletes_matching_keys(self) -> None:
        store = FakeStore()
        for day in ("2026-01-01", "2026-01-02", "2026-01-03"):
            store.objects[f"daily/content/{day}.zip"] = b"x"
        store.objects["daily/content/readme.md"] = b"x"
        import re

        result = prune_keys(
            store,
            "daily/content/",
            re.compile(r"^daily/content/(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\.zip$"),
            2,
        )
        self.assertEqual(result["kept"], 2)
        self.assertEqual(result["deleted"], ["daily/content/2026-01-01.zip"])
        self.assertIn("daily/content/readme.md", store.objects)

    def test_schema_constant_single_version(self) -> None:
        self.assertEqual(BACKUP_SCHEMA_VERSION, RUN_SCHEMA)


if __name__ == "__main__":
    unittest.main()
