# 一期数据快照 · 字段说明

> 数据随站点发布，页面显示的「数据截止」来自快照元数据。
> 阶段一一期生成脚本：`scripts/snapshots/build_snapshots.py --source <a-stock-data 日线目录>`。
> 阶段二自动取数脚本：`python3 -m scripts.data.update_snapshots --slot 1630` / `--slot 1830`（主备源切换、校验失败不覆盖旧快照、原始响应 `--raw-dir` 留档）；RPS、市场全景图与板块热力图快照由 `python3 -m scripts.rps.update_daily --slot 1630|1830 --store r2` 在指数 / 广度更新后生成（先校验候选，再写 R2，最后写仓库快照；板块热力图单独抓取腾讯板块榜并校验）；GitHub Actions 工作流：`.github/workflows/update-data.yml`（手动 / 兜底定时；2C-3 起由 Cloudflare Cron 派发）。
> 全市场日 K 云端存储：`scripts/market/`（Cloudflare R2 独立行情桶 `stock-workbench-market-data`，Parquet 分片 + DuckDB 读写）；本机缓存脚本 `python3 -m scripts.rps.fetch_kline`（首次全量 / `--incremental` 增量 / `--refresh` 全量刷新）默认写 `.cache/a-stock/`（已 gitignore，不进仓库），可用 `python3 -m scripts.market.bootstrap` 一次性上传到 R2；市场全景历史由 `python3 -m scripts.market.panorama backfill` 从全量缓存一次性生成，之后每日只追加截止日一行。

## 文件

| 文件 | 内容 | 行数 | 起止 |
| --- | --- | ---: | --- |
| `data/snapshots/screener/sh000001.json` | 上证指数 日线 `date` + `close` | 8,797 | 1990-12-19 → 2026-12-31 |
| `data/snapshots/screener/sz399006.json` | 创业板指 日线 `date` + `close` | 4,029 | 2010-06-01 → 2026-12-31 |
| `data/snapshots/sentiment.json` | 沪深 A 股市场广度日表 | 4,125 | 2010-01-04 → 2026-12-31 |
| `data/snapshots/fear-greed.json` | 自建 A 股情绪指数 最新值 + 每日历史 `history` | 4,066 | 2010-04-02 → 2026-12-31 |
| `data/snapshots/rps.json` | 全市场个股 RPS 速览（最新交易日截面） | 5,580 | 2026-12-31 → 2026-12-31 |
| `data/snapshots/panorama.json` | 市场全景图（每日宽度 / 涨跌 / 新高新低 / 成交额） | 4,128 | 2010-01-04 → 2026-12-31 |
| `data/snapshots/sector-heatmap.json` | 板块热力图（申万一级 31 / 申万二级 124 / 概念 811，最新交易日截面） | 966 | 2026-12-31 → 2026-12-31 |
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
- 页面两张历史图（涨跌家数、涨跌停家数）共用同一可见区间，默认近 1 年，可切换近 1 年 / 近 3 年 / 全部；支持滚轮缩放、按住拖动平移、底部滑轨与「放大 / 缩小 / 回到最新」按钮（手机支持双指缩放与单指拖动），缩放只调整可见窗口，不重新取数。

## 恐贪快照（自建 A 股情绪指数）

- 页面入口名称仍为「恐贪指数」，数据结构沿用 `fear-greed.json`；数值是工作台**自建口径**，不是聚变智研或韭圈儿的指数，与其他来源数值不可直接比较。
- 字段：`value`（0–100）、`status`、`date`、`scope`、`source`、`asOf`、`fetchedAt`、`note`、`method`（`version`、`lookbackTradingDays`、`smoothingDays`、`weights`、`formula`、`bands`）、`components`（四个因子的 `key`、`name`、`weight`、`raw`、`score`）、`history`（每日历史，行格式 `[date, value]`，日期严格递增，最后一行必须与 `date` / `value` 一致；自动更新只允许在末尾追加，不改写已有历史行）。
- 口径（`emotion-v1`）：上证日线快照与沪深 A 股市场广度快照按日期对齐，四个因子等权（各 25%）：
  1. 市场广度：5 日平均上涨家数占比（`up_count / trading_count`）；
  2. 涨跌停情绪：5 日平均 `(limit_up_count - limit_down_count) / trading_count`；
  3. 趋势位置：上证收盘相对 60 日均线的乖离率（`close / MA60 - 1`）；
  4. 20 日动量：上证 20 个交易日涨跌幅（`close / close[-20] - 1`）。
