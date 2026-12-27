"""2D-2 恢复脚本离线测试：目标解析 / 归档校验 / 兼容性 / 安全备份 / 原子顺序与回滚。

不连接 R2 / Cloudflare / GitHub：用内存假存储、内存 SQLite 假 D1 和本地临时 Git 仓库。
运行：python3 -m unittest discover -s tests/python -v
"""
from __future__ import annotations

import datetime as dt
import hashlib
import io
import json
import os
import shutil
import sqlite3
import contextlib
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence
from unittest import mock

from scripts.backup import restore as restore_module
from scripts.backup.archive import BACKUP_SCHEMA_VERSION, collect_app_info
from scripts.backup.restore import (
    CONFIRM_TOKEN,
    PRE_RESTORE_LATEST_KEY,
    PRE_RESTORE_PREFIX,
    RestoreError,
    apply_content_snapshot,
    build_restore_sql,
    check_compatibility,
    filter_d1_statements,
    inspect_d1_dump,
    load_bundle,
    parse_now,
    resolve_target,
    run_restore,
    simulate_restore_sql,
    split_sql_statements,
    validate_date,
    validate_month,
    verify_backup_bundle,
)
from scripts.backup.run_backup import (
    content_key,
    d1_key,
    monthly_key,
    run_backup,
)
from scripts.backup.store import R2Store


NOW_BACKUP = dt.datetime(2026, 12, 27, 1, 2, 3, tzinfo=dt.timezone.utc)
NOW_RESTORE = dt.datetime(2026, 12, 28, 2, 3, 4, tzinfo=dt.timezone.utc)
BACKUP_DATE = "2026-12-27"

D1_SCHEMA = """
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  user_agent TEXT
);
CREATE TABLE login_limits (
  bucket TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  locked_until INTEGER NOT NULL
);
CREATE TABLE content_ops (
  op_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  path TEXT NOT NULL,
  status TEXT NOT NULL,
  response_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  base_sha TEXT,
  desired_text TEXT
);
CREATE TABLE view_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL DEFAULT 1,
  order_revision INTEGER NOT NULL DEFAULT 0,
  order_json TEXT NOT NULL DEFAULT '[]',
  initialized INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE views (
  id TEXT PRIMARY KEY,
  content TEXT,
  revision INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE data_dispatches (
  run_date TEXT NOT NULL,
  slot TEXT NOT NULL,
  status TEXT NOT NULL,
  workflow TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  PRIMARY KEY (run_date, slot)
);
CREATE TABLE backup_monthly_downloads (
  month TEXT PRIMARY KEY,
  downloaded_at INTEGER NOT NULL,
  size_bytes INTEGER
);
"""


class FakeStore:
    def __init__(self) -> None:
        self.objects: Dict[str, bytes] = {}
        self.put_order: List[str] = []
        self.deleted: List[str] = []
        self.fail_put_keys: set = set()
        self.fail_put_prefixes: List[str] = []
        self.corrupt_put_prefixes: List[str] = []
        self.list_error: Optional[Exception] = None

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        if key in self.fail_put_keys or any(key.startswith(p) for p in self.fail_put_prefixes):
            raise RuntimeError(f"模拟上传失败: {key}")
        self.put_order.append(key)
        if any(key.startswith(p) for p in self.corrupt_put_prefixes):
            self.objects[key] = data + b"corrupted"
        else:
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


class FakeD1:
    def __init__(self, generation: int = 2, view_id: str = "backup-view") -> None:
        self.conn = sqlite3.connect(":memory:")
        self.export_calls = 0
        self.import_calls: List[str] = []
        self.fail_export = False
        self.fail_import_from: Optional[int] = None
        self.conn.executescript(D1_SCHEMA)
        self.conn.execute(
            "INSERT INTO view_sync (id, generation, order_revision, order_json, initialized, updated_at) "
            "VALUES (1, ?, 2, '[]', 1, 100)",
            (generation,),
        )
        self.conn.execute(
            "INSERT INTO views (id, content, revision, deleted, updated_at) VALUES (?, '{\"score\":1}', 1, 0, 100)",
            (view_id,),
        )
        self.conn.execute(
            "INSERT INTO sessions (token_hash, created_at, expires_at, revoked_at, user_agent) "
            "VALUES ('hash-a', 10, 9999999999, NULL, 'ua')"
        )
        self.conn.execute(
            "INSERT INTO login_limits (bucket, window_start, failures, locked_until) VALUES ('b', 1, 0, 0)"
        )
        self.conn.execute(
            "INSERT INTO data_dispatches (run_date, slot, status, workflow, created_at, updated_at) "
            "VALUES ('2026-12-25', '1630', 'done', 'update-data.yml', 1, 1)"
        )
        self.conn.execute(
            "INSERT INTO backup_monthly_downloads (month, downloaded_at, size_bytes) VALUES ('2026-12', 5, 10)"
        )
        self.conn.commit()

    def _check_statement_budget(self) -> None:
        pass

    def get_state(self) -> Dict[str, Any]:
        return {
            "generation": self.conn.execute("SELECT generation FROM view_sync WHERE id = 1").fetchone()[0],
            "views": self.conn.execute("SELECT id, content FROM views ORDER BY id").fetchall(),
            "sessions": self.conn.execute("SELECT token_hash FROM sessions ORDER BY token_hash").fetchall(),
            "ops": self.conn.execute("SELECT op_id FROM content_ops ORDER BY op_id").fetchall(),
        }

    def set_current_state(
        self,
        *,
        generation: Optional[int] = None,
        view_id: Optional[str] = None,
        add_session: Optional[str] = None,
    ) -> None:
        if generation is not None:
            self.conn.execute("UPDATE view_sync SET generation = ? WHERE id = 1", (generation,))
        if view_id is not None:
            self.conn.execute(
                "INSERT OR REPLACE INTO views (id, content, revision, deleted, updated_at) "
                "VALUES (?, '{\"score\":9}', 2, 0, 200)",
                (view_id,),
            )
        if add_session is not None:
            self.conn.execute(
                "INSERT INTO sessions (token_hash, created_at, expires_at, revoked_at, user_agent) "
                "VALUES (?, 11, 9999999999, NULL, 'ua2')",
                (add_session,),
            )
        self.conn.commit()

    def query_rows(self, sql: str) -> List[Dict[str, Any]]:
        cur = self.conn.execute(sql)
        names = [item[0] for item in cur.description]
        return [dict(zip(names, row)) for row in cur.fetchall()]

    def get_generation(self) -> int:
        row = self.conn.execute("SELECT generation FROM view_sync WHERE id = 1").fetchone()
        if row is None:
            raise RestoreError("缺少 view_sync")
        return int(row[0])

    def export_remote(self, output: Path) -> bytes:
        self.export_calls += 1
        if self.fail_export:
            raise RestoreError("模拟导出失败")
        dump = "PRAGMA foreign_keys=OFF;\n" + "\n".join(self.conn.iterdump()) + "\n"
        Path(output).write_text(dump, encoding="utf-8")
        return dump.encode("utf-8")

    def import_remote(self, sql_file: Path) -> None:
        sql = Path(sql_file).read_text(encoding="utf-8")
        self.import_calls.append(sql)
        if self.fail_import_from is not None and len(self.import_calls) >= self.fail_import_from:
            raise RestoreError("模拟 D1 导入失败")
        normalized = "\n".join(line.strip().upper() for line in sql.splitlines())
        for forbidden in ("BEGIN TRANSACTION;", "BEGIN;", "COMMIT;", "ROLLBACK;", "SAVEPOINT"):
            if forbidden in normalized:
                raise RestoreError(f"D1 导入不接受事务控制语句: {forbidden}")
        try:
            self.conn.executescript(sql)
        except sqlite3.Error as exc:
            raise RestoreError(f"模拟 D1 执行失败: {exc}") from exc


