# P1 跨 Provider 富交互消息能力矩阵与统一动作回传契约（RHEA-631）

> **冻结审计基线**：`lthero-big/botark` `main` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`（v0.27.0）  
> **上游协同基线**：
> - `RHEA-618`（PR #2）：`src/adapters/capabilities.ts`（14 平台适配器声明式能力注册表）
> - `RHEA-619`（PR #1）：跨 Bot 好友目录与私聊委派边界
> - `RHEA-621` / `RHEA-624`（PR #8）：移动端能力差异与安全门禁
> - `RHEA-625`（PR #9）：外部多 Bot MCP 委派契约
> - `RHEA-629`（PR #14）：`src/shared/hub/types.ts` 多 Hub `(hubId, accountId)` 隔离与状态机
> - `RHEA-616`（PR #13）：移动端优先（375/390px）统一标签与会话视觉体系

---

## 1. 背景与硬性工程边界

BotArk 的核心价值是保留并增强各 AI 平台的原生富交互消息（单选/多选建议、结构化表单、确认/拒绝审批、云浏览器/沙盒/凭据卡片、Artifact 卡片），**绝不把各 AI 的专属交互卡片粗暴降级为纯文本或 Markdown**，同时也**绝不伪造平台不支持的回传能力**。

### 硬红线（Non-Negotiables）
1. **原生能力优先，绝不伪造支持**：仅当平台源码已证实存在真实原生动作 RPC（如 `widgets.state.set`、`egress.approval.decide`、`answerMessagingCard`、`submitUserForm`、`submitSecret`、`respondWidget`、`decideApproval`）时，才标记为 `native_rpc`。
2. **禁止无条件将点击拼装为纯文本**：对于无原生回调协议的选项、按钮或未知卡片，严禁静默调用 `sendMessage(botId, label)` 冒充原生动作回传。必须明确标注为 `display_only` 或 `native_web_handoff`，保留**一键打开官方原生网页会话**入口。
3. **禁止绕过平台权限与审批边界**：敏感凭据、外部副作用、永久授权（`allow_always` / `deny_always`）、OAuth 外链跳转必须经过二次确认门禁与 `(hubId, accountId)` 作用域校验。
4. **严格 Schema / Allowlist 与零脚本执行**：禁止执行任意 `<script>`、内联事件（`onclick=`/`onerror=`）、`javascript:` / `data:text/html` / `file://` URL 或不受信任的 `<iframe>` 渲染；未知卡片必须安全降级为 `fallbackMode: 'safe_card_with_native_link'` 并保留 `rawPayloadRef`。
5. **保留原版 v0.27.0 全部既有能力（AC-7 回归门禁）**：本阶段为增量模块与可复用协议/组件交付，不删除、不隐藏 `SessionInteractiveCard.tsx`、`ApprovalCard.tsx`、`DsBotSecretCard.tsx`、`MessageBubble.tsx`、`WebSessionPane.tsx` 及 14 平台既有设置与专属面板。

---

## 2. 现有实现源码级审计（v0.27.0 `41c02d0`）