- 每个因子取当日值在近 750 个交易日（历史不足用全部）自身序列中的百分位（0–100），按权重合成后保留 1 位小数；对齐交易日不足 60 个或当日缺少对齐数据时拒绝计算、保留旧快照。
- 分档：`<20` 极度恐惧、`20–40` 恐惧、`40–60` 中性、`60–80` 贪婪、`≥80` 极度贪婪。
- 计算只依赖站内上证日线快照与市场广度快照，不请求外部接口；最新读数与每日历史序列按同一 `emotion-v1` 口径计算。页面用完整 `history` 画每日折线图，默认近 1 年，可切换近 1 年 / 近 3 年 / 全部；图内支持滚轮缩放、按住拖动平移和底部滑轨调整窗口（手机支持双指缩放与单指拖动），不重新取数；不做时段对比、叠加指数或盘中刷新。

## 相对强度 RPS 快照

- 范围：沪深北 A 股（含 ST；不含 B 股 / 指数 / 基金）；剔除截止日无收盘 / 停牌个股。2026-12-31 快照全市场 `universeCount` 5,587 只，参与排名 `rankedCount` 5,580 只。
- 字段：`schemaVersion`、`kind`（`rps-daily`）、`date`、`asOf`、`fetchedAt`、`source`、`scope`、`windows`、`columns`、`rowCount`、`universeCount`、`rankedCount`、`validCounts`（各窗口有效样本数）、`strongCounts`（各窗口 RPS ≥ 90 的个股家数）、`method`（`version` / `returns` / `rps` / `windows` / `minWindow` / `strongThreshold`）、`rows`。
- `rows` 列：`code, name, rps250, rps120, rps50, rps20, rps5, ret250, ret120, ret50, ret20, ret5`；按代码升序、代码唯一。RPS 为 0–100（保留 1 位小数），区间涨幅为百分数（保留 2 位小数），无值记 `null`（页面显示 `—`）。
- 口径（`rps-v1`）：窗口 5 / 20 / 50 / 120 / 250 个**市场交易日**（交易日历取站内上证日线快照）；区间涨幅 = 截止日前复权收盘价 / N 个市场交易日前收盘价 − 1；基准日停牌取该日前最近收盘；横截面 RPS 百分位 = 平均名次 /（该窗口有效样本数 − 1）× 100，并列取平均名次；单样本窗口记 50.0。
- 缺失：截止日无收盘（停牌 / 退市 / 数据未更新）不参与排名；上市不足 N 个交易日，或基准日前复权价非正（老股除权口径导致）时该窗口 RPS 与涨幅均记 `null`，不参与该窗口排名与筛选。
- 数据源：股票清单来自腾讯全市场榜单（`aStock` + `bjs` 合并去重）；前复权收盘价来自同花顺 `single_kline`（单只全历史，一次返回）；同花顺对部分沪市 ST 股票返回空数据，改用腾讯 `newfqkline` 兜底（近 640 根，缓存记录来源）；接口口径来自仓库内 `a-stock-data` skill，不编造缺失值。
- 本地缓存：每只股票 `raw/<symbol>.json.gz`（不复权 OHLCV + amount）与 `qfq/<symbol>.json.gz`（前复权收盘价），另有 `universe.json`、`fetch-status.json`；支持断点补缺、`--incremental` 只刷新近段、`--refresh` 全量重抓。本地缓存仅作开发 / 首次导入来源，云端真源在 R2 行情桶。
- 自动更新（云端）：`scripts/rps/update_daily.py --store r2` 取上证日线快照最后一天为截止日；当日快照已存在且校验通过时直接跳过；否则从行情 R2 桶读取股票清单、前复权滚动窗口与当年分片到临时缓存，只抓增量日 K（前复权先刷短窗口，检测到除权除息导致历史前复权价变化时自动回补 520 个自然日以覆盖整个窗口），校验通过后写回 R2，再生成 `data/snapshots/rps.json`。未配置行情 R2（或 `--store local`）时退回临时缓存抓全市场近 700 天前复权收盘价，便于本机离线开发。A 股收盘后部分个股尚无当日收盘时，`--slot 1630` 按「等待 18:30 补跑」退出 0 且不覆盖旧快照与旧 R2 数据，`--slot 1830` 覆盖率仍不足 90% 则失败退出 1。
- 校验：`validate_rps_snapshot` 检查列顺序、代码升序唯一、RPS 在 0–100、`validCounts` / `strongCounts` / `rankedCount` 与 `rows` 自洽。

