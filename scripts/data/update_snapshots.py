#!/usr/bin/env python3
"""阶段二自动取数入口：抓取 → 合并 → 校验 → 写快照与 manifest。

用法（在仓库根目录）：
    python3 -m scripts.data.update_snapshots --slot 1630
    python3 -m scripts.data.update_snapshots --slot 1830 --raw-dir /tmp/raw

规则：
- 四项数据（上证 / 创业板日线、市场广度、自建情绪指数）全部抓取 / 计算并校验通过才写文件；
  任一失败不覆盖任何旧快照，退出码 1（原始响应仍按 --raw-dir 留档便于排查）。
- 自建情绪指数不依赖外部接口，由上证日线与市场广度快照按固定口径计算最新值与每日历史（见 fear_greed.py）。
- 16:30 档（--slot 1630）允许上游尚未发布当日数据：该数据集保持旧值、退出码 0，
  提醒 18:30 再补；18:30 档（默认）仍未发布视为失败，退出码 1。
- 重复运行同一天幂等：已有当日数据或校验后无新增时不重写文件。
"""
from __future__ import annotations

import argparse
import copy
import datetime as _dt
import json
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from .fear_greed import compute_fear_greed
from .http import HttpClient, SourceError
from .sources import (
    RawResponse,
    TradeProbe,
    breadth_sources,
    fetch_trade_probe,
    index_sources,
)
from .validate import (
    ValidationError,
    merge_breadth,
    merge_fear_greed,
    merge_index,
    parse_date,
    validate_breadth_snapshot,
    validate_fear_greed_snapshot,
    validate_index_snapshot,
)

ROOT = Path(__file__).resolve().parents[2]
SH_TZ = _dt.timezone(_dt.timedelta(hours=8))

INDEX_CONFIG: Dict[str, Dict[str, str]] = {
    "sh000001": {"path": "screener/sh000001.json", "name": "上证指数", "short": "上证"},
    "sz399006": {"path": "screener/sz399006.json", "name": "创业板指", "short": "创业板"},
}
SENTIMENT_PATH = "sentiment.json"
FEAR_GREED_PATH = "fear-greed.json"
MANIFEST_PATH = "manifest.json"


@dataclass
class DatasetResult:
    key: str
    status: str  # updated / unchanged / pending / failed
    message: str = ""
    source: Optional[str] = None


@dataclass
class UpdateReport:
    results: List[DatasetResult] = field(default_factory=list)
    changed_files: List[str] = field(default_factory=list)
    raw_files: List[str] = field(default_factory=list)
    exit_code: int = 0

    def add(self, result: DatasetResult) -> None:
        self.results.append(result)

    @property
    def failed(self) -> List[DatasetResult]:
        return [item for item in self.results if item.status == "failed"]


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ValidationError(f"缺少文件: {path}") from exc
    except ValueError as exc:
        raise ValidationError(f"JSON 解析失败 {path}: {exc}") from exc