### 2.1 现有可复用基线
| 模块 | 源码位置 | 已实现能力 | 复用方式 |
| :--- | :--- | :--- | :--- |
| **审批协议与快照防抖** | `src/shared/museApprovals.ts:1-522` | `MuseApprovalSnapshots` 按 `message_revision` 合并与 `terminalApprovalIds` 去重；`resolveApprovalOptions` 解析作用域；`buildMuseApprovalDecideParams` 携带 `expected_message_revision` 乐观并发锁 | `adapterMapper.ts` 直接复用 `MuseApproval` / `MuseApprovalOption` 语义映射为 `approval` 组件，继承 `expectedVersion` 乐观锁 |
| **会话隔离卡片** | `src/renderer/src/components/chat/SessionInteractiveCard.tsx:1-182` | `session_card`（`browser` / `computer` / `vault`）实时预览截图刷新、一键 `openWebSessionAt` 应用内隔离视图与 `webViews.openInPartition` 独立分区窗口 | 映射为 `session_handoff` 组件，保留原会话身份与分区隔离跳转 |
| **审批卡片 UI** | `src/renderer/src/components/chat/ApprovalCard.tsx:1-295` | Sentinel 确认卡片 `role="alertdialog"`、详情折叠、域名范围提示、`inFlight` 互斥防连点 | `RichApprovalCard.tsx` 沿用同视觉语义与令牌，并扩展至全部支持审批的平台（含 DS-Bot / Hermes / Cue）及 375/390px 移动端 |
| **DS-Bot 密钥卡片** | `src/renderer/src/components/dsbot/DsBotSecretCard.tsx:1-471` | `request_secret`（`fill` / `allow` / `ref` / `file` / `vault` / `op://` 1Password 引用）、防明文泄露、已结算态（`allowed` / `canceled` / `expired`） | `mapDsBotSecretRequestToEnvelope` 映射为 `form`（`secret_credential` 风险等级 + 强制确认门禁） |
| **消息气泡富组件** | `src/renderer/src/components/chat/MessageBubble.tsx:136-845` | 已渲染 16 类 `ChatRichWidget` + `OptionChips` + `GrokFormCard` + Grok Emoji `reactMessage` | 复用现有类型字段定义，通过统一 `RichMessageEnvelope` 补齐状态同步、安全校验、幂等与移动端适配 |
| **原会话嵌入式网页** | `src/renderer/src/components/chat/WebSessionPane.tsx:1-117` | 按 `bot.id::account.id` 分区隔离加载官方原生网页，`返回原生对话` 控制条与自动登录态探活 | 所有降级卡片与 `native_web_handoff` 的统一原生逃生通道 |

### 2.2 源码审计发现的 5 项现存缺陷（Fact + `file:line`）
1. **【缺陷 F1 — 无条件降级成纯文本发送】**：
   - `src/renderer/src/store/botStore.ts:2257-2263`：当适配器未实现 `selectOptionWidget` 时，`selectChatOption` 无条件调用 `get().sendMessage(botId, selectedText)` 将点击伪装成用户文本发回。
   - `src/renderer/src/components/chat/MessageBubble.tsx:504, 543, 566, 677`：`text_with_button`（无 `url` 且非 `hark:connect:`）、`generic_list`（`sendText`）、`voice_options`、`idea_cards` 均直接调用 `sendMessage(botId, ...)`，缺少原生动作 vs 显式快捷回复的语义隔离。
2. **【缺陷 F2 — 原始 HTML `srcDoc` 渲染缺少统一 Allowlist 校验】**：
   - `src/renderer/src/components/chat/MessageBubble.tsx:314-320`（`local_map`）、`364-367`（`google_search` 带 `sandbox="allow-popups"`）、`396-401`（`html`）直接透传 provider 下发的 `srcDoc={w.html}`；在多端 Hub 同步与跨端移动端渲染中存在安全风险，必须经 `validator.ts` 拦截危险标签/协议并转为安全结构化卡片或受控原生画布。
3. **【缺陷 F3 — `image_options` 已解析多选元数据但前端仅静态展示】**：
   - `src/main/muse-native/chatExtractors.ts:474-505` 已解析 `multiSelect`、`selectedPath`、`selectedIndices`、`baseVersion`，但 `MessageBubble.tsx:428-460` 仅渲染不可点击的缩略图网格，且尚未验证上游图像选中的原生 RPC；在未核实真实 RPC 前必须诚实标为 `native_web_handoff`（引导至原生会话完成选择）。
4. **【缺陷 F4 — `ChatApprovals` 类型硬编码限制平台覆盖】**：
   - `src/renderer/src/components/chat/ApprovalCard.tsx:167` 仅允许 `platformId?: 'meta-muse' | 'grok'`，而 `CueAdapter.ts:736-760`、`HermesAdapter.ts:375-387`、`DsBotAdapter.ts:343-357` 均已实现真实 `listApprovals` / `decideApproval`。
5. **【缺陷 F5 — MobileSync 未同步富交互消息信封与状态机】**：
   - `src/shared/mobileSync.ts:1497` 与 `src/main/mobileSync/mobileSyncServer.ts:711, 2113` 仅同步 `approvals` 审批列表及 `decideApproval` 指令，未将 `widgets` / `richWidgets`、点击状态、过期时间、乐观并发版本和离线待发队列同步至 Web/Android/iOS。

---