## 市场全景图快照（panorama.json）

- 范围：沪深北 A 股（含 ST；不含 B 股 / 指数 / 基金）；剔除截止日无收盘 / 停牌个股（与情绪面板不含北交所的口径略有不同）。2026-12-31 快照全市场 `universeCount` 5,587 只、截止日有收盘 `activeCount` 5,580 只。
- 字段：`schemaVersion`（1）、`kind`（`market-panorama`）、`date`、`asOf`（与 `date` 一致）、`fetchedAt`、`source`、`scope`、`universeCount`、`activeCount`、`method`（`version` / `maWindows` / `newHighLowWindow` / `amountAverageWindow` / `topSharePercent`）、`latest`（`date` + 12 个指标 + `samples`）、`history`（`columns` + `rows`）。
- `history.columns`：`date, aboveMa20, aboveMa60, aboveMa120, aboveMa250, upRatio, medianReturn, newHigh250, newLow250, totalAmount, amountMa250, amountTop1Share, amountTop10Share`。日期升序无重复，末行必须与 `date` / `latest` 指标一致；`latest.samples` 记录截止日各指标的 `active` / `upPairs` / `ma20` / `ma60` / `ma120` / `ma250` / `newHighLow` / `amount` 有效样本数。
- 口径（`panorama-v1`）：
  - 均线之上占比：截止日前复权收盘价高于该股最近 N 个有收盘交易日前复权收盘价算术平均的比例（N = 20 / 60 / 120 / 250）。窗口内任一日前复权收盘价非正或不足 N 日则该档不计入分母；四档各自按有效样本计算，保留 1 位小数。
  - 上涨家数占比 / 中位数涨幅：用前复权收盘价与上一有收盘交易日比较，无前收盘可比不计入；上涨占比保留 1 位小数，中位数涨幅为百分数保留 2 位小数。
  - 250 日新高 / 新低：前复权收盘价达到 / 跌破近 250 个自身有收盘交易日收盘最高 / 最低（含截止日）的家数；窗口不足 250 日或含非正前复权价不计入。
  - 成交额：取不复权日 K 的 `amount` 按当日有记录股票求和；前 1% / 10% 集中度为成交额最高 1% / 10%（向上取整、至少 1 只）合计占全市场成交额的比例，保留 1 位小数；`250 日均值`（`amountMa250`）为含当日近 250 个交易日全市场成交额均值，不足 250 日或中间缺失记 `null`。
