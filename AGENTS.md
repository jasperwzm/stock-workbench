# AGENTS.md

本仓库是 **Jasper交易工作台**：Jasper 自用的个人投研工作台。公开静态站在 GitHub Pages（Astro）；二期起用 Cloudflare Workers + D1 + R2 做登录、在线写作、视图同步、备份等能力。面向用户的界面和文档用中文。

这份文件给在本仓库工作的 AI 编码 Agent。开始修改前先读；它不替代需求文档。

## 先读

1. `docs/阶段二实施计划.md` —— 当前阶段的实现口径、测试门槛、提交粒度和「状态」。**进度以它的状态表为准**（README 顶部的阶段表只是概览，可能滞后）。
2. `PRODUCT.md` —— 产品定位和不可违反的约束。
3. 按任务需要读 `docs/技术方案.md`、`docs/阶段二需求分析.md` 等：先用标题/搜索定位，只读相关章节，不要整份吞 40KB 的文档。
4. `data/schema/snapshots.md` —— 改数据展示或快照前看数据口径。

三期、四期是规划；除非用户明确要求，不要顺手实现。

## 常用命令

- `pnpm dev` — Astro 本地开发；`pnpm preview` — 预览构建产物
- `pnpm check` — TypeScript 类型检查
- `pnpm test` — Vitest：`tests/unit` + `tests/workers`
- `pnpm build` — 静态构建到 `dist/`
- `pnpm test:e2e` — Playwright；会自己 `build + preview`，默认用系统 Chrome（CI 可设 `PW_CHANNEL=chromium`）
- `pnpm worker:dev` — 本地 Worker；`pnpm worker:migrate:local` — 本地 D1 迁移；密钥照 `workers/.dev.vars.example` 放到 `workers/.dev.vars`
- `pnpm worker:dry-run` — 验证 Worker 打包；`pnpm worker:deploy` — 手动部署 Worker
- 数据快照重建：`python3 scripts/snapshots/build_snapshots.py --source <日线目录>`

包管理器固定 pnpm（`packageManager` 锁定），Node 22（`.nvmrc`）。不要无故改 `pnpm-lock.yaml`、换包管理器或升级依赖。

## 架构地图（先知道东西放哪）

```
GitHub Pages 静态站  src/pages/       Astro 页面（output: static，base=/stock-workbench/）
                     src/islands/     React 19 岛（筛选台、写作台、图表）
                     src/components/  共享 Astro 组件
                     src/lib/         浏览器 + Worker 共用的纯函数
                     src/styles/      Tailwind 4 入口与设计令牌

Cloudflare Worker    workers/src/index.ts       /api/* 路由入口
API（/api/*）        workers/src/routes/        auth / content 等路由
                     workers/src/{auth,http,github,operations}.ts
                     workers/migrations/         D1 迁移（按编号追加）

内容与数据           content/          写作类 Markdown，唯一真源
                     data/snapshots/   随站公开数据快照
                     docs/             需求 / 技术方案 / 实施计划
                     scripts/          Python 数据管道（按计划补）
                     tests/            Vitest（unit / workers）与 Playwright（e2e）
```