## 3. 全平台 Provider 富交互能力矩阵（源码实证）

> 状态说明：
> - **`native_rpc`**：已核实源码存在真实原生动作回传 RPC（非拼文本）。
> - **`native_oauth_link`**：已核实通过官方接口创建 OAuth Link Session 并跳转授权（非发消息）。
> - **`native_web_handoff`**：平台无公开动作回传 API 或该交互仅限官方网页完成；展示结构化安全摘要 + 一键打开隔离原生网页会话。
> - **`display_only`**：只读展示（如商品比价/购物车/搜索 Grounding 卡片），不支持也不伪造交互提交。
> - **`not_implemented`**：v0.27.0 仓库尚未接入该平台 `PlatformAdapter`。

| Provider (`platformId`) | 实际接入方式 | 可读取的富交互类型（源码实证） | 支持真实原生回传的动作 | 仅展示 / 需一键跳转原生会话 | 关键源码证据 (`file:line`) | 原生会话入口 (`WebSessionPane` / `homeUrl`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Meta Muse** (`meta-muse`) | 内嵌 `muse.ai` 会话 + Native Gateway RPC | `option`（单选+自定义）、`egress.approvals`（作用域审批）、`session_card`（`browser`/`computer`/`vault`）、`image_options`、`text_with_button`、`generic_list`、`voice_options`、`idea_cards`、`markdown`、`slides`、`html`、`shopping_results`/`v2`、`shopping_cart`、`local_map`、`marketplace_map`、`hotel_results` | **1) `option` 选项回传**：`widgets.state.set`（带 `base_version` + `mutation_id`）+ `chat.stream`（`messageOrigin.kind='options_widget'`）<br>**2) Sentinel 审批回传**：`egress.approval.decide`（带 `expected_message_revision` + `always_scope`） | `shopping_*`/`marketplace_map`/`hotel_results`/`local_map`（明确只读，无结账）；`image_options`（未核实独立选中 RPC，需原生页）；`session_card`（打开隔离视图）；`html`/`slides`/`markdown`（本地文档阅读器）；`voice_options`/`idea_cards`（禁止伪装成原生 RPC） | `src/main/muse-native/chatExtractors.ts:101-273, 386-832`<br>`src/main/muse-native/chat.ts:1100-1126`<br>`src/adapters/meta-muse/adapter.ts:496-688`<br>`src/shared/museApprovals.ts:448-468` | `https://muse.ai`（支持应用内隔离 `WebSessionPane` + 独立分区弹窗） |
| **Grok Bot** (`grok`) | xAI Connect RPC + Watch Stream | `option`（`grok-card` & `grok-widget`）、`grok_form`（`user-form` / `secret-request` / `messaging-card`）、`approvals`（`auto-review` / `messaging-card`）、`html` 可视化、`markdown` 草稿（Email/Slack/Meeting）、Emoji 反馈 | **1) 选项卡片**：`answerMessagingCard(answer:'CHOOSE')` / `respondWidget`<br>**2) 结构化表单 & 密钥**：`answerMessagingCard(answer:'SUBMIT')` / `submitUserForm` / `submitSecret`<br>**3) 审批决策**：`decideApproval` → `grokApprovalRpcRequest`<br>**4) 表情回应**：`reactMessage` | `html` 可视化与 `markdown` 草稿（本地查看/下载，复杂编辑跳转原生会话） | `src/main/grok/grokTranscriptDecoder.ts:115-265, 550-655`<br>`src/adapters/grokbot/GrokBotAdapter.ts:713-815`<br>`src/main/grok/connectClient.ts:855-905`<br>`src/main/grok/grokRpc.ts:918-950` | `https://x.ai/bot`（外部安全跳转） |
| **ChatGPT / Dot** (`dot`) | `chatgpt.com/dots` AppServer WebSocket | 协议层预留 `richWidgets?: MuseRichWidgetView[]`，**但 `dotClient.ts` 当前硬编码 `approvalPolicy: 'never'` 且未构造任何交互组件/选项/审批** | **无**（`selectOptionWidget`、`listApprovals`、`decideApproval` 均未实现） | ChatGPT/Dot 原生交互卡片、Canvas、连接器确认等**全部诚实降级为 `native_web_handoff`**，禁止拼文本 | `src/adapters/dot/DotAdapter.ts:125-186`<br>`src/main/dot/dotClient.ts:1737-1790`<br>`src/main/dot/dotIpc.ts:183-193` | `https://chatgpt.com/dots`（支持应用内隔离 `WebSessionPane`） |
| **Claude** (`claude` — 未接入槽位) | **v0.27.0 无独立 `PlatformAdapter`**（仅 MCP Hub 读取 `~/.claude.json` 与 `claude_desktop_config.json` 发现 MCP Server） | **无**（尚未接入 Claude Web / Messages API 适配器） | **无**（`not_implemented`） | 预留能力矩阵与降级槽位；待未来经官方 API/OAuth 合规接入后再启用对应能力，**绝不伪装已接入** | `src/adapters/platforms.ts:8-130`（14 平台无 `claude`）<br>`src/main/mcp/hub.ts:1387-1488`（仅 MCP 配置读取） | `https://claude.ai`（仅外部参考链接，未绑定登录态） |
| **Google Gemini API** (`gemini`) | 无状态 REST API (`apiKey`) | `google_search` Grounding 搜索入口卡片（`searchEntryPoint.renderedContent`）+ 思考过程 `thoughtTools` + 多模态媒体 | **无**（无状态 REST API，无原生按钮/表单/审批协议） | `google_search` 仅只读展示与可信链接跳转（禁止执行原始脚本/不安全 HTML） | `src/main/gemini/geminiClient.ts:89, 138, 302-304`<br>`src/adapters/gemini/adapter.ts:106` | `https://gemini.google.com/app` |
| **Gemini Web** (`gemini-web`) | Google 网页会话协议 + Gems | 类型预留 `richWidgets: GeminiSearchWidget[]`，当前协议解析器恒返回 `richWidgets: []`；支持媒体、工具轨迹、Gems 会话 | **无**（`selectOptionWidget` / `decideApproval` 未实现） | Gemini Web 扩展确认、交互式 Canvas/地图等需一键跳转隔离原生会话 | `src/main/gemini-web/geminiWebProtocol.ts:104-122, 1048`<br>`src/main/gemini-web/geminiWebClient.ts:1302, 1434`<br>`src/adapters/gemini-web/GeminiWebAdapter.ts:142-182` | `https://gemini.google.com/app`（支持应用内隔离 `WebSessionPane`） |
| **Hark** (`hark`) | Google better-auth 分区会话 + REST/SSE | `text_with_button`（由 `msg.actions` 映射，含 `hark:connect:<provider>` 连接器授权按钮）+ 文件/图像 Artifact（`harkatt://`） | **部分原生（OAuth 桥接）**：`hark:connect:<provider>` 调用 `POST /connectors/link-sessions` 获取授权链接并安全打开（明确禁止发聊天文本） | 非连接器动作按钮无原生 RPC，降级为 `display_only` / `native_web_handoff` | `src/main/hark/harkIpc.ts:60-98`<br>`src/adapters/hark/HarkAdapter.ts:91-107, 324-407`<br>`src/renderer/src/components/chat/MessageBubble.tsx:480-505` | `https://app.hark.com`（支持应用内隔离 `WebSessionPane`） |
| **DS Bot** (`ds-bot`) | 本地/远端 DeepSeek Harness MCP + RPC | `approvals`（`listWaiting`）+ `request_secret` 工具调用（`DsBotSecretRequestView`：`fill`/`allow`/`ref`/`file`/`vault`/`op://`） | **1) 审批回传**：`decideApproval`（`allow` / `reject`）<br>**2) 密钥卡片回传**：`fill` / `fillReference(op://)` / `allow` / `cancel` | 只读窗口下 `DsBotSecretCard` 显式禁用并提示前往 DS Bot 原生客户端；无原生选项芯片 | `src/adapters/dsbot/DsBotAdapter.ts:343-357`<br>`src/main/dsbot/dsBotIpc.ts:192`<br>`src/main/dsbot/dsBotClient.ts:1081-1098`<br>`src/renderer/src/components/dsbot/DsBotSecretCard.tsx:1-471` | `http://127.0.0.1:8797/mcp`（本地网关） |
| **Hermes** (`hermes`) | 本地/远端 Hermes Gateway Token | `approvals`（`listApprovals`） | **审批回传**：`decideApproval`（`allow_once`/`allow_session`/`allow_always`/`deny`/`deny_always`） | 无原生选项芯片或表单；未知卡片安全降级 | `src/adapters/hermes/HermesAdapter.ts:375-387`<br>`src/main/hermes/hermesIpc.ts:151-155` | `http://127.0.0.1:8642`（本地网关） |
| **Cue** (`cue`) | Manus `cue.im` 分区会话 + RPC | `approvals`（流式推送 `pendingApprovals`） | **审批回传**：`decideApproval`（`op: 'approve'`） | 无原生选项芯片或表单；其他交互跳转原生页 | `src/adapters/cue/CueAdapter.ts:736-760` | `https://cue.im/` |
| **Antigravity** (`antigravity`) | Google 云端智能体会话 | 检测到 `waitingStepIndices` 时发出 `activity: 'needs_approval'`（`"Waiting for confirmation in Antigravity Web"`） | **无**（v0.27.0 未实现 `decideApproval` RPC） | 审批等待态展示状态卡片 + **一键打开应用内隔离 `WebSessionPane`** 完成官方确认 | `src/main/antigravity/antigravityClient.ts:733-740`<br>`src/renderer/src/components/chat/MessageBubble.tsx:954` | `https://antigravity.google.com`（支持应用内隔离 `WebSessionPane`） |
| **Qwen / Doubao** (`qwen`, `doubao`) | 无状态 API Key（DashScope / 火山方舟） | 仅纯文本/Markdown/附件 | **无** | 未知富卡片统一安全降级 + 平台控制台链接 | `src/adapters/qwen/adapter.ts`<br>`src/adapters/doubao/adapter.ts` | `dashscope.console.aliyun.com` / `ark.volcengine.com` |
| **Orca / Today** (`orca`, `today`) | 本地 `orca` CLI / Today 主动式轮询 | 仅文本消息（`OrcaAdapter.ts:45` 明确注明不支持 Approvals / "needs you"） | **无** | 未知富卡片统一安全降级 + 原生入口 | `src/adapters/orca/OrcaAdapter.ts:40-49`<br>`src/adapters/today/TodayAdapter.ts:45-136` | `https://orca.dev/docs/bots` / `https://today.ai` |

