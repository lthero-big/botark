# RHEA-724 Rust Hub 可选 Google / GitHub OAuth 引擎契约、接口匹配与合成 IdP 测试规范

- **契约标识**：`rhea-724-oauth-engine-contract/v1`
- **对应工单**：父单 `RHEA-720` / 架构基线 `RHEA-721`（用户 4 项拍板定稿）/ 前置 `RHEA-723`（PR #65）/ 关联三端 `RHEA-722`（PR #60）、`RHEA-726`（iOS）、`RHEA-727`（Electron）、`RHEA-728`（Android）、`RHEA-710`（PR #55）
- **状态**：Stage 3 轻量设计与测试准备（**不动 `RHEA-723` 在改的任何 Rust 生产文件、不重编 152、不触碰真实 OAuth 凭据**；`RHEA-723` 合流 `main` 后立即按本契约进入 Rust 实现）
- **核实基线**：`origin/main@206f588`（含 `RHEA-710` #55、`RHEA-733` #61、`RHEA-736` #64）+ 对齐评审中的 `RHEA-723` PR #65 与已验收 `RHEA-722` PR #60
- **唯一后端目标**：`rust/botark-hub/`（复用 `Cargo.lock` 已锁定依赖 `ring 0.17.14`，**零新增第三方 crate**；严禁触碰历史 `18842` TS 基线或 `18852` 现网数据）

---

## 0. 用户已拍板锁定的安全红线（不可偏离）

1. **外部登录默认严格关闭（Fail-Closed）**：`BOTARK_HUB_OAUTH_ENABLED`、`BOTARK_HUB_OAUTH_GOOGLE_ENABLED`、`BOTARK_HUB_OAUTH_GITHUB_ENABLED` 全部默认 `false`。总开关关闭时，所有 `/api/hub/v1/auth/oauth/*` 端点统一返回 `404 OAUTH_DISABLED`；`/api/hub/v1/health`（`auth.oauthProviders`）与 `/api/hub/v1/auth/methods`（`oauthProviders`）均为 `[]`。
2. **登录成功 ≠ 获得授权（默认拒绝未知用户）**：Google / GitHub OAuth 校验通过后，未命中已绑定 `(tenant_id, provider, provider_subject)` 且无有效管理员邀请码的全新外部用户一律 `403 INVITATION_REQUIRED`，**零建号、零身份写入、零设备会话**。空库状态下严禁 OAuth 抢注首位管理员（`NV-AUTH-03`）。
3. **严格禁止按邮箱自动认领（含管理员预创建 `pending` 账号）**：命中任何现有用户（`users.email` 或 `oauth_identities.email`，**无论 `active`、`pending` 还是 `disabled`**）一律返回 **`409 ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED`**，写入 `oauth.takeover_blocked` 审计，零登录、零自动绑定，必须先用原方式登录后在安全设置中显式绑定。
4. **Electron RFC 8252 本地临时回环 + 移动端 `botark://auth/callback`**：严禁 Electron 内嵌 `BrowserWindow` 加载第三方 OAuth；严禁在回调 URL query 中放入长效 Access/Refresh Token。
5. **零真实 Client Secret / 零外网测试依赖**：本阶段及后续自动化回归严禁申请/写入/打印任何真实 Google/GitHub Client Secret，全部通过本地合成 Mock OIDC/OAuth IdP 验证；验收报告须如实标注「本地合成 Mock OIDC/OAuth IdP 全量通过；真实 Google/GitHub 联调待用户审批与配置后另行验证」。

---

## 1. 跨工单接口匹配台账（对齐 PR #65 / PR #60 / RHEA-710 / 726 / 727 / 728）

通过逐文件核对 `RHEA-723` PR #65、`RHEA-722` PR #60、`RHEA-710` (`server.rs` / `security.rs` / `error.rs`) 及 `Cargo.lock`，提前锁定以下 **8 项关键接口匹配点**，消除合流后返工与静默不兼容风险：