def git(cwd: Path, *args: str) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env.setdefault("GIT_TERMINAL_PROMPT", "0")
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} 失败: {proc.stderr or proc.stdout}")
    return proc


def write_repo_files(repo: Path, marker: str = "原稿") -> None:
    (repo / "content" / "review").mkdir(parents=True, exist_ok=True)
    (repo / "content" / "review" / "2026-12-27.md").write_text(
        f"---\ntitle: 复盘\n---\n\n{marker}\n", encoding="utf-8"
    )
    (repo / "content" / "bookshelf.md").write_text("# 书单\n", encoding="utf-8")
    (repo / "content" / "notes" / "示例书").mkdir(parents=True, exist_ok=True)
    (repo / "content" / "notes" / "示例书" / "01-篇.md").write_text("笔记\n", encoding="utf-8")
    (repo / "data" / "snapshots" / "screener").mkdir(parents=True, exist_ok=True)
    (repo / "data" / "snapshots" / "manifest.json").write_text(
        json.dumps({"dataCutoff": "2026-12-25"}), encoding="utf-8"
    )
    (repo / "data" / "snapshots" / "screener" / "sh000001.json").write_text(
        '{"rows":[[1]]}', encoding="utf-8"
    )
    (repo / "data" / "schema").mkdir(parents=True, exist_ok=True)
    (repo / "data" / "schema" / "snapshots.md").write_text("# 口径\n", encoding="utf-8")
    (repo / "workers" / "migrations").mkdir(parents=True, exist_ok=True)
    for name in ("0001_auth.sql", "0002_content_ops_context.sql", "0003_views_sync.sql"):
        (repo / "workers" / "migrations" / name).write_text("-- migration\n", encoding="utf-8")
    (repo / "package.json").write_text(json.dumps({"version": "0.1.0"}), encoding="utf-8")
    (repo / "outside.txt").write_text("keep\n", encoding="utf-8")


def read_zip(data: bytes) -> Dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        return {name: zf.read(name) for name in zf.namelist()}