---

## 4. 统一版本化信封与多端动作回传架构（`src/shared/richMessage/`）

### 4.1 协议契约设计（语言无关，供 TS Hub 原型与未来 Rust Hub 复用）
1. **统一信封 `RichMessageEnvelope`（`schemaVersion: '1.0'`）**：
   - 严格携带多 Hub 隔离与归属标识：`hubId`、`accountId`、`botId`、`platformId`、`conversationId`、`sessionId?`、`messageId`、`envelopeId`。
   - 保留可追踪但不可执行的原生引用：`rawPayloadRef: { provider, nativeKind, nativeMessageId?, nativeWidgetId?, nativeEntryId?, nativeCardVersion?, digestSha256? }`。
   - 完整生命周期状态机：`state: 'active' | 'submitting' | 'responded' | 'expired' | 'disabled' | 'offline_pending'`。
   - 乐观并发控制与时效：`version`（单调递增）与 `expiresAtMs`。
   - 必选原生逃生通道：`nativeFallback: { url, label, openMode, reason }`，未知组件强制设置 `fallbackMode: 'safe_card_with_native_link'`。
2. **统一动作请求 `InteractiveActionRequest` 与回执 `InteractiveActionResult`**：
   - 必须携带 `idempotencyKey`、`actionId`、`expectedVersion`、`deviceId`、`requestedAtMs`、`confirmationAccepted?`。
   - 经 Hub 按**原 `hubId` → 原 `accountId` → 原 `botId` → 原 `conversationId`/`sessionId`** 路由回传至对应适配器。
   - 返回精确的确定性状态：`applied` | `duplicate_idempotent` | `queued_offline` | `rejected` | `confirmation_required` | `fallback_native_required`。