| 编号 | 关联来源 | 核实事实 | RHEA-724 冻结匹配方案 |
|---|---|---|---|
| **M1** | `rust/botark-hub/src/error.rs:68-89` | `HubError::to_wire_json()` 会将除白名单外的所有 `401 UNAUTHORIZED` 统一折叠为泛型 `"UNAUTHORIZED"`。 | `OAUTH_STATE_INVALID`、`OAUTH_NONCE_MISMATCH`、`OAUTH_REDIRECT_INVALID`、`VERIFIED_EMAIL_REQUIRED`、`INVITATION_REQUIRED` 统一使用 `403`（或 `400` 用于纯参数格式错），`OAUTH_PKCE_MISMATCH` 与 `OAUTH_STATE_INVALID` 如使用 `401` 须显式加入 `to_wire_json` 允许透传列表，确保客户端与负测拿到精确契约错误码。 |
| **M2** | `rust/botark-hub/src/server.rs:508-515` (`RHEA-710`) | 中间件严格拦截所有 `/api/hub/v1/*`（除 `/auth/refresh`、`/sessions/refresh`）上的 `botark_rt_*` / `__Secure-botark_rt_*` Cookie。 | 浏览器绑定 Flow Cookie 命名为 **`__Secure-botark_oauth_flow`**（HTTPS）与 **`botark_oauth_flow`**（回环 HTTP 开发），前缀绝不与 `botark_rt_` 重叠，既通过 `scan_cookie_headers` 又不放宽 RHEA-710 防线。 |
| **M3** | `rust/botark-hub/src/security.rs:64-73` | `FORBIDDEN_URL_TOKEN_PARAMS` 全局拦截 URL query 中的 `token`、`access_token`、`auth`、`bearer`、`secret`、`api_key`、`ticket`、`ws_ticket`（`401 URL_TOKEN_FORBIDDEN`）。 | OAuth 全链路 URL query 参数严格限定为 `code`、`state`、`exchange_code`、`app_state`、`mode`、`purpose`、`invite`、`returnTo`、`link_code`、`auth_error`、`link_error`、`linked` —— **绝不使用 `ticket` / `token` / `access_token`**。 |
| **M4** | `RHEA-723` PR #65 (`models.rs:150-245`) | PR #65 已将 `UserAuthStateSnapshot` 升至 `schema_version = 2`（含 `invites`、`bootstrap`、`registration_policy`），并在 `HubUserRecord` 加入 `email`/`email_verified`/`status`/`password_hash: Option<String>`/`token_version`，在 `DeviceGrantRecord` 加入 `user_token_version`/`auth_method`，但尚未添加 `oauth_identities` 与 `oauth_flows`。 | RHEA-724 仅以 `#[serde(default)]` 追加：`UserAuthStateSnapshot.oauth_identities: Vec<OAuthIdentityRecord>`、`SecurityStateSnapshot.oauth_flows: Vec<PersistedOAuthFlow>`、`oauth_exchange_codes`、`oauth_link_tickets` 及 `DeviceGrantRecord.last_reauth_at_ms: Option<i64>`。与 PR #65 v2 快照 **100% 向前兼容，零二次迁移风险**。 |
| **M5** | `RHEA-723` PR #65 (`hub_state.rs:110-198`) | PR #65 已修复 `normalize_audit_reason_for_outcome`（未知 `deny` 归 `"UNKNOWN_DENY"` 而非 `"OK"`），但白名单尚未纳入 OAuth 动作与原因码。 | RHEA-724 向 `ALLOWED_AUDIT_ACTIONS` 追加 7 项 OAuth 动作，向 `ALLOWED_AUDIT_REASONS` 追加 10 项 OAuth 原因码（见 §4），确保所有 OAuth 拒绝均可精确审计归因。 |
| **M6** | `rust/botark-hub/Cargo.lock:1262` | `Cargo.lock` 已因 `rustls` 锁定 **`ring 0.17.14`**。 | 在 `rust/botark-hub/Cargo.toml` 将 `ring = "0.17"` 显式提升为直接依赖，直接调用 `ring::signature::RSA_PKCS1_2048_8192_SHA256` 校验 Google OIDC RS256 `id_token`，**零新增 crate、`cargo test --locked` 原生通过**。 |
| **M7** | `RHEA-722` PR #60 (`hubAdminClient.ts:616-670, 1150-1225`) | 已验收的 Web UI 明确调用：`GET /api/hub/v1/auth/identities`、`GET /api/hub/v1/auth/oauth/{p}/start?mode=login\|invite&invite=...&returnTo=...`、`POST /api/hub/v1/auth/oauth/{p}/link/start`（期望返回 `{ authorizeUrl }` 且允许同 Hub origin）、`DELETE /api/hub/v1/auth/oauth/{p}`，并解析 `?auth_error=` / `?link_error=` / `?linked=`。 | RHEA-724 完整挂载 `GET /api/hub/v1/auth/identities`；`/start` 同时兼容 `mode`/`purpose` 与 `invite`/`inviteToken`；`/link/start` 返回同源 `{PUBLIC_ORIGIN}/api/hub/v1/auth/oauth/{p}/start?purpose=link&link_code=...`（既通过 PR #60 同源校验，又让浏览器顶层跳转自动种下 `SameSite=Lax` Flow Cookie）；错误回调同时对齐 `auth_error`/`link_error`/`linked` 参数契约。 |
| **M8** | `RHEA-710` (`server.rs:806, 1261`) + `RHEA-726/727/728` | Web 支持 `BOTARK_HUB_COOKIE_REFRESH_MODE=disabled\|enabled` 双轨刷新；Electron (`RHEA-727`) 与 iOS/Android (`RHEA-726/728`) 使用客户端 PKCE `app_code_challenge`/`app_code_verifier` + 60s 单次 `exchange_code` 走 `POST /api/hub/v1/auth/oauth/exchange`。 | `POST /api/hub/v1/auth/oauth/exchange` 复用 `resolve_auth_scheme` + `validate_cookie_context`：Web 且开启 Cookie 模式时签发 `HttpOnly` 刷新 Cookie + `X-Hub-Csrf-Token` 且 JSON 省略 `refreshToken`；关闭 Cookie 模式或原生客户端（`desktop`/`ios`/`android`）走标准 JSON 设备会话签发，并把 `auth_method` 记为 `oauth_google` / `oauth_github`。 |

