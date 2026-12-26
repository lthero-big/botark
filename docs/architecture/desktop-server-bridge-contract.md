# Desktop Server Bridge IPC Contract (`RHEA-645` ↔ `RHEA-648`)

本契约定义 Electron 桌面主进程与预加载桥接层向共享前端（`RHEA-648`）暴露的**「连接服务器」多服务器配置持久化、`(hubId, accountId)` 安全隔离、严格 TLS 1.3 测连、老版 LAN 迁移探测与本地执行节点保活**能力。

## 1. 挂载位置（双入口等价，纯浏览器降级为 `undefined`）

- 主入口（遵循全站既有约定）：`window.electron?.serverProfiles`、`window.electron?.executionNode`、`window.electron?.desktopNetwork`
- 只读精简别名（便捷调用）：`window.api?.serverProfiles`、`window.api?.executionNode`、`window.api?.desktopNetwork`
- 共享类型源：`src/shared/desktopServerBridge/`（零 Node / DOM 依赖，同时兼容 `tsconfig.node.json` 与 `tsconfig.web.json`）。

## 2. `serverProfiles` API 摘要

| 方法 | 作用 | 安全/隔离约束 |
| --- | --- | --- |
| `list()` | 列出已保存的 `HubProfile[]` | 仅返回元数据，不含任何凭据 |
| `getActive()` | 读取当前活跃 `{ hubId, accountId, namespaceKey }` | 命名空间固定为 `${hubId}::${accountId}` |
| `upsert(input)` | 新增或更新服务器配置 | 非回环地址强制 `https://` + `TLSv1.3`；禁止 URL 携带凭据/查询参数 Token；禁止跨 Hub 复用 `deviceId`；`legacy_lan` 须显式 `legacyLanOptInConfirmed: true` |
| `remove(hubId)` | 删除服务器配置并清理关联凭据 | 原子销毁该 `hubId` 下所有 `(hubId, *)` 加密会话与活跃选态；若本地节点正绑定该 Hub 先发 `offline` |
| `setActive({ hubId, accountId? })` | 切换活跃服务器/账号上下文 | 不自动迁移任何私聊、队列或凭据 |
| `testConnection(input)` | 主进程实测 `GET /api/hub/v1/health` | Node `https.request` 强制 `minVersion: 'TLSv1.3'` + `rejectUnauthorized: true` + 可选 `trustedCertPinSha256` 校验；返回 `protocolVersion`、`minClientVersion`、`latencyMs`、`serverTimeMs`、`clockSkewMs` 与 `compatibility` |
| `saveSession(input)` | 保存短期会话凭据到主进程密文库 | 走 `safeStorage` fail-closed（Linux `basic_text` 或钥匙串不可用直接拒写）；按 `${hubId}::${accountId}` 隔离存储，文件权限 `0600` |
| `getSessionStatus({ hubId, accountId })` | 查询某命名空间是否已认证及过期时间 | **脱敏视图**：绝不向渲染层回传原始 `accessToken` / `refreshToken` / `signingKeyBase64Url` |
| `clearSession({ hubId, accountId })` | 清除单个命名空间的加密会话 | 若本地节点绑定该命名空间同步上报 `offline` |
| `getLegacyLanMigration()` | 检测历史 `mobile-sync-enabled.json` / `mobile-sync-devices.json` | 只读检测老数据；一旦已配置任意 `standalone_hub`，启动时自动抑制默认 LAN 自启 |
| `dismissLegacyLanMigration()` | 隐藏迁移引导横幅 | 不删除老数据 |
| `disableLegacyLanSync()` | 停止旧 LAN 服务并将 `mobile-sync-enabled.json` 置为 `false` | 保留老设备记录只读可迁移 |
| `onChanged(listener)` | 监听配置、选态或迁移状态变更 | 返回取消订阅函数 |

## 3. `executionNode` API 摘要（独立于旧 LAN 扫码同步）

| 方法 | 作用 |
| --- | --- |
| `getStatus()` | 读取本机执行节点状态（`legacyLanIndependent: true`、`status`、`lastHeartbeatAtMs`、`exposedBotKeys`、`lastErrorCode`） |
| `configure(input)` | 绑定 `(hubId, accountId)`、暴露的本地 Bot 列表与心跳周期（5s–300s，默认 30s），切换目标时先向旧 Hub 上报 `offline`，再向新 Hub 上报 `POST /api/hub/v1/nodes/status`（携带 `Authorization: Bearer`、`X-Hub-Timestamp`、`X-Hub-Nonce`、`Idempotency-Key`） |
| `heartbeatNow()` | 立即上报一次 `online` 心跳 |
| `setOffline(reason?)` | 停止定时心跳并显式上报 `offline`（应用退出 `before-quit` 时也会自动触发） |
| `onStatusChanged(listener)` | 监听在线/离线/撤权（`DEVICE_REVOKED`）等状态变更 |

## 4. `desktopNetwork` 与 CSP / TLS 边界

- `desktopNetwork.getPolicySnapshot()` 返回当前主窗口生效的 `allowedConnectOrigins`、`loopbackTestingAllowedOrigins`、`tlsMinVersion: 'TLSv1.3'`、`certificateBypassAllowed: false`、`publicBindAllowed: false`。
- `src/renderer/index.html` 的静态 `<meta>` CSP 已放宽为 `connect-src 'self' https: wss: http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*`（移除非回环明文 `ws:`），同时 Electron 主进程通过 `webRequest.onHeadersReceived` 针对主窗口主文档动态收紧为仅 `'self'` + 已注册 Hub Origin 白名单，并在 `certificate-error` 中严格 fail-closed 拒绝所有证书错误。
- 所有新增 IPC 通道均校验 `event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame`，隔离嵌入式 WebView 与子 frame。
