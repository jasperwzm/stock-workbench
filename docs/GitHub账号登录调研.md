# GitHub 账号登录接入调研

> 日期：2026-12-27
> 状态：调研完成，待确认口径；本文只做调研与方案设计，未改动现有登录代码。
> 范围：把当前「管理员口令登录」替换为 / 接入 **GitHub 账号登录**，仅限 Jasper 本人使用；公开静态页面继续保持公开，不引入多用户、注册或角色体系。

## 一、结论摘要

1. **推荐方案：直接对接 GitHub OAuth App 的授权码流程（带 PKCE + state），由现有 Cloudflare Worker 完成回调与会话签发。** 不引入 Auth0 / Clerk / Supabase 等第三方认证服务，不新增依赖。
2. **必须配置唯一允许的 GitHub 账号数值 ID**（`GITHUB_ALLOWED_USER_ID`）。GitHub OAuth 本身会认证任何 GitHub 用户；不设允许列表，任何 GitHub 账号都能登录并访问写作、同步、备份及三期私有数据。现有仓库 owner `jasperwzm` 的公开数值 ID 为 `57940103`（待确认是否就是本人账号）。
3. **只申请 `read:user` 权限**，不申请 `user:email`、`repo`、`offline_access`；OAuth 返回的 GitHub access token 只在回调请求内使用一次（调用 `GET https://api.github.com/user` 校验身份），读取后立即丢弃，**不返回浏览器、不写 D1、不落日志**。仓库写入继续使用现有 Worker Secret `GITHUB_TOKEN`（fine-grained PAT），两者职责分离。
4. **复用现有会话机制**：D1 `sessions` 表 + `HttpOnly; Secure; SameSite=None` 签名 Cookie（30 天）+ 退出时服务端撤销，均不需要改表结构；最小实现**不需要新增 D1 迁移**。旧口令会话通过更换签名材料中的 tag 自动失效（也可一次性撤销）。
5. **建议移除口令登录**，站点所有登录入口统一改成「使用 GitHub 登录」。是否保留一个应急口令开关作为备选，见「待确认事项」。
6. **前端入口使用顶层跳转，不用跨源表单提交或 fetch 跟随重定向**：站点 CSP 含 `form-action 'self'`，故登录按钮用链接 / `window.location.assign` 跳转到 Worker 的登录发起地址；无需放宽 CSP。

## 二、现状盘点

| 方面 | 当前实现 | 对本次接入的影响 |
| --- | --- | --- |
| 登录接口 | `POST /api/auth/login` 校验 `ADMIN_PASSWORD`（`workers/src/routes/auth.ts`） | 将改为 GitHub OAuth 的 start / callback 两个 GET 路由；口令接口移除或降级为可选回退 |
| 会话 | `workers/src/auth.ts`：随机 token + HMAC 签名 Cookie；D1 `sessions` 只存 token 的 SHA-256；30 天过期；退出写 `revoked_at`；签名材料含 `SESSION_SECRET` 和当前口令指纹 | 保留整体会话设计；签名材料中的口令指纹改为 GitHub 允许账号标识（即 `github-oauth:<allowedUserId>`） |
| 登录限流 | D1 `login_limits` 表，按 IP 连续 5 次口令错误锁定 15 分钟 | 口令校验移除后该逻辑不再需要；表可保留不删，或后续复用于 OAuth 回调限流 |
| 前端登录 | 4 个岛各自实现口令表单：`WritingDesk.tsx`、`BookshelfDesk.tsx`、`BackupDesk.tsx`、`ScreenerIsland.tsx`；通过 `src/lib/api.ts` 的 `apiRequest` 以 `credentials: 'include'` 调接口 | 四处改为统一的「使用 GitHub 登录」跳转入口与文案；登录回跳后整页重载，重新调用 `/api/auth/me` 即可恢复状态 |
| 配置 | `workers/src/env.ts` 的 `ADMIN_PASSWORD`、`SESSION_SECRET`、`GITHUB_TOKEN` 等；`workers/wrangler.toml` 的 `[vars]` 与 `ALLOWED_ORIGINS` | 增加 OAuth 相关变量 / Secret；`ADMIN_PASSWORD` 从必填项移除 |
| 部署形态 | 站点在 `https://jasperwzm.github.io/stock-workbench/`（GitHub Pages 静态站），API 在 `*.workers.dev`；跨站 Cookie 已使用 `SameSite=None` | 登录是浏览器顶层跳转（Pages → Worker → github.com → Worker → Pages），不依赖 CORS 预检；跨站会话 Cookie 的移动端兼容性沿用现有风险与验收项 |
| CSP | `astro.config.mjs` 含 `default-src 'self'`、`form-action 'self'`、`connect-src` Worker 地址 | 顶层链接跳转不受 `connect-src` / `form-action` 限制；因此不要用 `<form action>` 或 `fetch` 发起 OAuth，无需修改 CSP |
| 测试 | `tests/workers/auth.test.ts` 及 content/views/backup 测试用管理员口令登录构造 Cookie；E2E `backup.spec.ts`、`screener-sync.spec.ts` mock `/api/auth/login` | 需要统一替换为 mock OAuth 流程；Worker 测试用 `vi.stubGlobal('fetch', ...)` 模拟 GitHub 的两个接口（现有 `FakeGitHub` 只覆盖 api.github.com 仓库接口，需补充或新建 fake） |
| 文档口径 | 技术方案 / 阶段二需求 / 阶段二实施计划 / 部署验收手册 / 阶段三需求均写明「管理员口令换签名 Cookie；无用户名、注册、多用户、角色权限」 | 接入后仍是**单管理员、无多用户 / 注册 / 角色**，只是身份来源变为指定的 GitHub 账号；需同步更新相关文档口径与验收项 |