---

## 2. 配置开关与 `BOTARK_HUB_PUBLIC_ORIGIN` 权威校验规则

### 2.1 环境变量契约（全部默认 Fail-Closed）

| 环境变量 | 默认值 | 规则与安全边界 |
|---|---|---|
| `BOTARK_HUB_OAUTH_ENABLED` | `false` | 仅精确等于 `"true"` 时开启总闸；否则所有 `/api/hub/v1/auth/oauth/*` 返回 `404 OAUTH_DISABLED`。 |
| `BOTARK_HUB_OAUTH_GOOGLE_ENABLED` | `false` | 需总闸开启 ∧ `GOOGLE_CLIENT_ID` 非空 ∧ `GOOGLE_CLIENT_SECRET`（或 `*_FILE` `0600`）非空 ∧ `BOTARK_HUB_PUBLIC_ORIGIN` 合法。 |
| `BOTARK_HUB_OAUTH_GITHUB_ENABLED` | `false` | 同上。 |
| `BOTARK_HUB_OAUTH_<P>_CLIENT_ID` | 空 | `<P> ∈ {GOOGLE, GITHUB}`；非空、无控制字符/空白；不回显给未授权接口。 |
| `BOTARK_HUB_OAUTH_<P>_CLIENT_SECRET` / `*_FILE` | 空 | 内存中由 `Zeroizing<String>` 持有；`*_FILE` 在 Unix 上校验权限 `(mode & 0o077) == 0`（`0600`/`0400`），禁止入 `users-state.json` 或日志。 |
| `BOTARK_HUB_PUBLIC_ORIGIN` | 空 | 唯一权威对外 Origin（如 `https://bots.lthero.com`）：① 非回环强制 `https://`；② 禁止路径（仅 `/` 或空）、查询串、Fragment、Userinfo（`user:pass@`）、通配符 `*`；③ 回环 `http://127.0.0.1:<port>` / `http://localhost:<port>` 仅限回环开发/测试模式；④ **严禁从请求 `Host` 或 `X-Forwarded-Host` 拼装回调 URI**。 |
| `BOTARK_HUB_OAUTH_<P>_*_URL`（仅回环测试覆盖） | 官方默认 URL | `AUTH_URL`、`TOKEN_URL`、`JWKS_URL`、`API_BASE_URL`、`ISSUER` 覆盖项**仅允许解析为回环主机（`127.0.0.1`/`localhost`/`[::1]`）**，防止配置注入将令牌交换流量导向外部恶意 IdP。 |