def _write_json_atomic(path: Path, payload: Any) -> None:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with open(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        Path(tmp_name).replace(path)
    finally:
        try:
            Path(tmp_name).unlink(missing_ok=True)
        except TypeError:  # pragma: no cover - Python < 3.8 compatibility guard
            if Path(tmp_name).exists():
                Path(tmp_name).unlink()


def _iso_fetched_at(now: _dt.datetime) -> str:
    if now.tzinfo is None:
        now = now.replace(tzinfo=_dt.timezone.utc)
    return now.astimezone(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _local_today(now: _dt.datetime) -> str:
    if now.tzinfo is None:
        now = now.replace(tzinfo=_dt.timezone.utc)
    return now.astimezone(SH_TZ).date().isoformat()


def _build_manifest(
    existing_manifest: Dict[str, Any],
    snapshots: Dict[str, Dict[str, Any]],
    today: str,
) -> Dict[str, Any]:
    manifest = copy.deepcopy(existing_manifest) if isinstance(existing_manifest, dict) else {}
    manifest["schemaVersion"] = manifest.get("schemaVersion", 1)
    manifest["generatedAt"] = today
    manifest["dataCutoff"] = snapshots["sh000001"]["end"]

    old_files = {
        str(item.get("path")): item
        for item in (manifest.get("files") or [])
        if isinstance(item, dict) and item.get("path")
    }

    def base_fields(path: str) -> Dict[str, Any]:
        return copy.deepcopy(old_files.get(path, {}))

    files: List[Dict[str, Any]] = []
    for code, config in INDEX_CONFIG.items():
        path = config["path"]
        snap = snapshots[code]
        entry = base_fields(path)
        entry.update(
            {
                "path": path,
                "kind": "index-daily",
                "name": config["name"],
                "code": code,
                "start": snap["start"],
                "end": snap["end"],
                "rowCount": snap["rowCount"],
                "source": snap.get("source") or entry.get("source"),
                "asOf": snap.get("asOf") or snap["end"],
                "fetchedAt": snap.get("fetchedAt") or entry.get("fetchedAt") or manifest.get("generatedAt"),
            }
        )
        files.append(entry)

    sent = snapshots["sentiment"]
    entry = base_fields(SENTIMENT_PATH)
    sources = sent.get("sources") or []
    segment_names = [str(seg.get("name")) for seg in sources if isinstance(seg, dict) and seg.get("name")]
    entry.update(
        {
            "path": SENTIMENT_PATH,
            "kind": "market-breadth",
            "name": "沪深 A 股市场广度",
            "start": sent["start"],
            "end": sent["end"],
            "rowCount": sent["rowCount"],
            "source": "＋".join(segment_names) if segment_names else (sent.get("source") or entry.get("source")),
            "asOf": sent.get("asOf") or sent["end"],
            "fetchedAt": sent.get("fetchedAt") or entry.get("fetchedAt") or manifest.get("generatedAt"),
        }
    )
    files.append(entry)

    fear = snapshots["fear-greed"]
    fear_history = fear.get("history") or [[fear["date"], fear["value"]]]
    entry = base_fields(FEAR_GREED_PATH)
    entry.update(
        {
            "path": FEAR_GREED_PATH,
            "kind": "fear-greed-daily",
            "name": "A 股情绪指数（自建口径）",
            "date": fear["date"],
            "start": fear_history[0][0],
            "end": fear_history[-1][0],
            "rowCount": len(fear_history),
            "source": fear.get("source") or entry.get("source"),
            "asOf": fear.get("asOf") or fear["date"],
            "fetchedAt": fear.get("fetchedAt") or entry.get("fetchedAt") or manifest.get("generatedAt"),
        }
    )
    files.append(entry)

    managed = {config["path"] for config in INDEX_CONFIG.values()} | {SENTIMENT_PATH, FEAR_GREED_PATH}
    for old_path, old_entry in old_files.items():
        if old_path not in managed:
            files.append(copy.deepcopy(old_entry))
    manifest["files"] = files
    return manifest


def _friendly_error(exc: Exception) -> str:
    if isinstance(exc, (SourceError, ValidationError)):
        return str(exc)
    return f"{type(exc).__name__}: {exc}"


def run_update(
    data_dir: Path,
    client: Any,
    *,
    now: Optional[_dt.datetime] = None,
    slot: str = "1830",
    raw_dir: Optional[Path] = None,
    index_chain_factory: Optional[Callable[[str], Sequence[Tuple[str, Any]]]] = None,
    breadth_chain: Optional[Sequence[Tuple[str, Any]]] = None,
    probe_fn: Optional[Callable[[Any], TradeProbe]] = None,
) -> UpdateReport:
    now = now or _dt.datetime.now(_dt.timezone.utc)
    fetched_at = _iso_fetched_at(now)
    today = _local_today(now)
    allow_pending = slot == "1630"
    report = UpdateReport()

    index_chain_factory = index_chain_factory or (lambda code: index_sources(code))
    breadth_chain = breadth_chain or breadth_sources()
    probe_fn = probe_fn or fetch_trade_probe

    # 读取现有文件。任一缺失 / 损坏都直接失败且不写盘。
    try:
        existing_index = {
            code: _read_json(data_dir / config["path"]) for code, config in INDEX_CONFIG.items()
        }
        existing_sentiment = _read_json(data_dir / SENTIMENT_PATH)
        existing_fear = _read_json(data_dir / FEAR_GREED_PATH)
        existing_manifest = _read_json(data_dir / MANIFEST_PATH)
        for code, payload in existing_index.items():
            validate_index_snapshot(payload, code)
        validate_breadth_snapshot(existing_sentiment)
        validate_fear_greed_snapshot(existing_fear)
    except ValidationError as exc:
        report.add(DatasetResult("snapshots", "failed", str(exc)))
        report.exit_code = 1
        return report

    # 交易日期探针：用真实行情时间戳（sh000001）确认交易日与是否收盘，不用工作日代替。
    probe: Optional[TradeProbe] = None
    probe_error: Optional[str] = None
    try:
        probe = probe_fn(client)
    except Exception as exc:  # 探针失败不直接阻塞，后续用日线最新日期兜底
        probe_error = _friendly_error(exc)

    if probe is not None and probe.date and not probe.closed:
        message = f"行情时间戳 {probe.timestamp} 尚未到 15:00 收盘，跳过本次更新"
        for key in ("sh000001", "sz399006", "sentiment", "fear-greed"):
            report.add(DatasetResult(key, "pending", message))
        report.exit_code = 0
        return report

    probe_date = probe.date if probe is not None and probe.closed else None

    # 已有全部当日数据时直接幂等返回（不联网抓取其余数据源）。
    existing_ends = {
        "sh000001": existing_index["sh000001"]["end"],
        "sz399006": existing_index["sz399006"]["end"],
        "sentiment": existing_sentiment["end"],
        "fear-greed": existing_fear["date"],
    }
    if probe_date and all(end == probe_date for end in existing_ends.values()):
        for code in ("sh000001", "sz399006"):
            report.add(DatasetResult(code, "unchanged", f"已有 {probe_date} 数据", existing_index[code].get("source")))
        report.add(DatasetResult("sentiment", "unchanged", f"已有 {probe_date} 数据", existing_sentiment.get("source")))
        report.add(DatasetResult("fear-greed", "unchanged", f"已有 {probe_date} 数据", existing_fear.get("source")))
        report.exit_code = 0
        return report

    # ------------------------------------------------------------------
    # 1. 指数日线
    # ------------------------------------------------------------------
    index_payloads: Dict[str, Dict[str, Any]] = dict(existing_index)
    index_changed: Dict[str, bool] = {"sh000001": False, "sz399006": False}
    index_status: Dict[str, str] = {code: "unchanged" for code in INDEX_CONFIG}
    index_messages: Dict[str, str] = {code: "" for code in INDEX_CONFIG}
    index_sources_used: Dict[str, Optional[str]] = {code: existing_index[code].get("source") for code in INDEX_CONFIG}
    index_pending_meta: Dict[str, Any] = {}

    for code, config in INDEX_CONFIG.items():
        existing = existing_index[code]
        # 如果探针确认已是当日数据，且现有快照就是当日，则不必重复抓取。
        if probe_date and existing["end"] == probe_date:
            report.add(DatasetResult(code, "unchanged", f"已有 {probe_date} 数据", existing.get("source")))
            index_status[code] = "unchanged"
            continue

        start_date = (
            _dt.date.fromisoformat(existing["end"]) - _dt.timedelta(days=14)
        ).isoformat()
        end_date = today
        errors: List[str] = []
        stale_latest: Optional[str] = None
        accepted = False
        for source_tag, source_fn in index_chain_factory(code):
            try:
                fetched = source_fn(client, start_date, end_date)
                _archive_raw_for_dataset(raw_dir, fetched.raw, today, code, report)
                merged, changed = merge_index(
                    existing,
                    fetched.rows,
                    code=code,
                    fetched_at=fetched_at,
                    max_date=today,
                    source_name=fetched.raw.source_name,
                    source_url=fetched.raw.source_url,
                )
                fetched_latest = str(merged["end"] if changed else existing["end"])
                # 若上游抓取结果本身停在旧日期，也要识别为未发布。
                upstream_latest = str(fetched.rows[-1][0])
                if probe_date and upstream_latest < probe_date:
                    stale_latest = max(stale_latest or "", upstream_latest)
                    errors.append(f"{source_tag}: 上游最新仅到 {upstream_latest}，未到 {probe_date}")
                    continue
                if not changed:
                    report.add(DatasetResult(code, "unchanged", f"上游最新 {fetched_latest}，无新增", fetched.raw.source_name))
                    index_status[code] = "unchanged"
                    index_sources_used[code] = merged.get("source") or fetched.raw.source_name
                else:
                    report.add(DatasetResult(code, "updated", f"追加至 {merged['end']}（{merged['rowCount']} 行）", fetched.raw.source_name))
                    index_status[code] = "updated"
                    index_sources_used[code] = fetched.raw.source_name
                index_payloads[code] = merged
                index_changed[code] = changed
                index_messages[code] = ""
                accepted = True
                break
            except Exception as exc:
                errors.append(f"{source_tag}: {_friendly_error(exc)}")
        if accepted:
            continue

        # 全部来源失败：区分「上游尚未发布」与「真实失败」。
        if stale_latest is not None:
            index_pending_meta[code] = stale_latest
            status = "pending" if allow_pending else "failed"
            message = f"上游尚未发布 {probe_date or '最新交易日'} 数据（最新 {stale_latest}）"
            report.add(DatasetResult(code, status, message, None))
            index_status[code] = status
            index_messages[code] = message
        else:
            message = "；".join(errors) or "无可用来源"
            report.add(DatasetResult(code, "failed", message))
            index_status[code] = "failed"
            index_messages[code] = message

    # 确认交易日：优先用探针（真实行情时间戳），否则用指数日线最新日期的较大者。
    confirmed_ends = [index_payloads[code]["end"] for code in INDEX_CONFIG if index_status[code] != "failed"]
    expected_candidates = [date for date in [probe_date, *confirmed_ends] if date]
    expected_date = max(expected_candidates) if expected_candidates else None

    # 若指数日线落后于 expected_date：16:30 允许 pending；18:30 视为失败。
    for code in INDEX_CONFIG:
        if index_status[code] in ("updated", "unchanged") and expected_date and index_payloads[code]["end"] < expected_date:
            message = f"上游尚未发布 {expected_date} 数据（现有最新 {index_payloads[code]['end']}）"
            status = "pending" if allow_pending else "failed"
            # pending/failed 时不接受本次追加（若之前 accepted 了旧日数据则丢弃）
            index_payloads[code] = existing_index[code]
            index_changed[code] = False
            index_status[code] = status
            index_messages[code] = message
            # 移除之前的结果，改写为 pending/failed
            report.results = [r for r in report.results if r.key != code]
            report.add(DatasetResult(code, status, message, None))

    index_failed = any(index_status[code] == "failed" for code in INDEX_CONFIG)
    index_pending = any(index_status[code] == "pending" for code in INDEX_CONFIG)
    indices_fresh = expected_date is not None and all(
        index_payloads[code]["end"] == expected_date for code in INDEX_CONFIG
    )

    # ------------------------------------------------------------------
    # 2. 市场广度
    # ------------------------------------------------------------------
    sentiment_payload = existing_sentiment
    sentiment_changed = False
    sentiment_status = "failed"
    if expected_date is None:
        report.add(DatasetResult("sentiment", "failed", "无法确定交易日，未更新广度"))
    elif index_failed or index_pending:
        message = "指数日线尚未确认当日数据，暂不更新市场广度"
        status = "pending" if allow_pending and not index_failed else "failed"
        sentiment_status = status
        report.add(DatasetResult("sentiment", status, message))
    elif existing_sentiment["end"] == expected_date:
        sentiment_status = "unchanged"
        report.add(DatasetResult("sentiment", "unchanged", f"已有 {expected_date} 数据", existing_sentiment.get("source")))
    elif existing_sentiment["end"] > expected_date:
        report.add(DatasetResult("sentiment", "failed", f"现有广度截止日 {existing_sentiment['end']} 晚于交易日 {expected_date}"))
    else:
        errors = []
        accepted = False
        for source_tag, source_fn in breadth_chain:
            try:
                fetched = source_fn(client)
                _archive_raw_for_dataset(raw_dir, fetched.raw, today, "sentiment", report)
                merged, changed = merge_breadth(
                    existing_sentiment,
                    fetched.counts,
                    date=expected_date,
                    source_key=fetched.raw.source_key,
                    source_name=fetched.raw.source_name,
                    fetched_at=fetched_at,
                    max_date=today,
                )
                sentiment_payload = merged
                sentiment_changed = changed
                status = "updated" if changed else "unchanged"
                sentiment_status = status
                message = (
                    f"追加至 {merged['end']}（{merged['rowCount']} 行）"
                    if changed
                    else f"已有 {expected_date} 数据"
                )
                report.add(DatasetResult("sentiment", status, message, fetched.raw.source_name))
                accepted = True
                break
            except Exception as exc:
                errors.append(f"{source_tag}: {_friendly_error(exc)}")
        if not accepted:
            report.add(DatasetResult("sentiment", "failed", "；".join(errors) or "无可用来源"))

    # ------------------------------------------------------------------
    # 3. 自建情绪指数（原恐贪面板）：由当日上证日线 + 市场广度按期计算
    # ------------------------------------------------------------------
    fear_payload = existing_fear
    fear_changed = False
    if expected_date is None:
        report.add(DatasetResult("fear-greed", "failed", "无法确定交易日，未更新情绪指数"))
    elif existing_fear["date"] == expected_date:
        report.add(DatasetResult("fear-greed", "unchanged", f"已有 {expected_date} 数据", existing_fear.get("source")))
    elif (
        index_status["sh000001"] in ("failed", "pending")
        or sentiment_status in ("failed", "pending")
        or index_payloads["sh000001"]["end"] != expected_date
        or sentiment_payload["end"] != expected_date
    ):
        status = "pending" if allow_pending and not index_failed and sentiment_status != "failed" else "failed"
        message = "上证日线或市场广度尚未确认当日数据，暂不计算情绪指数"
        report.add(DatasetResult("fear-greed", status, message))
    else:
        try:
            computed = compute_fear_greed(
                index_payloads["sh000001"],
                sentiment_payload,
                date=expected_date,
                fetched_at=fetched_at,
            )
            merged, changed = merge_fear_greed(
                existing_fear,
                value=computed["value"],
                status=computed["status"],
                date=computed["date"],
                source=computed["source"],
                fetched_at=fetched_at,
                max_date=today,
                components=computed["components"],
                method=computed["method"],
                note=computed["note"],
                history=computed["history"],
            )
            fear_payload = merged
            fear_changed = changed
            status = "updated" if changed else "unchanged"
            message = (
                f"更新至 {merged['date']}（{merged['value']} · {merged['status']}）"
                if changed
                else f"已有 {expected_date} 数据"
            )
            report.add(DatasetResult("fear-greed", status, message, computed["source"]))
        except Exception as exc:
            report.add(DatasetResult("fear-greed", "failed", _friendly_error(exc)))

    # ------------------------------------------------------------------
    # 写盘：任何失败都不覆盖旧快照
    # ------------------------------------------------------------------
    if report.failed:
        report.exit_code = 1
        return report

    pending_results = [item for item in report.results if item.status == "pending"]
    if pending_results and not allow_pending:
        for item in pending_results:
            item.status = "failed"
            item.message = item.message or "上游未发布当日数据"
        report.exit_code = 1
        return report

    snapshots = {
        "sh000001": index_payloads["sh000001"],
        "sz399006": index_payloads["sz399006"],
        "sentiment": sentiment_payload,
        "fear-greed": fear_payload,
    }
    changed_paths: List[str] = []
    for code, changed in index_changed.items():
        if changed:
            changed_paths.append(INDEX_CONFIG[code]["path"])
    if sentiment_changed:
        changed_paths.append(SENTIMENT_PATH)
    if fear_changed:
        changed_paths.append(FEAR_GREED_PATH)

    if changed_paths:
        manifest = _build_manifest(existing_manifest, snapshots, today)
        for rel in changed_paths:
            if rel == "sentiment.json":
                payload = sentiment_payload
            elif rel == "fear-greed.json":
                payload = fear_payload
            else:
                code = next(c for c, cfg in INDEX_CONFIG.items() if cfg["path"] == rel)
                payload = index_payloads[code]
            _write_json_atomic(data_dir / rel, payload)
        _write_json_atomic(data_dir / MANIFEST_PATH, manifest)
        changed_paths.append(MANIFEST_PATH)
        report.changed_files = changed_paths
    report.exit_code = 0
    return report


def _archive_raw_for_dataset(
    raw_dir: Optional[Path],
    raw: RawResponse,
    run_date: str,
    dataset_id: str,
    report: UpdateReport,
) -> None:
    if raw_dir is None:
        return
    target = raw_dir / raw.source_key / run_date / f"{dataset_id}.json"
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        text = raw.text
        try:
            parsed = json.loads(text)
            text = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
        except ValueError:
            pass
        target.write_text(text, encoding="utf-8")
        rel = str(target)
        if rel not in report.raw_files:
            report.raw_files.append(rel)
    except OSError as exc:
        report.add(DatasetResult("raw", "failed", f"原始响应留档失败 {target}: {exc}"))


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data" / "snapshots")
    parser.add_argument("--raw-dir", type=Path, default=None)
    parser.add_argument("--slot", choices=("1630", "1830"), default="1830")
    parser.add_argument("--now", default=None, help="ISO 时间（测试 / 回放用，默认当前 UTC 时间）")
    args = parser.parse_args(argv)

    now: Optional[_dt.datetime] = None
    if args.now:
        try:
            now = _dt.datetime.fromisoformat(args.now.replace("Z", "+00:00"))
        except ValueError:
            parser.error("--now 需要 ISO 时间格式")

    client = HttpClient()
    report = run_update(
        args.data_dir,
        client,
        now=now,
        slot=args.slot,
        raw_dir=args.raw_dir,
    )
    for item in report.results:
        source_text = f" [source={item.source}]" if item.source else ""
        print(f"[{item.status}] {item.key}: {item.message}{source_text}")
    if report.raw_files:
        print(f"原始响应留档 {len(report.raw_files)} 份")
    if report.changed_files:
        print("已更新: " + ", ".join(report.changed_files))
    elif report.exit_code == 0:
        print("无文件改动（幂等 / 待 18:30 再补）")
    return report.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