## 三、方案选型

| 方案 | 说明 | 结论 |
| --- | --- | --- |
| **GitHub OAuth App（授权码流程）** | GitHub 个人账号 Setting → Developer settings 注册 OAuth App，获得 Client ID / Client Secret；Worker 服务端换取 token 并读取 `/user` 校验数值 ID | **推荐**。最贴合「只用 GitHub 账号登录」，配置最少，免费，不需要安装流程 |
| GitHub App（用户授权） | 权限粒度更细、可后续替代 PAT 做仓库操作；但需要注册 App、配置权限 / 安装，用户 token 有额度与刷新逻辑 | 本期不需要；以后若想移除 `GITHUB_TOKEN` PAT，再评估 |
| Device Flow | 面向无浏览器 / CLI；GitHub 官方建议不要在普通网站启用，且有钓鱼面 | 不采用 |
| 第三方认证服务（Auth0 / Clerk 等） | 增加外部依赖、账号和配置，违背「不引入大依赖」 | 不采用 |
| Cloudflare Access 等网关鉴权 | 保护的是 Worker 接口，无法自然融入现有前端四个岛的会话 UI，且静态站仍公开 | 不采用 |

权限只需 `read:user`（`GET /user` 返回的 `id`、`login`、头像等足够识别身份）。不需要邮箱，因此不申请 `user:email`；不访问仓库，因此不申请 `repo`。

## 四、推荐方案设计

### 4.1 GitHub 侧配置（需用户操作一次）

在 GitHub 个人账号 Settings → Developer settings → OAuth Apps → New OAuth App 注册：

- Application name：`Jasper交易工作台`
- Homepage URL：`https://jasperwzm.github.io/stock-workbench/`
- Authorization callback URL：`<已部署 Worker 地址>/api/auth/github/callback`，例如 `https://stock-workbench-api.<子域>.workers.dev/api/auth/github/callback`
- 回调地址必须与 Worker 中配置的 `OAUTH_REDIRECT_URI` 完全一致；路径不带 query 或 `#fragment`；**不要开启 wildcard matching**（GitHub 2026-08 起支持为 OAuth App 配置多个回调和通配，旧应用可能默认带通配，建议在设置中确认关闭）。
- 不需要开启 Device Flow。
- Client Secret 只在创建时或重置时可见，直接写入 Cloudflare Worker Secret；不写进仓库、不写进前端。

### 4.2 环境变量与 Secrets