### 2.2 `redirect_uri` 与 `returnTo` 严格白名单矩阵

| `clientKind` | 允许的 `redirectUri` 规则 | 拒绝示例（统一 `400/403 OAUTH_REDIRECT_INVALID`） |
|---|---|---|
| `web` | 固定为 `{BOTARK_HUB_PUBLIC_ORIGIN}/api/hub/v1/auth/oauth/{provider}/callback`（服务端强制，不信任客户端传参）；可选 `returnTo` 仅允许相对路径 `^/(?!/)[A-Za-z0-9._~/?=&%-]{0,383}$` 且不含控制字符与 `\` | `https://evil.example/cb`、`//evil.example/x`、`javascript:alert(1)`、`/\\evil.example`、伪造 `Host: evil.example` |
| `desktop` (Electron RFC 8252) | `http://127.0.0.1:<port>/botark-oauth/callback`，其中 `port ∈ [1024, 65535]`，精确主机 `127.0.0.1`，精确路径 `/botark-oauth/callback`，无 query/fragment/userinfo | `http://localhost:8080/botark-oauth/callback`（非 IP 字面量）、`http://127.0.0.1:80/botark-oauth/callback`（特权端口）、`http://127.0.0.1:43210/other`、`http://127.0.0.1.evil.test:43210/botark-oauth/callback`、`http://user@127.0.0.1:43210/botark-oauth/callback`、`https://evil.test/botark-oauth/callback` |
| `ios` / `android` | 精确等于 `botark://auth/callback`（可选 Android 经无缓存 HTML Bridge 页兜底 `intent://auth/callback#Intent;scheme=botark;...;end`） | `botark://evil/callback`、`botark://auth/callback/extra`、`botark://pair`、`botark://user@auth/callback`、`intent://evil` |

---

## 3. OAuth 2.0 / OIDC 全链路 API 与密码学契约

### 3.1 端点总表

