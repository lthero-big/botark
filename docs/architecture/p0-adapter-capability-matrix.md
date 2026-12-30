# BotArk P0 全平台 Adapter 能力矩阵、跨 Bot 委派兼容审计与合规边界

> **冻结基线**：`lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`  
> **关联任务**：RHEA-618（父任务 RHEA-612）  
> **配套代码**：`src/adapters/capabilities.ts`、`src/adapters/capabilities.test.ts`  
> **审计纪律**：全部结论均基于冻结基线源码逐行核实，严格区分 **「已验证支持」**、**「需显式桥接」** 与 **「不支持及降级方案」**；严禁将未验证能力标为已支持，严禁绕过第三方平台限制或自动上传本地 Cookie/密钥/私聊。

---

## 1. 核心审计结论摘要（P0 关键发现）

1. **全量 14 个平台已对齐盘点**：覆盖 `src/adapters/platforms.ts` 中全部 14 个 `PlatformId`（`antigravity`、`meta-muse`、`grok`、`dot`、`hark`、`gemini`、`qwen`、`doubao`、`gemini-web`、`hermes`、`cue`、`ds-bot`、`today`、`orca`）。
2. **会话持久性与群聊游标（Cursor）的 3 个关键实证发现**：
   - **无状态 API 平台（`gemini` / `qwen` / `doubao`）**：上游 HTTP API 本身无状态，主进程每次 `streamChat` 都从本地 Store 读取完整历史并全量重放（`geminiClient.ts:206-208`、`qwenClient.ts:165`、`doubaoClient.ts:159`），同时又向 `roomStore` 返回本地 `sessionId`，导致群聊增量与本地全量重放叠加。上下文编译器必须按 `sessionPersistence === 'stateless'` 走预算重建与前缀缓存策略，而非假设上游保留状态。
   - **有状态平台但 `SendReceipt` 缺失 `sessionId`（P0 实证缺陷：`grok` 与 `ds-bot`）**：`GrokBotAdapter.sendMessage()`（`src/adapters/grokbot/GrokBotAdapter.ts:590,695`）与 `DsBotAdapter.sendMessage()`（`src/adapters/dsbot/DsBotAdapter.ts:432-436`）均未在 `SendReceipt` 中返回 `sessionId`，且 `roomStore.ts:1231-1262` 未为 Grok 预调用 `StartFreshGrokBotConversation`。这导致 `roomStore.ts:1723-1727` 的 `hasSession` 恒为 `false`、`cursor` 每轮归零重发。
   - **会话轮换（`sessionRotated`）真实存在**：`hermesClient.ts:1649-1651` 在服务端返回 `404 session_not_found` 时会自动重建会话，`roomStore.ts:1215,1726` 通过比对 `requestedSessionId !== finalSessionId` 触发 `sessionRotated` 并重置 `cursor = 0`。
3. **跨 Bot 委派（Dot → Grok / Muse / Gemini / Gemini-Web）可行性定论**：
   - **仅 3 个平台经源码验证具备原生外部 MCP 客户端能力**：`dot`（ChatGPT/Dot Developer Mode Custom MCP Connector）、`grok`（Custom MCP / OAuth / Elicitation 协议）与 `hermes`（`mcp_servers` YAML + `hub.ts:1194-1262`）。
   - **`meta-muse`、`gemini`（API Key）、`gemini-web` 均未具备原生外部 MCP 客户端**：
     - `Dot → Grok`：**已验证支持**（通过现有 `dispatchServer.ts` + `dispatchGrok.ts` 即可闭环）。
     - `Dot → Gemini (API Key)` / `Dot → Meta Muse` / `Dot → Gemini Web`：**需显式桥接**——只需把 `dispatchServer.ts` / `dispatchIpc.ts` 的目标路由从 `Grok-only` 抽象为按 `PlatformId` 分发的执行器（`gemini` 直接复用 `isolatedGeminiComplete`，`meta-muse` 复用 `session.start` + `chat.stream`，`gemini-web` 走新建 `sessionId: undefined` 对话）。
     - 反向（由 `Muse / Gemini / Gemini-Web` 主动发起跨 Bot 委派）：**原生不支持**，必须由 BotArk 独立 Hub 提供显式桥接（用户指令路由 / UI 快捷委派 / Gemini API 函数调用宿主循环），绝不伪装原生自动互通。
4. **Telegram 官方 Bot-to-Bot 通讯定位**：经核实仅适用于双向在 `@BotFather` 启用该模式的自控 Telegram Bot；Dot/Muse/Grok/Gemini 等官方账号均无对应官方 Telegram 身份，且隐私边界禁止将私聊迁移至第三方云消息系统。**结论：以 BotArk 独立 Hub 为核心，Telegram Bot-to-Bot 仅可作为用户显式授权的可选外部桥接通道。**

---

## 2. 全 14 平台能力与合规总览矩阵

> 图例：`✅` 已验证支持 ｜ `⚠️` 受限/需显式桥接或降级 ｜ `❌` 不支持

