# Desktop Server Bridge IPC Contract (`RHEA-645`)

本契约定义 Electron 桌面主进程与预加载桥接层向共享前端暴露的**「连接服务器」多服务器配置持久化、`(hubId, accountId)` 安全隔离、受控主进程 Hub 代理（零明文凭据透出）、严格 TLS 1.3 & CSP 边界、老版 LAN 迁移探测与本地执行节点租约/工作区隔离**能力（Rust 唯一主线 · `0.27.0` 预备，待统一发包 PR 同步升 `0.27.1`）。

## 1. 挂载位置（双入口等价，纯浏览器降级为 `undefined`）

- 主入口：`window.electron?.serverProfiles`、`window.electron?.executionNode`、`window.electron?.desktopNetwork`
- 只读精简别名：`window.api?.serverProfiles`、`window.api?.executionNode`、`window.api?.desktopNetwork`
- 共享类型与校验源：`src/shared/desktopServerBridge/`（零 Node / DOM 依赖，同时兼容 `tsconfig.node.json` 与 `tsconfig.web.json`）。
- 所有特权 IPC（`desktopServerIpc`、`securityVault`、`webViewIpc`、`museIpc.openExternal/openHttps`、`transcriptExportIpc`）均由 `src/main/ipcSecurityGuard.ts` 强制校验主窗口 `mainFrame` 发送者身份。

## 2. `serverProfiles` API 摘要

| 方法 | 作用 | 安全/隔离约束 |
| --- | --- | --- |
| `list()` | 列出已保存的 `HubProfile[]` | 仅返回元数据，不含任何凭据 |
| `getActive()` | 读取当前活跃 `{ hubId, accountId, namespaceKey }` | 命名空间固定为 `${hubId}::${accountId}` |
| `upsert(input)` | 新增或更新服务器配置 | 远程及私网地址支持严格 `https://` + `TLSv1.3` + 证书校验；仅显式 `allowIsolatedLoopback: true` 的回环地址（如 `127.0.0.1:18852`）允许 `http://`；禁止 URL 携带凭据/查询 Token；禁止跨 Hub 复用 `deviceId` |
| `remove(hubId)` | 删除服务器并清理关联凭据 | 立即中止该 Hub 所有在途代理请求、下线本地节点、销毁所有 `(hubId, *)` 加密会话 |
| `setActive({ hubId, accountId? })` | 切换活跃服务器/账号上下文 | 切换瞬间立即中止旧 Hub/账号的在途请求与本地节点，零跨 Hub 串号 |
| `testConnection(input)` | 主进程实测 `GET /api/hub/v1/health` | 强制 `minVersion: 'TLSv1.3'` + `rejectUnauthorized: true` + 可选 `trustedCertPinSha256` + 禁止 `3xx` 跳转 |
| `saveSession(input)` | 保存短期会话凭据至 `safeStorage` | fail-closed（Linux `basic_text` 或钥匙串不可用直接拒写）；`0600` 原子落盘 |
| `getSessionStatus({ hubId, accountId })` | 查询命名空间认证元数据 | **脱敏视图**：绝不回传原始 `accessToken` / `refreshToken` / `signingKeyBase64Url` |
| `clearSession({ hubId, accountId })` | 清除单命名空间加密会话 | 同步中止在途请求并下线关联本地节点 |
| `proxyRequest(input)` | 受控主进程 Hub REST/二进制代理 | 校验已注册 `hubId`、锁定 profile Origin、禁止 `3xx` 跳转、仅允许 `/api/hub/v1/...` 路径、仅允许 `GET`/`POST`/`PATCH`/`DELETE` 与头白名单（禁止渲染层注入 `Authorization`/`Cookie`/`Host`）、由主进程注入 `Bearer` 并对响应剥离全部敏感 Token 字段 |
| `refreshSession(input)` | 主进程内部完成短期 Token 轮换 | 仅在主进程读取并轮换 `refreshToken`，直接回写 `safeStorage`，向渲染层仅返回脱敏状态视图 |
| `issueWsTicket({ hubId, accountId })` | 主进程签发短期一次性 WS 票据 | 仅返回 `{ ticketId, ticket, expiresAtMs, wsPath, wsOrigin }`，不透出长效令牌 |
| `abortScope({ hubId?, accountId? })` | 立即中止指定范围在途代理请求 | 切换 Hub/账号或登出时调用 |
| `getStorageHealth()` | 检查 `safeStorage` 健康状态 | 用于旧 `localStorage` 迁移前 fail-closed 探测（不可用时保留旧登录不丢失） |
| `getLegacyLanMigration()` / `dismissLegacyLanMigration()` / `disableLegacyLanSync()` | 老版 LAN 只读迁移与自启抑制 | 已配置任意 `standalone_hub` 后自动抑制旧 LAN 默认自启 |

## 3. `executionNode` API 摘要（对接 `RHEA-693` Local Node Relay）

| 方法 | 作用 |
| --- | --- |
| `getStatus()` | 读取节点状态（含 `legacyLanIndependent: true`、`relayActive`、`authorizedWorkspaceRoots`、`exposedBotKeys`、`lastErrorCode`） |
| `configure(input)` | 绑定 `(hubId, accountId)`、暴露 Bot 列表、授权工作区根目录白名单（默认空列表 fail-closed，经 `realpathSync` 防止 `..` 与符号链接逃逸）与心跳间隔 |
| `heartbeatNow()` / `setOffline(reason?)` / `onStatusChanged(cb)` | 心跳上报、切换/退出显式 `offline`（同步中止 `LocalRelayWorker`）与状态订阅 |

## 4. `desktopNetwork` 与 CSP / TLS 边界

- `desktopNetwork.getPolicySnapshot()` 返回当前主窗口生效的 `allowedConnectOrigins`、`loopbackTestingAllowedOrigins`、`tlsMinVersion: 'TLSv1.3'`、`certificateBypassAllowed: false`、`publicBindAllowed: false`。
- `src/renderer/index.html` 的 `<meta>` `connect-src` 与 Electron 主进程 `webRequest.onHeadersReceived` 动态白名单取交集，且 `certificate-error` 对主窗口严格 fail-closed 拒绝。