| 名称 | 位置 | 值 / 说明 |
| --- | --- | --- |
| `GITHUB_OAUTH_CLIENT_ID` | Worker 普通变量（`wrangler.toml` 或 Secret 均可，非敏感） | 上面 OAuth App 的 Client ID |
| `GITHUB_OAUTH_CLIENT_SECRET` | Worker Secret | OAuth App 的 Client Secret；只用 `wrangler secret put` 配置 |
| `GITHUB_ALLOWED_USER_ID` | Worker 普通变量 | 唯一允许登录的 GitHub **数值 ID**（建议 `57940103`，待确认；不要只校验会改名的 `login`） |
| `OAUTH_REDIRECT_URI` | Worker 普通变量 | 与 GitHub 注册的 Authorization callback URL 完全一致，用于授权请求和换 token 请求保持一致 |
| `SITE_URL`（可选） | Worker 普通变量 | 登录完成 / 失败回跳的默认站点地址，如 `https://jasperwzm.github.io/stock-workbench/`；不配置时可用 `ALLOWED_ORIGINS` 第一项兜底，但建议显式配置 |
| `SESSION_SECRET` | Worker Secret（现有） | 会话 Cookie 签名，同时用于 OAuth state Cookie 签名；轮换后所有设备需重新登录 |
| `ADMIN_PASSWORD` | 现有 Worker Secret | 若确认移除口令登录，则不再使用，验收通过后可从 Worker Secrets 删除 |
| `GITHUB_TOKEN` / `GITHUB_DISPATCH_TOKEN` | 现有 Worker Secret | **保留不变**，继续负责仓库写入 / Actions 派发，与登录无关 |

`workers/.dev.vars.example`、`wrangler.toml` 注释、部署手册与验收清单需同步更新（不把真实值写进仓库）。

### 4.3 Worker 路由

| 路由 | 方法 | 作用 |
| --- | --- | --- |
| `/api/auth/github/start` | GET | 生成 state、PKCE verifier / challenge，写短时签名 Cookie，302 跳转到 GitHub 授权页；支持 `return_to`（校验后写入 Cookie） |
| `/api/auth/github/callback` | GET | 校验 state / Cookie，服务端换取 token，读取 `/user` 并比对允许的数值 ID，创建 D1 会话、设置会话 Cookie，302 回跳站点；清 state Cookie |
| `/api/auth/me` | GET | 保持现有返回结构（`ok / authenticated / configured / expiresAt`）；可选返回当前 GitHub 登录名用于展示（见 4.6） |
| `/api/auth/logout` | POST | 保持现有：撤销 D1 会话、清 Cookie |
| `/api/auth/login` | POST | 移除（返回 404 或 405）；如保留应急口令回退，另行说明开关 |

### 4.4 登录流程（浏览器顶层跳转）

```text
站点页面（github.io）
  │ 点击「使用 GitHub 登录」→ 浏览器跳转
  ▼
Worker GET /api/auth/github/start?return_to=<当前页面 URL>
  │ 生成 state（随机）与 PKCE verifier / S256 challenge
  │ 写入短时 HttpOnly Cookie（签名，Path=/api/auth/github，SameSite=Lax，Max-Age=600）
  └─ 302 → https://github.com/login/oauth/authorize
        ?client_id=...&redirect_uri=...&scope=read:user&state=...&code_challenge=...&code_challenge_method=S256
        （可选 prompt=select_account；不申请 offline_access）
  ▼
GitHub 登录 / 授权（首次显示授权页；已授权过则可能直接回跳）
  └─ 302 → Worker GET /api/auth/github/callback?code=...&state=...
  ▼
Worker 回调：
  1. 校验回调 query 的 state 与签名 Cookie 中的 state 一致、未过期；不匹配立即拒绝（防登录 CSRF）
  2. 从 Cookie 取出 PKCE verifier 与已校验的 return_to；清 state Cookie
  3. 服务端 POST https://github.com/login/oauth/access_token
       （Accept: application/json；表单参数 client_id、client_secret、code、redirect_uri、code_verifier）
  4. 用返回的 access_token 调 GET https://api.github.com/user（Bearer token；带 User-Agent 与 Accept: application/vnd.github+json）
  5. 校验 user.id === 允许的数值 ID；不匹配则拒绝登录（不创建会话）
  6. 丢弃 GitHub access_token（不返回浏览器、不落库、不写日志）
  7. 复用 createSession 写 D1 sessions，设置 sw_session Cookie
  8. 302 跳回已校验的 return_to；响应加 Referrer-Policy: no-referrer、Cache-Control: no-store
  ▼
站点整页加载 → /api/auth/me 为 authenticated → 进入原页面（写作 / 备份 / 同步等状态由现有逻辑恢复）
```

关键实现细节：