| 方法与路径 | 认证 | 开关关闭 (`OAUTH_ENABLED=false`) | 核心职责 |
|---|---|---|---|
| `GET /api/hub/v1/auth/identities` | Device Bearer (`sync:read`) | 正常返回 `{ hasPassword, identities, availableProviders: [], oauthProviders: [] }` | 查询当前用户已绑定的 OAuth 身份与密码状态（对齐 `RHEA-722` PR #60） |
| `GET/POST /api/hub/v1/auth/oauth/{provider}/start` | 匿名（`link` 模式凭 `link_code`） | `404 OAUTH_DISABLED` | 校验开关/限流/白名单 → 生成 256-bit `state` + PKCE `S256` (`code_verifier` AES-GCM 静态加密，TTL 10m) + Google 256-bit `nonce` + 浏览器绑定 cookie → 302 或 JSON `{ authorizeUrl }` |
| `POST /api/hub/v1/auth/oauth/{provider}/link/start` | Device Bearer (`device:manage`) + Replay + 近 5 分钟重认证 | `404 OAUTH_DISABLED` | 校验 `user.status == active`、近 5 分钟重认证（或当前密码）→ 签发 60s 单次 `link_code`（SHA-256 落盘）→ 返回 `{ ok: true, authorizeUrl, expiresAtMs }` |
| `GET /api/hub/v1/auth/oauth/{provider}/callback` | 浏览器绑定 Cookie + `state` | `404 OAUTH_DISABLED` | 单写锁原子校验并单次消费 `flow` → 立清 Flow Cookie → `Redirect::none()` + 10s 超时上游换 Token → Google JWKS RS256 验签 / GitHub 主验证邮箱 → 单写锁 5 步防接管判定 → 签发单次 `exchange_code`（Web 30s / App 60s）或错误重定向 |
| `POST /api/hub/v1/auth/oauth/exchange` | 匿名 + Replay + 客户端 PKCE `appCodeVerifier` | `404 OAUTH_DISABLED` | 单写锁原子消费 `exchange_code`（SHA-256 比对）→ 校验 `BASE64URL(SHA256(appCodeVerifier)) == app_code_challenge` → 复核用户活跃与 `token_version` → 签发设备会话（兼容 `RHEA-710` Cookie 双轨） |
| `DELETE /api/hub/v1/auth/oauth/{provider}` | Device Bearer (`device:manage`) + Replay + 近 5 分钟重认证 | `404 OAUTH_DISABLED`（注：若用户已有绑定需解绑策略见下） | 写锁内校验 `(password_hash.is_some() as usize) + remaining_oauth_count >= 1`，否则 `409 LAST_LOGIN_METHOD`；通过则删除绑定并写 `oauth.identity_unlinked` |

> **开关关闭时的 `DELETE /api/hub/v1/auth/oauth/{provider}` 约定**：按 `RHEA-724` §1 硬要求「`BOTARK_HUB_OAUTH_ENABLED=false` 时，所有 `/api/hub/v1/auth/oauth/*` 端点统一返回 `404 OAUTH_DISABLED`」，解绑端点与其余 `/auth/oauth/*` 保持完全一致的 `404 OAUTH_DISABLED` 行为（满足 `NV-AUTH-08`）。

### 3.2 浏览器绑定 Cookie 与 PKCE / Hash 规范

- **PKCE `S256`（RFC 7636）**：`code_verifier` 为 32 字节随机值无填充 `base64url`（43 字符）；`code_challenge = base64url_nopad(SHA256(ASCII(code_verifier)))`；仅接受 `S256`，拒绝 `plain`。
- **持久化哈希**：`state_hash = sha256_hex(state)`、`browser_binding_hash = sha256_hex(flow_cookie_value)`、`nonce_hash = sha256_hex(nonce)`、`exchange_code_hash = sha256_hex(exchange_code)`、`link_code_hash = sha256_hex(link_code)`，全部采用恒定时间比较（`safe_equal_str` / `subtle::ConstantTimeEq`）。
- **浏览器绑定 Cookie**：
  - HTTPS：`__Secure-botark_oauth_flow=<32B base64url>; Path=/api/hub/v1/auth/oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`
  - 回环 HTTP（仅 `127.0.0.1`/`localhost` 测试）：`botark_oauth_flow=<32B base64url>; Path=/api/hub/v1/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=600`
  - 回调入口无论成败必须立即响应 `Max-Age=0` 清除该 Cookie。
  - 原生客户端（`desktop`/`ios`/`android`）走系统浏览器访问 `/start` → IdP → `/callback` 同一浏览器上下文，因此同样具备 Flow Cookie 防跨浏览器 CSRF 保护；回调后再通过客户端 PKCE `app_code_verifier` 绑定到发起 App 进程。

### 3.3 Google OIDC `id_token` 严格验签规范（`rust/botark-hub/src/google_jwks.rs`）