| Platform ID | 私聊 | 群聊 (`room`) | 会话持久性 (`sessionPersistence`) | 返回稳定 `sessionId` | 流式输出 (`message_delta`) | 取消 (`AbortSignal`) | 原生引用 (`replyToId`) | 附件/媒体 | 工具/审批 (`approvals`) | 隔离委派 (`isolatedDelegation`) | 原生 MCP 客户端 (`mcpClientNative`) | 认证方式 (`authMode`) |
| :--- | :---: | :---: | :--- | :---: | :---: | :--- | :---: | :--- | :---: | :--- | :---: | :--- |
| `antigravity` | ✅ | ✅ | `stateful` | ✅ (`cascadeId`) | ✅ | ✅ 服务端中断 (`CancelCascade`) | ❌ | ❌ 未透传 | ⚠️ 仅提示网页审批 | ⚠️ `fresh-session` (`StartCascade`) | ❌ 未验证 | `browser-session` (Google 1P) |
| `meta-muse` | ✅ | ✅ | `stateful` | ✅ (`session_id`) | ✅ | ✅ 服务端中断 (`chat.stop_turn`) | ❌ | ✅ 全类型 (`file_ref`/内联) | ✅ `egress.approvals` | ⚠️ `fresh-session` (`session.start`) | ❌ 未验证（私有 connectors） | `browser-session` (`hatch_sess` + Noise) |
| `grok` | ✅ | ✅ | `stateful` | ❌ **缺口**（见 §3.3） | ⚠️ 经 IPC 事件 | ✅ 服务端中断 (`InterruptGrokBotAgentRun`) | ✅ **唯一支持** | ✅ 全类型 | ✅ `listApprovals`/`decideApproval` | ⚠️ `fresh-session` (`StartFreshGrokBotConversation`) | ✅ 协议支持 Custom MCP | `oauth-pkce` (Sand PKCE / Cookie 回退) |
| `dot` | ✅ | ✅ | `stateful` | ✅ (`roomId`/`threadId`) | ✅ | ✅ 服务端中断 (`cancelTurn`/`pause`) | ❌ | ✅ 全类型 (`/files`) | ❌ 未接线审批卡 | ❌ `none`（Calpico 固定单房间） | ✅ ChatGPT Custom MCP | `hybrid-oauth-or-browser` (OpenAI OAuth/Web/AT-RT) |
| `hark` | ✅ | ⚠️ `refusesRoomFrame` | `stateful` | ✅ (`conversationId`) | ✅ + 轮询兜底 | ✅ 服务端中断 (`pause-agent`/`stop-tool`) | ❌ | ✅ 全类型 | ❌ 仅展示工具调用 | ⚠️ `fresh-session` (`createConversation`) | ❌（改走 `WorkspacePortal`） | `browser-session` (Google better-auth) |
| `gemini` | ✅ | ✅ | `stateless` | ❌ 本地模拟 ID | ✅ SSE | ✅ 中止 HTTP 流 | ❌ | ✅ 多模态 | ❌（仅 `google_search`/Thinking） | ✅ `ephemeral-stateless` (`isolatedGeminiComplete`) | ❌（原始 REST API） | `api-key` (AI Studio Key) |
| `qwen` | ✅ | ✅ | `stateless` | ❌ 本地模拟 ID | ✅ SSE | ✅ 中止 HTTP 流 | ❌ | ❌ 显式拒绝 | ❌ | ✅ `ephemeral-stateless` (`isolatedQwenComplete`) | ❌（OpenAI 兼容 API） | `api-key` (DashScope Key) |
| `doubao` | ✅ | ✅ | `stateless` | ❌ 本地模拟 ID | ✅ SSE | ✅ 中止 HTTP 流 | ❌ | ❌ 显式拒绝 | ❌ | ✅ `ephemeral-stateless` (`isolatedDoubaoComplete`) | ❌（OpenAI 兼容 API） | `api-key` (火山方舟 Ark Key) |
| `gemini-web` | ✅ | ✅ | `stateful` | ✅ (`c_id`) | ✅ `StreamGenerate` | ⚠️ 仅中止本地流（无远端 cancel RPC） | ❌ | ⚠️ 仅图片 (`PNG/JPEG/WebP/GIF`) | ❌（仅展示云端工具/Thinking） | ⚠️ `fresh-session` (空 `sessionId` 新建对话) | ❌（消费级网页 UI） | `browser-session` (Google Cookies + `OSID`) |
| `hermes` | ✅ | ✅ | `stateful`（可 `sessionRotated`） | ✅ (`sessionId`/`sessionKey`) | ✅ SSE | ✅ 服务端中断 (`stopRun`) | ❌ | ✅ 全类型 | ✅ 命令审批 (`approval.request`) | ⚠️ `fresh-session` (`createHermesSession`) | ✅ `mcp_servers` YAML (`hub.ts`) | `local-gateway-token` (Bearer `API_SERVER_KEY`) |
| `cue` | ✅ | ✅ | `stateful` | ✅ (`sessionUid`/`taskId`) | ✅ 原生 / ⚠️ OpenAPI 轮询 | ✅ 服务端中断 (`stopRun`) | ❌ | ✅ 全类型 | ✅ `approve` RPC | ❌ `none`（OpenAPI 默认落回 `IM_TASK`） | ❌ 未验证 | `hybrid-apikey-or-browser` (Manus Cookie / OpenAPI Key) |
| `ds-bot` | ✅ | ✅ | `stateful` | ❌ **缺口**（见 §3.12） | ✅ Channel/Relay / ⚠️ MCP 轮询 | ✅ 服务端中断 (`stopRun`) | ❌ | ✅ 全类型 | ✅ `decideApproval` | ❌ `none`（固定目标 Bot/群通道） | ❌（仅作 MCP Server 被调用） | `local-gateway-token` (Cookie/Noise/MCP Bearer) |
| `today` | ✅ | ❌ 禁用 | `stateful` | ✅ (`threadId`) | ❌ 1.5s 轮询 | ⚠️ 仅中止本地轮询（无远端 cancel） | ❌ | ❌ 未实现 | ❌ | ❌ `none`（个人固定线程 + 主动推送） | ❌ | `desktop-credential-import` (OAuth 桌面凭据导入) |
| `orca` | ✅ | ❌ 禁用 | `stateful` | ✅ (`orca_session_id`) | ❌ CLI `wait`+`read` | ✅ 终止 CLI 子进程 (`stopRun`) | ❌ | ❌ 显式拒绝 | ❌（留在 Orca App） | ❌ `none`（污染个人 Home Chat） | ❌ 未暴露 | `local-cli` (本机 `orca` CLI) |

---

## 3. 全 14 平台逐一源码证据与合规审计

### 3.1 `antigravity`（Google Antigravity Cloud Agents）
- **私聊 / 群聊**：均支持（`src/renderer/src/rooms/model.ts:434-436`）。
- **会话持久性**：`stateful`。首次调用 `StartCascade`、后续调用 `SendUserCascadeMessage` 复用稳定 `cascadeId`（`src/main/antigravity/antigravityClient.ts:621-674`），并在 `SendReceipt.sessionId` 返回（`src/adapters/antigravity/AntigravityAdapter.ts:363`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`StreamAgentStateUpdates` 实时推送 `message_delta`（`AntigravityAdapter.ts:102-110`、`antigravityClient.ts:774`）。
  - 取消：`AbortSignal` 触发 `bridge.cancelRun` → `CancelCascade` RPC（`AntigravityAdapter.ts:329-335`、`antigravityClient.ts:137-141`、`src/renderer/src/store/platformCancel.ts:57-58`）。
  - 引用：`❌` 未透传 `replyToId`/`replyQuote`（`AntigravityAdapter.ts:346-352`）。
  - 附件：`❌` `sendMessage` 载荷未包含 `attachments`（`AntigravityAdapter.ts:346-352`）。
  - 工具/审批：`⚠️` 可接收 `tools` 与 `activityCode === 'needs_approval'`（`AntigravityAdapter.ts:78-80`、`antigravityClient.ts:739`），但未实现 `listApprovals`/`decideApproval`，需降级至 Antigravity Web 端确认。
  - 隔离执行：PeerSync `isolatedRun` 显式拒绝（`src/main/peersync/isolated-adapters.ts:16`），但空 `sessionId` 可通过 `StartCascade` 开新云端会话（`fresh-session`）。
- **认证与合规边界**：Electron 隔离 Partition 内完成 Google 第一方登录 + `SAPISIDHASH` 签名请求 `aicode.clients6.google.com`（`AntigravityAdapter.ts:32-36`、`antigravityClient.ts`）。Cookie 仅驻留本地隔离 Partition，不得外传。

