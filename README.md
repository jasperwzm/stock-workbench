# Jasper交易工作台

个人自用的股票投研工作台，公网地址（上线后）：<https://jasperwzm.github.io/stock-workbench/>

> 当前状态：**一期已上线** · <https://jasperwzm.github.io/stock-workbench/>
>
> 二期（2A–2D）代码与离线测试已完成；真实 Cloudflare / GitHub Actions 的部署与实测验收步骤见[阶段二部署与验收手册](./docs/阶段二部署与验收手册.md)。

## 文档

- [技术方案](./docs/技术方案.md)（全四期）
- [阶段一需求分析](./docs/阶段一需求分析.md)
- [阶段二需求分析](./docs/阶段二需求分析.md)
- [阶段二需求分析审核](./docs/阶段二需求分析审核.md)
- [阶段二实施计划](./docs/阶段二实施计划.md)
- [阶段二部署与验收手册](./docs/阶段二部署与验收手册.md)
- [阶段三需求分析](./docs/阶段三需求分析.md)（v1.0 定稿）
- [阶段一编码计划](./docs/阶段一编码计划.md)
- [阶段规划](./docs/阶段规划.md)
- [功能清单](./docs/功能清单.md)
- [参考网站](./docs/参考网站.md)

## 阶段

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 一期 | 纯静态站上线（Astro + React 岛 + ECharts 本地打包，GitHub Pages） | 已上线 |
| 二期 | 写作在线编辑 / 新建 / 保存，筛选台视图云端同步，数据自动更新，备份与恢复 | 代码完成，待部署实测验收 |
| 三期 | 策略配置、回测与调参、选股扫描器、候选池、成交导入、组合跟踪、站内提醒 | 未开始 |
| 四期 | AI 解读、港美股 / 更多指数、移动端图表增强 | 未开始 |

## 目录结构

```text
stock-workbench/
├── src/               # Astro 页面 + React 岛 + 纯函数
├── content/           # 写作类 Markdown（唯一真源，公开）
│   ├── review/        # 复盘：YYYY-MM-DD.md
│   ├── notes/         # 读书笔记：<书名>/01-xxx.md
│   ├── essays/        # 随笔：YYYY-MM-DD-标题.md
│   ├── tech/          # 技术分析
│   └── bookshelf.md   # 书单
├── data/
│   ├── snapshots/     # 随站发布的公开快照
│   └── schema/        # 数据字典 / 校验规则
├── scripts/           # Python 数据管道（data / rps / market）与备份 / 恢复（backup）
├── workers/           # Cloudflare Workers API + D1 迁移 + Cron
├── tests/             # 测试用例与 fixture（unit / workers / python / e2e）
├── docs/              # 需求 / 技术方案 / 规划 / 实施与验收手册
└── .github/workflows/ # Pages 发布 / 数据更新 / 备份 / 恢复
```

## 约定

- 仓库公开：**任何密钥、交易记录、持仓等敏感数据都不进仓库**，只放 GitHub Actions Secrets / Cloudflare Worker Secrets / 后端存储。
- 内容为普通 Markdown；`content/` 是真源，每次保存即一次 Git 提交。
- 成本：托管只用免费额度（0 元，不买域名、不租服务器）；四期 LLM 为自备 Key 按量付费。
- 视觉：冷灰纸底 + 黑白灰单色（主色 `--accent`），默认浅色并支持右上角白天 / 黑夜切换（偏好存本机，未选择时跟随系统）；只有「涨 / 跌」数据语义允许红绿，其他任何地方不用绿色系，也不再使用暖金 / 金色系。
- 样式：全站用 Tailwind CSS 4 工具类（`src/styles/tailwind.css` 引 theme + preflight + utilities 三层；`@theme` 令牌指回 `src/styles/global.css` 的 `:root` 变量；`@source` 限定只扫 `src/{pages,components,layouts,islands}`；末尾 `@layer base` 是 preflight 补偿）。`global.css` 只保留 `:root` 令牌、`@layer base` 基础规则、`.btn`/`.tag` 组件类（`@layer components`）和 `.prose` 正文排版。常用工具类：`wrap`、`bg-surface`、`text-ink-soft`、`bg-accent`、`rounded-card`、`max-w-page`、`max-tab:`/`max-desk:`/`max-md:` 断点。e2e 依赖的语义类名（`.panel-card`、`.view-tab` 等）作为测试 marker 保留在元素上。