1. **Header 强校验**：仅接受 `alg == "RS256"` 且非空 `kid`（显式拒绝 `alg: "none"`、`HS256`、`ES256` 等算法混淆攻击）。
2. **JWKS 缓存与限流刷新**：
   - 本地内存缓存 `kid -> (n_bytes, e_bytes)`，按 `Cache-Control: max-age`（钳制在 `60s..=3600s`，默认 `300s`）缓存；
   - 遇到未知 `kid` 时最多触发一次限流刷新（最小间隔 `10s`，单飞防风暴）；
   - 断网 / 超时（10s）/ 非 `200` / 非法 JSON / 刷新后仍无对应 `kid` → **严格 Fail-Closed `403 OAUTH_PROVIDER_ERROR`**，**严禁回退 `/userinfo` 绕过签名校验**。
3. **RS256 签名验签**：使用 `ring::signature::RsaPublicKeyComponents { n, e }.verify(&ring::signature::RSA_PKCS1_2048_8192_SHA256, signing_input, sig_bytes)`，拒绝 `< 2048` bit 弱模数。
4. **Claims 强校验**：
   - `iss` 必须匹配 `https://accounts.google.com` 或 `accounts.google.com`（回环合成 IdP 测试时匹配配置的合成 `issuer`）；
   - `aud` 必须精确等于配置的 `GOOGLE_CLIENT_ID`（数组型 `aud` 须含 `client_id` 且 `azp == client_id`）；
   - `exp > now_sec - 60`（禁止过期令牌）且 `iat <= now_sec + 300`；
   - `nonce` 必须存在且 `sha256_hex(claims.nonce)` 与 `flow.nonce_hash` 恒定时间相等，否则 `403 OAUTH_NONCE_MISMATCH`；
   - `sub` 非空；
   - `email` 非空规范化小写且 **`email_verified == true`**，否则 `403 VERIFIED_EMAIL_REQUIRED`。

### 3.4 GitHub OAuth 身份核验规范

1. Token 交换使用 `Redirect::none()` + 10s 超时 + `Accept: application/json` + `client_id` + `client_secret` + `code` + `redirect_uri` + `code_verifier`；任何 `3xx` 重定向直接报错 `OAUTH_PROVIDER_ERROR`（防止 `client_secret` 泄漏给重定向目标）。
2. `GET /user`（`Authorization: Bearer <access_token>`, `User-Agent: BotArk-Hub`）：提取稳定数值 `id: u64` 转十进制字符串作为 `provider_subject`（绝不以可修改的 `login` 作为稳定主键）。
3. `GET /user/emails`：严格筛选 `primary == true && verified == true` 的邮箱并规范化小写；若无匹配项，一律拒绝 **`403 VERIFIED_EMAIL_REQUIRED`**（严禁回退使用未验证邮箱或非主邮箱或 `/user.email`）。

### 3.5 单写锁 5 步授权与防接管状态机（顺序不可颠倒）

回调拿到已验证的 `(provider, provider_subject, verified_email, display_name)` 后，在单个 `HubInner` 写锁事务内按如下严格顺序执行：