### 3.2 `meta-muse`（Meta Muse）
- **私聊 / 群聊**：均支持（`model.ts:435`、`roomStore.ts:1177-1188,1245-1261`）。
- **会话持久性**：`stateful`。群聊入房前先尝试 `muse.startSession`（`session.start`，`src/main/muse/museSessionManager.ts:2053`、`roomStore.ts:1245-1261`），失败时降级由 `chat.stream` 分配并在 `SendReceipt.sessionId` 返回 `session_id`（`src/adapters/meta-muse/adapter.ts:520-523`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`chat.stream` 经原生 Noise-XX 网关（`wss://hatch.metaaivm.com/v1/noise`，`src/main/muse-native/gateway.ts:2-3`）或 WebContentsView Hook 实时推送 `message_delta`（`meta-muse/adapter.ts:212-222`）。
  - 取消：`AbortSignal` 调用 `chat.stop_turn` RPC（`meta-muse/adapter.ts:494-500`、`platformCancel.ts:5-6`）。
  - 引用：`❌` 未透传 `replyToId`/`replyQuote`（`meta-muse/adapter.ts:442-449`）。
  - 附件：`✅` 支持图片内联、小文件内联及大文件（≥10MiB / 视频 ≥60MiB）上传为 `file_ref`（`meta-muse/adapter.ts:58-97`）。
  - 工具/审批：`✅` 完整实现 `listApprovals`（`egress.approvals`）、`decideApproval`（`egress.approval.decide`）、`listConnectors`（`connectors.list`）及选项卡片 `selectOptionWidget`（`meta-muse/adapter.ts:547-715`）。
  - 隔离执行：PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:24`），但可通过 `session.start` 分配独立隔离会话（`fresh-session`，仍共享账号级连接器与工作区文件，需谨慎控制委派上下文）。
- **认证与合规边界**：独立账号 Partition 浏览器登录（`hatch_sess` Cookie 校验，`museSessionManager.ts:2207-2470`）+ 本地 Noise-XX 传输。禁止导出 Cookie 到云端或绕过 `egress.approvals` 审批机制。

### 3.3 `grok`（Grok Bot / xAI Sand）
- **私聊 / 群聊**：均支持（`model.ts:435`、`roomStore.ts:1167-1176`）。
- **会话持久性（RHEA-914 / RHEA-919 / RHEA-937 实证更正）**：协议层面为 `stateful`，但真机已证实上游 `StartFreshGrokBotConversation` 返回 `HTTP 400 failed_precondition`（`"Reset is not available for this conversation."`），且 `ListGrokBotAgentSessions` 对主会话返回 `{}`，因此 Grok **不支持独立隔离会话或会话轮转**（`canRotateSession: false`、`isolatedDelegation: 'none'`、`returnsStableSessionId: false`、`supportsStatefulCursor('grok') === false`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`⚠️` 主进程通过 ConnectRPC `WatchGrokBotTranscripts` 推送 `grok.onEvent` 流式帧，`roomStore.ts:1167-1176` 直接监听 IPC；但 `GrokBotAdapter` 本身未向 `AdapterEvent` 转发 `message_delta`（`GrokBotAdapter.ts:293-301`）。
  - 取消：`AbortSignal` 中断 watch 等待，`platformCancel.ts:7-19` 调用 `InterruptGrokBotAgentRun`（`GrokBotAdapter.ts:601-603`）；主会话跨端直聊取消时需告知用户 Grok 可能仍会完成并保留该条消息。
  - 引用：`✅` 本地直聊原生支持 `replyToId` / `replyQuote`（`GrokBotAdapter.ts:639`、`grokRpc.ts:784-785`、`connectClient.ts:516-528`）；Hub 主会话跨端直聊为遵守零静默注入不将引用摘录写入官方对话。
  - 附件：`✅` 支持 `dataBase64` 附件列表（`GrokBotAdapter.ts:633-639`）。
  - 工具/审批：`✅` 完整实现 `listApprovals` / `decideApproval` / `selectOptionWidget` / `grok_form`（`GrokBotAdapter.ts:709-825`）。
  - 隔离执行：PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:21`）；`dispatchGrok.ts` 与 `grokRelay.ts` 已对隔离新会话/自动化 MCP 委派 fail-closed 拒绝（零 `StartFresh` 调用）。跨端直聊仅支持按方案 B 逐 Bot 显式授权后的本人官方主会话直聊（`sessionKind: 'main'`、`owner_only`、仅本人手动发送）。
- **原生 MCP 客户端**：`✅` Grok Bot 协议原生支持自定义 MCP 服务器、OAuth 回调与 MCP Elicitation 表单（`connectClient.ts:506,536` `renders_mcp_elicitation_forms: true`；`docs/grokbot-protocol/protocol.md:75,125-128`；`docs/grokbot-protocol/samples/grokbot_service_methods_full.json:663-1200` `GetGrokBotAgentCustomMcp` / `UpdateGrokBotAgentCustomMcp`）。
- **认证与合规边界**：官方 Sand OAuth PKCE 登录与 `/oauth/token` 刷新（`src/main/grok/grokSandAuth.ts:3,65,598-612`），凭据加密存本地 `safeStorage`，渲染进程不接触明文 Bearer Token（`GrokBotAdapter.ts:386`）。

### 3.4 `dot`（OpenAI Dot / `chatgpt.com/dots`）
- **私聊 / 群聊**：均支持（`model.ts:435`）。
- **会话持久性**：`stateful`。Calpico 模式返回 `roomId`，原生 Codex App-Server 模式返回 `threadId`，均写入 `SendReceipt.sessionId`（`src/adapters/dot/DotAdapter.ts:505-509`、`src/main/dot/dotClient.ts:316-324`）。注意：Calpico 模式下每个 Dot Profile 仅绑定一个持久 `messagingRoomId`（`docs/dot/protocol.md:50-65`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` Celsius WebSocket + Room Live SSE / Codex App-Server WS (`item/agentMessage/delta`) 推送 `message_delta`（`DotAdapter.ts:124-134`、`docs/dot/protocol.md:67-95`）。
  - 取消：`✅` `AbortSignal` 触发 `cancelTurn` RPC（原生 `turn/interrupt` 或 Calpico `runtime/pause`，`DotAdapter.ts:413-420`、`dotClient.ts:500-530`、`platformCancel.ts:42-48`）。
  - 引用：`❌` 未透传 `replyToId`/`replyQuote`（`DotAdapter.ts:375-387`）。
  - 附件：`✅` 经 `/backend-api/files` 预上传后随消息发送（`DotAdapter.ts:380-386`、`dotClient.ts:857-948`）。
  - 工具/审批：`❌` 可接收 `tools`/`richWidgets`/`media`，但未实现 `listApprovals`/`decideApproval`（`DotAdapter.ts:124-185`）。
  - 隔离执行：`❌ none`。PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:18`），且默认 Calpico 模式为单一固定房间，无低成本无历史隔离调用。
- **原生 MCP 客户端**：`✅` ChatGPT / Dot 原生支持在 Developer Mode 添加标准 Streamable HTTP + Bearer/OAuth 自定义 MCP 连接器，这正是 BotArk 当前 `dispatchServer.ts` 对接 Dot 的唯一正式通道（`docs/dispatch-mcp/README.md:77-83`、`src/main/mcp/dispatchIpc.ts:512-529`）。
- **认证与合规边界**：支持 OpenAI OAuth 2.0 PKCE (`/oauth/token`)、独立 Partition 浏览器提取 `/api/auth/session` 或导入 `AT`/`RT`（`src/main/dot/dotAuth.ts:20,589-614,811-860`）。严禁将 OpenAI 会话凭据上传至非本地服务或绕过官方权限。