- 缺失：无有效样本 / 窗口不足 / 非正前复权价记 `null`，页面显示 `—`，不补造 0；`totalAmount` 为元、整数。
- 生成与更新：历史序列由 `python3 -m scripts.market.panorama backfill` 从 `.cache/a-stock/` 全量日 K 一次性回算（默认 2010-01-04 起），每日云端 `update_daily --store r2` 在写 R2 与 `rps.json` 前，用同一份日更缓存校验候选并在 `panorama.json` 末尾追加截止日一行；已有截止日则幂等跳过，不重写历史。缺失交易日不补造，本地补跑可用 `python3 -m scripts.market.panorama update --cutoff YYYY-MM-DD`。
- 校验：`validate_panorama_snapshot` 检查 `schemaVersion` / `kind` / `date` / `asOf`、列顺序与行长度、日期严格递增、指标取值范围、`latest` 与历史末行一致、`samples` 非负且 `activeCount <= universeCount`；任何校验失败都保留旧快照。云端缺少 `panorama.json` 时 `update_daily` 明确失败并提示先运行 backfill，不写 R2、不覆盖旧 `rps.json`。
- 页面只读取公开的 `data/snapshots/panorama.json`（不直接读取私有 R2 行情桶）；五张历史图分为「趋势与涨跌」三张（均线之上占比 MA20 / 60 / 120 / 250、上涨占比与中位数涨幅、250 日新高新低）与「成交额与拥挤度」子面板两张（全市场成交额与 250 日均值、前 1% 成交额占比及 250 日滚动中位数 / 全历史 2% · 98% 分位），共用同一可见区间，可切换近 1 年 / 近 3 年 / 全部（以数据截止日为锚向前回溯），并支持滚轮缩放、按住拖动平移、底部滑轨与「放大 / 缩小 / 回到最新」按钮（手机支持双指缩放与单指拖动），缩放只调整可见窗口，不重新取数。
- 「成交额与拥挤度」子面板的派生指标均由页面从现有快照字段计算，不新增快照字段：
  - 成交额偏离 250 日均值 = `totalAmount / amountMa250 − 1`，大于 0 为放量、小于 0 为缩量；`totalAmount` 或 `amountMa250` 缺失 / 非正时记 `null`（页面显示 `—`）。
  - 市场拥挤度 = `amountTop1Share`（成交额最高 1% 股票合计占全市场成交额比例）。
  - 250 日滚动中位数 = 含当日在内的近 250 个交易日 `amountTop1Share` 的中位数；窗口不足 250 日或窗口内有缺失时记 `null`。
  - 全历史 2% / 98% 分位 = 截至数据截止日的全部有效 `amountTop1Share` 样本按线性插值计算；历史分位 = 截止日值在全部有效样本中 `≤ 当前值` 的占比（0–100）。
- 2026-12-31 最新读数：站上 MA20 / 60 / 120 / 250 占比为 28.6% / 23.3% / 18.4% / 12.0%，上涨家数占比 85.3%，中位数涨幅 +1.61%，250 日新高 / 新低 42 / 134 家，全市场成交额 1.3184 万亿元（250 日均值 2.3109 万亿元，较均值 -42.9%，缩量），成交额前 1% / 10% 占比 17.9% / 59.0%；拥挤度 250 日滚动中位数 20.1%，全历史 2% / 98% 分位 8.7% / 23.6%，当前处于全历史 77% 分位。

## 板块热力图快照（sector-heatmap.json）

- 范围：腾讯证券板块榜单的申万一级行业（31 个）、申万二级行业（124 个）与概念板块（811 个）；2026-12-31 快照共 966 个板块（`rowCount` = 三组条数之和）。行业分类是腾讯采用的申万口径，与东财行业板块不是同一套。
- 字段：`schemaVersion`（1）、`kind`（`sector-heatmap`）、`date`、`asOf`（与 `date` 一致）、`fetchedAt`、`source`、`scope`、`method`（`version` / `area` / `areaLabel` / `areaUnit` / `periods` / `industryTaxonomy` / `note`）、`counts`（三组条数）、`industries` / `industries2` / `concepts`（三组板块数组）。每个板块条目含 `code`、`name`、`changePct`、`chg5dPct`、`chg20dPct`、`chgYtdPct`、`amount`、`marketCap`、`floatMarketCap`、`turnoverRate`、`upCount`、`totalCount`、`leader`（`code` / `name` / `changePct`）; 缺失字段记 `null`，不补造 0。
- 口径（`sector-heatmap-v1`）：
  - 面积 = 板块当日成交额（腾讯 `turnover`，原始单位万元，快照统一换算为元）；`marketCap` / `floatMarketCap` 原始单位亿元，同样换算为元。
  - 颜色 = 所选周期涨跌幅（`zdf` / `zdf_d5` / `zdf_d20` / `zdf_y`，对应 `changePct` / `chg5dPct` / `chg20dPct` / `chgYtdPct`），红涨绿跌。页面按周期对称截断：当日 ±5%、近 5 日 ±10%、近 20 日 ±15%、今年以来 ±30%，超出端点取端点色，0 与缺失值为中性灰。
  - 概念板块成分股彼此重叠，同一只股票会出现在多个概念中，因此概念成交额直接相加会大于全市场成交额，不与市场总额对账；成交额与涨跌幅只用于板块间相对比较。
  - 截止日跟随站内上证日线快照最后一天（腾讯板块榜接口不返回交易日期）；快照只保存最新交易日截面，不保存历史序列。