```text
Step 1 [purpose == Link]:
  复核 link_user_id / link_device_id / user.status == "active" / user.token_version 未变 / 设备未撤权 / 近 5 分钟重认证有效
  - 若 (tenant_id, provider, provider_subject) 已属于其他 user_id → 409 IDENTITY_IN_USE (audit: oauth.takeover_blocked)
  - 若当前 user_id 已绑定同一 provider → 409 PROVIDER_ALREADY_LINKED (audit: oauth.identity_linked, deny)
  - 通过 → 写入 OAuthIdentityRecord，audit: oauth.identity_linked (allow)，持久化返回成功（不改变 role/password）

Step 2 [已绑定身份登录 (purpose == Login | InviteRegister)]:
  查 users_state.oauth_identities 命中 (tenant_id, provider, provider_subject):
  - 所属用户不存在 → 403 INVITATION_REQUIRED
  - 所属用户 disabled || status == "disabled" → 403 USER_DISABLED (audit: oauth.login_denied)
  - 所属用户 status != "active" → 403 ACCOUNT_PENDING (audit: oauth.login_denied)
  - 所属用户 status == "active" → 更新 last_used_at_ms & email 快照，签发单次 exchange_code，audit: oauth.login_succeeded (allow)

Step 3 [邮箱冲突拦截墙 — 严禁按邮箱自动认领（含 pending 账号）]:
  检查 verified_email 是否命中同租户任意 users.email 或 oauth_identities.email（不区分 status: active/pending/disabled）:
  - 命中 → 立即拒绝 409 ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED，audit: oauth.takeover_blocked (deny)，零登录、零绑定、零建号（即使携带有效邀请码亦拒绝！）

Step 4 [有效邀请码受控建号]:
  仅当 flow.invite_id 存在且此刻仍满足全部条件:
  - registration_policy != Closed
  - invite 未撤销 (revoked_at_ms.is_none()) ∧ 未过期 (expires_at_ms > now) ∧ uses < max_uses
  - 创建者仍为同租户活跃 admin (role == "admin" && status == "active" && !disabled)
  - 若 invite.target_email.is_some()，须与 verified_email 恒定时间一致
  - 库内至少已有活跃 admin（防空库抢注 NV-AUTH-03；注：创建者为活跃 admin 自然蕴含非空库，实现中仍显式双检 has_admin）
  → 原子扣减 invite.uses += 1、服务端生成新 usr_* / acct_*、创建 active 用户 (password_hash = None, email = Some(verified_email), email_verified = true, role = invite.role)、写入 OAuthIdentityRecord、签发单次 exchange_code、audit: invite.consumed + user.created + oauth.login_succeeded

Step 5 [兜底默认拒绝未知用户]:
  其余一切情况（含空库无 admin、无邀请码、邀请码失效）→ 403 INVITATION_REQUIRED，audit: oauth.login_denied (deny)，零建号、零身份写入、零会话
```

---

## 4. 审计白名单增量契约（对齐 PR #65 `hub_state.rs`）

- **新增 `ALLOWED_AUDIT_ACTIONS`**：
  - `oauth.started`
  - `oauth.login_succeeded`
  - `oauth.login_denied`
  - `oauth.identity_linked`
  - `oauth.identity_unlinked`
  - `oauth.takeover_blocked`
  - `oauth.exchange_completed`
- **新增 `ALLOWED_AUDIT_REASONS`**：
  - `OAUTH_DISABLED`
  - `OAUTH_STATE_INVALID`
  - `OAUTH_PKCE_MISMATCH`
  - `OAUTH_NONCE_MISMATCH`
  - `OAUTH_REDIRECT_INVALID`
  - `OAUTH_PROVIDER_ERROR`
  - `VERIFIED_EMAIL_REQUIRED`
  - `ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED`
  - `IDENTITY_IN_USE`
  - `PROVIDER_ALREADY_LINKED`
  - `REAUTH_REQUIRED`

---

## 5. `RHEA-723` 合流后的最小文件落盘蓝图

`RHEA-723`（PR #65）合入 `main` 后，本单基于最新 `main` 一次实施并跑全量 `CARGO_BUILD_JOBS=2 cargo test --locked`：

- **新建核心模块（与三端 `RHEA-722/726/727/728` 零文件重叠）**：
  - `rust/botark-hub/src/google_jwks.rs`：JWKS 缓存、单飞限流刷新、离线 fail-closed 与 `ring` RS256 `id_token` 验签。
  - `rust/botark-hub/src/oauth.rs`：配置解析、Origin/Redirect 白名单、`PersistedOAuthFlow`/`exchange_code`/`link_code` 生命周期、Google/GitHub Token 交换（`Redirect::none()` + 10s timeout）、5 步防接管状态机、显式绑定与防锁死解绑。
  - `rust/botark-hub/tests/oauth_security.rs`：加载 `docs/architecture/rhea-724-oauth-test-vectors.json` 与本地回环合成 IdP，覆盖 `NV-AUTH-03`、`NV-AUTH-08..17` 及 `POS-OAUTH-01..06`（含 RHEA-710 Cookie 双轨开/关实测）。
