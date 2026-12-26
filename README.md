# Jasper交易工作台

个人自用的股票投研工作台，公网地址（上线后）：<https://jasperwzm.github.io/stock-workbench/>

> 当前状态：**一期已上线** · <https://jasperwzm.github.io/stock-workbench/>

## 文档

- [技术方案](./docs/技术方案.md)（全四期）
- [阶段一需求分析](./docs/阶段一需求分析.md)
- [阶段二需求分析](./docs/阶段二需求分析.md)
- [阶段二需求分析审核](./docs/阶段二需求分析审核.md)
- [阶段一编码计划](./docs/阶段一编码计划.md)
- [阶段规划](./docs/阶段规划.md)
- [功能清单](./docs/功能清单.md)
- [参考网站](./docs/参考网站.md)

## 阶段

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 一期 | 纯静态站上线（Astro + React 岛 + ECharts 本地打包，GitHub Pages） | 已上线 |
| 二期 | 写作在线编辑 / 新建 / 保存，筛选台视图云端同步，数据自动更新，备份与恢复 | 未开始 |
| 三期 | 策略配置、回测与调参、选股扫描器、候选池、成交导入、组合跟踪、站内提醒 | 未开始 |
| 四期 | 盘中实时行情、微信推送、AI 解读、港美股 / 更多指数、移动端图表增强 | 未开始 |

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
├── scripts/           # Python 数据管道（二期起自动调度）
├── workers/           # 二期起：Cloudflare Workers API / 定时逻辑
├── tests/             # 测试用例与 fixture
├── docs/              # 需求 / 技术方案 / 规划 / 参考
└── .github/workflows/ # CI / 数据任务 / 备份
```

## 约定

- 仓库公开：**任何密钥、交易记录、持仓等敏感数据都不进仓库**，只放 GitHub Actions Secrets / Cloudflare Worker Secrets / 后端存储。
- 内容为普通 Markdown；`content/` 是真源，每次保存即一次 Git 提交。
- 成本：托管只用免费额度（0 元，不买域名、不租服务器）；四期 LLM 为自备 Key 按量付费。
- 视觉：墨黑 + 暖金，浅色底；只有「涨 / 跌」数据语义允许红绿，其他任何地方不用绿色系。
- 样式：全站用 Tailwind CSS 4 工具类（`src/styles/tailwind.css` 引 theme + preflight + utilities 三层；`@theme` 令牌指回 `src/styles/global.css` 的 `:root` 变量；`@source` 限定只扫 `src/{pages,components,layouts,islands}`；末尾 `@layer base` 是 preflight 补偿）。`global.css` 只保留 `:root` 令牌、`@layer base` 基础规则、`.btn`/`.tag` 组件类（`@layer components`）和 `.prose` 正文排版。常用工具类：`wrap`、`bg-gold`、`text-ink-soft`、`rounded-card`/`rounded-pill`、`shadow-card`、`max-w-page`、`max-tab:`/`max-desk:`/`max-md:` 断点。e2e 依赖的语义类名（`.panel-card`、`.view-tab` 等）作为测试 marker 保留在元素上。

## 首次上线（一次性）

仓库的 Settings → Pages → Build and deployment → Source 选 **GitHub Actions**。这一步需要仓库管理员在网页上点；GITHUB_TOKEN 没有 administration 权限，不能由 workflow 首次开通。设好后，推 `main` 或手动跑 Deploy to GitHub Pages workflow 即可。

公网地址：<https://jasperwzm.github.io/stock-workbench/>

## 本地开发

需要 Node ≥ 22.12 与 pnpm ≥ 10（版本锁定见 `package.json` 的 `packageManager`，可用 `corepack enable` 启用）。

```bash
pnpm install --frozen-lockfile
pnpm dev           # 本地开发（带 /stock-workbench/ 前缀）
pnpm check         # tsc 类型检查（含 .astro，见 tsconfig.json 的 contentMappers）
pnpm test          # vitest 纯函数 / 数据 / 配置测试
pnpm build         # 静态构建到 dist/
pnpm preview       # 预览构建产物
pnpm test:e2e      # Playwright 验收；本机用系统 Chrome（PW_CHANNEL=chromium 可用自带浏览器）
```

- 数据快照字段说明见 [data/schema/snapshots.md](./data/schema/snapshots.md)；
- 一期数据为手工快照，重跑 `scripts/snapshots/build_snapshots.py --source <日线目录>` 后再构建；
- 内容放在 `content/`（目录与 frontmatter 约定见阶段一需求分析第六节）；改完 push，Actions 自动发布。
- 写作列表现有内容均为**示例**，上线前可直接替换。
- 一期只做浅色；绿色只用于「涨 / 跌」数据语义（红涨绿跌），其余用墨黑 + 暖金。