- 生成与更新：`python3 -m scripts.market.sector_heatmap` 可独立抓取、校验并写盘；云端 `scripts/rps/update_daily.py --store r2` 在上证日线确认盘后数据后、写 R2 与 RPS / 市场全景快照前抓取并校验板块热力图候选。抓取或校验失败时整批失败，不写 R2、不覆盖旧 `sector-heatmap.json` / `rps.json` / `panorama.json`，页面继续显示旧截止日数据。已有截止日快照且校验通过时幂等跳过，不联网重抓。
- 校验：`validate_sector_heatmap_snapshot` 检查 `schemaVersion` / `kind` / `date` 与 `asOf`、三组非空且 `counts` 与条数一致、板块 `code` 唯一、数值字段有限非负、`upCount <= totalCount` 等；翻页抓取相邻页重叠 20%，按 `code` 去重并校验条数等于来源 `total`，最多重试 4 遍。
- 页面读取公开的 `data/snapshots/sector-heatmap.json`，提供申万一级 / 申万二级 / 概念切换与当日 / 近 5 日 / 近 20 日 / 今年以来周期切换；矩形树图色块内写涨跌幅 + 板块名，悬停或点按查看四个周期涨跌幅、成交额、市值、换手率、上涨 / 总家数与领涨股；点击色块放大、点图内面包屑返回，切换分组 / 周期不重新取数，缺值显示「—」。

## 全市场日 K 云端存储（R2）

- 独立桶 `stock-workbench-market-data`（保持私有，不绑定 Worker、不公开访问）；独立 S3 API Token 与 Actions Secrets `MARKET_R2_ACCOUNT_ID` / `MARKET_R2_ACCESS_KEY_ID` / `MARKET_R2_SECRET_ACCESS_KEY` / `MARKET_R2_BUCKET_NAME`，不与备份桶 `stock-workbench-backups` 混用。
- 对象布局：

```text
kline/raw/YYYY.parquet      不复权 OHLCV + amount（code, date, open, high, low, close, volume, amount）
kline/qfq/YYYY.parquet      前复权收盘价（code, date, close）
window/qfq-latest.parquet   全市场最近 320 个交易日前复权收盘价（RPS 日更读取）
universe/latest.json        股票清单（含代码 / 名称 / 停牌）
meta/latest.json            截止日、来源、分区统计、窗口统计、抓取时间、每只股票来源
```