- **PKCE**：GitHub 自 2025-07 起支持 PKCE，且仅支持 `S256`；即使是服务端持有 Client Secret 的机密客户端，也建议同时启用 PKCE。
- **state 绑定浏览器**：用 `HttpOnly; Secure; SameSite=Lax; Path=/api/auth/github; Max-Age=600` 的短时签名 Cookie 保存 state、PKCE verifier 与 return_to；state 是回调 query 与 Cookie 的双重校验。回调是跨站顶层 GET 导航，Lax Cookie 可正常携带；不需要为此新增 D1 表。若希望服务端强制一次性 state 记录，可另建 D1 表，但会增加迁移与清理逻辑，本期不必。
- **return_to 白名单校验**：`start` 接收的 `return_to` 必须属于 `ALLOWED_ORIGINS` 中的精确 Origin，且路径限定在站点 base（`/stock-workbench/`）下；保留写作台需要的 query（如 `?kind=...&path=...`）；非法值丢弃并回退 `SITE_URL`，绝不能形成开放重定向。优先让前端只传当前页面 URL（通过 `encodeURIComponent(location.href)`）。
- **错误处理**：`error=access_denied`（用户取消）、state 过期 / 不匹配、换 token 失败、GitHub 不可用、账号不在允许列表等，不要泄露内部细节；回跳站点并带固定错误码（如 `?auth_error=denied|expired|not_allowed|unavailable`），前端映射成中文提示并清理地址栏参数；或者由 Worker 返回极简中文错误页与返回链接。禁止记录 `code`、`access_token`、`client_secret`。
- **认证头与 API 细节**：`GET /user` 使用 `Authorization: Bearer <token>`、`Accept: application/vnd.github+json`、`User-Agent`（GitHub API 要求）；数值 ID 用字符串配置并按整数比较，不使用 `login` 作为授权依据（GitHub 登录名可以修改，数值 ID 不会变）。`GET /user/emails` 不调用。
- **GitHub token 生命周期**：自 2027-01-05 起新注册的 GitHub OAuth App / GitHub App 只发放过期 access token（8 小时）并附带 refresh token；本方案登录后立即丢弃 token，不请求 `offline_access`，也不保存 refresh token，因此无论是否过期都不受影响。
- **rate limit / 滥用**：仅允许一个账号，正常登录频率极低；GitHub 对同一 user/app/scope 每小时创建超过 10 个 token 会要求重新确认，测试阶段频繁登录可能触发，属正常保护。可在 start / callback 上按 `cf-connecting-ip` 做轻量限流（可复用 `login_limits` 表），非必需。
- **CSP / CORS**：start / callback 都是浏览器顶层导航，无需 CORS 预检；现有 `assertAllowedOrigin` 对无 `Origin` 的导航请求放行，正常。前端不要用 `fetch` 调 start（跨源重定向会被当普通请求处理）或 `<form action>`（被 `form-action 'self'` 拦截），用 `<a href>` 或按钮 `window.location.assign(url)`。

### 4.5 会话与旧登录迁移

- `sessions` 表结构不变，不新增迁移（最小实现）；`sessions` 中仍只存 `token_hash`、过期时间、撤销时间、UA，不存 GitHub token。
- `auth.ts` 的 `credentialTag` 从 `admin-password:<ADMIN_PASSWORD>` 改为基于 `github:<GITHUB_ALLOWED_USER_ID>` 的哈希；这样上线后所有旧口令会话 Cookie 立即验签失败，必须用 GitHub 重新登录；修改允许账号或轮换 `SESSION_SECRET` 也会让所有设备重新登录。
- 旧 `sessions` 行会在过期后被现有 Cron `cleanupSessions` 清掉；如需立刻清空可在上线时执行一次 `UPDATE sessions SET revoked_at = ...`，但非必须。
- `login_limits` 表与口令失败锁定逻辑可以保留表、删除使用代码；不建议在本次改动中 DROP 表，避免不必要的数据变更。
- 登录后是同一套 D1 会话：三期所有新接口继续复用 `requireSession`，未登录 401 不变。
- 可选增强：想在写作 / 备份页显示「已登录为 jasperwzm」，可给 `sessions` 增加 `auth_provider / github_user_id / github_login` 列（新迁移 `0006_*.sql`）。注意：新增迁移后，恢复 0006 之前的旧 D1 备份会按现有恢复流程因迁移数不一致被拒绝，需要先产生新备份并做恢复演练；如无展示 / 审计需求，建议首期不加列，保持零迁移。