### 3.5 `hark`（Hark / `app.hark.com`）
- **私聊 / 群聊**：私聊 `✅`；群聊 `⚠️` 受限支持——`refusesRoomFrame('hark') === true`（`src/renderer/src/rooms/model.ts:425-427`）。Hark 平台策略会直接拒绝多 Agent 群聊框架和外部 `[TOOL]` 协议，因此非协调者角色下 `turnPrompt` 会自动降级为普通助手提示词（`model.ts:459-473`），并用加固版 `WorkspacePortal` 替代 `[TOOL]`（`roomStore.ts:1270-1281`、`src/main/mcp/workspacePortal.ts:23-28`）。
- **会话持久性**：`stateful`。群聊入房前先调用 `createConversation` 创建独立项目对话并返回 `conversationId`（`roomStore.ts:1231-1244`、`src/adapters/hark/HarkAdapter.ts:413`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` 接收 `HarkMainEvent` `stream` → `message_delta`，并带 `pollReply` 与 `conversationSnapshot` 兜底（`HarkAdapter.ts:81-96,323-387`）。
  - 取消：`✅` `AbortSignal` 中断轮询，`platformCancel.ts:20-41` 调用 `POST /messages/pause-agent` 与 `POST /messages/stop-tool`。
  - 引用：`❌` 未透传 `replyToId`/`replyQuote`（`HarkAdapter.ts:281-293`）。
  - 附件：`✅` 支持 `attachments` 上传（`HarkAdapter.ts:287-292`、`src/main/hark/harkClient.ts:754-774`）。
  - 工具/审批：`❌` 仅展示 `toolCalls`/`richWidgets`/`media`，无审批卡片接口。
  - 隔离执行：PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:22`），但支持 `createConversation` 创建独立项目对话（`fresh-session`）。
- **认证与合规边界**：隔离 Partition 内 Google `better-auth` Cookie 登录（`HarkAdapter.ts:40-41`、`harkClient.ts:415-464`），禁止日志打印 Cookie 或强行注入被平台政策禁止的 `[TOOL]` 协议。

### 3.6 `gemini`（Google Gemini API Key）
- **私聊 / 群聊**：均支持（`model.ts:435`）。
- **会话持久性**：**`stateless`**。官方 `generativelanguage.googleapis.com/v1beta/models/...:streamGenerateContent` 为无状态 REST API；`src/main/gemini/geminiClient.ts:206-208` 每次请求都从本地 `geminiStore` 读取 `getContents(accountId, sessionId)` 并在 `contents: [...history, user]` 中全量重发。虽然 `SendReceipt.sessionId` 返回本地分配的 `sessionId`（`src/adapters/gemini/adapter.ts:105`），但不代表上游保留状态，因此 `supportsStatefulCursor('gemini') === false`。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` SSE 流式推送 `message_delta` 及 `thoughtTools`（`gemini/adapter.ts:79-83`）。
  - 取消：`✅` `AbortSignal` → `cancelChat` 精确中止对应 `requestId` 的 HTTP 请求（`gemini/adapter.ts:84-85`、`geminiClient.ts:22-28`、`roomStore.ts:1221-1222`）。
  - 引用：`❌` 无原生协议字段（需由上下文编译器在 prompt 中显式注入引用文本）。
  - 附件：`✅` 原生透传多模态 `attachments`（`gemini/adapter.ts:98`）。
  - 工具/审批：`❌` 仅可选开启 `google_search` Grounding（`geminiClient.ts:215`），无外部审批或 MCP 运行时。
  - 隔离执行：`✅ ephemeral-stateless`（`ISOLATED_PLATFORMS` 之一，`isolated-adapters.ts:13,115-117`、`geminiClient.ts:159-172` `isolatedGeminiComplete`——强制禁止历史、禁止附件、禁止系统指令、禁止工具、`sessionId: ''`）。
- **认证与合规边界**：官方 AI Studio API Key（`x-goog-api-key` 请求头，`geminiClient.ts:37`），密钥经 `safeStorage` 加密存于 `internal.gemini.*`。

### 3.7 `qwen`（Alibaba DashScope Qwen API Key）
- **私聊 / 群聊**：均支持（`model.ts:435`）。
- **会话持久性**：**`stateless`**。DashScope OpenAI 兼容接口（`dashscope.aliyuncs.com` / `dashscope-intl.aliyuncs.com`，`src/main/qwen/qwenClient.ts:22-25`）为无状态 HTTP API；`qwenClient.ts:165` 每次本地读取 `getContents()` 全量重发。`supportsStatefulCursor('qwen') === false`。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` SSE 推送 `message_delta`（`src/adapters/qwen/adapter.ts:78-80`）。
  - 取消：`✅` `AbortSignal` → `cancelChat` 中止 HTTP 流（`qwen/adapter.ts:82-83`、`qwenClient.ts:27-34`）。
  - 引用：`❌`。
  - 附件：`❌` 显式抛出 `AdapterError('unsupported', 'Qwen chat does not accept attachments')`（`qwen/adapter.ts:64`）。
  - 工具/审批：`❌` 隔离模式下更显式拦截 `tools`/`functions`/`enable_search`（`qwenClient.ts:181-182`）。
  - 隔离执行：`✅ ephemeral-stateless`（`isolated-adapters.ts:13,104-107`、`qwenClient.ts:110-126` `isolatedQwenComplete`）。
- **认证与合规边界**：官方 DashScope API Key（`Authorization: Bearer`，`qwenClient.ts:77`），强制端点白名单校验 `assertOfficialChatUrl`（`qwenClient.ts:40-42`）。

