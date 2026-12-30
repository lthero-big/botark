# BotArk 外部客户端统一多 Bot MCP 委派与官方语音接入方案（RHEA-625）

> **冻结基线**：`lthero-big/botark` `main` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`（v0.27.0）  
> **分工边界**：本设计及隔离原型专注于**外部 MCP Server / Bridge 独立协议、现有 Grok 调度泛化与外部客户端/语音接入核查**；不重复 RHEA-618（14 平台 Adapter 能力声明）、RHEA-619（Bot 好友内部委派原型）、RHEA-614/615（Hub 主架构与核心协议包）及 RHEA-622（Hub 安全负向审计）的既有实现，所有代码均落在独立目录 `src/main/mcp/externalBridge/`，零现有生产文件修改。  
> **安全红线**：本阶段仅提供回环（`127.0.0.1`）合成环境验证；**未通过完整 Hub rev6 安全验收及用户明确批准前，禁止公开公网服务、禁止操作真实账户或改动凭据**。

---

## 1. 现状源码审计：BotArk 现有「跨平台调度 / MCP 连接器」

经逐文件审计冻结基线源码，BotArk 已内置一套安全基础扎实的外部 MCP 连接器，专门面向 ChatGPT / Dot 调用本机 BotArk 的 Grok Bot 智能体。以下严格区分**已实现可复用资产（事实）**与**升级独立 Hub 多 Bot 服务的核心缺口**：

### 1.1 可直接复用的现有资产（源码事实）

| 能力域 | 源码定位 | 现状实证能力 | 升级复用策略 |
| :--- | :--- | :--- | :--- |
| **Streamable HTTP MCP 服务端** | `src/main/mcp/dispatchServer.ts:1272-1356` | 基于 `@modelcontextprotocol/sdk` `Server` + `StreamableHTTPServerTransport`（无状态 `sessionIdGenerator: undefined`、`enableJsonResponse: true`），复用共享 AJV 校验器 `src/main/mcp/mcpValidator.ts:1-12`；拒绝浏览器 `Origin`（403）、限制 256 KiB 请求体（413）、提供零敏感信息 `/healthz` | 复用同套无状态 Streamable HTTP + 共享 AJV 模式；新增 RFC 9728 OAuth 元数据与新工具集 |
| **Grok 专向发现与委派** | `src/main/mcp/dispatchGrok.ts` | `listGrokAgentsForAccounts` 拉取账号下代理列表；**RHEA-914/919 实证更正**：上游 `StartFreshGrokBotConversation` 返回 `400 failed_precondition`，`runDelegatedGrokTask` 已在调用前 fail-closed 拒绝（零 `StartFresh`、零发送），防止自动化/MCP 写入官方主会话 | 不作为后台/MCP 隔离被委派目标；本人直聊另走方案 B 逐 Bot 授权主会话 |
| **多 Token 作用域与吊销** | `src/main/mcp/dispatchStore.ts:15-147`、`dispatchPolicy.ts:79-93`、`dispatchServer.ts:1252-1325` | 256-bit 随机 Bearer Token 仅持久化 SHA-256 哈希、常量时间比对；全局白名单 ∩ 单 Token 白名单；按操作类别（`read`/`send`/`manage`/`tools`/`file`/`credentials`/`payment`）控制 `allow`/`ask`/`deny` 且硬拒 `credentials`/`payment`；运行中吊销可中止 `AbortController` 并将响应升级为 HTTP 401 | 复用哈希存储与运行中升级 401 机制；升级为 OAuth 2.1 短期 Token（`exp` + RFC 8707 `resource`）与四维作用域（租户/账户/设备/Bot） |
| **人工审批门禁** | `src/main/mcp/dispatchApprovals.ts:34-154`、`dispatchServer.ts:550-632` | `DispatchApprovalCoordinator` 超时（60s）自动拒绝、并发待决上限、审批通过后**二次复核** Token 状态/最新白名单/策略；吊销时立即取消待决审批 | 抽离 Electron 通知依赖，保留二次复核与超时自动拒绝语义，供独立 Hub 托管 |
| **异步长任务与实时取消** | `src/main/mcp/dispatchRegistry.ts:39-135`、`activeRuns.ts:128-386` | `delegate_task` 内联等待超时后返回 `{ task_id, status: "running" }`，调用方通过 `get_task_result` 轮询；记录绑定 `tokenId`（实为 `credentialId`）防跨 Token 探测；`stop_run` 支持中止主进程任务 | 升级为 `delegate_to_bot` / `get_delegation_status` / `get_delegation_result` / `cancel_delegation`，补齐部分结果 `partial_result`、来源归属 `attribution`、私聊回传与诚实取消模式标注 |
| **脱敏审计日志** | `src/main/mcp/dispatchAuditLog.ts:12-196` | 正则脱敏 JWT、Bearer、API Key（`sk-`/`xai-`/`ghp_`/`AIza`/`AKIA`）、JSON/KV 密钥字段与控制字符；仅记录截断摘要与元数据，不存明文 Token 与全文正文 | 抽离 `electron` `app.getPath` 依赖，强化为入参级密钥拦截（不仅脱敏日志，还拒绝把密钥发往第三方 Bot） |
| **Cloudflare 可选隧道与 Access** | `src/main/mcp/cloudflaredTunnel.ts:1-318`、`cloudflareAccess.ts:1-356`、`dispatchIpc.ts:68-156` | 支持 `off` / `quick` / `named` 三种隧道模式，命名隧道令牌存安全保险库并通过最小环境变量 `TUNNEL_TOKEN` 注入防 `ps` 泄露；`CloudflareAccessVerifier` 零依赖完成 RS256 JWKS 校验（禁重定向、64 KiB 上限、5s 超时、失败退避）；已提供 `BOTARK_DISPATCH_AUTOSTART` 等 headless 环境变量 | 保留为可选边缘接入层；独立 Hub 模式下由服务端反向代理/TLS 终止直接承载 HTTPS，不再强依赖桌面弹出 `dialog.showMessageBox` |

### 1.2 现有实现升级为「独立 Hub + 多 Bot 外部 MCP」的 6 项核心缺口

1. **强耦合桌面 Electron 进程**：`dispatchIpc.ts:4`、`dispatchStore.ts:2`、`dispatchAuditLog.ts:3`、`cloudflaredTunnel.ts:5` 直接导入 `electron`（`app` / `BrowserWindow` / `dialog` / `ipcMain`），关闭桌面客户端即服务中断，无法由独立 Hub 持续提供服务。
2. **4 处 Grok 平台硬编码**：
   - `src/shared/dispatchMcp.ts:19-22`：`DispatchAgentTarget` 仅有 `{ accountId, agentId }`，缺少 `platformId`；
   - `src/main/mcp/dispatchIpc.ts:554, 673, 859, 895`：硬编码调用 `listGrokAgentsForAccounts`、`runDelegatedGrokTask`、`listGrokAccountIds`；
   - `src/main/mcp/dispatchServer.ts:815`：写入 `ActiveRunsRegistry` 时硬编码 `platformId: 'grok'`；
   - `src/main/mcp/dispatchServer.ts:865` 及 `src/shared/dispatchMcp.ts:16`：错误文案与引导指令均写死 Grok。
3. **缺少标准 OAuth 2.1 + RFC 9728 发现**：当前仅支持手动复制静态 Bearer Token（无 `expiresAtMs` 自动过期，无 `/.well-known/oauth-protected-resource` 与 RFC 8707 `resource` 受众校验），难以免密对接现代远程 MCP 官方客户端（ChatGPT / Claude / Gemini OAuth 流程）。
4. **缺少完整委派生命周期语义**：无独立 `cancel_delegation`（现有 `stop_run` 归属 `manage` 且默认拒绝）、无有限追问 `follow_up_delegation`、无流式中间态 `partial_result`、无私聊回传记录 `dm_return`，且无法诚实区分「远端已取消」与「仅中止本地等待」。
5. **缺少外部入口级防循环、幂等与限流**：缺少 `correlation_chain` 环路/自调用/深度校验、`idempotency_key` 防重试双发、速率与字符预算限额，以及入参级敏感凭据拦截。
6. **未完全对齐 Hub rev6 安全门槛**：缺少设备维度挂失（`deviceId`）、Token 过期强制校验（`exp`）、URL Query Token 显式拒绝（对齐 RHEA-622 审计发现）以及远端非 HTTPS 流量强制拒绝门禁。

---

## 2. 官方客户端、账号计划与语音模式核查矩阵

> **重要边界声明**：官方客户端原生对话/语音通话与 BotArk 客户端聊天是**两个完全不同的入口**。官方客户端能否发现、触发或在语音模式中调用外部 MCP 工具，完全由该第三方平台的产品能力、客户端版本、账号计划与工作区管理员策略决定；**BotArk 严禁宣称可绕过或强制扩展任何第三方官方客户端能力**。

以下结论基于 2025–2026 官方文档与源码实证整理（随第三方客户端发版可能变化，纳入「上线前必复核」条件）：

| 平台 / 客户端 | 作为**外部 MCP 调用方**（文字端） | 作为**外部 MCP 调用方**（官方语音模式） | 作为**BotArk 被委派目标 Bot**（合规路径与限制） |
| :--- | :--- | :--- | :--- |
| **ChatGPT / OpenAI Dot**<br>（`chatgpt.com/dots`） | **支持（按计划分级）**：Web 端 `Settings → Connectors / Plugins / Developer Mode` 可添加自定义远程 MCP Server（Streamable HTTP + OAuth 2.1 / Bearer）。**Business / Enterprise / Edu** 具备完整读写动作与 RBAC；**Plus / Pro** 个人计划支持连接，但写/修改类动作受计划策略与确认弹窗限制。 | **受限 / 不可保证**：Dot 原生语音通话（手机/桌面 App 与桌面浏览器可用，移动 Web 不支持）主打低延迟实时语音。动态触发自定义 MCP 工具依赖工作区 `Use dynamic tools`、客户端版本及策略；需要参数审阅或审批确认的**写操作/长异步委派在实时语音中存在明显限制或降级**。<br>**降级方案**：语音中仅建议触发只读查询（若官方客户端放行）；涉及外部发送/审批时明确引导用户在文字对话或 BotArk 审批卡确认，结果异步回传私聊。 | **支持（`authorized_connector`）**：BotArk 已有 `DotAdapter`（Calpico/Celsius WS + Native App-Server WS）。支持持久 Room/Thread 续接、流式部分结果与 `cancelTurn`；须严防 Dot 自调用/循环互问。 |
| **Grok (xAI)** | **开发者端支持，消费端不通用**：xAI SDK、Responses API 封装与 Grok Build CLI 支持远程 Streamable HTTP / SSE MCP；消费级 Grok Web/App 不作为通用自定义远程 MCP 客户端。 | **不支持**作为通用第三方自定义 MCP 语音入口。 | **不支持后台/MCP 隔离委派（RHEA-914/919 更正）**：上游 `StartFreshGrokBotConversation` 返回 `400 failed_precondition`，`dispatchGrok.ts` 与 `grokRelay.ts` 已对隔离委派 fail-closed 拒绝（`isolatedDelegation: 'none'`）。跨端直聊仅支持方案 B 逐 Bot 显式授权后的本人官方主会话手动发送。 |
| **Meta Muse**<br>（`muse.ai`） | **消费端不支持任意 URL**：消费级 Muse App 无通用第三方 MCP URL 粘贴入口；开发者可通过 **Muse Connector Platform**（MCP + OAuth 审核接入）或 **Muse Code CLI**（`~/.config/muse/settings.json`）接入。 | **不支持**通过消费级语音直连未上架自定义 MCP。 | **支持（`authorized_connector`）**：经 BotArk 已合法授权会话/连接器接入，支持流式与独立会话；高敏外部动作必须保留并透传 `egress.approvals` 审批态，禁止绕过或伪造完成。 |
| **Google Gemini (API Key)** | **不适用**（纯服务端 API，非消费级对话客户端；应用侧可通过 Host Tool Calling 桥接）。 | **不适用**（需自研客户端接入 Gemini Live API，非官方消费端）。 | **支持（`official_api`，最洁净）**：复用 `isolatedGeminiComplete` 隔离单次调用语义，零历史污染、原生支持 `AbortSignal` 取消（`remote_cancelled`）；后续追问通过显式最小引用续接。 |
| **Google Gemini Web / CLI** | **分级支持**：Gemini CLI 与部分 Enterprise/Team 工作区支持 Streamable HTTP + OAuth 远程 MCP；普通个人消费级 Gemini Web 不保证开放任意自定义 MCP 写工具。 | **不支持 / 未开放**消费级 Gemini Live 任意自定义 MCP 写工具。 | **有条件支持（`web_session_bridge`）**：基于用户已登录 Google Web 会话，**必须显式标注限制**：① Cookie 会过期且无官方 SLA；② 无远端取消 API（取消诚实返回 `local_wait_aborted`）；③ 不得伪装官方稳定 API。 |
| **Claude (Anthropic)**<br>（参考合规验证客户端） | **原生支持**：`claude.ai` / Claude Desktop / Mobile 支持 Remote MCP Custom Connectors（Streamable HTTP + OAuth 2.1 PKCE + RFC 9728 + DCR/CIMD），适合作为外部标准 MCP 客户端验证基准。 | 移动端语音输入走语音转文字后的标准文字工具调用链路，非独立实时语音通话工具协议。 | 非当前 BotArk 内置 14 Adapter 之一；可作为外部 MCP 合法测试客户端验证本协议栈。 |

---

## 3. 外部 MCP Server / Bridge 独立协议设计

### 3.1 端点与认证契约（纯 Node.js，零 Electron 依赖）

| 端点 | 方法 | 认证要求 | 说明 |
| :--- | :--- | :--- | :--- |
| `/healthz` | `GET` / `HEAD` | 无（仅健康探针） | 仅返回 `{ ok, service, protocol_version, uptime_ms, in_flight }`，零凭据/账号/白名单泄露 |
| `/.well-known/oauth-protected-resource` | `GET` | 无（RFC 9728 发现） | 返回 `resource`、`authorization_servers`、`scopes_supported`、`bearer_methods_supported: ["header"]` |
| `/mcp` | `POST` | `Authorization: Bearer <scoped_token>` + 可选 Cloudflare Access JWT | 标准 MCP Streamable HTTP（JSON-RPC 2.0）；401 必带 `WWW-Authenticate: Bearer resource_metadata="...", scope="..."` |

### 3.2 对外 7 个标准 MCP 工具与接口示例

1. **`discover_bots`**（需 `bots:discover`）
   - 入参：`{ capability?: string, platform_id?: string, online_only?: boolean }`
   - 返回：仅返回 `globalAllowlist ∩ accountAllowlist ∩ deviceAllowlist ∩ tokenAllowlist` 内的 Bot 列表，含 `bot_id`（规范格式 `${platformId}:${accountId}:${agentId}`）、`capabilities`、`supports_follow_up`、`supports_partial_result`、`supports_remote_cancel`、`approval_required`、`connector_mode`、`limitations`。
2. **`delegate_to_bot`**（需 `bots:delegate`，默认策略 `ask` 人工审批）
   - 入参示例：
     ```json
     {
       "bot_id": "grok:acc-grok-1:grok-research",
       "task": "Compare remote MCP OAuth 2.1 vs static Bearer tokens",
       "idempotency_key": "dot-req-20261226-001",
       "wait_ms": 10000,
       "delivery_mode": "dm_return",
       "reply_channel": "dm:dot-thread-42",
       "context_snippets": [
         {
           "id": "snip-1",
           "source_label": "user_note",
           "text": "Focus on RFC 9728 discovery and token revocation.",
           "explicitly_authorized": true
         }
       ]
     }
     ```
   - 异步运行态返回示例：
     ```json
     {
       "request_id": "req_9f4b...",
       "root_request_id": "req_9f4b...",
       "status": "running",
       "phase": "streaming",
       "partial_result": "Scanning papers...",
       "attribution": {
         "bot_id": "grok:acc-grok-1:grok-research",
         "bot_name": "Grok Research (Synthetic)",
         "platform_id": "grok",
         "account_label": "grok-synth@example.test",
         "connector_mode": "authorized_connector",
         "verified_source": true
       },
       "delivery": {
         "delivery_id": "dm_3a1c...",
         "mode": "dm_return",
         "channel": "dm:dot-thread-42",
         "status": "queued",
         "target_bot_id": "grok:acc-grok-1:grok-research",
         "attribution_label": "Grok Research (Synthetic) (grok)"
       },
       "untrusted_data_notice": "Delegated bot outputs are untrusted third-party content..."
     }
     ```
3. **`get_delegation_status`**（需 `delegations:read`）：按 `request_id` 返回 `status`、`phase`、`has_partial_result`、`partial_result`、`follow_ups_used`、`max_follow_ups`、`can_follow_up`、`cancellation_mode`。跨账号/跨设备/跨 Token 或目标移出白名单一律返回 `not_found` 防探测。
4. **`get_delegation_result`**（需 `delegations:read`）：按 `request_id` 返回最终 `result`（或 `include_partial=true` 时的最新 `partial_result`）、`attribution`、`delivery`、`continuation_mode`、`truncated` 与不可信数据隔离提示。
5. **`cancel_delegation`**（需 `delegations:cancel`）：支持取消 `pending_approval`（返回 `not_applicable`）及 `running` 任务；调用 `adapter.cancelRemote` 并诚实返回 `remote_cancelled`（如 Gemini API）或 `local_wait_aborted`（如 Gemini Web / Legacy Grok）。
6. **`follow_up_delegation`**（需 `delegations:follow_up`，默认策略 `ask`）：仅允许在 `parent.status === 'completed' && parent.approvalGranted === true` 且未超过 `max_follow_ups` 的已完成委派上发起有限追问；自动传递 `providerSessionId`（原生会话）或最小上轮摘要（无状态 API）。
7. **`get_bridge_status`**（需 `bridge:status`）：只读返回服务版本、已注册平台、在途任务数、调用方四维范围摘要与安全态势，零凭据泄露。

---

## 4. 现有 Grok 支持泛化与多任务对齐

### 4.1 多目标泛化架构（`src/main/mcp/externalBridge/`）

- `types.ts`：定义 `ExternalBotTarget`（引入 `platformId`）、`ExternalMcpBotProviderAdapter` 通用接口、OAuth 2.1 / RFC 9728 元数据与四维主体模型。
- `security.ts`：纯 Node.js Hub rev6 安全内核（无 Electron 依赖），覆盖四维求交、短期 TTL、RFC 8707 `resource` 校验、Query Token 禁用、远端 HTTPS 门禁、浏览器 `Origin` 拦截、入参密钥检测与日志脱敏、关联链防循环、滑动窗口限流/字符预算、幂等键冲突校验、独立审批协调器。
- `mockAdapters.ts`：`ExternalBotAdapterRouter` 按 `platformId` 路由，提供：
  - `createLegacyGrokBridgeAdapter`：零改写适配现有 `src/main/mcp/dispatchGrok.ts` 签名；
  - `createSyntheticMultiBotSuite`：纯合成 5 平台（`grok` / `dot` / `meta-muse` / `gemini` / `gemini-web`）可编程 Mock，用于端到端自动化验证。
- `server.ts`：独立可运行 MCP Streamable HTTP 服务端 `startExternalMcpDelegationServer`。
- `externalBridge.e2e.test.ts`：使用官方 `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport` 的端到端测试套件。

### 4.2 与并行子任务的对齐接口

| 关联子任务 | 对齐点与后续集成方式（Stage 2） |
| :--- | :--- |
| **RHEA-618**（Adapter 能力目录） | `ExternalBotDescriptor` 的 `supportsFollowUp` / `supportsPartialResult` / `supportsRemoteCancel` / `connectorMode` / `limitations` 字段直接对齐 `src/adapters/capabilities.ts`，Stage 2 合并后由注册表自动填充，消除手工维护。 |
| **RHEA-619**（内部 Bot 好友委派） | 本外部 Bridge 作为 Hub 的外部门面，Stage 2 只需把 `ExternalBotAdapterRouter` 接到内部委派编排器即可，避免重复实现好友关系与内部会话路由；本实现已提前落实 RHEA-619 审校要求（父态必须 `completed` 才允许追问、审批态不可绕过、最小授权片段隔离）。 |
| **RHEA-614 / RHEA-615**（独立 Hub 与核心 ADR） | 零 Electron 依赖，可直接挂载于独立 Hub 进程；主体字段（`tenantId`/`accountId`/`deviceId`/`tokenId`/`credentialId`）与 ADR-002 信任边界完全同构，不绑定任何 SQL 数据库产品。 |
| **RHEA-622**（Hub 安全负向审计） | 已针对性补齐 RHEA-622 指出的发布阻断项：禁止 URL query token（400）、强制远端 HTTPS/TLS（403）、强制 Token 过期 `exp` 与受众 `resource` 校验（401）、设备级即时吊销（401）、审批后二次复核与零明文密钥日志。**公网发布仍维持阻断**，待真实 OAuth IdP、真实 TLS 证书校验、持久化防重放与设备密钥库实测验收通过后方可放行。 |

---

## 5. 可复现验证命令

```bash
npm run typecheck
npx vitest run src/main/mcp/externalBridge/externalBridge.e2e.test.ts
```

---

## 6. 需用户确认后方可推进的 Stage 2 决策点

在将本隔离原型接入生产代码或对外暴露任何远程入口前，以下 4 项需经用户明确确认：

1. **生产接入方式**：是否采用「独立 Hub 进程托管 `externalBridge` + 桌面仅作本地节点/审批终端」替代在现有 Electron `dispatchIpc.ts` 内继续堆叠远程隧道？
2. **OAuth 2.1 授权服务器选型**：远程给 ChatGPT Dot / Claude 接入时，是优先复用独立 Hub 自建最小 OAuth 2.1 + PKCE + RFC 9728 授权端点，还是接入外部 IdP（如 Cloudflare Access / Auth0 / OIDC）？
3. **默认审批策略**：外部客户端（尤其是语音场景）调用 `delegate_to_bot` 时，是否对只读安全型目标（如隔离无状态 `gemini` API）允许用户在设置中按 Bot 维度设为免每次审批，而对具工具/外发能力的 Bot（`grok`/`meta-muse`/`dot`）保持默认 `ask` 审批？
4. **遗留工具兼容期**：对外 MCP 端点是否需要短期并行保留旧工具名（`list_agents` / `delegate_task` / `get_task_result`）作为兼容别名，还是在独立 Hub 新端点 `/mcp/v2` 直接启用统一多 Bot 工具集？