def write_zip(entries: Dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buffer.getvalue()


class RestoreTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.origin = base / "origin.git"
        self.repo = base / "repo"
        self.repo.mkdir()
        subprocess.run(
            ["git", "init", "--bare", str(self.origin)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        subprocess.run(
            ["git", "init"],
            cwd=str(self.repo),
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        git(self.repo, "symbolic-ref", "HEAD", "refs/heads/main")
        git(self.repo, "config", "user.email", "test@example.com")
        git(self.repo, "config", "user.name", "Test")
        write_repo_files(self.repo)
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-m", "init")
        git(self.repo, "remote", "add", "origin", str(self.origin))
        git(self.repo, "push", "-u", "origin", "main")

        self.d1 = FakeD1(generation=2, view_id="backup-view")
        self.store = FakeStore()
        self._make_backup()

    def tearDown(self) -> None:
        self.d1.conn.close()
        self.tmp.cleanup()

    def _make_backup(self) -> None:
        dump_path = Path(self.tmp.name) / "backup-d1.sql"
        self.d1.export_remote(dump_path)
        app = collect_app_info(self.repo, env={})
        result = run_backup(
            self.store,
            date=BACKUP_DATE,
            repo_root=self.repo,
            d1_file=dump_path,
            now=NOW_BACKUP,
            app_info=app,
        )
        self.assertTrue(result["ok"], result)
        self.d1.export_calls = 0
        self.store.put_order.clear()

    def mutate_content_and_push(self) -> None:
        (self.repo / "content" / "review" / "2026-12-27.md").write_text(
            "---\ntitle: 复盘\n---\n\n当前更新后的正文\n", encoding="utf-8"
        )
        (self.repo / "content" / "new-after-backup.md").write_text("备份之后新增\n", encoding="utf-8")
        (self.repo / "outside.txt").write_text("keep-updated\n", encoding="utf-8")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-m", "later")
        git(self.repo, "push", "origin", "main")

    def origin_tree(self, ref: str) -> str:
        return git(self.origin, "rev-parse", ref).stdout.strip()

    def head_commit(self) -> str:
        return git(self.repo, "rev-parse", "HEAD").stdout.strip()

    def origin_main(self) -> str:
        return git(self.origin, "rev-parse", "main").stdout.strip()

    def install_reject_hook(self) -> None:
        hook = self.origin / "hooks" / "pre-receive"
        hook.write_text("#!/bin/sh\necho 'simulated push rejection' >&2\nexit 1\n", encoding="utf-8")
        hook.chmod(0o755)


class TargetResolutionTests(unittest.TestCase):
    def test_date_and_month_validation(self) -> None:
        self.assertEqual(validate_date("2026-12-27"), "2026-12-27")
        for bad in ("", "2026-2-3", "2026-02-30", "../../etc", "2026-13-01", "2026-12-32"):
            with self.assertRaises(RestoreError):
                validate_date(bad)
        self.assertEqual(validate_month("2026-12"), "2026-12")
        for bad in ("", "2026-13", "1999-12", "2026-00", "2026-12-01"):
            with self.assertRaises(RestoreError):
                validate_month(bad)

    def test_parse_now_and_durations(self) -> None:
        parsed = parse_now("2026-12-27T09:00:00+08:00")
        self.assertEqual(parsed, dt.datetime(2026, 12, 27, 1, 0, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(parse_now("2026-12-27T01:00:00Z"), parsed)
        with self.assertRaises(RestoreError):
            parse_now("not-a-time")

    def test_resolve_latest_daily_monthly_and_pre_restore(self) -> None:
        store = FakeStore()
        for key in (
            "monthly/full-2026-11.zip",
            "monthly/full-2026-12.zip",
            "monthly/readme.txt",
            "daily/content/2026-12-27.zip",
            "daily/d1/2026-12-27.sql",
            "pre-restore/full-20261227T010203Z.zip",
            "pre-restore/full-20261227T010203Z-2.zip",
            "pre-restore/manual.zip",
        ):
            store.objects[key] = b"x"

        key, d1_key_value, kind, date, month = resolve_target(store, target="latest")
        self.assertEqual(key, "monthly/full-2026-12.zip")
        self.assertIsNone(d1_key_value)
        self.assertEqual(kind, "monthly")
        self.assertIsNone(date)
        self.assertEqual(month, "2026-12")

        key, d1_key_value, kind, date, month = resolve_target(store, target="monthly", month="2026-11")
        self.assertEqual(key, "monthly/full-2026-11.zip")
        self.assertEqual((kind, date, month), ("monthly", None, "2026-11"))

        key, d1_key_value, kind, date, month = resolve_target(
            store, target="daily", date="2026-12-27"
        )
        self.assertEqual(key, "daily/content/2026-12-27.zip")
        self.assertEqual(d1_key_value, "daily/d1/2026-12-27.sql")
        self.assertEqual((kind, date, month), ("daily", "2026-12-27", None))

        # 同一秒的 -2 后缀应比无后缀新。
        key, d1_key_value, kind, _, _ = resolve_target(store, target="pre-restore")
        self.assertEqual(key, "pre-restore/full-20261227T010203Z-2.zip")
        self.assertEqual((kind, d1_key_value), ("monthly", None))

        store.objects["pre-restore/full-20261228T000000Z.zip"] = b"x"
        key, _, _, _, _ = resolve_target(store, target="pre-restore")
        self.assertEqual(key, "pre-restore/full-20261228T000000Z.zip")

        with self.assertRaises(RestoreError):
            resolve_target(store, target="daily", date="../../x")
        with self.assertRaises(RestoreError):
            resolve_target(store, target="monthly", month="2026-99")

    def test_resolve_missing_or_list_error(self) -> None:
        store = FakeStore()
        for target in ("latest", "pre-restore"):
            with self.assertRaises(RestoreError):
                resolve_target(store, target=target)
        store.list_error = RuntimeError("R2 down")
        with self.assertRaises(RestoreError):
            resolve_target(store, target="latest")

    def test_schema_constant_reused(self) -> None:
        self.assertEqual(BACKUP_SCHEMA_VERSION, 1)
        self.assertEqual(CONFIRM_TOKEN, "RESTORE")


class D1SqlTests(unittest.TestCase):
    def test_accepts_export_with_transaction_wrappers_comments_and_trigger(self) -> None:
        dump = """
-- D1 export
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE view_sync (
  id INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL
);
INSERT INTO view_sync (id, generation) VALUES (1, 3);
CREATE TABLE views (id TEXT PRIMARY KEY, note TEXT);
INSERT INTO views (id, note) VALUES ('a', 'semi;colon');
CREATE TRIGGER views_touch AFTER INSERT ON views BEGIN
  UPDATE view_sync SET generation = generation WHERE id = 1;
END;
COMMIT;
-- trailing comment
"""
        statements = filter_d1_statements(dump)
        self.assertNotIn("BEGIN TRANSACTION;", [item.strip().upper() for item in statements])
        self.assertNotIn("COMMIT;", [item.strip().upper() for item in statements])
        self.assertTrue(any("CREATE TRIGGER" in item.upper() for item in statements))
        inspection = inspect_d1_dump(dump)
        self.assertEqual(inspection.generation, 3)
        self.assertEqual(inspection.tables, ["view_sync", "views"])
        self.assertEqual(inspection.triggers, ["views_touch"])
        self.assertEqual(inspection.row_counts["views"], 1)

    def test_rejects_dangerous_or_unknown_statements_and_broken_sql(self) -> None:
        cases = [
            "-- no statements\n",
            "BEGIN; COMMIT;",
            "CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL); INSERT INTO view_sync VALUES (1, 1);\nDROP TABLE view_sync;\n",
            "CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL); INSERT INTO view_sync VALUES (1, 1);\nPRAGMA writable_schema = ON;\n",
            "CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL); INSERT INTO view_sync VALUES (1, 1);\nATTACH DATABASE 'x' AS y;\n",
            "CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL); INSERT INTO view_sync VALUES (1, 1)",
            "CREATE TABLE views (id TEXT); INSERT INTO views VALUES ('a');\n",
            "CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL);\n",
            "CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL); INSERT INTO view_sync VALUES (1, 0);\n",
        ]
        for text in cases:
            with self.subTest(text=text[:60]):
                with self.assertRaises(RestoreError):
                    inspect_d1_dump(text)

    def test_splitter_keeps_trigger_and_strings_intact(self) -> None:
        text = "CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('a;b'); CREATE TRIGGER x AFTER INSERT ON t BEGIN UPDATE t SET a = 'x;y'; END;"
        statements = split_sql_statements(text)
        self.assertEqual(len(statements), 3)
        self.assertTrue(statements[2].upper().startswith("CREATE TRIGGER"))

    def test_build_restore_sql_is_atomic_and_simulates_generation_and_session_clear(self) -> None:
        dump = """
BEGIN TRANSACTION;
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY);
CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL);
CREATE TABLE views (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
INSERT INTO sessions VALUES ('old');
INSERT INTO view_sync VALUES (1, 2);
INSERT INTO views VALUES ('a', 1);
COMMIT;
"""
        inspection = inspect_d1_dump(dump)
        sql = build_restore_sql(
            inspection,
            drop_objects=[("trigger", "t"), ("view", "v"), ("table", "views"), ("table", "view_sync"), ("table", "sessions")],
            set_generation=5,
            clear_sessions=True,
        )
        upper = sql.upper()
        self.assertNotIn("BEGIN TRANSACTION", upper)
        self.assertNotIn("\nCOMMIT;", upper)
        self.assertLess(sql.index("DROP TRIGGER IF EXISTS"), sql.index("DROP VIEW IF EXISTS"))
        self.assertLess(sql.index("DROP VIEW IF EXISTS"), sql.index("DROP TABLE IF EXISTS"))
        self.assertIn("UPDATE view_sync SET generation = 5 WHERE id = 1;", sql)
        self.assertIn("DELETE FROM sessions;", sql)
        simulate_restore_sql(
            sql,
            expected_generation=5,
            expected_row_counts=inspection.row_counts,
            clear_sessions=True,
        )

    def test_simulate_restore_sql_detects_wrong_generation(self) -> None:
        inspection = inspect_d1_dump(
            "CREATE TABLE view_sync (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL);"
            "INSERT INTO view_sync VALUES (1, 2);"
        )
        sql = build_restore_sql(inspection, drop_objects=[], set_generation=3)
        with self.assertRaises(RestoreError):
            simulate_restore_sql(
                sql,
                expected_generation=4,
                expected_row_counts=inspection.row_counts,
                clear_sessions=False,
            )


class PreviewAndValidationTests(RestoreTestBase):
    def collect_restore(self, **kwargs: Any) -> tuple:
        emitted: List[str] = []
        result = run_restore(
            store=self.store,
            repo_root=self.repo,
            d1=self.d1,
            now=NOW_RESTORE,
            emit=emitted.append,
            **kwargs,
        )
        return result, "\n".join(emitted)

    def test_preview_shows_backup_time_files_checksum_version_scopes_and_no_side_effects(self) -> None:
        before_origin = self.origin_main()
        before_d1 = self.d1.get_state()
        emitted: List[str] = []
        result = run_restore(
            store=self.store,
            repo_root=self.repo,
            d1=self.d1,
            target="daily",
            date=BACKUP_DATE,
            restore_content=True,
            restore_d1=True,
            mode="preview",
            now=NOW_RESTORE,
            emit=emitted.append,
        )
        text = "\n".join(emitted)
        self.assertTrue(result["ok"])
        self.assertEqual(result["mode"], "preview")
        self.assertFalse(result["mutated"])
        self.assertIn("备份恢复预演（不修改任何数据）", text)
        self.assertIn("备份时间：", text)
        self.assertIn("2026-12-27T01:02:03Z", text)
        self.assertIn("文件数：content 3 个；data 0 个；归档清单共 3 个文件", text)
        self.assertIn("归档校验：sha256", text)
        self.assertIn("D1 导出校验：sha256", text)
        self.assertIn("本地 SQLite 导入演练通过", text)
        self.assertIn("备份应用版本：version 0.1.0", text)
        self.assertIn("0001_auth.sql", text)
        self.assertIn("兼容性：通过", text)
        self.assertIn("content/：整体替换为备份中的 3 个文件", text)
        self.assertIn("generation 2 → 3", text)
        self.assertIn("pre-restore/full-<UTC时间>.zip", text)
        self.assertIn("预演通过，未修改任何数据", text)
        self.assertEqual(self.store.put_order, [])
        self.assertEqual(self.d1.export_calls, 0)
        self.assertEqual(self.d1.import_calls, [])
        self.assertEqual(self.d1.get_state(), before_d1)
        self.assertEqual(self.origin_main(), before_origin)
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")

    def test_restore_requires_confirm_and_scope(self) -> None:
        emitted: List[str] = []
        with self.assertRaises(RestoreError) as ctx:
            run_restore(
                store=self.store,
                repo_root=self.repo,
                d1=self.d1,
                target="daily",
                date=BACKUP_DATE,
                restore_content=True,
                restore_d1=True,
                mode="restore",
                confirm="",
                now=NOW_RESTORE,
                emit=emitted.append,
            )
        self.assertIn("未确认恢复", str(ctx.exception))
        self.assertIn("confirm=RESTORE", str(ctx.exception))
        self.assertTrue(any("二次确认" in line for line in emitted))
        self.assertEqual(self.store.put_order, [])
        self.assertEqual(self.d1.export_calls, 0)
        self.assertEqual(self.d1.import_calls, [])

        with self.assertRaises(RestoreError):
            run_restore(
                store=self.store,
                repo_root=self.repo,
                d1=self.d1,
                target="daily",
                date=BACKUP_DATE,
                restore_content=False,
                restore_d1=False,
                mode="preview",
                now=NOW_RESTORE,
            )

    def test_incompatible_migrations_stop_before_any_mutation(self) -> None:
        (self.repo / "workers" / "migrations" / "0009_new_feature.sql").write_text(
            "-- new migration\n", encoding="utf-8"
        )
        emitted: List[str] = []
        with self.assertRaises(RestoreError) as ctx:
            run_restore(
                store=self.store,
                repo_root=self.repo,
                d1=self.d1,
                target="monthly",
                month="2026-12",
                restore_content=True,
                restore_d1=True,
                mode="restore",
                confirm="RESTORE",
                now=NOW_RESTORE,
                emit=emitted.append,
            )
        message = str(ctx.exception)
        self.assertIn("不兼容", message)
        self.assertIn("0009_new_feature.sql", message)
        self.assertIn("未修改任何数据", message)
        self.assertEqual(self.store.put_order, [])
        self.assertEqual(self.d1.export_calls, 0)
        self.assertEqual(self.d1.import_calls, [])
        # 只恢复 content 时不校验 D1 迁移，可正常预演并通过。
        result, text = self.collect_restore(
            target="daily",
            date=BACKUP_DATE,
            restore_content=True,
            restore_d1=False,
            mode="preview",
        )
        self.assertTrue(result["ok"])
        self.assertIn("仅恢复 content，不做 D1 迁移一致性校验", text)

    def test_tampered_archive_checksum_and_schema_version_and_paths_are_rejected(self) -> None:
        key = content_key(BACKUP_DATE)
        original = read_zip(self.store.objects[key])

        tampered = dict(original)
        original_doc = original["content/review/2026-12-27.md"]
        tampered["content/review/2026-12-27.md"] = original_doc.replace(
            "原稿".encode("utf-8"), "篡改".encode("utf-8")
        )
        self.assertEqual(len(tampered["content/review/2026-12-27.md"]), len(original_doc))
        self.store.objects[key] = write_zip(tampered)
        with self.assertRaises(RestoreError) as ctx:
            self.collect_restore(
                target="daily", date=BACKUP_DATE, restore_content=True, restore_d1=False, mode="preview"
            )
        self.assertIn("sha256", str(ctx.exception))

        schema = dict(original)
        meta = json.loads(schema["backup-meta.json"].decode("utf-8"))
        meta["schemaVersion"] = 99
        schema["backup-meta.json"] = json.dumps(meta).encode("utf-8")
        self.store.objects[key] = write_zip(schema)
        with self.assertRaises(RestoreError) as ctx:
            self.collect_restore(
                target="daily", date=BACKUP_DATE, restore_content=True, restore_d1=False, mode="preview"
            )
        self.assertIn("schemaVersion", str(ctx.exception))

        traversal = dict(original)
        traversal["../evil.txt"] = b"x"
        self.store.objects[key] = write_zip(traversal)
        with self.assertRaises(RestoreError) as ctx:
            self.collect_restore(
                target="daily", date=BACKUP_DATE, restore_content=True, restore_d1=False, mode="preview"
            )
        self.assertIn("不安全的路径", str(ctx.exception))

        extra = dict(original)
        extra["content/unlisted.md"] = b"x"
        self.store.objects[key] = write_zip(extra)
        with self.assertRaises(RestoreError) as ctx:
            self.collect_restore(
                target="daily", date=BACKUP_DATE, restore_content=True, restore_d1=False, mode="preview"
            )
        self.assertIn("不一致", str(ctx.exception))

        self.store.objects[key] = self.store.objects[key]
        # 恢复原备份后 daily 校验应重新通过。
        self.store.objects[key] = write_zip(original)

    def test_missing_daily_d1_or_archive_is_reported(self) -> None:
        self.store.objects.pop(d1_key(BACKUP_DATE))
        with self.assertRaises(RestoreError) as ctx:
            load_bundle(self.store, target="daily", date=BACKUP_DATE)
        self.assertIn("该日备份不完整", str(ctx.exception))

        self.store.objects.pop(content_key(BACKUP_DATE))
        with self.assertRaises(RestoreError) as ctx:
            load_bundle(self.store, target="daily", date=BACKUP_DATE)
        self.assertIn("找不到备份对象", str(ctx.exception))

    def test_safety_backup_upload_failure_and_verification_failure_abort_before_mutation(self) -> None:
        self.mutate_content_and_push()
        self.d1.set_current_state(generation=4, view_id="current-view", add_session="hash-current")
        content_before = self.origin_tree("main:content")
        d1_before = self.d1.get_state()
        origin_before = self.origin_main()

        self.store.fail_put_prefixes.append(PRE_RESTORE_PREFIX)
        emitted: List[str] = []
        with self.assertRaises(RestoreError) as ctx:
            run_restore(
                store=self.store,
                repo_root=self.repo,
                d1=self.d1,
                target="daily",
                date=BACKUP_DATE,
                restore_content=True,
                restore_d1=True,
                mode="restore",
                confirm="RESTORE",
                now=NOW_RESTORE,
                emit=emitted.append,
            )
        self.assertIn("恢复前安全备份写入失败", str(ctx.exception))
        self.assertIn("未修改任何数据", str(ctx.exception))
        self.assertEqual(self.d1.import_calls, [])
        self.assertEqual(self.d1.get_state(), d1_before)
        self.assertEqual(self.origin_tree("main:content"), content_before)
        self.assertEqual(self.origin_main(), origin_before)
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")
        self.assertNotIn(PRE_RESTORE_LATEST_KEY, self.store.objects)

        # 写入后读取到的字节与本地归档不一致：同样中止，不得继续恢复。
        self.store.fail_put_prefixes.clear()
        self.store.corrupt_put_prefixes.append(PRE_RESTORE_PREFIX)
        with self.assertRaises(RestoreError) as ctx2:
            run_restore(
                store=self.store,
                repo_root=self.repo,
                d1=self.d1,
                target="daily",
                date=BACKUP_DATE,
                restore_content=True,
                restore_d1=True,
                mode="restore",
                confirm="RESTORE",
                now=NOW_RESTORE,
                emit=emitted.append,
            )
        self.assertIn("写入后校验不一致", str(ctx2.exception))
        self.assertEqual(self.d1.import_calls, [])
        self.assertEqual(self.d1.get_state(), d1_before)
        self.assertEqual(self.origin_tree("main:content"), content_before)
        self.assertNotIn(PRE_RESTORE_LATEST_KEY, self.store.objects)

    def test_d1_export_failure_aborts_before_safety_backup(self) -> None:
        self.d1.fail_export = True
        with self.assertRaises(RestoreError) as ctx:
            self.collect_restore(
                target="daily",
                date=BACKUP_DATE,
                restore_content=True,
                restore_d1=True,
                mode="restore",
                confirm="RESTORE",
            )
        self.assertIn("导出当前 D1 失败", str(ctx.exception))
        self.assertEqual(self.d1.import_calls, [])
        self.assertEqual(self.store.put_order, [])
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")


    def test_content_only_restore_replaces_content_commits_pushes_and_safety_backup(self) -> None:
        self.mutate_content_and_push()
        before_origin = self.origin_main()
        d1_before = self.d1.get_state()
        emitted: List[str] = []
        summary_path = Path(self.tmp.name) / "summary.md"
        output_path = Path(self.tmp.name) / "output.txt"
        result = run_restore(
            store=self.store,
            repo_root=self.repo,
            d1=self.d1,
            target="daily",
            date=BACKUP_DATE,
            restore_content=True,
            restore_d1=False,
            mode="restore",
            confirm="RESTORE",
            now=NOW_RESTORE,
            emit=emitted.append,
            summary_path=summary_path,
            github_output_path=output_path,
        )
        text = "\n".join(emitted)
        self.assertTrue(result["ok"])
        self.assertTrue(result["mutated"])
        self.assertTrue(result["verified"])
        self.assertEqual(result["backup"]["archiveKey"], content_key(BACKUP_DATE))
        self.assertIsNone(result["d1"])
        content_result = result["content"]
        self.assertIsNotNone(content_result)
        self.assertTrue(content_result["restored"])
        self.assertTrue(content_result["changed"])
        self.assertEqual(content_result["fileCount"], 3)
        self.assertTrue(content_result["remoteVerified"])
        self.assertEqual(len(content_result["commit"]), 40)

        # content/ 整体替换为备份快照：备份后新增的文件删除，改动恢复原样，范围外文件不动。
        self.assertFalse((self.repo / "content" / "new-after-backup.md").exists())
        self.assertIn("原稿", (self.repo / "content" / "review" / "2026-12-27.md").read_text(encoding="utf-8"))
        self.assertEqual((self.repo / "outside.txt").read_text(encoding="utf-8"), "keep-updated\n")
        self.assertEqual((self.repo / "content" / "bookshelf.md").read_text(encoding="utf-8"), "# 书单\n")

        # 单个提交推送到 main，提交只包含 content/ 下改动，二次读取 origin/main 校验通过。
        new_origin = self.origin_main()
        self.assertNotEqual(new_origin, before_origin)
        self.assertEqual(new_origin, self.head_commit())
        self.assertEqual(new_origin, content_result["commit"])
        self.assertTrue(
            git(self.repo, "log", "-1", "--format=%s").stdout.startswith("chore(restore):")
        )
        changed_files = [
            line
            for line in git(self.repo, "show", "--name-only", "--format=", new_origin).stdout.splitlines()
            if line.strip()
        ]
        self.assertTrue(changed_files)
        self.assertTrue(all(path.startswith("content/") for path in changed_files), changed_files)
        self.assertEqual(
            git(self.origin, "rev-parse", "main:content").stdout.strip(),
            git(self.repo, "rev-parse", "HEAD:content").stdout.strip(),
        )

        # 仅恢复 content：D1 未导出前恢复状态之外的导入，状态保持不变。
        self.assertEqual(self.d1.import_calls, [])
        self.assertEqual(self.d1.export_calls, 1)
        self.assertEqual(self.d1.get_state(), d1_before)

        pre = result["preRestore"]
        pre_key = pre["key"]
        self.assertTrue(pre_key.startswith("pre-restore/full-20261228T020304Z"))
        self.assertEqual(pre_key, "pre-restore/full-20261228T020304Z.zip")
        self.assertEqual(self.store.put_order, [pre_key, PRE_RESTORE_LATEST_KEY])
        self.assertEqual(pre["sha256"], hashlib.sha256(self.store.objects[pre_key]).hexdigest())
        safety_entries = read_zip(self.store.objects[pre_key])
        self.assertIn("backup-meta.json", safety_entries)
        self.assertIn("app-version.json", safety_entries)
        self.assertIn("d1.sql", safety_entries)
        self.assertIn("content/new-after-backup.md", safety_entries)
        self.assertIn("当前更新后的正文", safety_entries["content/review/2026-12-27.md"].decode("utf-8"))
        self.assertIn("backup-view", safety_entries["d1.sql"].decode("utf-8"))
        verified_safety = verify_backup_bundle(pre_key, self.store.objects[pre_key], source_kind="monthly")
        self.assertEqual(verified_safety.backup_date, "2026-12-28")
        self.assertEqual(verified_safety.content_files["new-after-backup.md"], "备份之后新增\n".encode("utf-8"))

        index = json.loads(self.store.objects[PRE_RESTORE_LATEST_KEY].decode("utf-8"))
        self.assertEqual(index["schemaVersion"], BACKUP_SCHEMA_VERSION)
        self.assertEqual(index["kind"], "pre-restore-index")
        self.assertEqual(index["key"], pre_key)
        self.assertEqual(index["sha256"], pre["sha256"])
        self.assertEqual(index["restoredFrom"], content_key(BACKUP_DATE))
        self.assertEqual(index["scopes"], {"content": True, "d1": False})
        self.assertEqual(index["backupDate"], "2026-12-28")
        self.assertTrue(index["app"]["version"])

        self.assertIn("备份恢复完成（已校验）", text)
        self.assertIn("content：已推送到 main", text)
        self.assertIn("D1：未在本次恢复范围", text)
        self.assertIn("恢复前安全备份：`pre-restore/full-", text)
        self.assertIn("Deploy to GitHub Pages", text)
        plan_and_result = summary_path.read_text(encoding="utf-8")
        self.assertIn("备份恢复计划（执行前确认）", plan_and_result)
        self.assertIn("备份恢复完成（已校验）", plan_and_result)
        self.assertNotIn("content 不在本次恢复范围", plan_and_result)
        self.assertEqual(
            output_path.read_text(encoding="utf-8").splitlines(),
            ["content_changed=true", "d1_restored=false"],
        )

    def test_content_restore_without_diff_does_not_commit_and_keeps_page(self) -> None:
        self.d1.set_current_state(generation=5, view_id="current-view", add_session="hash-current")
        d1_before = self.d1.get_state()
        origin_before = self.origin_main()
        result, text = self.collect_restore(
            target="daily",
            date=BACKUP_DATE,
            restore_content=True,
            restore_d1=False,
            mode="restore",
            confirm="RESTORE",
        )
        content_result = result["content"]
        self.assertFalse(content_result["changed"])
        self.assertIsNone(content_result["commit"])
        self.assertTrue(content_result["restored"])
        self.assertEqual(content_result["attempts"], 1)
        self.assertEqual(self.origin_main(), origin_before)
        self.assertEqual(self.head_commit(), origin_before)
        self.assertEqual(self.d1.get_state(), d1_before)
        self.assertEqual(self.d1.import_calls, [])
        self.assertIn(self.d1.export_calls, (1, 2))
        self.assertIn("与备份快照一致", text)
        self.assertIn("不需要重新部署 Pages", text)
        self.assertIn(PRE_RESTORE_LATEST_KEY, self.store.objects)
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")

    def test_d1_only_restore_bumps_generation_clears_sessions_and_keeps_content(self) -> None:
        self.mutate_content_and_push()
        self.d1.set_current_state(generation=4, view_id="current-view", add_session="hash-current")
        origin_before = self.origin_main()
        content_before = self.origin_tree("main:content")
        emitted: List[str] = []
        result = run_restore(
            store=self.store,
            repo_root=self.repo,
            d1=self.d1,
            target="latest",
            restore_content=False,
            restore_d1=True,
            mode="restore",
            confirm="RESTORE",
            now=NOW_RESTORE,
            emit=emitted.append,
        )
        text = "\n".join(emitted)
        self.assertTrue(result["ok"])
        self.assertIsNone(result["content"])
        d1_result = result["d1"]
        self.assertTrue(d1_result["restored"])
        self.assertTrue(d1_result["verified"])
        self.assertEqual(d1_result["previousGeneration"], 4)
        self.assertEqual(d1_result["backupGeneration"], 2)
        self.assertEqual(d1_result["newGeneration"], 5)
        self.assertTrue(d1_result["clearedSessions"])

        state = self.d1.get_state()
        self.assertEqual(state["generation"], 5)
        self.assertEqual(state["views"], [("backup-view", '{"score":1}')])
        self.assertEqual(state["sessions"], [])
        self.assertEqual(
            self.d1.conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0
        )
        self.assertEqual(
            self.d1.conn.execute("SELECT COUNT(*) FROM views").fetchone()[0], 1
        )
        self.assertEqual(len(self.d1.import_calls), 1)
        self.assertIn("UPDATE view_sync SET generation = 5 WHERE id = 1;", self.d1.import_calls[0])
        self.assertIn("DELETE FROM sessions;", self.d1.import_calls[0])

        # 仅恢复 D1：content 和 Git main 完全不变，不需要重新部署。
        self.assertTrue((self.repo / "content" / "new-after-backup.md").is_file())
        self.assertEqual(self.origin_tree("main:content"), content_before)
        self.assertEqual(self.origin_main(), origin_before)
        self.assertEqual(self.head_commit(), origin_before)
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")

        pre_key = result["preRestore"]["key"]
        safety = read_zip(self.store.objects[pre_key])
        self.assertIn("content/new-after-backup.md", safety)
        self.assertIn("current-view", safety["d1.sql"].decode("utf-8"))
        self.assertIn('"content": false', self.store.objects[PRE_RESTORE_LATEST_KEY].decode("utf-8"))
        self.assertIn("content 不在本次恢复范围、未修改 content/，不需要重新部署 Pages。", text)
        self.assertIn("D1：已恢复并校验通过", text)
        self.assertIn("generation 4 → 5", text)
        self.assertIn("重新登录", text)

    def test_d1_restore_uses_max_of_current_and_backup_generation(self) -> None:
        self.d1.set_current_state(generation=1, view_id="current-view", add_session="hash-current")
        result, _ = self.collect_restore(
            target="daily",
            date=BACKUP_DATE,
            restore_content=False,
            restore_d1=True,
            mode="restore",
            confirm="RESTORE",
        )
        d1_result = result["d1"]
        self.assertEqual(d1_result["previousGeneration"], 1)
        self.assertEqual(d1_result["backupGeneration"], 2)
        self.assertEqual(d1_result["newGeneration"], 3)
        self.assertEqual(self.d1.get_generation(), 3)

    def test_restores_both_scopes_atomically_and_reports_outputs(self) -> None:
        self.mutate_content_and_push()
        self.d1.set_current_state(generation=10, view_id="current-view", add_session="hash-current")
        origin_before = self.origin_main()
        emitted: List[str] = []
        output_path = Path(self.tmp.name) / "output.txt"
        result = run_restore(
            store=self.store,
            repo_root=self.repo,
            d1=self.d1,
            target="latest",
            restore_content=True,
            restore_d1=True,
            mode="restore",
            confirm="RESTORE",
            now=NOW_RESTORE,
            emit=emitted.append,
            github_output_path=output_path,
        )
        text = "\n".join(emitted)
        self.assertTrue(result["ok"])
        self.assertEqual(result["content"]["changed"], True)
        self.assertTrue(result["content"]["remoteVerified"])
        self.assertEqual(result["d1"]["newGeneration"], 11)
        self.assertEqual(result["d1"]["previousGeneration"], 10)
        self.assertEqual(self.d1.get_generation(), 11)
        self.assertEqual(self.d1.get_state()["sessions"], [])
        self.assertEqual(self.d1.get_state()["views"], [("backup-view", '{"score":1}')])
        self.assertNotEqual(self.origin_main(), origin_before)
        self.assertFalse((self.repo / "content" / "new-after-backup.md").exists())
        self.assertEqual((self.repo / "outside.txt").read_text(encoding="utf-8"), "keep-updated\n")
        self.assertEqual(
            output_path.read_text(encoding="utf-8").splitlines(),
            ["content_changed=true", "d1_restored=true"],
        )
        self.assertIn("content：已推送到 main", text)
        self.assertIn("D1：已恢复并校验通过", text)
        self.assertIn("generation 10 → 11", text)
        self.assertIn("Deploy to GitHub Pages", text)
        self.assertIn("所有设备需要重新登录", text)
        self.assertIn("不会自动并入备份之后的更新", text)
        self.assertIn("pre-restore/full-", text)
        pre_key = result["preRestore"]["key"]
        self.assertIn(pre_key, self.store.objects)
        index = json.loads(self.store.objects[PRE_RESTORE_LATEST_KEY].decode("utf-8"))
        self.assertEqual(index["scopes"], {"content": True, "d1": True})
        self.assertEqual(index["restoredFrom"], monthly_key(BACKUP_DATE))

    def test_failure_after_d1_restore_rolls_back_both_scopes(self) -> None:
        self.mutate_content_and_push()
        self.d1.set_current_state(generation=4, view_id="current-view", add_session="hash-current")
        origin_before = self.origin_main()
        content_before = self.origin_tree("main:content")
        d1_before = self.d1.get_state()
        self.install_reject_hook()
        with self.assertRaises(RestoreError) as ctx:
            self.collect_restore(
                target="daily",
                date=BACKUP_DATE,
                restore_content=True,
                restore_d1=True,
                mode="restore",
                confirm="RESTORE",
            )
        message = str(ctx.exception)
        self.assertIn("已回滚 D1 到恢复前状态", message)
        self.assertIn("未留下半套数据", message)
        self.assertEqual(len(self.d1.import_calls), 2)
        self.assertEqual(self.d1.get_state(), d1_before)
        self.assertEqual(self.d1.get_generation(), 4)
        self.assertEqual(self.d1.get_state()["views"], [("backup-view", '{"score":1}'), ("current-view", '{"score":9}')])
        self.assertEqual(len(self.d1.get_state()["sessions"]), 2)
        # 内容仍为恢复前状态，origin/main 未变化，没有半套恢复。
        self.assertEqual(self.origin_main(), origin_before)
        self.assertEqual(self.origin_tree("main:content"), content_before)
        self.assertTrue((self.repo / "content" / "new-after-backup.md").is_file())
        self.assertEqual((self.repo / "outside.txt").read_text(encoding="utf-8"), "keep-updated\n")
        self.assertEqual(git(self.repo, "status", "--porcelain").stdout, "")
        self.assertIn(PRE_RESTORE_LATEST_KEY, self.store.objects)

    def test_rollback_failure_is_explicit_with_safety_backup_key(self) -> None:
        self.mutate_content_and_push()
        self.d1.set_current_state(generation=4, view_id="current-view", add_session="hash-current")
        self.install_reject_hook()
        self.d1.fail_import_from = 2
        with self.assertRaises(RestoreError) as ctx:
            self.collect_restore(
                target="daily",
                date=BACKUP_DATE,
                restore_content=True,
                restore_d1=True,
                mode="restore",
                confirm="RESTORE",
            )
        message = str(ctx.exception)
        self.assertIn("回滚 D1 也失败", message)
        self.assertIn("当前 D1 可能不是预期状态", message)
        self.assertIn("pre-restore/full-", message)
        self.assertIn("恢复前安全备份是", message)
        self.assertEqual(len(self.d1.import_calls), 2)
        self.assertEqual(self.d1.get_generation(), 5)
        self.assertIn(PRE_RESTORE_LATEST_KEY, self.store.objects)

    def test_restore_from_pre_restore_safety_backup_round_trip(self) -> None:
        self.mutate_content_and_push()
        first, _ = self.collect_restore(
            target="daily",
            date=BACKUP_DATE,
            restore_content=True,
            restore_d1=False,
            mode="restore",
            confirm="RESTORE",
        )
        self.assertFalse((self.repo / "content" / "new-after-backup.md").exists())
        safety_key = first["preRestore"]["key"]
        second_emitted: List[str] = []
        second = run_restore(
            store=self.store,
            repo_root=self.repo,
            d1=self.d1,
            target="pre-restore",
            restore_content=True,
            restore_d1=False,
            mode="restore",
            confirm="RESTORE",
            now=NOW_RESTORE + dt.timedelta(hours=1),
            emit=second_emitted.append,
        )
        self.assertEqual(second["backup"]["archiveKey"], safety_key)
        self.assertTrue((self.repo / "content" / "new-after-backup.md").is_file())
        self.assertIn(
            "当前更新后的正文",
            (self.repo / "content" / "review" / "2026-12-27.md").read_text(encoding="utf-8"),
        )
        self.assertNotEqual(second["preRestore"]["key"], safety_key)
        self.assertIn("pre-restore/full-", second["preRestore"]["key"])

    def test_same_second_safety_backup_uses_suffix_without_overwriting(self) -> None:
        first, _ = self.collect_restore(
            target="daily",
            date=BACKUP_DATE,
            restore_content=True,
            restore_d1=False,
            mode="restore",
            confirm="RESTORE",
        )
        second, _ = self.collect_restore(
            target="daily",
            date=BACKUP_DATE,
            restore_content=True,
            restore_d1=False,
            mode="restore",
            confirm="RESTORE",
        )
        self.assertEqual(
            first["preRestore"]["key"], "pre-restore/full-20261228T020304Z.zip"
        )
        self.assertEqual(
            second["preRestore"]["key"], "pre-restore/full-20261228T020304Z-2.zip"
        )
        self.assertIn(first["preRestore"]["key"], self.store.objects)
        self.assertIn(second["preRestore"]["key"], self.store.objects)
        index = json.loads(self.store.objects[PRE_RESTORE_LATEST_KEY].decode("utf-8"))
        self.assertEqual(index["key"], second["preRestore"]["key"])

    def test_cli_main_preview_and_failure_summary(self) -> None:
        summary = Path(self.tmp.name) / "summary.md"
        output = Path(self.tmp.name) / "output.txt"
        with mock.patch.dict(
            os.environ,
            {"GITHUB_STEP_SUMMARY": str(summary), "GITHUB_OUTPUT": str(output)},
            clear=False,
        ):
            with mock.patch.object(R2Store, "from_env", return_value=self.store):
                with mock.patch.object(restore_module, "WranglerD1", return_value=self.d1):
                    with contextlib.redirect_stdout(io.StringIO()) as stdout:
                        code = restore_module.main(
                            [
                                "--mode",
                                "preview",
                                "--target",
                                "daily",
                                "--date",
                                BACKUP_DATE,
                                "--content",
                                "--d1",
                                "--repo-root",
                                str(self.repo),
                            ]
                        )
        self.assertIn("备份恢复预演（不修改任何数据）", stdout.getvalue())
        self.assertEqual(code, 0)
        self.assertIn("备份恢复预演（不修改任何数据）", summary.read_text(encoding="utf-8"))
        self.assertFalse(output.exists())

        summary2 = Path(self.tmp.name) / "summary2.md"
        output2 = Path(self.tmp.name) / "output2.txt"
        with mock.patch.dict(
            os.environ,
            {"GITHUB_STEP_SUMMARY": str(summary2), "GITHUB_OUTPUT": str(output2)},
            clear=False,
        ):
            with mock.patch.object(R2Store, "from_env", return_value=self.store):
                with mock.patch.object(restore_module, "WranglerD1", return_value=self.d1):
                    with contextlib.redirect_stdout(io.StringIO()):
                        with contextlib.redirect_stderr(io.StringIO()):
                            code2 = restore_module.main(
                                [
                                    "--mode",
                                    "restore",
                                    "--target",
                                    "daily",
                                    "--date",
                                    BACKUP_DATE,
                                    "--content",
                                    "--d1",
                                    "--confirm",
                                    "WRONG",
                                    "--repo-root",
                                    str(self.repo),
                                ]
                            )
        self.assertEqual(code2, 1)
        failure_summary = summary2.read_text(encoding="utf-8")
        self.assertIn("恢复失败（未当作成功）", failure_summary)
        self.assertIn("未确认恢复", failure_summary)
        self.assertFalse(output2.exists())
        self.assertEqual(self.store.put_order, [])
        self.assertEqual(self.d1.import_calls, [])

    def test_restore_source_never_force_pushes_or_contains_secrets(self) -> None:
        source = (
            Path(__file__).resolve().parents[2] / "scripts" / "backup" / "restore.py"
        ).read_text(encoding="utf-8")
        for marker in ("--force", "push -f", "ghp_", "github_pat_", "AKIA"):
            self.assertNotIn(marker, source)
        self.assertIn('"push", "origin", "HEAD:main"', source)
        self.assertIn("confirm", source)


class WranglerD1EnvTests(unittest.TestCase):
    def test_wrangler_banner_env_uses_boolean_string(self) -> None:
        completed = mock.Mock(returncode=0, stdout="[]", stderr="")
        with mock.patch.dict(os.environ, {"WRANGLER_HIDE_BANNER": "1"}, clear=False), \
                mock.patch.object(restore_module.subprocess, "run", return_value=completed) as run:
            wrangler = restore_module.WranglerD1(Path("."))
            wrangler._run(("d1", "execute", "stock-workbench"))
        env = run.call_args.kwargs["env"]
        self.assertEqual(env["WRANGLER_HIDE_BANNER"], "true")


if __name__ == "__main__":
    unittest.main()
