"""恢复 workflow 的静态约束检查（离线、只用标准库）。"""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "restore.yml"
BACKUP_WORKFLOW = ROOT / ".github" / "workflows" / "backup.yml"


class RestoreWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.text = WORKFLOW.read_text(encoding="utf-8")

    def test_manual_only_trigger_and_inputs(self) -> None:
        text = self.text
        self.assertIn("workflow_dispatch:", text)
        self.assertNotIn("schedule:", text)
        self.assertNotIn("pull_request:", text)
        self.assertNotIn("  push:", text)
        # 模式：默认只预演；正式恢复需显式选择。
        self.assertIn("- preview", text)
        self.assertIn("- restore", text)
        self.assertIn("default: 'preview'", text)
        # 目标：最近备份 / 指定日期日备 / 指定月份月备 / 最近恢复前安全备份。
        for target in ("latest", "daily", "monthly", "pre-restore"):
            self.assertIn(f"          - {target}", text)
        self.assertIn("date:", text)
        self.assertIn("month:", text)
        # MD 范围与 D1 配置范围分别选择；默认都不恢复。
        self.assertIn("restore_content:", text)
        self.assertIn("restore_d1:", text)
        self.assertEqual(text.count("default: 'no'"), 2)
        self.assertIn("confirm:", text)
        self.assertIn("default: ''", text)

    def test_runs_offline_tests_then_restore_script_with_selected_scope(self) -> None:
        text = self.text
        self.assertIn("python3 -m unittest discover -s tests/python", text)
        self.assertIn("pip install -r scripts/requirements.txt", text)
        self.assertIn("pnpm install --frozen-lockfile", text)
        self.assertIn("python3 -m scripts.backup.restore", text)
        self.assertIn('args=(--mode "$RESTORE_MODE" --target "$RESTORE_TARGET" --confirm "$RESTORE_CONFIRM")', text)
        self.assertIn("args+=(--date \"$RESTORE_DATE\")", text)
        self.assertIn("args+=(--month \"$RESTORE_MONTH\")", text)
        self.assertIn("args+=(--content)", text)
        self.assertIn("args+=(--d1)", text)
        self.assertIn('if [ "$RESTORE_TARGET" = "daily" ]; then', text)
        self.assertIn('if [ "$RESTORE_TARGET" = "monthly" ]; then', text)
        self.assertIn("ref: main", text)
        self.assertIn("fetch-depth: 0", text)

    def test_uses_required_secrets_least_permissions_and_shared_concurrency(self) -> None:
        text = self.text
        for secret in (
            "secrets.CLOUDFLARE_API_TOKEN",
            "secrets.CLOUDFLARE_ACCOUNT_ID",
            "secrets.R2_ACCOUNT_ID",
            "secrets.R2_ACCESS_KEY_ID",
            "secrets.R2_SECRET_ACCESS_KEY",
            "secrets.R2_BUCKET_NAME",
        ):
            self.assertIn(secret, text)
        self.assertIn("permissions:", text)
        self.assertIn("contents: write", text)
        self.assertIn("actions: write", text)
        self.assertIn("concurrency:", text)
        self.assertIn("group: data-backup", text)
        self.assertIn("cancel-in-progress: false", text)
        # 与自动备份共用并发组，避免恢复与自动新增备份同时写 R2。
        self.assertIn("group: data-backup", BACKUP_WORKFLOW.read_text(encoding="utf-8"))

    def test_failure_never_success_and_no_force_push(self) -> None:
        text = self.text
        self.assertIn("set -euo pipefail", text)
        self.assertNotIn("continue-on-error", text)
        self.assertNotIn("|| true", text)
        self.assertNotIn("--force", text)
        self.assertNotIn("push -f", text)
        self.assertNotIn("+HEAD:main", text)
        self.assertIn("GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}", text)
        self.assertIn("if ! gh workflow run deploy.yml", text)
        self.assertIn("exit 1", text)
        self.assertIn("$GITHUB_STEP_SUMMARY", text)

    def test_deploy_only_triggered_after_content_changed(self) -> None:
        text = self.text
        self.assertIn("id: restore", text)
        self.assertIn("if: steps.restore.outputs.content_changed == 'true'", text)
        self.assertIn("gh workflow run deploy.yml --repo \"$GITHUB_REPOSITORY\" --ref main", text)
        script = (ROOT / "scripts" / "backup" / "restore.py").read_text(encoding="utf-8")
        self.assertIn("content_changed=", script)
        self.assertIn("d1_restored=", script)

    def test_no_secret_values_in_workflow(self) -> None:
        text = self.text
        for marker in ("ghp_", "github_pat_", "AKIA", "R2_SECRET_ACCESS_KEY=", "BEGIN PRIVATE KEY"):
            self.assertNotIn(marker, text)


if __name__ == "__main__":
    unittest.main()