### 3.8 `doubao`（火山方舟 Doubao API Key）
- **私聊 / 群聊**：均支持（`model.ts:435`）。
- **会话持久性**：**`stateless`**。火山方舟 OpenAI 兼容接口（`DOUBAO_CHAT_URL`，`src/main/doubao/doubaoClient.ts:5,63`）为无状态 API；`doubaoClient.ts:159` 每次本地读取 `getContents()` 全量重发。`supportsStatefulCursor('doubao') === false`。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` SSE 推送 `message_delta`（`src/adapters/doubao/adapter.ts:78-80`）。
  - 取消：`✅` `AbortSignal` → `cancelChat` 中止 HTTP 流（`doubao/adapter.ts:82-83`、`platformCancel.ts:53-54`）。
  - 引用：`❌`。
  - 附件：`❌` 显式抛出 `AdapterError('unsupported', 'Doubao chat does not accept attachments')`（`doubao/adapter.ts:64`）。
  - 工具/审批：`❌`。
  - 隔离执行：`✅ ephemeral-stateless`（`isolated-adapters.ts:13,109-113`、`doubaoClient.ts:104-115` `isolatedDoubaoComplete`）。
- **认证与合规边界**：官方火山方舟 API Key（`Authorization: Bearer`，`doubaoClient.ts:67`），加密存本地 Vault。

### 3.9 `gemini-web`（Google Gemini 网页版）
- **私聊 / 群聊**：均支持桌面端群聊（`model.ts:435`；注意移动端 companion 尚未解析 `'gemini-web'` 枚举，见 `docs/gemini-web/README.md:144-147`）。
- **会话持久性**：`stateful`。云端对话 ID `c_id`（及游标 `[c_id, r_id, rc_id]`）在 `SendReceipt.sessionId` 返回（`src/adapters/gemini-web/GeminiWebAdapter.ts:436`、`docs/gemini-web/README.md:88-90`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` `StreamGenerate` 分块流推送 `message_delta`（`GeminiWebAdapter.ts:146-157`）。
  - 取消：`⚠️ local-abort-only`。`AbortSignal` 调用 `cancelRun` 仅中止本地 HTTP 流与上传请求；Google 网页端无公开独立取消 RPC（`GeminiWebAdapter.ts:394-403`、`docs/gemini-web/README.md:142-143`）。
  - 引用：`❌` 未透传 `replyToId`/`replyQuote`。
  - 附件：`⚠️ images-only`（仅支持 `PNG/JPEG/WebP/GIF`、最多 10 张、单张 ≤20MiB、魔数校验后走 Scotty `content-push.googleapis.com/upload/`；PDF/文本/视频/SVG 在发送前即返回 `unsupported`，见 `GeminiWebAdapter.ts:343-347`、`docs/gemini-web/README.md:99-118,136-141`）。
  - 工具/审批：`❌` 仅解析展示云端 `tools`/`thought`/`richWidgets`，无审批或自定义外部 MCP 客户端。
  - 隔离执行：PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:20`），但传入 `sessionId: undefined` 可启动新的云端对话（`fresh-session`，仍绑定该 Google 账号与网页工具）。
- **认证与合规边界**：隔离 Partition Google Cookie（`.google.com` 的 `SID`/`__Secure-1PSID`/`SAPISID` + `gemini.google.com` host-only `OSID`）+ `SNlM0e` 反 CSRF Token（`geminiWebClient.ts:7,244-263`、`docs/gemini-web/README.md:33-52`）。Cookie 与签名头严禁写入日志或上传云端；且需注意其网页协议字段在无实号验证时可能随 Google 前端迭代变动（`docs/gemini-web/README.md:122-133`）。

### 3.10 `hermes`（Nous Hermes Agent）
- **私聊 / 群聊**：均支持（`model.ts:435`、`freshRoomSession` 为其生成独立 `hermesSessionKey`，`model.ts:38`、`roomStore.ts:1218-1219`）。
- **会话持久性**：`stateful`（**且已实证支持 `sessionRotated`**）。优先走原生 `/api/sessions/:id/chat/stream` 返回 `X-Hermes-Session-Id`（`src/main/hermes/hermesClient.ts:1212-1296`），服务端返回 `404 session_not_found` 时自动重建新会话（`hermesClient.ts:1649-1651`），在 `roomStore.ts:1215,1726` 触发 `sessionRotated` 并自动重置游标；不支持原生会话的旧网关降级走 `/v1/chat/completions` + `X-Hermes-Session-Key`（`hermesClient.ts:1454-1475,1659`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` SSE 推送 `message_delta`（`src/adapters/hermes/HermesAdapter.ts:135-145`）。
  - 取消：`✅` `AbortSignal` → `stopRun` RPC（`HermesAdapter.ts:313-315`、`hermesClient.ts:966-990`、`platformCancel.ts:55-62`）。
  - 引用：`❌`。
  - 附件：`✅` 支持图片与非图片附件（`HermesAdapter.ts:320-326`、`hermesClient.ts:296-306`）。
  - 工具/审批：`✅` 完整实现 `approval.request` 流事件、`listApprovals` 与 `decideApproval`（`HermesAdapter.ts:104-122,375-386`、`hermesClient.ts:953,1379`）。
  - 隔离执行：PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:23`），但支持 `createHermesSession` 或独立 `sessionKey`（`fresh-session`）。
- **原生 MCP 客户端**：`✅` 原生读取 `~/.hermes/config.yaml` 中 `mcp_servers`，且 `src/main/mcp/hub.ts:1194-1262` (`connectHermes`) 已实现将 BotArk 本地工作区 MCP 端点以 Streamable HTTP + Bearer Token 注入同机 Hermes 网关。
- **认证与合规边界**：自托管本机或远程网关 URL + 加密存储的 `API_SERVER_KEY` Bearer Token（`hermesClient.ts:122-128,586`）。Loopback MCP 仅限同机 `localhost`/`127.0.0.1`/`[::1]` 且修改 `config.yaml` 前须经人工确认（`hub.ts:1209-1237`）。

### 3.11 `cue`（Manus Cue）
- **私聊 / 群聊**：均支持（`model.ts:435`、`src/adapters/cue/CueAdapter.ts:6-7`）。
- **会话持久性**：`stateful`。返回 `sessionId`（对应 `sessionUid` / `taskId`，`CueAdapter.ts:555-558,684`、`src/main/cue/cueClient.ts:112`、`src/main/cue/cueOpenApi.ts:281-293`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` 原生模式通过 WebSocket/IPC 推送 `message_delta`（`CueAdapter.ts:201-212`）；OpenAPI 模式降级为 `watchUntilReply` 轮询（`CueAdapter.ts:563-623`）。
  - 取消：`✅` `AbortSignal` → `stopRun` RPC / `stopCueOpenApiTask`（`CueAdapter.ts:482-492`、`cueOpenApi.ts:232-238`、`platformCancel.ts:61-71`）。
  - 引用：`❌`。
  - 附件：`✅` 校验 `dataBase64` 后透传（`CueAdapter.ts:489-511`、`cueOpenApi.ts:146,317`）。
  - 工具/审批：`✅` 实现 `listApprovals` 与 `decideApproval`（`CueAdapter.ts:736-757`）。
  - 隔离执行：`❌ none`。PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:17`）；OpenAPI 路径在未指定 `sessionId` 时默认落回共享 `IM_TASK`（`cueOpenApi.ts:286`），存在串话风险。
- **认证与合规边界**：支持隔离 Partition 浏览器 Cookie 登录或 Manus OpenAPI Key（`x-manus-api-key` / `Authorization: Bearer`，`cueClient.ts:231-238`、`cueOpenApi.ts:106-112`）。

### 3.12 `ds-bot`（DeepSeek Harness / `Fei-Craft/DS-Bot`）
- **私聊 / 群聊**：均支持（`model.ts:435`），且自动展开 DS-Bot 实例下的单个 Bot 与群聊目标（`src/adapters/dsbot/DsBotAdapter.ts:82-90`）。
- **会话持久性**：服务端目标通道为 `stateful`，但存在 **P0 实证实现缺口**：`DsBotAdapter.sendMessage()`（`DsBotAdapter.ts:432-436`）返回的 `SendReceipt` **不包含 `sessionId`**，导致在 BotArk 本地协作群聊中 `roomStore.ts:1723` 的 `hasSession` 为 `false`、`cursor` 每轮归零。注册表中标记为 `sessionPersistence: 'stateful'`、`returnsStableSessionId: false`。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`✅` `channel` 模式（HTTP + `/api/bot/feed` SSE）与 `relay` 模式（Noise_IK_25519_ChaChaPoly_SHA256 E2EE 中继）支持实时 `message_delta`（`DsBotAdapter.ts:175-184`、`src/main/dsbot/dsBotClient.ts:4-7,526-630`）；`mcp` 模式降级为 `wait_for_reply` 轮询（`dsBotClient.ts:1232-1275`）。
  - 取消：`✅` `AbortSignal` → `stopRun` RPC（`DsBotAdapter.ts:391-393`、`platformCancel.ts:72-80`）。
  - 引用：`❌`。
  - 附件：`✅` 支持 `dataBase64` 附件（`DsBotAdapter.ts:409-415`、`dsBotClient.ts:1298`）。
  - 工具/审批：`✅` 实现 `listApprovals`（`listWaiting`）与 `decideApproval`（`DsBotAdapter.ts:343-358`）。
  - 隔离执行：`❌ none`。PeerSync `isolatedRun` 显式拒绝（`isolated-adapters.ts:19`），消息均写入指定目标 Bot/群的持久通道。
- **MCP 方向区分**：DS-Bot 在 `mcp` 模式下是作为 **MCP Server**（`POST /mcp`，Bearer Token）被 BotArk 调用（`dsBotClient.ts:7,356-424`），而非经源码验证可主动连接 BotArk Dispatch 的外部 MCP 客户端（`mcpClientNative: false`）。
- **认证与合规边界**：支持 DSH Token 换取签名 Cookie、E2EE Noise 配对 URI 或 MCP Bearer Token，均加密存本地，严禁暴露给未授权第三方。

### 3.13 `today`（Today / `today.ai`）
- **私聊 / 群聊**：私聊 `✅`；群聊 **`❌` 显式禁用**（`src/renderer/src/rooms/model.ts:435`）。原因：Today 维护个人粘性线程并后台每 15 秒轮询全账号主动推送消息（`src/adapters/today/TodayAdapter.ts:292-360`）。
- **会话持久性**：`stateful`（粘性个人 `threadId`，`POST /v1/messages` 返回并持久化在账号记录上，`TodayAdapter.ts:175,244`、`src/main/today/todayClient.ts:442-445`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`❌` 无 `message_delta`，通过 `GET /v1/messages?threadId=...` 每 1.5s 轮询至 `isFinal`（`TodayAdapter.ts:16,192-246`）。
  - 取消：`⚠️ local-abort-only`。`AbortSignal` 仅中止本地轮询等待，无远端取消接口（`TodayAdapter.ts:195,248`、`platformCancel.ts:81-82`）。
  - 引用 / 附件 / 工具审批：`❌` 均未实现。
  - 隔离执行：`❌ none`（`isolated-adapters.ts:26`）。
- **认证与合规边界**：从本机 Today 桌面端凭据文件（`~/.config/today/credentials.<hash>.json`）导入 OAuth `accessToken`/`refreshCredential` 至本地加密 Vault 并走 `/api/auth/oauth2/token` 刷新（`todayClient.ts:24-30,158-360`）。仅限本机用户自愿导入，严禁上传或跨账号复用。

### 3.14 `orca`（Orca / `orca.dev`）
- **私聊 / 群聊**：私聊 `✅`；群聊 **`❌` 显式禁用**（`src/renderer/src/rooms/model.ts:429-436`）。原因：Orca CLI 面向用户单一的个人 Home Chat，注入多 Agent 群聊上下文与 `[TOOL]` 会污染用户的个人 Home 对话。
- **会话持久性**：`stateful`（绑定宿主机 `orca_session_id:<id>`，`src/adapters/orca/OrcaAdapter.ts:303`、`src/main/orca/orcaClient.ts:782-783`）。
- **流式 / 取消 / 引用 / 附件 / 工具审批**：
  - 流式：`❌` 依次执行 `orca agent send` → `orca agent wait` → `orca agent read`，仅在完成时发射最终 `message`（`OrcaAdapter.ts:116-131`、`orcaClient.ts:797-835`）。
  - 取消：`✅` `AbortSignal` → `stopRun` 终止子进程（`OrcaAdapter.ts:282-284`、`platformCancel.ts:83-91`）。
  - 引用：`❌`。
  - 附件：`❌` 显式拒绝（`OrcaAdapter.ts:255-256`）。
  - 工具/审批：`❌` 审批项保留在 Orca 官方 App 内，CLI 未暴露（`OrcaAdapter.ts:40-44`）。
  - 隔离执行：`❌ none`（`isolated-adapters.ts:25`）。
- **认证与合规边界**：直接调用本机已登录的 `orca` CLI（且限制消息不得以 `--` 开头或含 `\0` 以防参数注入，`orcaClient.ts:773-778`）。

---

## 4. 核心场景可行性审计：Dot 私聊委派 Grok / Meta Muse / Gemini / Gemini Web

### 4.1 五大核心平台能力对比（委派发起方 vs 被委派目标方）

| 平台 | 作为**发起方**（原生调外部 MCP） | 作为**被委派目标方**（独立隔离会话） | 现状结论 |
| :--- | :--- | :--- | :--- |
| **Dot** | ✅ **已验证支持**（ChatGPT / Dot Developer Mode Custom MCP Connector，Streamable HTTP + Bearer/OAuth，`docs/dispatch-mcp/README.md:77-83`） | ❌ Calpico 默认单房间，无低成本无历史隔离调用；仅原生 Codex 模式有 `thread/start` | **最适合作为外部 MCP 发起方**；作为被委派方需显式会话隔离设计 |
| **Grok Bot** | ✅ 协议原生支持 Custom MCP（`GetGrokBotAgentCustomMcp` / `UpdateGrokBotAgentCustomMcp`，但 BotArk UI 尚未接线配置） | ❌ **不支持独立隔离会话（RHEA-914 / RHEA-919 实证更正）**：上游 `StartFreshGrokBotConversation` 返回 `400 failed_precondition`，`dispatchGrok.ts` 已在调用前 fail-closed 拒绝（零 `StartFresh`），不可作为自动/MCP 隔离委派目标 | **仅支持逐 Bot 显式授权的本人主会话跨端直聊，不作为后台/MCP 被委派目标** |
| **Meta Muse** | ❌ **不支持 / 未验证**（仅有私有 `connectors.list`，无标准外部 MCP 客户端） | ⚠️ **需显式桥接**：支持 `session.start` + `chat.stream` 开独立会话（`museSessionManager.ts:2053`），但需补齐主进程无渲染器直调路径并处理 `egress.approvals` | **`Dot → Muse` 可行，需扩展 `dispatchServer` 执行器** |
| **Gemini (API Key)** | ❌ **不支持**（纯无状态 REST API，非 MCP 宿主） | ✅ **最洁净的隔离目标**：已有 `isolatedGeminiComplete`（零历史、零工具、零附件、`AbortSignal` 可取消，`geminiClient.ts:159-172`） | **`Dot → Gemini` 改造成本最低，立即可桥接** |
| **Gemini Web** | ❌ **不支持**（消费级网页 UI，仅支持 Gems 与 Google 关联服务） | ⚠️ **需显式桥接**：主进程 `geminiWebClient.ts` 传 `sessionId: undefined` 可开新云端对话，但依赖有效 Google Cookie 且取消仅中止本地流、无远端中断 RPC | **`Dot → Gemini Web` 可降级支持，需明确登录态失效与无远端取消限制** |

### 4.2 当前 `dispatchServer.ts` 为何仅支持 Grok？（源码精确耦合点）

审计 `src/main/mcp/dispatchServer.ts`、`src/main/mcp/dispatchIpc.ts`、`src/main/mcp/dispatchGrok.ts` 与 `src/shared/dispatchMcp.ts` 后发现：**`dispatchServer.ts` 本身的核心协议层几乎是平台无关的**，真正的 Grok 强耦合集中在 4 处：

1. **目标模型缺失 `platformId`**：`DispatchAgentTarget`（`src/shared/dispatchMcp.ts:22-25`）只有 `{ accountId, agentId }`，无法区分不同平台的账号和执行器；`canonicalDispatchAgentId`（`dispatchServer.ts:345-347`）编码为 `${accountId}:${agentId}`，缺少平台命名空间。
2. **账号与 Agent 枚举硬编码 Grok**：`dispatchIpc.ts:14,550-555,895` 直接调用 `listGrokAccountIds()` 与 `listGrokAgentsForAccounts()`，且账号清理逻辑（`dispatchIpc.ts:859`）仅监听 Grok 账号删除。
3. **任务执行器硬编码 Grok**：`dispatchIpc.ts:672-673` 将 `dispatchServer` 的 `listAgents` 和 `runTask` 依赖写死为 `listAllowedAgents`（Grok）和 `runDelegatedGrokTask`（`dispatchGrok.ts:59-135`）。
4. **工具文案与确认弹窗硬编码 Grok**：`dispatchServer.ts:55-68` 与 `dispatchIpc.ts:512-529,595-600` 的工具描述和确认对话框文案均假设目标为 Grok Bot。

### 4.3 将 `Dot → Grok` 扩展至 `Muse / Gemini / Gemini-Web` 的最小改造点

> 以下为架构审计与最小改造清单（具体委派运行时原型、护栏与合成测试归属 **RHEA-619** 独占范围，本 PR 不实现运行时代码）：

1. **扩展目标标识与能力查询**：将 `DispatchAgentTarget` 升级为 `{ platformId: PlatformId; accountId: string; agentId?: string }`（向后兼容旧数据默认 `platformId: 'grok'`），并用 `src/adapters/capabilities.ts` 的 `supportsDelegationTarget(platformId)` 过滤可暴露给外部委派的平台（自动排除 `orca`、`today`、`ds-bot`、`cue`、Calpico `dot` 等不具备隔离会话能力的平台）。
2. **在 `dispatchIpc.ts` 引入按 `platformId` 路由的 `DispatchExecutorRegistry`**：
   - **`grok`**：`runDelegatedGrokTask` 已按 RHEA-919 P1-9 fail-closed 禁用（上游 `StartFreshGrokBotConversation` 不可用，`isolatedDelegation: 'none'`），不接入自动/MCP 委派目标；跨端直聊走方案 B 逐 Bot 显式授权的官方主会话（`sessionKind: 'main'`）。
   - **`gemini`（以及 `qwen` / `doubao`）**：直接复用 `isolatedGeminiComplete(accountId, task, signal)`（`src/main/gemini/geminiClient.ts:159-167`）。**零渲染器依赖、零历史泄露、原生支持 `AbortSignal`、支持并行调用**，是最小改造样板。
   - **`meta-muse`**：主进程直接复用 `MuseSessionManager`（`session.start` 开独立会话 → `chat.stream` 收集回复 → 取消时调用 `chat.stop_turn`）。**必须处理的边界**：若 Muse 在委派期间触发 `egress.approvals`，需把审批卡片路由到 BotArk Decision Inbox，未获批准前不放行高风险外联；若账号离线/未登录，返回可恢复错误而非伪造结果。
   - **`gemini-web`**：主进程复用 `geminiWebClient.ts` 发送 `sessionId: undefined` 创建独立云端对话并返回文本结果。**必须声明的降级边界**：(a) Cookie 过期时明确返回 `not_authenticated` 并引导重登；(b) `AbortSignal` 仅中止本地流接收，无法保证远端立即停止生成；(c) 并发受限于同一账号的 Google 会话速率限制。
3. **保持并增强安全与防循环边界**：
   - 保持 `dispatchServer.ts` 现有的 per-token allowlist 交集、Decision Inbox 审批（`send` 默认 `Ask`）、60s 超时自动拒绝、`0600` 脱敏审计日志与即时撤销中止；
   - 委派层补充关联链 `trace_id / request_id`、最大委派深度/轮数/预算熔断与幂等去重（详见 RHEA-615 / RHEA-619 契约）。

### 4.4 无法原生互通时的合规显式桥接与降级方案

当用户从 **不支持原生外部 MCP 客户端** 的主对话 Bot（例如 `Meta Muse`、`Gemini Web`、`Gemini API`、`Hark`、`Antigravity`、`Cue`）发起“帮我问一下 Grok/Muse/Gemini”时，**严禁假定官方平台可自动互通，也严禁通过注入未授权脚本或篡改第三方页面绕过限制**。合规方案分三层降级：

| 场景 | 策略分类 | 合规实现方式与降级说明 |
| :--- | :--- | :--- |
| **主 Bot 支持原生 MCP**（`Dot` / `Grok` / `Hermes`） | **已验证支持（原生 MCP）** | 主 Bot 通过标准 Streamable HTTP + Bearer/OAuth 调用 BotArk Hub MCP（`list_agents` / `delegate_task` / `get_task_result`），经策略与审批后执行并返回带来源归属的结果。 |
| **主 Bot 为 API Key 模型**（`Gemini` / `Qwen` / `Doubao`） | **需显式桥接（Host Tool Calling）** | 由 BotArk Hub 作为标准 Function Calling / MCP Host，在受用户授权的会话中向模型声明显式委派工具，模型返回 tool_call 后经 BotArk 审批门禁执行，再将结果以带来源标记的 tool response 回填原线程。 |
| **主 Bot 为封闭云端/网页端且无 MCP**（`Meta Muse` / `Gemini Web` / `Hark` / `Antigravity` / `Cue` / `Today` / `Orca`） | **不支持原生互通 → UI/命令显式桥接** | 在 BotArk 客户端提供显式斜杠指令或“向好友委派”动作（如 `/ask @Grok ...` 或多选 Bot 并行比较卡片）：由**用户显式触发** Hub 发起独立委派会话，将可展开的原始回复与来源归属卡片插入原线程，再由用户选择是否将引用摘要发回主 Bot 继续讨论。**绝不伪装目标 Bot 在主 Bot 平台内原生发言，也绝不默认转发私聊全量历史。** |

---

## 5. 可选客户端/桥接调研：Telegram 官方 Bot-to-Bot 通讯可行性与边界评估

> **参考官方文档**：Telegram Bot API — *Bot-to-Bot Communication*（`https://core.telegram.org/api/bots/bot-to-bot`）