- **数据流**：写作台保存 → Worker 校验 → 调 GitHub API 提交到 `content/` → push 触发 Actions 构建并发布 Pages。`content/` 是正文唯一真源，不要在 D1 另存一份正文。不要编造行情或收益；数据必须能追溯到来源、口径和截止日。
- **共享纯函数**：内容路径、frontmatter、书架、筛选计算等规则放 `src/lib/`，页面和 Worker 共用（Worker 侧已有从 `../../../src/lib/...` 引入的例子，见 `workers/src/routes/`）。同一规则只写一份；不要在这里依赖 DOM、Node 或 Cloudflare 绑定。
- **Worker**：入口 `workers/src/index.ts`；响应统一走 `http.ts` 的 `json` / `ApiError` / CORS 工具，错误形状 `{ ok:false, error:{ code, message } }`。写接口先 `requireSession`，内容写入沿用 `operationId` 幂等（重试用同一 id，新编辑换新 id）。服务端不信任客户端给的文件路径，用 `src/lib/content-rules.ts` 重算。
- **数据库**：迁移只追加文件（如 `0003_*.sql`），不要改已应用的旧迁移。D1 只放会话、幂等记录、视图等小数据；R2 按技术方案放备份/大文件。真实密钥不进仓库、不进前端打包结果。
- **发布**：push `main` → GitHub Actions 跑 check/test/build → GitHub Pages。`workers/` 的改动不会随 push 上线，要手动 `pnpm worker:deploy`（先 dry-run）。
- **样式**：Tailwind CSS 4，通过 Vite 插件接入，优先用语义工具类（`bg-surface`、`text-ink-soft`、`bg-accent` 等）。`src/styles/tailwind.css` 的 `@source` 只扫 `pages/components/layouts/islands`，新目录要补；类名必须是静态完整字符串，不能 `bg-${x}`。令牌在 `global.css` 的 `:root` + `tailwind.css` 的 `@theme`，不要复制色值或再加页面级选择器。
- **站内 URL**：一律过 `withBase()`（`src/lib/path.ts`），不要硬编码 `/xxx`。`astro.config.mjs` 是 `base: '/stock-workbench/'`、`trailingSlash: 'always'`。导航唯一来源是 `src/lib/navigation.ts`。

## 不可违反的约定

- **仓库公开**：密钥、口令、Token、真实交易记录、持仓等敏感数据不进仓库；只放 GitHub Actions Secrets / Worker Secrets / 本地 `workers/.dev.vars`（已 gitignore）。
- **技术栈已定**：Astro 7 + React 19 岛 + Tailwind 4 + ECharts 6（本地打包，不走 CDN）；后端 Cloudflare Workers + D1 + R2。未经用户同意不换栈、不引入大依赖。
- **视觉**：浅色、冷灰纸底 + 黑白灰单色（主色 `--accent`，不再使用暖金 / 金色系）；绿色只用于涨/跌语义（红涨绿跌），其他地方不用绿色。保留 E2E 依赖的语义类名（`.panel-card`、`.view-tab` 等）。
- **响应式与可达性**：无横向溢出、焦点可见、触控目标够大；手机 / 平板 / 桌面都要能操作。
- **产品语境**：自用投研工作台，不是获客站；不要加营销式废话、假数据或夸大表述。用户可见文案和文档用中文。
- **生成物别手改**：`dist/`、`.astro/`、`dist-worker/`、`node_modules/` 都不入库。

## 测试与提交

- 改什么测什么：纯函数/规则改 `tests/unit`；API、鉴权、幂等改 `tests/workers`（用 `tests/workers/d1.ts` + `fake-github.ts`，不连真 GitHub）；页面交互改动才跑 `pnpm test:e2e`。
- 每个提交前至少跑与改动相关的测试；涉及 Workers / 纯函数 / 数据脚本时，还要保证 `pnpm check`、`pnpm test`、`pnpm build` 不退化。每个可独立验收的子功能先跑测试再单独提交，不要攒到最后一起测、一起提交。
- 提交信息沿用现有前缀：`feat:` / `fix:` / `docs:` / `chore:`，可带 scope（如 `feat(worker): ...`）。
- 完成时说明：改了什么、跑了哪些命令及结果、哪些没验证；不要把“应该能”说成验证通过。

## 容易踩的坑

- `pnpm test:e2e` 会自己 build + preview 并占用 4321 端口；dev server 正在跑时注意它可能复用已有服务。
- 内容保存遇到 409 是远端版本冲突：要把远端正文带回给用户选择，不能静默覆盖。
- `workers/wrangler.toml` 里的 `database_id` 还是占位符；`.env*`、`workers/.dev.vars` 不提交。
- `astro.config.mjs` 的 `base` 不是 `/`：所有给浏览器的站内链接都要带部署前缀。
