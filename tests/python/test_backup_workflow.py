"""备份 workflow 的静态约束检查（离线、只用标准库）。"""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "backup.yml"


class BackupWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.text = WORKFLOW.read_text(encoding="utf-8")

    def test_schedule_and_manual_trigger(self) -> None:
        text = self.text
        self.assertIn("schedule:", text)
        self.assertIn("cron: '0 19 * * *'", text)
        self.assertIn("workflow_dispatch:", text)
        self.assertIn("date:", text)

    def test_exports_d1_and_runs_backup_script_with_r2_secrets(self) -> None:
        text = self.text
        self.assertIn("python3 -m unittest discover -s tests/python", text)
        self.assertIn("pnpm exec wrangler d1 export", text)
        self.assertIn("--remote", text)
        self.assertIn("scripts.backup.run_backup", text)
        self.assertIn('--d1-file "$D1_FILE"', text)
        self.assertIn("${{ runner.temp }}/d1-export.sql", text)
        for secret in (
            "secrets.CLOUDFLARE_API_TOKEN",
            "secrets.CLOUDFLARE_ACCOUNT_ID",
            "secrets.R2_ACCOUNT_ID",
            "secrets.R2_ACCESS_KEY_ID",
            "secrets.R2_SECRET_ACCESS_KEY",
            "secrets.R2_BUCKET_NAME",
        ):
            self.assertIn(secret, text)
        self.assertIn("pip install -r scripts/requirements.txt", text)

    def test_failure_is_visible_and_does_not_mark_success(self) -> None:
        text = self.text
        self.assertIn("if: failure()", text)
        self.assertIn("--fail-status", text)
        self.assertNotIn("continue-on-error", text)
        self.assertNotIn("|| true", text)
        self.assertIn("permissions:", text)
        self.assertIn("contents: read", text)
        self.assertIn("concurrency:", text)
        self.assertIn("cancel-in-progress: false", text)

    def test_no_secret_values_or_destructive_git_commands(self) -> None:
        text = self.text
        for marker in ("ghp_", "github_pat_", "AKIA", "R2_SECRET_ACCESS_KEY="):
            self.assertNotIn(marker, text)
        self.assertNotIn("git push", text)
        self.assertNotIn("--force", text)


if __name__ == "__main__":
    unittest.main()
