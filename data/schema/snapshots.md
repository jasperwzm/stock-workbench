# 一期数据快照 · 字段说明

> 数据随站点发布，页面显示的「数据截止」来自快照元数据。
> 阶段一一期生成脚本：`scripts/snapshots/build_snapshots.py --source <a-stock-data 日线目录>`。
> 阶段二自动取数脚本：`python3 -m scripts.data.update_snapshots --slot 1630` / `--slot 1830`（主备源切换、校验失败不覆盖旧快照、原始响应 `--raw-dir` 留档）；GitHub Actions 工作流：`.github/workflows/update-data.yml`（手动 / 兜底定时；2C-3 起由 Cloudflare Cron 派发）。

## 文件

| 文件 | 内容 | 行数 | 起止 |
| --- | --- | ---: | --- |
| `data/snapshots/screener/sh000001.json` | 上证指数 日线 `date` + `close` | 8,793 | 1990-12-19 → 2026-12-25 |
| `data/snapshots/screener/sz399006.json` | 创业板指 日线 `date` + `close` | 4,025 | 2010-06-01 → 2026-12-25 |
| `data/snapshots/sentiment.json` | 沪深 A 股市场广度日表 | 4,124 | 2010-01-04 → 2026-12-25 |
| `data/snapshots/fear-greed.json` | 聚变智研 A 股上证宏观恐贪 最新值 | 1 | 2026-12-25 |
| `data/snapshots/manifest.json` | 截止日、生成日、文件清单、口径定义 | — | — |

## 筛选台指数快照

```json
{ "schemaVersion": 1, "code": "sh000001", "name": "上证指数", "short": "上证",
  "start": "1990-12-19", "end": "2026-12-25", "rowCount": 8793,
  "columns": ["date", "close"],
  "rows": [["1990-12-19", 99.98], "…"],
  "source": "腾讯证券指数日线接口", "asOf": "2026-12-25", "fetchedAt": "2026-12-26T…Z" }
```

- 快照只存 `date` / `close`；`maN`、`emaN` 在浏览器里由 `src/lib/screener/indicators.ts` 按源数据字典口径计算（测试用源 CSV 的 ma/ema 列逐值对拍，见 `tests/fixtures/indicator-golden.json`）。
- MA：最近 N 个交易日收盘价算术平均，窗口不足为空。
- EMA：`EMA(t) = close(t) × 2/(N+1) + EMA(t−1) × (N−1)/(N+1)`，以最早一条收盘价为初值递推。
- 周期：5 / 10 / 20 / 30 / 50 / 60 / 120 / 200 / 250。
- 空值 → 该条条件不成立；创业板 2010 年之前没有行，不按 0 画。
- 每一行的日期升序、无重复；`rowCount` 必须等于 `rows.length`。
- 阶段二起每份快照带 `source` / `asOf` / `fetchedAt`；自动取数只允许在 `rows` 末尾追加并校验重叠日期一致，不缩减、不重写历史行。

## 情绪快照

`columns`：`date, trading_count, up_count, flat_count, down_count, limit_up_count, limit_down_count`。

- 范围：沪深 A 股（含 ST；不含北交所；剔除停牌）。
- 来源：2010-01-04 至 2026-09-24 为 baostock 全市场快照；2026-09-28 至 2026-12-25 为通达信日线盘后包；后续自动更新追加 `tencent_rank_snapshot`（主源）或 `eastmoney_clist_snapshot`（备源）分段。
- 涨 / 平 / 跌：收盘价与上一交易日收盘价比较。涨停 / 跌停按各板块涨跌幅限制（主板 10%、创业板 / 科创板 20%，含 ST）的收盘封板价计算；N / C 开头新股无涨跌幅限制，只计入涨跌家数、不计入涨跌停；不含北交所、剔除停牌。
- 2026-12-25 最新：上涨 713、平盘 54、下跌 4,450、涨停 29、跌停 94、交易家数 5,217。

## 恐贪快照

- 字段：`value`（0–100）、`status`（接口状态文字）、`date`、`scope`、`source`、`sourceUrl`、`asOf`、`fetchedAt`、`note`。
- 一期只做**最新值**：没有历史曲线、没有时段对比、没有构成因子。
- 来源：聚变智研 FusionIntel 公共接口（`/v1/public/feargreed/a_stock_macro/latest`）；不是韭圈儿口径，数值不混用，失败时保留旧快照，不自动切到其他口径。可选镜像通过环境变量 `FEAR_GREED_FALLBACK_URL` 配置。

## 校验

`tests/unit/snapshot.test.ts` 与 `tests/unit/indicators.test.ts` 校验行数、首尾日期、来源分段、字段完整性；`validateSnapshot()` 会拦住非递增日期、缺 close、rowCount 不符等情况。

阶段二数据管道的离线测试（不连外网）：`python3 -m unittest discover -s tests/python -v`（兼容 pytest），fixture 在 `tests/fixtures/datasource/`。`scripts/data/update_snapshots.py` 在任一数据集抓取 / 校验失败时整批不写盘、退出码 1，旧快照与旧截止日保留；`--slot 1630` 允许上游尚未发布当日数据（退出码 0，18:30 再补），`--slot 1830` 仍未发布则失败。

自动更新 workflow（`.github/workflows/update-data.yml`）：`workflow_dispatch` 手动 / Cloudflare Cron 派发传 `slot=1630|1830`；`schedule` 08:30 / 10:30 UTC（16:30 / 18:30 Asia/Shanghai）周一至周五兜底，节假日由交易日探针判定。抓取 / 校验失败时退出码非 0、不提交、不覆盖旧快照；成功后只允许提交本目录 5 份快照 / 元数据文件，推送前重新 `git fetch origin main` 对齐并在冲突时重跑（普通 push，不 force-push）；因默认 `GITHUB_TOKEN` 推送不触发下游 `push` workflow，提交后显式 `workflow_dispatch` 派发 `deploy.yml` 发布页面。原始响应只写 runner 临时目录（`--raw-dir ${{ runner.temp }}/raw`），不进仓库。
