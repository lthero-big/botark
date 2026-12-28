# RHEA-630 Rust Hub 冻结契约、加密规范与 152 隔离迁移/回滚方案

- **任务编号**：`RHEA-630`（Stage 1B / `RHEA-664`）
- **冻结基线提交**：`0eaacb8f96750adb711d2368f5e8b474ab8b97e6`（`origin/main`，PR #27 已合入）
- **适用范围**：Rust Hub（`rust/botark-hub/`，Tokio + Axum）与既有 TS Hub 原型（`src/main/hubPrototype/*` + `scripts/hub-lab/*`）双栈协议对齐、字节级加密兼容、合成数据迁移与 152 宿主机隔离测试运维。
- **核心红线**：
  1. 现有 `dist/web` 前端及移动/桌面客户端零协议破坏（所有 JSON 字段保持 camelCase，路径/状态码/错误码严格对齐）；
  2. 152 现网隔离 TS 实例（`127.0.0.1:18841/18842`、`botark-hub-lab.service`、`/srv/botark-hub-lab/**`）100% 保留、零写入破坏；
  3. 仅使用 100% 合成测试数据与合成密钥，严禁迁移真实用户凭据、桌面 Cookie、OAuth 刷新令牌或私钥；
  4. 严禁公网暴露，Rust 测试实例仅绑定回环 `127.0.0.1:18851/18852`。

---

## 1. TS Hub 分层拓扑与全局安全不变量

当前 TS Hub（`scripts/hub-lab/server.mjs`）由三层组合网关 + 可选同源反代构成：

1. **最外层 API 入口**：`CloudConnectorGatewayServer`（`src/main/hubPrototype/cloudConnectorRuntime.ts`，默认监听 `127.0.0.1:18841`）
   - 拦截 `/api/hub/v1/connectors*`、`/api/hub/v1/connector-runs*`、`/api/hub/v1/execution-nodes/check`、`/api/hub/v1/approvals/:id/decide`、`POST /api/hub/v1/delegations`、`/api/hub/v1/friends/*`；
   - 其余 HTTP 与 WS Upgrade 透传至 `UserAuthGatewayServer`。
2. **用户认证层**：`UserAuthGatewayServer`（`src/main/hubPrototype/userAuth.ts`）
   - 拦截 `GET /health`、`GET /api/hub/v1/health` 与 `/api/hub/v1/auth/*`；
   - 其余 HTTP 与 WS Upgrade（同时兼容 `/api/hub/v1/ws` 与 `/ws/hub/v1`）透传至 `StandaloneHubServer`。
3. **核心同步与消息层**：`StandaloneHubServer`（`src/main/hubPrototype/httpServer.ts`）
   - 提供会话/消息/游标/快照/附件/资源授权/配对/设备撤权/4-Tuple Bot 目录/执行节点/Workspace 协作/RFC 6455 WebSocket 推送。
