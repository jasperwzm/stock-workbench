# 一期数据快照 · 字段说明

> 一期数据是**手工快照**，随站点发布，不自动更新。所有页面显示的「数据截止」都来自快照元数据。
> 生成脚本：`scripts/snapshots/build_snapshots.py --source <a-stock-data 日线目录>`。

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
  "rows": [["1990-12-19", 99.98], "…"] }
```

- 快照只存 `date` / `close`；`maN`、`emaN` 在浏览器里由 `src/lib/screener/indicators.ts` 按源数据字典口径计算（测试用源 CSV 的 ma/ema 列逐值对拍，见 `tests/fixtures/indicator-golden.json`）。
- MA：最近 N 个交易日收盘价算术平均，窗口不足为空。
- EMA：`EMA(t) = close(t) × 2/(N+1) + EMA(t−1) × (N−1)/(N+1)`，以最早一条收盘价为初值递推。
- 周期：5 / 10 / 20 / 30 / 50 / 60 / 120 / 200 / 250。
- 空值 → 该条条件不成立；创业板 2010 年之前没有行，不按 0 画。
- 每一行的日期升序、无重复；`rowCount` 必须等于 `rows.length`。

## 情绪快照

`columns`：`date, trading_count, up_count, flat_count, down_count, limit_up_count, limit_down_count`。

- 范围：沪深 A 股（含 ST；不含北交所；剔除停牌）。
- 来源：2010-01-04 至 2026-09-24 为 baostock 全市场快照；2026-09-28 至 2026-12-25 为通达信日线盘后包。
- 涨 / 平 / 跌：收盘价与上一交易日收盘价比较。涨停 / 跌停按数据源原始口径（含 ST；不保证北交所完全一致）。
- 2026-12-25 最新：上涨 713、平盘 54、下跌 4,450、涨停 29、跌停 94、交易家数 5,217。

## 恐贪快照

- 字段：`value`（0–100）、`status`（接口状态文字）、`date`、`scope`、`source`、`sourceUrl`、`fetchedAt`、`note`。
- 一期只做**最新值**：没有历史曲线、没有时段对比、没有构成因子。
- 来源：聚变智研 FusionIntel 公共接口；不是韭圈儿口径，数值不混用。

## 校验

`tests/unit/snapshot.test.ts` 与 `tests/unit/indicators.test.ts` 校验行数、首尾日期、来源分段、字段完整性；`validateSnapshot()` 会拦住非递增日期、缺 close、rowCount 不符等情况。更新数据时唯一要做的是重跑生成脚本并跑测试。