### 4.6 前端改动要点

- 在 `src/lib/api.ts` 增加类似 `authLoginUrl(returnTo = location.href)` 的helper：`${apiBase()}/api/auth/github/start?return_to=...`；`apiBase()` 为空时提示未配置 Worker 地址（与当前「保存服务尚未配置」一致）。
- 4 个岛的登录区删除口令输入框、`loginPassword` / `submitLogin` POST 逻辑，改成单一「使用 GitHub 登录」按钮（`<a>` 或 `window.location.assign`），保留「重新连接」；文案改为说明「仅授权指定 GitHub 账号；阅读页面保持公开」，移除「管理员口令」字样。
- 登录成功回跳后整页重载，各岛现有 `useEffect → /api/auth/me` 会自动识别已登录；`ScreenerIsland` 因整页重载，不会出现旧 React 状态未刷新问题。
- 登录失败从 URL 的 `auth_error` 读取固定错误码并显示对应中文提示（如「已取消 GitHub 授权」「登录请求已过期，请重试」「该 GitHub 账号没有访问权限」），展示后清理 query。
- 退出登录逻辑不变（`POST /api/auth/logout` + 前端清空本地可见数据 / 草稿保留本机）。
- 保留 `.panel-card`、`.view-tab` 等 E2E 依赖类名与现有响应式 / 触控尺寸要求；按钮至少 `min-h-11`。

### 4.7 备份与恢复

- 不新增迁移、不存 GitHub token 的情况下，备份 / 恢复范围不变；恢复流程清空 `sessions` 后，所有设备重新用 GitHub 登录即可，符合既有「恢复后重新登录」口径。
- 部署手册需更新：Worker Secrets 表中移除 `ADMIN_PASSWORD`、新增 `GITHUB_OAUTH_CLIENT_SECRET`；普通变量新增 `GITHUB_OAUTH_CLIENT_ID`、`GITHUB_ALLOWED_USER_ID`、`OAUTH_REDIRECT_URI`；故障排查里「口令登录失败」替换为 OAuth 回调配置排查（回调地址不一致、state 过期、账号不在允许列表等）。

## 五、改动范围预估

| 区域 | 文件 / 模块 | 说明 |
| --- | --- | --- |
| Worker 配置 | `workers/src/env.ts` | 增加 OAuth 环境变量类型，移除 / 降级 `ADMIN_PASSWORD` |
| Worker 鉴权 | `workers/src/auth.ts`、`workers/src/routes/auth.ts`、`workers/src/index.ts`、`workers/src/crypto.ts`（如缺 base64url SHA-256 / 随机字节辅助） | 新增 OAuth start / callback；移除口令校验 / 限流使用；调整 `authConfigured`、cookie tag、`/me`；保持 `requireSession` / logout 不变 |
| GitHub 客户端 | 可在 `workers/src/github.ts` 增加 OAuth 相关函数，或独立 `workers/src/github-oauth.ts` | 封装授权 URL、换 token、读取 `/user`，便于 mock 与测试 |
| 前端 | `src/lib/api.ts`、`WritingDesk.tsx`、`BookshelfDesk.tsx`、`BackupDesk.tsx`、`ScreenerIsland.tsx` | 口令表单改为 GitHub 登录跳转与错误提示 / 文案 |
| 配置示例与文档 | `workers/.dev.vars.example`、`workers/wrangler.toml` 注释、`docs/阶段二部署与验收手册.md`、`docs/技术方案.md`（第 4.3 节口径）等 | 新变量、OAuth App 注册步骤、验收清单更新；无新增依赖、不改 `pnpm-lock.yaml` |
| 测试 | `tests/workers/auth.test.ts`、`content-api.test.ts`、`views.test.ts`、`backup.test.ts`、新增 OAuth fake / helper；`tests/e2e/backup.spec.ts`、`screener-sync.spec.ts` | 模拟 GitHub token / user 接口；E2E 拦截 `/api/auth/github/start` 模拟回跳并标记登录；更新文案断言 |

## 六、测试与验收计划

### 6.1 离线自动化（Worker / 单元测试）