### 5.1 Telegram 官方 Bot-to-Bot 机制事实核查
1. **默认禁止、双向显式 Opt-in**：默认情况下 Telegram Bot 无法向其他 Bot 发消息或接收其他 Bot 的消息（触发 `USER_IS_BOT` / `USER_BOT_TO_BOT_DISABLED`）。参与通信的**发送方与接收方两个 Bot 都必须**由各自拥有者在 `@BotFather` 中显式开启 **Bot-to-Bot Communication Mode**。
2. **通讯范围**：
   - **私聊**：已开启模式的 Bot 可通过 `@username` 直接向另一个已开启模式的 Bot 发送消息。
   - **群聊**：接收方 Bot 若已开启该模式，且在群内拥有管理员权限或已在 `@BotFather` 关闭 Group Privacy Mode，可接收其他 Bot 发出的消息（无需显式 `@mention` 或 reply）。
3. **官方显式警告的风险与护栏要求**：Telegram 官方文档明确要求开发者自行实现**消息去重、按会话/Bot 限流、最大交互深度与超时熔断**，否则极易触发多 Bot 无限互回循环。

### 5.2 为什么 Telegram Bot-to-Bot **不能**作为 BotArk 核心架构？
1. **官方身份覆盖存在根本缺口（严禁错误假设）**：
   - OpenAI **Dot**、Meta **Muse**、xAI **Grok Bot**、Google **Gemini / Gemini Web / Antigravity**、**Hark**、**Cue**、**Today**、**Orca** 均**不提供**由官方运营且开启 Bot-to-Bot 模式的 Telegram Bot 身份。
   - 只有在用户自己通过 `@BotFather` 注册 Bot Token 的自托管/自建 Bot（例如 BotArk 自己的桥接 Bot、用户自部署的 Hermes/DS-Bot Telegram 通道、或自封装的 Gemini/Qwen/Doubao API Bot）才可能使用该接口。