## 首次上线（一次性）

仓库的 Settings → Pages → Build and deployment → Source 选 **GitHub Actions**。这一步需要仓库管理员在网页上点；GITHUB_TOKEN 没有 administration 权限，不能由 workflow 首次开通。设好后，推 `main` 或手动跑 Deploy to GitHub Pages workflow 即可。

公网地址：<https://jasperwzm.github.io/stock-workbench/>

## 二期部署与验收

二期首次部署前需准备 Cloudflare D1 / R2（备份桶 `stock-workbench-backups` + 行情桶 `stock-workbench-market-data`）、替换 `workers/wrangler.toml` 的 `database_id` 占位符、配置 GitHub Actions Secrets / Variables 与 Worker Secrets，并应用远程 D1 迁移（0001–0005）；Worker 变更需手动部署，不随 push 自动上线。备份、行情首次导入、恢复演练与完整验收清单见[阶段二部署与验收手册](./docs/阶段二部署与验收手册.md)。

## 本地开发

需要 Node ≥ 22.12 与 pnpm ≥ 10（版本锁定见 `package.json` 的 `packageManager`，可用 `corepack enable` 启用）。

```bash
pnpm install --frozen-lockfile
pnpm dev           # 本地开发（带 /stock-workbench/ 前缀）
pnpm check         # tsc 类型检查（含 .astro，见 tsconfig.json 的 contentMappers）
pnpm test          # vitest 纯函数 / Worker / 数据测试
pnpm build         # 静态构建到 dist/
pnpm preview       # 预览构建产物
pnpm test:e2e      # Playwright 验收；本机用系统 Chrome（PW_CHANNEL=chromium 可用自带浏览器）
pnpm worker:dry-run # 校验 Worker 打包（部署前先跑）
python3 -m unittest discover -s tests/python  # 数据源 / 行情 / 全景 / 备份 / 恢复离线测试
python3 -m scripts.market.panorama backfill      # 从 .cache/a-stock 重建市场全景历史快照（一次性 / 回填）
python3 -m scripts.market.sector_heatmap         # 抓取并校验板块热力图最新交易日截面（已有当日快照则跳过）
```

- 数据快照字段说明见 [data/schema/snapshots.md](./data/schema/snapshots.md)；
- 指数 / 广度 / 情绪指数快照由 `scripts/data/update_snapshots.py` 自动更新；相对强度 RPS 由 `scripts/rps/` 抓取全市场日 K 并生成 `data/snapshots/rps.json`；市场全景图（`data/snapshots/panorama.json`）由 `scripts/market/panorama.py` 从全市场前复权收盘与不复权成交额按 `panorama-v1` 计算，历史一次性 `backfill`，每日盘后随 RPS 同步只追加截止日一行（校验失败不覆盖旧快照）；板块热力图（`data/snapshots/sector-heatmap.json`）由 `scripts/market/sector_heatmap.py` 抓取腾讯板块榜申万一级 / 申万二级 / 概念并按 `sector-heatmap-v1` 校验，每日盘后随 RPS 同步更新；全市场日 K 历史以 Parquet 分片存 Cloudflare R2 行情桶（`scripts/market/`：本机缓存一次性导入 `python3 -m scripts.market.bootstrap`，每日盘后工作流读写 R2 增量；本地 `.cache/a-stock/` 仅是开发缓存，不入库）；一期静态快照重跑 `scripts/snapshots/build_snapshots.py --source <日线目录>`；
- 内容放在 `content/`（目录与 frontmatter 约定见阶段一需求分析第六节）；改完 push，Actions 自动发布。
- 写作列表现有内容均为**示例**，上线前可直接替换。
- 一期只做浅色；绿色只用于「涨 / 跌」数据语义（红涨绿跌），其余用冷灰纸底 + 黑白灰单色。