- `start`：未配置时 `/me` 返回 `configured:false`、start 返回 503；配置正常时 302 到 `https://github.com/login/oauth/authorize`，参数含 `client_id`、精确 `redirect_uri`、`scope=read:user`、`state`、`code_challenge`、`code_challenge_method=S256`；设置 state Cookie（HttpOnly / Secure / SameSite=Lax / Path / Max-Age / 签名）。
- `callback` 成功：state 匹配、PKCE verifier 与在 start 中生成的 challenge 对应、换 token 请求带 `client_secret` 与相同 `redirect_uri`、`/user` 返回的数值 ID 匹配 → 写入 D1 会话、设置 `sw_session`（HttpOnly / Secure / SameSite=None / Max-Age=2592000）、302 回原页面且保留 query、清 state Cookie、响应不含 GitHub token；`/me` 为 authenticated；退出后会话被撤销。
- 拒绝路径：缺失 / 错误 / 过期 state；缺少 state Cookie；`error=access_denied`；token 接口返回 error / 网络失败 / 非 JSON；`/user` 失败；GitHub 数值 ID 不在允许列表（即使 `login` 同名也拒绝）；`return_to` 为外部域名、`javascript:` 等被拒绝或回退；重放已用 `code` / 重复 callback 不产生新登录；旧口令 `POST /api/auth/login` 不可用；旧口令签名 Cookie 失效；更换 `GITHUB_ALLOWED_USER_ID` 或 `SESSION_SECRET` 后旧 Cookie 失效。
- 回归：`content-api` / `views` / `backup` / `data-cron` 现有测试改用新登录辅助函数后全部通过；`pnpm check && pnpm test && pnpm build && pnpm worker:dry-run` 不退化。
- E2E：四个登录入口都显示「使用 GitHub 登录」且不再有口令输入框；点击后请求正确的 start 地址；模拟成功回跳后备份 / 同步 / 写作相关既有用例通过；登录失败错误码展示；响应式 / 触控检查不退化。

### 6.2 真实环境验收（需要用户配合创建 OAuth App 后执行）

- [ ] PC Chrome：未登录打开写作 / 备份 / 筛选台 → 点击 GitHub 登录 → GitHub 授权（首次）→ 回到原页面且已登录；退出后再进仍需登录。
- [ ] 用一个**非允许列表**的 GitHub 账号尝试登录，明确被拒绝，不创建会话，不返回任何私有数据。
- [ ] 在 GitHub 上重新授权时取消，回到站点有友好提示，不产生会话。
- [ ] 手机（Android Chrome、iOS Safari）：完整走通 GitHub 登录并保持登录，跨站 Cookie 正常；若被浏览器策略拦截，记录设备与现象并按既有预案评估。
- [ ] 回调地址错误 / state 过期 / 重放 callback 均失败；站点 CSP 无新增报错；刷新后不需要额外授权提示（GitHub 已授权时体验顺畅）。
- [ ] 退出后旧标签页不能继续写 / 读备份；旧口令登录接口不可用；旧签名 Cookie 失效。
- [ ] 更新部署手册中的验收项，确认仓库与前端构建产物中无 Client Secret、无 GitHub token；Node 依赖与锁文件无变化。

## 七、上线顺序与回滚

1. 用户注册 GitHub OAuth App，提供 Client ID 与本机配置 Client Secret（不经过仓库）。
2. Worker 先配置新 Secrets / 变量并部署新代码（先 `pnpm worker:dry-run`）：上线后旧口令接口失效、旧会话失效。
3. 推前端改动触发 Pages 重新构建（或手动运行 `Deploy to GitHub Pages`）；前后端切换窗口内旧页面口令登录会失败，尽快完成，或先把「使用 GitHub 登录」前端与 Worker 同时部署。
4. 按 6.2 验收；稳定后再删除 `ADMIN_PASSWORD` Secret、更新文档并收尾。
5. 回滚：若需回退，恢复上一版 Worker 部署与上一版前端；如已删除 `ADMIN_PASSWORD` 需先重新 `wrangler secret put`，旧口令登录依赖该 Secret 与旧代码。回滚期间 Cookie 签名材料变化会导致所有设备重新登录，属预期。

## 八、风险与未验证项

