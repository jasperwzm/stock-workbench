"""数据更新 workflow 的静态检查（离线、只用标准库）。

运行：python3 -m unittest discover -s tests/python -v
"""
from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "update-data.yml"


class UpdateDataWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.text = WORKFLOW.read_text(encoding="utf-8")

    def test_triggers_manual_and_schedule_slots(self) -> None:
        text = self.text
        self.assertIn("workflow_dispatch:", text)
        self.assertIn("type: choice", text)
        self.assertIn("- '1630'", text)
        self.assertIn("- '1830'", text)
        self.assertIn("schedule:", text)
        # 16:30 / 18:30 Asia/Shanghai = 08:30 / 10:30 UTC，周一至周五。
        self.assertIn("cron: '30 8 * * 1-5'", text)
        self.assertIn("cron: '30 10 * * 1-5'", text)
        # 兜底 schedule 按事件 cron 表达式选择档位，不能拿工作日硬更新（交易日由脚本探针判断）。
        self.assertIn("'30 8 * * 1-5') slot=\"1630\"", text)

    def test_runs_datasource_pipeline_with_temp_raw_archive(self) -> None:
        text = self.text
        self.assertIn("python3 -m unittest discover -s tests/python", text)
        self.assertIn("python3 -m scripts.data.update_snapshots", text)
        self.assertIn('python3 -m scripts.rps.update_daily --slot "$SLOT"', text)
        self.assertIn('args=(--slot "$SLOT" --raw-dir "$RAW_DIR")', text)
        self.assertIn("RAW_DIR: ${{ runner.temp }}/raw", text)
        # 原始响应只写 runner 临时目录，不进入仓库 / 提交。
        self.assertNotIn("raw-dir data/", text)
        self.assertNotIn("raw-dir ./", text)

    def test_uses_market_r2_bucket_and_python_dependencies(self) -> None:
        text = self.text
        self.assertIn("python3 -m pip install -r scripts/requirements.txt", text)
        self.assertIn('--store r2', text)
        self.assertIn(
            'python3 -m scripts.rps.update_daily --slot "$SLOT" --store r2', text
        )
        for secret in (
            "secrets.MARKET_R2_ACCOUNT_ID",
            "secrets.MARKET_R2_ACCESS_KEY_ID",
            "secrets.MARKET_R2_SECRET_ACCESS_KEY",
            "secrets.MARKET_R2_BUCKET_NAME",
        ):
            self.assertIn(secret, text)
        # 行情桶与备份桶凭据分开，不复用备份 R2 secrets。
        self.assertNotIn("secrets.R2_BUCKET_NAME", text)
        self.assertNotIn("secrets.R2_ACCESS_KEY_ID", text)

    def test_permissions_and_serial_execution(self) -> None:
        text = self.text
        self.assertIn("permissions:", text)
        self.assertIn("contents: write", text)
        self.assertIn("actions: write", text)
        self.assertIn("concurrency:", text)
        self.assertIn("group: update-market-data", text)
        self.assertIn("cancel-in-progress: false", text)
        self.assertIn("fetch-depth: 0", text)

    def test_failure_never_commits_or_overwrites_and_never_force_pushes(self) -> None:
        text = self.text
        self.assertIn("set -euo pipefail", text)
        self.assertNotIn("continue-on-error", text)
        # 取数失败时脚本退出码非 0，直接终止步骤，不执行后续 git add / commit。
        self.assertIn("python3 -m scripts.data.update_snapshots \"${args[@]}\"", text)
        self.assertNotIn("|| true", text)
        self.assertNotIn("git add -A", text)
        self.assertNotIn("git add .", text)
        self.assertNotIn("--force", text)
        self.assertNotIn("push -f", text)
        self.assertNotIn("+HEAD:main", text)
        # 推送被拒时重新对齐最新 main 再取数，普通 push，不 force。
        self.assertIn("git fetch origin main", text)
        self.assertIn("git reset --hard origin/main", text)
        self.assertIn("git push origin HEAD:main", text)

    def test_commit_limited_to_snapshot_paths(self) -> None:
        text = self.text
        self.assertIn("git add -- data/snapshots", text)
        allowed = (
            "data/snapshots/screener/sh000001.json",
            "data/snapshots/screener/sz399006.json",
            "data/snapshots/sentiment.json",
            "data/snapshots/fear-greed.json",
            "data/snapshots/rps.json",
            "data/snapshots/panorama.json",
            "data/snapshots/sector-heatmap.json",
            "data/snapshots/manifest.json",
        )
        for path in allowed:
            self.assertIn(f"'{path}'", text)
        self.assertIn("市场全景", text)
        self.assertIn("板块热力图", text)
        self.assertIn("git status --porcelain -uall", text)
        self.assertIn("git diff --cached --name-only", text)
        self.assertIn("check_only_allowed_paths", text)
        self.assertIn("拒绝提交", text)

    def test_explicit_deploy_dispatch_because_github_token_push_does_not_trigger_downstream(self) -> None:
        text = self.text
        # 默认 GITHUB_TOKEN 推送不会触发下游 push workflow；必须显式 workflow_dispatch。
        self.assertIn("Trigger Pages deploy", text)
        self.assertIn("if: steps.publish.outputs.pushed == 'true'", text)
        self.assertIn("gh workflow run deploy.yml", text)
        self.assertIn("GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}", text)
        self.assertIn("workflow_dispatch", text)
        # 派发失败要显式失败，不能静默提交了数据却不更新页面。
        self.assertIn("if ! gh workflow run deploy.yml", text)
        self.assertIn("exit 1", text)

    def test_no_hardcoded_secrets(self) -> None:
        text = self.text
        self.assertIn("${{ secrets.GITHUB_TOKEN }}", text)
        for marker in ("ghp_", "github_pat_", "AKIA", "secret_key:"):
            self.assertNotIn(marker, text)


if __name__ == "__main__":
    unittest.main()