### 4.2 安全、幂等、多端竞争与离线编辑/撤销语义
- **Schema & Allowlist 安全拦截（`validator.ts`）**：
  - 严格校验 `schemaVersion`、`component.kind` 白名单、字段长度与数组上限；
  - 拒绝任何包含 `<script`、`javascript:`、`vbscript:`、`data:text/html`、`on\w+=`、`<iframe`/`<object`/`<embed`、`eval(`、`Function(` 的文本、标签、URL 或表单载荷；
  - URL 仅允许 `https://`（本地网关 `hermes`/`ds-bot` 额外允许 `http://127.0.0.1` / `http://localhost`），阻断 `file://` 等危险协议；
  - 密钥表单（`secret_credential`）提交后在摘要与跨端状态广播中**脱敏（永不明文回显密钥值）**。
- **幂等防重复**：以 `(hubId, accountId, idempotencyKey)` 为键缓存执行回执，重复点击或网络重试直接返回 `duplicate_idempotent`，底层 Provider Adapter 严格至多执行一次。
- **多端竞争防护**：PC / Web / Android / iOS 同时点击同一卡片时，首个到达 Hub 的请求将 `version` 从 `N` 推进到 `N+1` 并广播 `RichStateSyncEvent`；后到达的设备因 `expectedVersion (N) !== currentVersion (N+1)` 或状态已为 `responded` 被拦截，返回 `VERSION_CONFLICT` / `ALREADY_RESPONDED`，客户端同步渲染最终已回复态。
- **离线安全队列与编辑/撤销**：断网时 `RichActionRouter` 不直接报错丢失用户输入，也不私自伪造成功，而是进入 `offline_pending` 并生成 `pendingDraftId`；用户在恢复联网前可随时调用 `editOfflineAction` 修改选项/表单内容，或调用 `revokeOfflineAction` 撤销未发送项（卡片安全恢复为 `active`）；联网后 `flushOfflineActions` 重新校验过期时间、版本与二次确认后再真实提交。
- **敏感 / 外部副作用确认门禁**：带有 `requiresConfirmation: true` 或风险等级为 `external_side_effect` / `secret_credential`（如 `allow_always`、`deny_always`、OAuth 授权外链、密钥提交）的动作，若未显式携带 `confirmationAccepted: true`，路由器强制返回 `confirmation_required` 拦截，前端弹出内联二次确认条。