- **真实 OAuth 流程尚未验证**：本调研只基于文档与代码阅读；必须由用户创建真实 OAuth App、配置 Secret 并在真实环境（含手机）跑通后才能验收，离线 mock 测试不能替代。
- **GitHub 可访问性**：登录会把浏览器跳到 `github.com` 再回到 `*.workers.dev`；若常用网络无法稳定访问 GitHub（或 workers.dev 被拦截），登录会失败；如果完全移除口令回退，GitHub 账号不可用或无法访问时将无法进入写作 / 同步 / 备份。请结合你的实际网络决定是否需要应急回退。
- **GitHub 账号成为唯一入口**：账号安全等级直接决定后台安全，建议在 GitHub 开启 2FA / Passkey 并保存恢复码；OAuth App 的 Client Secret 泄露只影响授权流程，但仍应只在 Worker Secret 中保存，必要时立即重置。
- **跨站 Cookie**：本次登录本身依赖顶层跳转（state Cookie 用 SameSite=Lax），登录后仍依赖现有 `SameSite=None; Secure` 会话 Cookie；Chrome / Safari / 广告拦截 / 无痕模式可能影响第三方 Cookie，需要真机验收，与现有登录机制风险同类。
- **文档口径冲突**：现有实施计划、需求分析与技术方案写的是管理员口令；落地时需要同步修订为「指定 GitHub 账号 OAuth 登录，单账号、无多用户 / 注册 / 角色」并更新部署验收手册。
- **OAuth App 回调配置**：回调地址必须精确匹配、不带 fragment、wildcard 关闭；GitHub 设置页面的选项随 GitHub 更新可能变化，注册时以页面实际提示为准；GitHub 登录名与数值 ID 关系、`/user` 返回字段已在公开文档确认，实际账号仍需核对。
- **可选 D1 迁移的影响**：若新增会话身份列（0006），旧 D1 备份恢复会因迁移不一致被现有恢复流程拒绝，需要先做新备份和恢复演练；不加列则无此影响。
- **未实测项**：GitHub 授权页在现代浏览器的具体回跳行为、GitHub OAuth 换 token 的响应字段（是否带过期 token 字段）、限流阈值与 `User-Agent` 要求以真实首跑日志为准；测试脚本需按真实响应补充断言。

## 九、待确认事项

1. **允许登录的 GitHub 账号**：是否就是仓库 owner `jasperwzm`（公开 API 返回数值 ID `57940103`）？确认后配置文件里只允许这个数值 ID，其他 GitHub 账号一律拒绝。
2. **是否完全移除口令登录**：推荐「仅 GitHub 登录」；如果担心 GitHub 网络 / 账号不可用，可选择保留一个默认关闭的应急口令回退（实现与测试成本略增，也保留一个攻击面）。请选择：
   - A（推荐）：仅 GitHub 登录，移除 `/api/auth/login` 与 `ADMIN_PASSWORD` 依赖；
   - B：默认 GitHub 登录，保留口令登录作为应急开关（需另加配置开关）。
3. **登录后是否展示 GitHub 登录名**：如需要「已登录为 xxx」展示或审计，需增加 `sessions` 迁移（0006）；默认不加迁移，只显示已登录状态，避免影响现有 D1 备份恢复兼容性。

## 十、参考来源

- GitHub Docs · Authorizing OAuth apps（Web application flow、PKCE、state、redirect URI、expiring tokens）：https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
- GitHub Docs · Best practices for creating an OAuth app（最小权限、使用稳定的用户数值 `id`、token 安全、不要随意开启 Device Flow / wildcard）：https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/best-practices-for-creating-an-oauth-app
- GitHub Docs · About the user authorization callback URL（多回调 URI、精确匹配、不含 fragment）：https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-user-authorization-callback-url
- GitHub Changelog · PKCE support for OAuth and GitHub App authentication（2025-07-14，仅 S256）：https://github.blog/changelog/2025-07-14-pkce-support-for-oauth-and-github-app-authentication
- GitHub Changelog · Multiple redirect URIs and token refresh for OAuth apps（2026-08-14）：https://github.blog/changelog/2026-08-14-multiple-redirect-uris-and-token-refresh-for-oauth-apps
- GitHub Docs · REST API endpoints for users（`GET /user`、`read:user`、使用持久化数值 `id`）：https://docs.github.com/en/rest/users/users
- 仓库现状：`workers/src/auth.ts`、`workers/src/routes/auth.ts`、`workers/src/index.ts`、`workers/src/env.ts`、`workers/wrangler.toml`、`src/lib/api.ts`、四个登录岛、`astro.config.mjs`、相关测试与 `docs/阶段二部署与验收手册.md`、`docs/技术方案.md`。