2. **隐私与数据主权红线（严禁迁移私聊给第三方）**：
   - 若将 BotArk 私聊、群聊上下文、本地文件引用或跨 Bot 委派内容改由 Telegram 服务器中转，等价于将用户私密对话托管至第三方云通信平台，直接违背 BotArk 项目边界（本地优先、不默认上传私聊/密钥/敏感上下文）。
3. **缺乏 BotArk 必需的消息与上下文治理能力**：
   - Telegram 群聊对非 Privacy Mode / Admin Bot 为全员可见广播，无法原生实现 BotArk 的**四层上下文分离**与**逐消息、逐 Agent 可见性 ACL**；
   - 无法承载 BotArk 原生的 `sessionId` 游标续接、上下文透视、摘要溯源、SHA-256 绑定审批卡、版本化决策稿与 Multica 权威任务状态卡。

### 5.3 客观结论与合规适用定位
- **核心定位不变**：必须以 **BotArk 独立自部署 Hub** 作为统一会话、身份通讯录、上下文编译、权限审批与跨端同步的唯一核心。
- **Telegram 的唯一合规角色——可选外部客户端 / 显式桥接通道**：
  - 仅在用户主动配置自有 `@BotFather` Token 且显式授权范围的前提下，可作为 BotArk Hub 的**可选通知入口或外部 Bot 通道连接器**（例如：用户已有的自建 Telegram Bot 通过 Bot-to-Bot 模式与用户自建的 BotArk Hub Telegram 桥接 Bot 对话，或接收低噪音的 Multica 阻塞/完成高价值提醒）；
  - 必须复用 BotArk Hub 同一套**最小上下文裁剪、关联链防循环、审批门禁与审计日志**，绝不替代 Hub，绝不接管用户私聊主存储，绝不冒充 Dot/Muse/Grok/Gemini 官方身份。