4. **同源静态与反代层**：`createHubLabProxyServer`（`scripts/hub-lab/proxy.mjs`，默认监听 `127.0.0.1:18842`）
   - 代理 `/health`（聚合并追加 `proxy` 对象）、`/api/hub/v1/*` HTTP、`/api/hub/v1/ws` & `/ws/hub/v1` WS Upgrade；
   - 挂载 `--web-dist <dir>`（存在 `index.html` 时提供静态资源 + 无后缀路径 SPA fallback；安全响应头 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`（HTML）/`public, max-age=300`（静态资源））。

> **Rust Hub 对齐方式**：Rust Hub 建议在单一二进制内直接收敛全部三层路由与可选 `--web-dist <dir>` 同源挂载（或在 152 隔离实验中使用 `18851` 核心端口 + `18852` 同源 Web 入口），所有路径、响应头与 JSON 字段与本契约完全一致。

### 1.1 全局请求安全门禁（所有路由通用）

| 门禁项 | 规则与真实行为（冻结自 `0eaacb8f`） | 拒绝状态码 & 错误码 |
|---|---|---|
| 回环绑定保护 | `isLoopbackHost(host)` 仅允许 `127.0.0.1`、`::1`、`localhost`；非回环绑定无 TLS 1.3 (`minVersion: TLSv1.3`) 直接 fail-closed 拒绝启动 | 启动抛出 `500 TLS_REQUIRED` 或进程 `exit(1)` |
| URL Query 凭据禁令 | 禁止任意端点 URL 查询参数携带 `token`、`access_token`、`auth`、`bearer`、`secret`、`api_key`、`ticket`、`ws_ticket`（RFC 6750 §2.3） | `401 URL_TOKEN_FORBIDDEN` |
| CORS / Origin 校验 | 严禁返回 `*` 或接受 `null` Origin；仅允许严格回环（`127.0.0.1`/`localhost`/`[::1]`）与显式白名单 `allowedOrigins`；返回 `Vary: Origin` | 预检/WS 非法 Origin 返回 `403 FORBIDDEN`（proxy 返回 `403 ORIGIN_FORBIDDEN`） |
| 统一不透明 401 | 认证失败（无头、非法/篡改 Token、过期 Token、已撤权设备、重用已消耗 WS Ticket）统一对外返回 `{ "ok": false, "code": "UNAUTHORIZED", "message": "Authentication failed" }`，内部精确原因写入审计日志 | `401 UNAUTHORIZED` |
| 变更类防重放头 | `POST`/`PATCH`/`DELETE` 需携带 `X-Hub-Timestamp`（epoch ms）与 `X-Hub-Nonce`（正则 `/^[A-Za-z0-9._:-]{8,128}$/`）；连接器/好友路由可选 `X-Hub-Client-Seq`（正整数，走 64 宽滑动位图） | `401 REPLAY_DETECTED`（注：`httpServer`/`userAuth` 外层统一映射为 `401 UNAUTHORIZED`） |
| 请求体上限 | JSON body 最大 `1 MiB`（`1048576` bytes），必须为 JSON Object | `413 INVALID_INPUT` / `400 INVALID_INPUT` |
| Secret Guard | 拦截 PEM 私钥、OpenAI `sk-` 密钥、GitHub `gh[pousr]_`、Slack `xox[baprs]-`、Bearer 头、Google Cookie（`SAPISID`/`__Secure-1PSID`/`__Secure-3PSID`/`SIDCC`）、`internal.*` 引用及敏感键名 | `422 SECRET_REJECTED` |
| 预认证限流 & 登录防爆破 | 预认证滑动窗口限流 + 登录失败计数（默认 5 次/60s 按 `ip:tenant:username` 锁定） | `429 RATE_LIMITED` |

---

## 2. 冻结 HTTP / WS 契约清单（精确至路径、方法、状态码与关键字段）

### 2.1 健康检查与握手（Health & Handshake）

| 方法 | 路径 | 鉴权 | 状态码 | 关键响应字段 |
|---|---|---|---|---|
| `GET` | `/health` | 无 | `200` | `ok`, `protocol: "hub-prototype-v1"`, `hubId`, `hubVersion`, `protocolVersion: "hub-protocol/1.0"`, `supportedProtocolVersions`, `minClientVersion: "0.27.0"`, `capabilities: ["workspace-contacts/1"]`, `supportedTransports`, `wsPath: "/api/hub/v1/ws"`, `serverTimeMs`, `handshake`, `buildCommit`, `deploymentMode`, `tlsEnabled`, `replayProtection`, `auth: { enabled: true, protocol: "botark-user-auth/1.0", selfRegistrationEnabled, endpoints }`, `stats: { conversationCount, messageCount, eventCount, deviceCount, activeDeviceCount, userCount, persistedAuthNonces, activeWsConnections, ... }`；反代层追加 `proxy: { ok, listen, upstream, webDistMounted, mode, buildCommit }`；Rust Hub 额外允许携带 `runtime: "rust"`, `webDistMounted: true` |
| `GET` | `/api/hub/v1/health` | 无 | `200` | 与 `/health` 同构；支持 `?clientVersion=x.y.z` 或 `X-Client-Version` 返回 `compatibility` 区块 |
| `GET` | `/api/hub/v1/handshake` | 无 | `200` | 同 `/api/hub/v1/health` |

### 2.2 用户认证与 22+ 设备管理（`/api/hub/v1/auth/*`）

| 方法 | 路径 | 鉴权 / Scope | 防重放 | 状态码 | 错误码与关键字段 |
|---|---|---|---|---|---|
| `POST` | `/api/hub/v1/auth/register` | 默认 `Bearer <bootstrapToken>`（`allowSelfRegistration=true` 时免） | 是 | `201` | Body: `{ username, password, displayName?, tenantId?, accountId?, userId?, role? }`；Resp: `{ ok: true, user }`（不含 `passwordHash`）；重名 `409 CONFLICT`，弱口令（<10 或 >128 字符）`400 INVALID_INPUT` |
| `POST` | `/api/hub/v1/auth/login` | 无（scrypt 恒定时间校验） | 是 | `200` | Body: `{ username, password, deviceName?, platform?, tenantId?, peerId?, requestedScopes? }`；Resp: `{ ok: true, user, device, accessToken, refreshToken, signingKeyBase64Url, credential, hubId, protocolVersion, minClientVersion, serverTimeMs, wsPath, handshake }`；Access Token TTL `<= 15m`（`900_000ms`）；失败 `401 UNAUTHORIZED` / `429 RATE_LIMITED` |
| `POST` | `/api/hub/v1/auth/refresh` | Body `refreshToken`（支持旋转与重用自动撤销） | 是 | `200` | Body: `{ refreshToken, deviceId?, publicKeyFingerprint? }`；Resp 同 login；已撤权或重用旧 Refresh Token -> `401 UNAUTHORIZED`（同时撤销该设备并写 `session.replay_revoked` 审计） |
| `GET` | `/api/hub/v1/auth/me` | Bearer `sync:read` | 否 | `200` | Resp: `{ ok: true, user, currentDevice, hubId, protocolVersion, minClientVersion, serverTimeMs, wsPath }` |
| `GET` | `/api/hub/v1/auth/devices` | Bearer `sync:read` | 否 | `200` | Query: `status=(all\|current\|online\|offline\|revoked)`, `q=<search>`, `includeArchived=(true\|false)`, `limit=(1..200, default 50)`, `offset=(>=0)`；Resp: `{ ok: true, currentDeviceId, totalCount, filteredCount, unfilteredTotalCount, counts: { all, current, online, offline, revoked, archived }, limit, offset, hasMore, includeArchived, auditEntryCount, devices: [...] }`；每条含 `isCurrent, status, tokenStatus, hasActiveWs, online, archived`；仅返回同 `(ownerId, tenantId)` 设备；非法 filter/limit/offset 返回 `400 INVALID_INPUT` |
| `POST` / `DELETE` | `/api/hub/v1/auth/devices/:deviceId/revoke` & `/api/hub/v1/auth/devices/:deviceId` | Bearer `device:manage` | 是 | `200` | 默认 `forbidSelf !== false`：尝试撤销当前设备返回 `400 CANNOT_REVOKE_CURRENT_DEVICE`；跨用户撤权 `403 FORBIDDEN`；成功返回 `{ ok: true, device }`，立即失效 Access+Refresh Token 并主动关闭目标设备全部在线 WS（先推 `session.revoked`，再以 `4401` 关闭） |
| `POST` | `/api/hub/v1/auth/devices/:deviceId/archive` | Bearer `device:manage` | 是 | `200` | 仅允许归档已撤权的远端设备（未撤权或当前设备返回 `409 CONFLICT`；跨用户 `403 FORBIDDEN`）；严禁删减审计日志；Resp: `{ ok: true, device, auditEntryCount, counts }` |
| `POST` | `/api/hub/v1/auth/devices/archive-revoked` | Bearer `device:manage` | 是 | `200` | 批量归档当前用户全部未归档的已撤权设备，保留全部 `auditLog`；Resp: `{ ok: true, archivedCount, archivedDeviceIds, auditEntryCount, counts }` |
| `POST` | `/api/hub/v1/auth/logout` | Bearer `sync:read` | 是 | `200` | 撤销当前设备会话并断开 WS；Resp: `{ ok: true, loggedOut: true, device }` |

> 兼容配对与低层设备端点（`StandaloneHubServer`）：
> - `POST /api/hub/v1/pairing/challenges`（Bootstrap Bearer，返回 `201 { ok, challenge }`）
> - `POST /api/hub/v1/pairing/complete`（无鉴权，返回 `201 { ok, device, accessToken, refreshToken, ... }`）
> - `POST /api/hub/v1/sessions/refresh`（返回 `200`）
> - `POST /api/hub/v1/devices/:deviceId/revoke`（Bearer `device:manage`，返回 `200`）

### 2.3 会话、消息、游标、快照、附件与资源授权

| 方法 | 路径 | Scope | 防重放 | 状态码 | 关键字段与行为 |
|---|---|---|---|---|---|
| `GET` | `/api/hub/v1/conversations/previews` | `sync:read` | 否 | `200` | `{ ok: true, previews: [{ conversationId, kind, title, lastVisibleSeq, lastMessagePreview?, lastMessageAuthor?, lastActivityAtMs, unreadCount, pinned }] }` |
| `POST` | `/api/hub/v1/conversations` | `sync:write` | 是 | `201`（幂等命中 `200`） | Body: `{ conversationId?, kind: "dm"\|"group"\|"thread"\|"delegation", title, participants, parentConversationId?, parentMessageId?, idempotencyKey? }`；Resp: `{ ok: true, data, event, deduplicated }` |
| `POST` | `/api/hub/v1/conversations/:id/participants` | `sync:write` | 是 | `201` | 新增成员；非成员调用 `403 FORBIDDEN` |
| `DELETE` | `/api/hub/v1/conversations/:id/participants/:pid` | `sync:write` | 是 | `200` | 移除成员，主动关闭该成员对应房间实时流（WS 收到 `session.revoked` + `4403`） |
| `POST` | `/api/hub/v1/conversations/:id/messages` | `sync:write` | 是 | `201`（幂等命中 `200`） | Body: `{ text, threadId?, parentMessageId?, replyToMessageId?, visibility?, mentions?, metadata?, idempotencyKey? }`；支持 Header `Idempotency-Key`；非成员 `403 FORBIDDEN`；含敏感内容 `422 SECRET_REJECTED`；Resp: `{ ok: true, data: HubMessage, event, deduplicated, routingReceipts? }` |
| `PATCH` | `/api/hub/v1/conversations/:id/messages/:msgId` | `sync:write` | 是 | `200` | Body: `{ text, expectedVersion, idempotencyKey? }`；版本冲突 `409 VERSION_CONFLICT`；已撤回消息 `409 DELETED_CONFLICT` |
| `DELETE` | `/api/hub/v1/conversations/:id/messages/:msgId` | `sync:write` | 是 | `200` | Body: `{ reason?, idempotencyKey? }`；软删消息元数据并**物理粉碎** `ErasableContentStore` 中所有历史版本内容槽（`text: ""`、`status: "deleted"`） |
| `GET` | `/api/hub/v1/conversations/:id/snapshot` | `sync:read` | 否 | `200` | `{ ok: true, conversation, resumeCursor, messages, watermark }`；非成员 `403 FORBIDDEN` |
| `GET` | `/api/hub/v1/conversations/:id/events` | `sync:read` | 否 | `200` | Query: `afterCursor?`, `limit?`；Resp: `{ ok: true, conversationId, opaqueCursor, requiresSnapshot, hasMore, events }`；跨主体/篡改 cursor 返回 `403 INVALID_CURSOR` |
| `POST` | `/api/hub/v1/conversations/:id/cursor` | `sync:write` | 是 | `200` | Body: `{ lastAckedSeq, lastReadSeq? }`；Resp: `{ ok: true, cursor }` |
| `GET` | `/api/hub/v1/events` | `sync:read` | 否 | `200` | 全局增量游标拉取 `{ ok: true, opaqueCursor, requiresSnapshot, hasMore, events }` |
| `POST` | `/api/hub/v1/conversations/:id/dispatch` | `sync:write` | 是 | `200` | Body: `{ targetRoutes: BotRouteTuple[], text?, failOnAllOffline? }`；离线本地节点诚实返回 `node_offline_queueable` 或 `503 EXECUTION_NODE_OFFLINE` |
| `GET` | `/api/hub/v1/conversations/:id/attachments/:attId` | `attachment:read` | 否 | `200` | 受房间成员与资源授权约束；越权 `403 FORBIDDEN` |
| `POST` | `/api/hub/v1/conversations/:id/(tools\|attachments)/:resId/authorize` | `tool:invoke` / `attachment:read` | 是 | `200` | `{ ok: true, authorized: true, grant }` |

### 2.4 Bot 目录、账号协作策略、执行节点与 14 平台云连接器（Trust Zone 2B）

| 方法 | 路径 | Scope | 防重放 | 状态码 | 关键字段与行为 |
|---|---|---|---|---|---|
| `GET` / `POST` | `/api/hub/v1/accounts/policy` | `sync:read` / `sync:write` | POST 是 | `200` | 查询/设置 `shared_workspace` vs `isolated_account` 策略 |
| `PATCH` / `POST` | `/api/hub/v1/accounts/:accountId/collaboration` | `sync:write` | 是 | `200` | 更新指定账号协作模式并级联撤销失效授权/群流 |
| `POST` | `/api/hub/v1/workspace/membership` | `sync:write` | 是 | `200` | AC-8A 成员关系切换 |
| `GET` | `/api/hub/v1/workspace/contacts` | `sync:read` | 否 | `200` | `{ ok: true, grants }` |
| `POST` | `/api/hub/v1/workspace/actions` | `sync:write` | 是 | `201`/`200` | AC-8A 显式授权跨 Bot 动作 |
| `GET` / `POST` | `/api/hub/v1/directory/bots` | `sync:read` / `sync:write` | POST 是 | `200` / `201` | 4-Tuple `(hubId, providerId, accountId, botId)` 注册与可见列表（隔离账号不可见） |
| `GET` / `POST` | `/api/hub/v1/nodes/status` | `sync:read` / `sync:write` | POST 是 | `200` | 上报/查询桌面执行节点健康与心跳 |
| `GET` | `/api/hub/v1/execution-nodes/check?providerId=...` | `sync:read` | 否 | `200`（在线） / `503`（离线） | 离线返回 `{ ok: false, code: "EXECUTION_NODE_OFFLINE", ... }` |
| `GET` | `/api/hub/v1/connectors/catalog` | `sync:read` | 否 | `200` | `{ ok: true, hubId, platforms: [14 entries] }` |
| `GET` | `/api/hub/v1/connectors` | `sync:read` | 否 | `200` | Query `includeRevoked=true\|false`；严禁返回明文 `apiKey`/`token` |
| `POST` | `/api/hub/v1/connectors` | `sync:write` | 是（含可选 `X-Hub-Client-Seq`） | `201` | 仅允许 T1（`gemini`/`qwen`/`doubao`）与 T3（`hermes`/`ds-bot`）；T4（`antigravity`/`meta-muse`/`gemini-web`/`hark`/`today`/`orca`）与未核准 T2（`grok`/`dot`/`cue`）硬拒 `403 LOCAL_NODE_ONLY`；秘密字段误放入 `config` 返回 `400`；SSRF/私网/非 HTTPS 返回 `400 UNSAFE_ENDPOINT` |
| `GET` | `/api/hub/v1/connectors/:id` | `sync:read` | 否 | `200` | `{ ok: true, connector }`（仅元数据与 `keyFingerprint`，无明文密钥） |
| `POST` | `/api/hub/v1/connectors/:id/test` | `sync:write` | 是 | `200` | 探测连接器可用性，返回 `{ ok, connectorId, providerId, latencyMs, modelCount?, errorCode? }` |
| `DELETE` | `/api/hub/v1/connectors/:id` | `device:manage` | 是 | `200` | 物理擦除密文并标记 `revoked: true`；Resp: `{ ok: true, revoked: true, connector }` |
| `POST` | `/api/hub/v1/connector-runs` | `sync:write` | 是 | `202` / `200` | `action: "execute" \| "cancel"` |
| `GET` | `/api/hub/v1/connector-runs/:reqId/chunks/:chunkId` | `sync:read` | 否 | `200` | 按需拉取分块输出 |
| `POST` | `/api/hub/v1/approvals/:id/decide` | `sync:write`（仅人类会话） | 是 | `200` | Body: `{ decision: "approved" \| "rejected" }`；Bot/Service 身份返回 `403 FORBIDDEN` |

#### 14 平台连接器分层冻结表

| Tier | 平台 ID（`providerId`） | 默认执行位置 | `canEnrollInHub` | 拒绝码（若不可托管） |
|---|---|---|---|---|
| **T1**（官方 API Key） | `gemini`, `qwen`, `doubao` | `hub_cloud_connector` | `true` | — |
| **T3**（独立私网网关） | `hermes`, `ds-bot` | `hub_private_gateway` | `true` | — |
| **T2**（待官方 OAuth 核准） | `grok`, `dot`, `cue` | `desktop_local_node` | `false` | `403 LOCAL_NODE_ONLY`（catalog 标 `OFFICIAL_OAUTH_PENDING`） |
| **T4**（纯本地桌面/CLI/浏览器分区） | `antigravity`, `meta-muse`, `gemini-web`, `hark`, `today`, `orca` | `desktop_local_node` | `false` | `403 LOCAL_NODE_ONLY` |

#### 正交 5 态（含 6 枚举值）Bot 可用性状态机（`src/shared/hub/botAvailability.ts`）

严格正交分离三维度：**平台分层/实际执行位置** × **真实 Provider 鉴权状态** × **桌面执行节点健康与 90s 心跳**（云端执行 `heartbeatFresh = null`、`localNodeIndependent = true`）：

- `unconnected`（未连接）
- `cloud_ready`（云端可用 — 桌面离线时 T1/T3 依然保持 `cloud_ready`、`isAvailable = true`）
- `local_online`（本机在线 — 仅当 `desktop_local_node` + 已鉴权 + 节点 `online` + 90s 内新鲜心跳）
- `waiting_local_node`（等待本地节点 — 节点离线或心跳超时，`errorCode = EXECUTION_NODE_OFFLINE | NODE_HEARTBEAT_TIMEOUT`）
- `degraded_error`（连接异常 / 授权过期 / 节点降级）
- `revoked`（已撤销 / 禁用）

### 2.5 受控委派与自主并发好友委派（`/api/hub/v1/delegations` & `/api/hub/v1/friends/*`）

| 方法 | 路径 | Scope | 防重放 | 状态码 | 关键字段与行为 |
|---|---|---|---|---|---|
| `POST` | `/api/hub/v1/delegations` | `sync:write` | 是 | `201`（幂等 `200`） | 单目标受控委派；隔离账号目标 `403`；离线 T4 目标 `503 EXECUTION_NODE_OFFLINE`；成功写回原会话并返回 `{ ok, delegation, routingReceipt, deduplicated, responseText, replyMessageId, auditId }` |
| `GET` | `/api/hub/v1/delegations` | `sync:read` | 否 | `200` | `{ ok: true, delegations }` |
| `GET` | `/api/hub/v1/friends/discover` | `sync:read` | 否 | `200` | Query: `callerProviderId?`, `callerBotId?`, `providerId?`, `capability?`, `query?`, `onlyOnline?`, `onlyDelegatable?`；仅返回同 `shared_workspace` 或本账号授权好友，绝不暴露 `isolated_account` Bot |
| `POST` | `/api/hub/v1/friends/delegate-parallel` | `sync:write` | 是 | `201` | Body: `{ sourceConversationId, callerRoute, instruction, targets: [{ targetRoute, instruction?, timeoutMs?, approvalId?, idempotencyKey? }], excerpts?, authorizedExcerptIds?, maxConcurrency?(<=4), defaultTimeoutMs?, writeBackToOrigin? }`；拒绝 `includesFullHistory: true`；硬并发上限 `4`；返回 `{ ok: true, batch }` |
| `GET` | `/api/hub/v1/friends/batches/:batchId` | `sync:read` | 否 | `200` | `{ ok: true, batch }`（包含批次聚合状态与每子任务状态、溯源与错误码） |
| `POST` | `/api/hub/v1/friends/batches/:batchId/tasks/:taskId/retry` | `sync:write` | 是 | `200` | 单任务幂等重试（支持 `retryIdempotencyKey` / `approvalId`） |
| `POST` | `/api/hub/v1/friends/batches/:batchId/tasks/:taskId/cancel` | `sync:write` | 是 | `200` | 取消单个子任务 |
| `POST` | `/api/hub/v1/friends/batches/:batchId/cancel` | `sync:write` | 是 | `200` | 取消整批并发委派任务 |

### 2.6 WebSocket 实时推送协议（RFC 6455）

| 项目 | 冻结规范 |
|---|---|
| Ticket 签发 | `POST /api/hub/v1/ws/tickets`（Bearer `sync:read` + 防重放头），`ttlMs` 钳制于 `[1_000, 60_000]`（默认 `30_000ms`），返回 `201 { ok: true, ticketId, ticket: "hubwst_...", deviceId, tenantId, accountId, expiresAtMs, wsPath: "/api/hub/v1/ws" }` |
| Upgrade 路径 | 标准路径 `/api/hub/v1/ws`（兼容路径 `/ws/hub/v1`），可选 Query `conversationId`、`afterCursor`（严禁 `?token=` / `?ticket=`） |
| 鉴权方式 | ① `Authorization: Bearer <accessToken>`；② `X-Hub-Ws-Ticket: <ticket>`；③ 浏览器兼容 `Sec-WebSocket-Protocol: botark-hub-v1, botark-ticket.<ticket>`（握手响应选定 `Sec-WebSocket-Protocol: botark-hub-v1`） |
| 单次消费 | Ticket 仅可消费一次，重复使用或过期/已撤权设备直接以 HTTP `401 UNAUTHORIZED` 拒绝 Upgrade |
| 服务端帧 | `ws.ready`（握手成功即发）、`subscribed`（含 `opaqueCursor`, `requiresSnapshot`, `replayedCount`）、`event`（含 `kind: "event"\|"patch"`, `hubId`, `conversationId`, `opaqueCursor`, `event`）、`ack`、`pong`、`error`、`session.revoked`（撤权或被移出房间时立即下发并关闭） |
| 客户端帧 | `{ type: "ping" }`、`{ type: "subscribe", conversationId, afterCursor? }`、`{ type: "message.send", conversationId, text, idempotencyKey?, replyToMessageId?, mentions? }` |
| 强制断开 Close Code | 设备撤权/令牌过期：`4401`（`reason: "device_revoked" \| "token_expired"`）；房间成员移除：`4403`（`reason: "membership_revoked"`）；服务端优雅关闭：`1001` |

---

## 3. 加密存储、密钥派生、密码与防重放规范（字节级互操作冻结）

### 3.1 目录与文件权限（5 文件架构）

所有状态文件存于 `BOTARK_HUB_DATA_DIR`（目录权限 `0700`，进程 `umask 0077`，原子写入流程：`writeFileSync(tmp, mode=0o600, flag='wx')` → `chmod 0600` → `renameSync`）：

| 文件名 | 加密密钥 | 职责 |
|---|---|---|
| `users-state.json` | `masterKey`（32B） | 用户账号、`scrypt` 密码哈希、持久化认证防重放 Nonce |
| `security-state.json` | `masterKey`（32B） | `cursorSecretBase64Url`、设备列表与 64 宽防重放位图、配对票据、WS Ticket、资源授权、幂等账本、已见 Nonce、允许列表结构化审计日志、委派审批票据 |
| `event-log.json` | `masterKey`（32B） | 追加式事件元数据、会话、消息元数据（不含可擦除正文）、附件元数据、设备游标、Bot 目录、执行节点、委派记录与防循环状态 |
| `content-slots.json` | `masterKey`（32B） | `ErasableContentStore` 物理可粉碎正文/附件槽（撤回/删除时物理删除键并重新加密落盘） |
| `connectors-vault.json` | `vaultMasterKey`（HKDF-SHA256 派生 32B） | Trust Zone 2B 独立加密连接器保险库（外层 `botark-hub-enc-v1` + 内层每记录独立 DEK + AAD AES-256-GCM 封装） |

### 3.2 `botark-hub-enc-v1` AES-256-GCM 静态加密信封

- 密钥输入：`BOTARK_HUB_MASTER_KEY` 为 32 字节（256 bit）`base64url`（无 padding）编码字符串。
- 加密算法：AES-256-GCM，随机 12 字节 IV（Nonce），16 字节 Auth Tag，无外层 AAD。
- 负载拼接顺序：`raw = IV (12B) || Ciphertext (N bytes) || AuthTag (16B)`，最小合法长度 `28` 字节，编码为标准 `base64`。
- JSON 信封格式（2 空格缩进）：
  ```json
  {
    "format": "botark-hub-enc-v1",
    "cipher": "AES-256-GCM",
    "payload": "<standard-base64(12B IV || CT || 16B Tag)>"
  }
  ```

### 3.3 HKDF-SHA256 Trust Zone 2B 密钥派生参数

`connectors-vault.json` 严禁直接复用 Hub 主密钥，必须通过 RFC 5869 HKDF-SHA256 域分离派生：

- **Hash**：`SHA-256`
- **IKM**：`base64url_decode(BOTARK_HUB_MASTER_KEY)`（32 字节）
- **Salt**：`utf8_bytes(hubId)`（例如 `"hub-152-lab"` 或 `"hub-rhea630-compat-baseline"`）
- **Info**：`utf8_bytes("botark-tz2b-vault-v1")`
- **Output Length (`L`)**：`32` 字节，输出编码为 `base64url`（无 `=`）作为 `vaultMasterKey`。
- **密钥指纹**：`sha256_hex(utf8_bytes(keyBase64Url)).slice(0, 16)`。

### 3.4 Trust Zone 2B 单条连接器记录内层信封（Envelope Encryption + AAD）

每条连接器记录的敏感载荷 JSON 在 `connectors-vault.json` 明文结构内以 `sealedSecret` 独立二次加密：

- **AAD（UTF-8 字节）**：
  `botark-tz2b-v1|${tenantId}|${hubId}|${providerId}|${accountId}|${botId}|${connectorId}|v${keyVersion}`
- **数据密钥（DEK）**：每次签发/轮换随机生成 32 字节 `dataKey`；
- **载荷加密**：AES-256-GCM(`key=dataKey`, `iv=12B`, `aad=AAD`) → `ivBase64`, `ciphertextBase64`, `tagBase64`；
- **DEK 封装**：AES-256-GCM(`key=vaultMasterKey`, `iv=12B`, `aad=AAD`) → `wrappedKeyIvBase64`, `wrappedKeyBase64`, `wrappedKeyTagBase64`；
- 撤销连接器时必须将 `sealedSecret` 置为 `null` 并写回磁盘，物理销毁密钥材料。

### 3.5 `scrypt` 密码存储格式

- 格式：`scrypt$<N>$<r>$<p>$<saltBase64Url>$<derivedBase64Url>`
- 冻结参数：`N = 16384`，`r = 8`，`p = 1`，`salt = 16 bytes`（`base64url` 无 padding），`keylen = 64 bytes`（`base64url` 无 padding），`maxmem = 33554432`（32 MiB）。
- 安全要求：无论用户是否存在或密码长度非法，均执行恒定时间 scrypt 计算 + `timingSafeEqual`，防止用户枚举与侧信道计时攻击。

### 3.6 防重放规范（60s 时间窗 + 64 宽滑动位图 + 签名与游标）

1. **HTTP 时间窗 + 持久化 Nonce 去重**：
   - `HubStore.verifyHttpReplayProtection` 固定 `maxClockSkewMs = 60_000`（±60s），Nonce 格式 `/^[A-Za-z0-9._:-]{8,128}$/`，复合键 `${scopeKey}::${nonce}`，TTL 为 `now + 2 * maxClockSkewMs`，持久化至 `security-state.json`（认证路由 Nonce 持久化至 `users-state.json`，重启后继续拦截）。
   - Rust Hub 统一采用 `±60s` 时钟偏差窗口（同时接受与 TS 一致的合法时间戳），对缺失、超窗或重复 Nonce 一律返回 `401`。
2. **64 宽滑动位图（RFC 6479，支持移动端 HTTP/2 乱序并发）**：
   - 状态：`{ highestSeq: number, windowBitmapHex: string }`，初始 `{ highestSeq: 0, windowBitmapHex: "0" }`，`REPLAY_WINDOW_WIDTH = 64`，掩码 `(1n << 64n) - 1n`。
   - `incomingSeq < 1` → 拒绝 `401 REPLAY_DETECTED`；
   - `incomingSeq > highest`：`shift = incomingSeq - highest`；若 `shift >= 64` 则 `bitmap = 1n`，否则 `bitmap = ((bitmap << BigInt(shift)) | 1n) & MASK_64`；`highest = incomingSeq`；
   - `incomingSeq <= highest`：`diff = highest - incomingSeq`；若 `diff >= 64` 拒绝（过旧）；若 `(bitmap & (1n << BigInt(diff))) !== 0n` 拒绝（重复）；否则置位 `bitmap |= (1n << BigInt(diff))`。
3. **HMAC-SHA256 `SignedSyncEnvelope`**：
   - 规范化字符串：`JSON.stringify([envelopeId, tenantId, accountId, deviceId, deviceKeyFingerprint, sessionId, nonce, clientSeq, sentAtMs, resourceType, resourceId, action, payloadHash])`
   - 签名：`hmac_sha256_hex(base64url_decode(signingKeyBase64Url), canonicalString)`。
4. **主体绑定不透明游标（Opaque Bound Cursor）**：
   - 格式：`cur_<base64url(JSON(payload))>.<base64url(hmac_sha256(cursorSecret, encodedPayload))>`
   - Payload：`{ v: 1, tenantId, actorId, deviceId, scope, visiblePos, internalSeq }`；跨租户/跨用户/跨设备/跨 scope/签名不匹配统一返回 `403 INVALID_CURSOR`。

### 3.7 审计日志白名单脱敏规范

`SecurityAuditEntry` 仅允许写入结构化白名单字段（`auditId, atMs, action, outcome, tenantId?, actorId?, deviceId?, conversationId?, resourceKind?, resourceId?, reasonCode`），严禁出现消息原文、原始 Token、Password、Cookie 或截断明文摘要。合法 `action` 与 `reasonCode` 集合见 `src/main/hubPrototype/security.ts` 的 `ALLOWED_AUDIT_ACTIONS` 与 `ALLOWED_AUDIT_REASONS`。

---

## 4. 152 宿主机隔离 Rust 测试实例拓扑与零破坏原则

152 宿主机内存有限（11 GiB RAM / 0B Swap），Rust 隔离测试实例必须与现网 TS 测试实例完全物理隔离：

| 维度 | 现网 TS 隔离测试实例（**严禁触碰**） | 新增 Rust 隔离测试实例（Stage 2 启用） |
|---|---|---|
| systemd 服务 | `botark-hub-lab.service` | `botark-rust-hub-lab.service` |
| 根目录 | `/srv/botark-hub-lab/` | `/srv/botark-rust-hub-lab/` |
| 数据目录（`0700`） | `/srv/botark-hub-lab/data/`（**绝对禁止写操作**） | `/srv/botark-rust-hub-lab/data/` |
| 备份目录（`0700`） | `/srv/botark-hub-lab/backups/` | `/srv/botark-rust-hub-lab/backups/` |
| Hub API/WS 端口 | `127.0.0.1:18841` | `127.0.0.1:18851` |
| Web / 同源入口端口 | `127.0.0.1:18842` | `127.0.0.1:18852` |
| 内存硬限制 | `MemoryHigh=384M` / `MemoryMax=512M` | `MemoryHigh=192M` / `MemoryMax=256M` |
| 进程权限与沙箱 | `UMask=0077`, `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes` | 同标准，且 `ReadWritePaths=/srv/botark-rust-hub-lab`（对 `/srv/botark-hub-lab` 不可写） |
| 外网暴露 | 零公网端口 | 零公网端口（仅回环测试或受控私有通道验收） |

### 现网 TS 零破坏原则
1. 任何 Rust 部署、迁移、备份、回滚脚本**不得**停止、重启、覆盖或写入 `/srv/botark-hub-lab/` 与 `18841/18842`；
2. 运维脚本内置路径护栏：检测到目标写入目录位于 `/srv/botark-hub-lab` 下时直接非零退出；
3. 对 TS 实例仅允许执行只读健康探活（`GET http://127.0.0.1:18842/health`），用于确认现网 TS 持续可用；
4. 正式切流/替换必须等待人类用户在 Stage 2 验收并显式批准，本阶段严禁替换现网。

---

## 5. 合成数据迁移流程与一键回滚 Runbook

### 5.1 合成数据迁移标准流程（仅 100% 合成数据）

1. **生成/锁定合成基线**：
   ```bash
   node --experimental-strip-types tests/rust-hub-compat/generate-vectors.mjs
   ```
   产出确定性冻结向量 `tests/rust-hub-compat/vectors/ts-baseline-vectors.json`（含加密向量、HKDF 向量、24 台合成设备与合成连接器的 5 文件密文快照）。
2. **迁移前独立加密备份**：
   ```bash
   scripts/rust-hub-lab/backup.sh /srv/botark-rust-hub-lab/data /srv/botark-rust-hub-lab/backups
   ```
   校验全部 5 文件均为 `botark-hub-enc-v1` + `AES-256-GCM`，生成 `0600` `.tar.gz` 与 `.sha256`（严禁打包 `env` 主密钥）。
3. **执行合成迁移（TS 5 文件 → Rust Hub 存储）**：
   - 将合成 5 文件快照导入 `/srv/botark-rust-hub-lab/data`（或调用 Rust Hub `botark-hub migrate --from <ts-synth-dir> --to /srv/botark-rust-hub-lab/data`）；
   - 使用 `scripts/rust-hub-lab/restore.sh <archive> <target> --env-file <env>` 验证 SHA-256、全部 5 文件 `0600` 权限与 AES-256-GCM + HKDF TZ2B 解密完整性。
4. **运行后端无关双栈验收套件**：
   ```bash
   BOTARK_TARGET_HUB_URL="http://127.0.0.1:18851" \
   BOTARK_TARGET_DATA_DIR="/srv/botark-rust-hub-lab/data" \
   BOTARK_TARGET_MASTER_KEY="<synthetic-master-key>" \
   BOTARK_TARGET_BOOTSTRAP_TOKEN="<synthetic-bootstrap-token>" \
   BOTARK_SEED_USERNAME="lab_tester" \
   BOTARK_SEED_PASSWORD="<synthetic-password>" \
   node --experimental-strip-types tests/rust-hub-compat/verify-hub-parity.mjs
   ```
5. **运行真实 Headless Chrome Web E2E**：
   ```bash
   BOTARK_WEB_URL="http://127.0.0.1:18852" \
   BOTARK_E2E_USERNAME="lab_tester" \
   BOTARK_E2E_PASSWORD="<synthetic-password>" \
   BOTARK_E2E_SCREENSHOT_DIR="/tmp/botark-rust-e2e-shots" \
   node scripts/rust-hub-lab/e2e-web-verify.mjs
   ```

### 5.2 一键回滚 Runbook

若 Rust 隔离测试实例（`18851/18852`）出现协议回归、内存超限、解密异常或任何验收失败：

1. **停止隔离 Rust 实例（不影响 TS 现网）**：
   ```bash
   sudo systemctl stop botark-rust-hub-lab.service
   ```
2. **确认现网 TS 实例持续健康（只读检查）**：
   ```bash
   curl -fsS http://127.0.0.1:18842/health | jq '{ok, hubId, webDistMounted: .proxy.webDistMounted}'
   ```
3. **恢复 Rust 隔离目录至迁移前已校验加密备份**：
   ```bash
   scripts/rust-hub-lab/restore.sh \
     /srv/botark-rust-hub-lab/backups/<latest-verified>.tar.gz \
     /srv/botark-rust-hub-lab/data \
     --env-file /srv/botark-rust-hub-lab/env
   ```
4. **自动化回滚演练命令（无破坏、全闭环校验）**：
   ```bash
   scripts/rust-hub-lab/rollback-drill.sh \
     --source-dir /srv/botark-rust-hub-lab/data \
     --env-file /srv/botark-rust-hub-lab/env \
     --ts-health-url http://127.0.0.1:18842/health
   ```
   演练自动完成：只读探活 TS → 创建独立加密备份 → 恢复至隔离工作目录并核验 5 文件解密/设备数/审计数 → 模拟目标目录故障篡改 → 从备份一键回滚 → 二次核验 SHA-256、目录 `0700`、文件 `0600`、零明文凭据、数据与审计条数 100% 一致。

---

## 6. 冻结验证产物索引

| 路径 | 用途 |
|---|---|
| `tests/rust-hub-compat/generate-vectors.mjs` | 直接调用 TS `security.ts` / `userAuth.ts` / `eventStore.ts` / `cloudConnectorVault.ts` / `botAvailability.ts` 生成确定性冻结向量与 5 文件合成快照 |
| `tests/rust-hub-compat/vectors/ts-baseline-vectors.json` | 冻结的 TS 基线兼容向量（供 Rust 单元测试与迁移测试直接加载） |
| `tests/rust-hub-compat/verify-hub-parity.mjs` | 后端无关双栈验收主套件（5 大类检查，支持指向 TS 或 Rust Hub） |
| `tests/rust-hub-compat/run-ts-baseline.mjs` | 在临时随机回环端口 + 临时目录拉起一次性 TS Hub 执行全量 `verify-hub-parity.mjs` 并自动清理 |
| `scripts/rust-hub-lab/botark-rust-hub-lab.service.template` | 152 隔离 Rust Hub systemd 模板（`18851/18852`、`MemoryMax=256M`、`UMask=0077`） |
| `scripts/rust-hub-lab/backup.sh` | 5 文件 AES-256-GCM 加密备份脚本（含 `0600` 与 `.sha256`） |
| `scripts/rust-hub-lab/restore.sh` | 加密备份恢复与 5 文件（含 HKDF TZ2B）解密完整性校验脚本 |
| `scripts/rust-hub-lab/rollback-drill.sh` | 合成迁移与一键回滚演练脚本（只读核验 TS，零触碰 `/srv/botark-hub-lab/data`） |
| `scripts/rust-hub-lab/e2e-web-verify.mjs` | Headless Chrome 真实 Web E2E 校验脚本（5 屏截图、390px `overflowPx=0`、0 控制台/页面报错） |