### 4.3 多账号同名 Bot 四元组稳定身份路由与共享协作空间边界（AC-8A）
- **四元组路由主键**：所有 `RichMessageEnvelope`、`InteractiveActionRequest`、幂等表、离线队列与跨端 `RichStateSyncEvent` 统一按 **`(hubId, providerId, accountId, botId)`** 四元组精确路由（`buildBotRouteKey`），**严禁按 Bot 显示名称匹配或合并**。
- **共享协作空间 vs 隔离账号（账号导入策略）**：
  - **共享协作空间（`shared_workspace`）**：同一协作空间（`workspaceId`）内已授权的不同账号/Provider 的 Bot（含两个 Grok、两个 ChatGPT、含同名 Bot 如「每日新闻推荐」）默认**互相可见、可联系、可进同一群聊、可在授权范围内委派**（`canCollaborateBetweenAccounts` 返回 `shared_workspace_authorized`），无需每次手动破隔离；
  - **隔离账号（`isolated_account`）**：不向其他账号 Bot 暴露目录、历史或委派能力（返回 `isolated_account_blocked`），除非用户事后在设置中明确修改授权；
  - **不变的安全红线**：共享仅限**通讯与经授权的必要任务上下文**；各账号凭据、会话身份、私有记忆、API 限额/计费、原生账号权限与富交互动作写回保持完全独立（严格按四元组路由回原账号原会话），事后切换空间/撤权须明确提示影响且不自动迁移或泄露私聊历史。
- **同名多账号视觉消歧**：富交互卡片与长消息头部显式渲染 `BotIdentityBadge`：Bot 名称 + **自定义账号别名/Handle** + **平台标志** + **协作模式（共享空间 / 隔离账号）** + **Hub 标签**（重名时高亮提示），保证点击、审批、离线待发与状态同步**零串号、零泄露**。