- 列类型：`code` / `date` 为字符串（日期 `YYYY-MM-DD`），价格 / 成交量 / 成交额为双精度数值，缺失保留 `null` 不编造 0；Parquet 按 `code, date` 排序，ZSTD 压缩，可被 DuckDB `read_parquet` 直接查询。
- 一次性导入：`python3 -m scripts.market.bootstrap` 把本机 `.cache/a-stock/` 的 universe / raw / qfq 转成按年份分片的 Parquet 上传，并生成 `window/qfq-latest.parquet`（最近 `--window-days` 个市场交易日，默认 320）与 `meta/latest.json`。
- 每日同步（`update-data.yml`）：从 R2 恢复清单 / 前复权窗口 / 当年 raw 分片到临时缓存 → 抓取增量（raw 与 qfq 都只补近期，除权除息触发前复权回补）→ 抓取并校验板块热力图候选 → 校验 RPS 覆盖率达到门槛并生成市场全景候选追加行 → 生成新的 raw 当年分片、qfq 当年分片、window、universe、meta 并上传（meta 最后写）→ 最后写 `data/snapshots/rps.json`、`data/snapshots/panorama.json`、`data/snapshots/sector-heatmap.json` 与 manifest。任一抓取 / 校验失败时不写 R2、不覆盖旧快照；`--slot 1630` 覆盖不足退出 0 等待 18:30。
- 口径说明：前复权价格在除权除息后会整体重算，因此 `kline/qfq/YYYY.parquet` 为 bootstrap 快照且每日只重写当年分片；RPS 使用每日重写的 `window/qfq-latest.parquet`。历史回测需要复权价时，应以 raw 历史 + 复权口径或按需重建 qfq 分片为准，不要把旧年份 qfq 分片当成永远不变的复权序列。
- `meta/latest.json` 关键字段：`schemaVersion`（1）、`kind`（`market-data`）、`asOf`、`updatedAt`、`source`、`scope`、`windowTradingDays`、`universe`（key / count / fetchedAt / source）、`window`（key / requestedTradingDays / rowCount / symbolCount / dateCount / start / end / bytes）、`raw` / `qfq`（partitionBy / totalRows / partitions[]，每个分片含 year / key / rowCount / symbolCount / dateCount / start / end / bytes）、`sources`（每只股票 raw / qfq 来源，用于保留同花顺 / 腾讯 ST 兜底选择）、`lastSync`（mode / cutoff / at / fetchedAt）。

## 校验

`tests/unit/snapshot.test.ts` 与 `tests/unit/indicators.test.ts` 校验行数、首尾日期、来源分段、字段完整性；`validateSnapshot()` 会拦住非递增日期、缺 close、rowCount 不符等情况。

阶段二数据管道的离线测试（不连外网）：`python3 -m unittest discover -s tests/python -v`（兼容 pytest），fixture 在 `tests/fixtures/datasource/`；RPS 管道离线测试见 `tests/python/test_rps.py`，市场全景离线测试见 `tests/python/test_panorama.py`（含合成缓存指标、追加幂等、校验失败不覆盖原文件），板块热力图离线测试见 `tests/python/test_sector_heatmap.py` 与 `tests/unit/sector-heatmap.test.ts`（解析、红涨绿跌色阶、矩形树图配置、分页去重、校验失败不覆盖旧快照、云端失败不写 R2）。`scripts/data/update_snapshots.py` 在任一数据集抓取 / 校验 / 计算失败时整批不写盘、退出码 1，旧快照与旧截止日保留；`--slot 1630` 允许上游尚未发布当日数据（退出码 0，18:30 再补），`--slot 1830` 仍未发布则失败。

自动更新 workflow（`.github/workflows/update-data.yml`）：`workflow_dispatch` 手动 / Cloudflare Cron 派发传 `slot=1630|1830`；`schedule` 08:30 / 10:30 UTC（16:30 / 18:30 Asia/Shanghai）周一至周五兜底，节假日由交易日探针判定。抓取 / 校验失败时退出码非 0、不提交、不覆盖旧快照；成功后只允许提交本目录 8 份快照 / 元数据文件（7 份数据快照 + `manifest.json`），推送前重新 `git fetch origin main` 对齐并在冲突时重跑（普通 push，不 force-push）；因默认 `GITHUB_TOKEN` 推送不触发下游 `push` workflow，提交后显式 `workflow_dispatch` 派发 `deploy.yml` 发布页面。工作流在 `update_snapshots` 之后运行 `python3 -m scripts.rps.update_daily --slot "$SLOT" --store r2`，RPS、市场全景或板块热力图失败时整批不提交、不覆盖旧快照。原始响应只写 runner 临时目录（`--raw-dir ${{ runner.temp }}/raw`），不进仓库。