---

## 6. P3 轻量并行评估：`src/main/mcp/hub.ts` 对接 Multica（MCP Streamable HTTP + OAuth）的最小缺口

> 按项目优先级，本节仅做最小可行性源码评估，不占用 P0 主精力开发 Multica 功能。

### 6.1 现有可复用基础（已验证存在）
- **标准 SDK 与传输层完备**：`package.json:45` 已引入 `@modelcontextprotocol/sdk@^1.32.2`；`src/main/mcp/hub.ts:973-1019` 已完整实现 `StreamableHTTPClientTransport`（含自动降级 SSE，且 `hub.ts:800-807` 明确遇到 `401/403` 时**不误降级**）、代理转发 `proxyFetch`（`hub.ts:785-797`）、超时控制、分页 `listTools`（`hub.ts:1024-1039`）与退出时 `terminateSession()`（`hub.ts:819-831`）。
- **审批与加密持久化基础已存在**：`hub.ts:471-485,546-581` 已具备工具调用前的人工确认弹窗与 SHA-256 摘要绑定记忆审批；`mcpStore.ts` 已加密持久化服务器配置与静态 `headers`。
- **结论**：若 Multica MCP 端点允许个人静态 Bearer Token，现有 `hub.ts` 无需改代码即可在 `transport: 'streamable-http'` 下直接连通并列出/调用工具。

### 6.2 对接标准 MCP Streamable HTTP + OAuth 的最小可行性缺口（4 项）
1. **缺少 `OAuthClientProvider` 接入（核心缺口）**：`hub.ts:987-997` 实例化 `StreamableHTTPClientTransport` 时仅传入 `{ requestInit: { headers }, fetch }`，未传入 SDK 已自带的 `authProvider`（`node_modules/@modelcontextprotocol/sdk/dist/esm/client/auth.js`）。因此尚不支持 RFC 9728 / RFC 8414 元数据发现、OAuth 2.1 + PKCE 浏览器授权回调以及 `401` 自动刷新 `refresh_token`。
2. **缺少 OAuth Token 生命周期与一键撤销存储**：`mcpStore.ts` 仅存静态 `headers` 键值，需在 `securityVault` 中增加按 `serverId` 隔离的 OAuth `access_token`/`refresh_token`/`expires_at`/granted `scopes` 存储与显式撤销接口。
3. **缺少写操作幂等键与读写分级提示**：`hub.ts:563-570` 的审批弹窗仅展示原始参数 JSON，尚未识别 MCP `ToolAnnotations`（区分只读读取项目/Issue 与写入创建 Issue）或注入幂等键（防止超时重试导致重复建单）。
4. **审批绑定桌面 `BrowserWindow`**：`hub.ts:471-485` 依赖 `dialog.showMessageBox(win, ...)`，未来迁入独立 Hub 或无头模式时需解耦为类似 `dispatchApprovals.ts` 的异步 Decision Inbox 审批接口。

---

## 7. 声明式能力注册表模块（`src/adapters/capabilities.ts`）说明

为避免 `roomStore`、独立 Hub 路由、上下文编译器（RHEA-615）和跨 Bot 委派模块（RHEA-619）继续通过散落的 `platform === 'orca'` / `platform === 'hark'` 硬编码判断平台行为，本 PR 新增零副作用、无 Electron/Node/DOM 依赖的声明式注册表：

- **`ADAPTER_CAPABILITIES`**：覆盖全部 14 个 `PlatformId` 的 `Readonly<Record<PlatformId, AdapterCapabilities>>`，所有字段均与本矩阵及源码行号一一对应。
- **`getAdapterCapabilities(platformId)`**：按 `PlatformId` 返回只读能力声明（运行时防御未知 ID）。
- **`supportsStatefulCursor(platformId)`**：仅当 `sessionPersistence === 'stateful' && returnsStableSessionId` 时返回 `true`，直接指导上下文编译器区分“有状态增量游标续接”与“无状态/缺口平台预算重建”（当前准确识别 `gemini`/`qwen`/`doubao` 为无状态，并诚实标记 `grok`/`ds-bot` 当前 `SendReceipt` 缺失 `sessionId` 缺口）。
- **`supportsDelegationTarget(platformId, opts?)`**：默认判断平台是否具备隔离/新建会话能力（排除会污染个人主线程的 `orca`/`today`/`ds-bot`/`cue`/Calpico `dot`）；传入 `{ requireEphemeralIsolation: true }` 时与 `src/main/peersync/isolated-adapters.ts` 的 `ISOLATED_PLATFORMS`（`gemini`/`qwen`/`doubao`）严格一致。
- **漂移防护单测（`src/adapters/capabilities.test.ts`）**：自动校验 `ADAPTER_CAPABILITIES` 与 `PLATFORMS`（`src/adapters/platforms.ts`）、`supportsCollabRooms`/`refusesRoomFrame`（`src/renderer/src/rooms/model.ts`）以及 `ISOLATED_PLATFORMS`（`src/main/peersync/isolated-adapters.ts`）保持 100% 对齐。