### 4.4 长消息默认完整内联展开 + 可选 Canvas 阅读规格（RC 硬约束）
针对原版 `MessageBubble.tsx:1022-1145` 对 >360/>720 字长文强制折叠为 340px 截断卡片并引导跳转右侧画布的体验痛点，确立与 ChatGPT 对话阅读对齐、且与富交互卡片共存的新渲染策略（落地于 `src/renderer/src/components/rich/LongMessageInlineView.tsx` 与 `readingState.ts`）：
1. **默认完整内联展开**：`LongMessageDisplayPolicy.mode` 默认 `'always_expand'`，聊天流中直接完整呈现长文本、Markdown、每日新闻、分析报告，**不强制截断或强制跳转 Canvas**。
2. **可选阈值折叠 + 消息级手动展开/收起**：支持全局或会话级配置 `mode: 'threshold'` 与 `autoCollapseThresholdChars`；每条长消息均提供独立的手动展开/收起按钮，二次进入会话自动恢复该消息的展开态与阅读锚点（`PersistedMessageReadingState` 按四元组 + `conversationId` + `messageId` 隔离持久化）。
3. **可选 Canvas 与原生网页入口保留**：保留「在 Canvas 查看」按钮（对接现有 `WorkspaceCanvas` / `NativeDocumentDialog`，绝不删除）与原生网页入口，仅在用户主动需要分栏沉浸编辑/阅读时打开。
4. **完整富文本与安全边界**：
   - 支持流式回复（不抖动折叠、不打断滚动锚点）、代码块（横向滚动不撑破 375/390px 移动视口 + 一键复制）、多级标题与可选内联目录（TOC 锚点跳转）、Markdown 表格（移动端横向滚动容器）、受控外链（经 `isSafeActionUrl` 拦截 `javascript:`/`file:` 等危险协议）、复制/分享/引用/消息内搜索高亮、字号（`sm`/`md`/`lg`）与阅读宽幅切换；
   - **安全与隐私门禁**：严禁自动加载未授权外部图片/附件（仅展示元数据占位符，需显式授权或用户点击后加载）；含隐私标记的消息默认受控遮罩，需用户显式点击揭示，不无控制展开。

---

## 5. 验证策略与真实回环测试边界（诚实声明）

1. **阶段 1（本 PR 已自动化验证 — Synthetic Fixtures + Contract Tests）**：
   - `src/shared/richMessage/richMessage.test.ts`：覆盖全部关键 Provider 合成 fixtures（Muse、Grok、Dot、Claude、Gemini、Gemini Web、Hark、DS-Bot、Hermes、Cue、Antigravity）以及恶意脚本/HTML 拦截、未知卡片降级+原生入口、跨 Hub/账号越权拦截、重复点击幂等、过期与多端并发竞争、离线编辑/撤销、敏感二次确认门禁、绝不将不支持动作拼装成纯文本。
   - `src/renderer/src/components/rich/RichMessageCard.test.ts`：覆盖桌面端与 375/390px 移动端渲染、单选/多选、表单、确认/拒绝、Artifact/Session 卡片、已回复/禁用/过期/离线待发可撤销态、二次确认交互、未知卡片降级与一键打开官方原生会话按钮。
2. **阶段 2（RC 联调 — 用户授权平台真实回环验收清单，本无头 CI 环境未宣称已执行）**：
   - 在获得 Lthero 本地授权会话后，于 `rc/rhea-612-ts-trial` 分支逐项完成真实回环核验：
     - [ ] **Meta Muse**：真实 `option` 点击触发 `widgets.state.set` + `chat.stream` 并在移动端同步显示 `responded`；真实 `egress.approvals` 审批回传与多端防重复。
     - [ ] **Grok Bot**：真实 `grok-card` 选择、`user-form` / `secret-request` 提交与审批回传。
     - [ ] **DS-Bot / Hermes / Cue**：真实审批回传（含 DS-Bot `request_secret`）与已结算态同步。
     - [ ] **ChatGPT/Dot & Gemini Web & Antigravity**：验证遇到原生私有交互时诚实降级并可一键在隔离 `WebSessionPane` 打开原会话，零纯文本伪造发送。
     - [ ] **AC-7 原版回归**：确认设置 10 项系统入口 + 14 平台设置 Tab + 全部 Provider `InfoPanel` 专属功能 + `WebSessionPane` 零删减、零降级。