- **最小接线文件**：
  - `rust/botark-hub/Cargo.toml`：添加 `ring = "0.17"`（已在 `Cargo.lock` 中锁定为 `0.17.14`，零锁文件变动）。
  - `rust/botark-hub/src/lib.rs`：导出 `pub mod google_jwks; pub mod oauth;`。
  - `rust/botark-hub/src/models.rs`：向 `UserAuthStateSnapshot` / `SecurityStateSnapshot` / `DeviceGrantRecord` 追加 `#[serde(default)]` OAuth 字段。
  - `rust/botark-hub/src/hub_state.rs`：`HubConfig` 加入 `OAuthConfig`（默认全关）、`health()` 返回实时 `oauthProviders`、追加 §4 审计白名单。
  - `rust/botark-hub/src/main.rs`：读取 `BOTARK_HUB_OAUTH_*` 与 `BOTARK_HUB_PUBLIC_ORIGIN`（默认全关，校验失败 fail-fast）。
  - `rust/botark-hub/src/server.rs`：挂载 `/api/hub/v1/auth/identities` 与 `/api/hub/v1/auth/oauth/*`，并在 `/auth/methods` 输出实时 `oauthProviders`。
  - `rust/botark-hub/src/error.rs`：确认 OAuth 明确错误码透传不被泛型 `UNAUTHORIZED` 折叠。

---

## 6. 本阶段交付的合成 IdP 夹具与测试向量清单

- `docs/architecture/rhea-724-oauth-test-vectors.json`：完整结构化正/负向测试向量（覆盖 `NV-AUTH-03`、`NV-AUTH-08..17`、`POS-OAUTH-01..06`、Origin/Redirect 白名单、PKCE/Hash、Google RS256 验签、GitHub 主验证邮箱与 5 步防接管真值表）。
- `docs/architecture/fixtures/rhea-724/generate_synthetic_idp_fixtures.py`：纯 Python 标准库确定性夹具生成器（内存中派生合成测试 RSA-2048 密钥对，**绝不落盘任何私钥 PEM**，仅输出公钥 JWKS 与预签名测试 JWT）。
- `docs/architecture/fixtures/rhea-724/jwks_google_synthetic.json`：合成 Google OIDC 公钥 JWKS（含 `synth-google-k1` 主键与 `synth-google-k2-rotated` 轮换测试键描述，零私钥）。
- `docs/architecture/fixtures/rhea-724/google_id_tokens_synthetic.json`：1 条有效 + 9 条负向 Google `id_token` 测试向量（篡改签名、未知 `kid`、错密钥、`aud`/`iss`/`exp`/`nonce` 错、`email_verified=false`、`alg=none`/`HS256` 混淆）。
- `docs/architecture/fixtures/rhea-724/github_idp_synthetic.json`：合成 GitHub `/user` 与 `/user/emails` 场景夹具（含正常主验证邮箱、未验证主邮箱、仅非主验证邮箱、空列表、`302` 重定向陷阱）。
- `docs/architecture/fixtures/rhea-724/synthetic_idp_server.py`：零依赖回环 Mock Google OIDC + Mock GitHub OAuth HTTP 服务（绑定 `127.0.0.1:0`，支持正常流与全量故障注入，可供后续 Rust/三端集成复用）。
- `docs/architecture/fixtures/rhea-724/verify_rhea724_fixtures.py`：零重编轻量自检脚本（验证 manifest SHA-256、零私钥/零真实密钥、纯 Python RS256 数学验签、PKCE/Hash 复算、Origin/Redirect 矩阵、5 步防接管状态机参考实现以及 `synthetic_idp_server.py` 实跑回环自测）。
