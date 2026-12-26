# 主 Bot 自主好友发现、并发多目标协作工具引擎与真实平台接入优先级矩阵（P2 · RHEA-656）

> **冻结基线**：`lthero-big/botark` `origin/integration/rhea-621-stage6-unified-app-connectors`（Commit `8b37f45`，已包含 PR #26 与 `RHEA-655` Round-1 安全基线 `dcfad1c`）
> **架构衔接**：
> - `docs/architecture/p2-14platform-unified-connector-matrix.md`（全 14 平台 T1–T4 云连接器/执行节点盘点）
> - `src/adapters/capabilities.ts`（新增 `autonomousToolCalling` + `autonomousToolCallingReason` 全 14 平台声明式元数据）
> - `src/shared/botDelegation/parallelBatch.ts`（传输无关并发表/状态机/一行内联摘要/非信任数据汇总帧）
> - `src/main/hubPrototype/autonomousDelegationTools.ts`（6 工具并发引擎 + `dcfad1c` 安全对齐）
> - `src/main/mcp/friendNetworkTools.ts`（Codex / Grok / Hermes MCP 工具注册与回环 Streamable HTTP 服务）
> - `src/main/hubPrototype/t1ToolCallingAdapter.ts`（Gemini / Qwen / Doubao 原生 Function/Tool Calling 闭环）
> - `src/renderer/src/store/parallelDelegationStore.ts` + `src/renderer/src/components/hub-client/ParallelDelegationBatchCard.tsx`（多 `batchId` 独立状态 + `inline` / `inspector` 零重复双视图组件）

---

## 一、架构总览：从手动单目标按钮升级为主 Bot 自主并发协作

用户在与主 Bot（如 **Codex**、**Gemini**、**Qwen**、**Doubao** 等）的私聊中只需自然说一句「帮我找 Gemini 和 Muse 问问 X」，无需切平台、无需手选目标或填表、也不必先建群：

1. **工具层（传输无关）**：`AutonomousDelegationToolsEngine`（`src/main/hubPrototype/autonomousDelegationTools.ts`）统一提供 6 个标准工具：
   - `botark.friends.discover`：按调用者账号与 `shared_workspace` 策略检索授权可见好友，返回四元组 `(hubId, providerId, accountId, botId)`、显示名、账号别名、平台、能力标签、在线态、执行位置与 `autonomousToolCalling` 能力；**严格排除 `isolated_account`**（零枚举）。
   - `botark.friends.delegate_parallel`：在单一 `batchId` 下对多目标**真正并发派发**（`Promise.all`），每子任务独立维护状态机 `queued | running | completed | failed | timeout | cancelled | approval_required | node_offline`、独立 `AbortController` 与超时、独立失败隔离；受控并发硬上限 `HARD_MAX_PARALLEL_CONCURRENCY = 4`（超限返回 `429 CONCURRENCY_LIMIT_EXCEEDED`）。
   - `botark.friends.get_batch_status`：按租户与账号归属查询批次实时快照与归属来源回复（跨账号访问返回 `403`）。
   - `botark.friends.retry_task`：针对单个可重试子任务（`timeout | failed | node_offline | approval_required`）执行**幂等重试**（带重试上限 `maxRetries` 与稳定 `retryIdempotencyKey` 去重，绝不重跑已成功的兄弟任务）。
   - `botark.friends.cancel_task` / `botark.friends.cancel_batch`：单任务或整批取消，精准中止对应 `AbortController` 而不牵连其他并发任务。
2. **双协议接线（真实调用，不支持则诚实降级）**：
   - **MCP 通道（`src/main/mcp/friendNetworkTools.ts`）**：为支持原生 MCP Client 的平台（**Codex / Dot**、**Grok**、**Hermes**）提供标准 `botark.friends.*` MCP 工具与严格 `127.0.0.1` 回环 Streamable HTTP 服务（Bearer Token 绑定服务端 `(ctx, callerRoute, verifiedHumanTurnTrigger)`，不可伪造身份或审批状态）。
   - **原生 Function Calling 通道（`src/main/hubPrototype/t1ToolCallingAdapter.ts`）**：为支持原生工具调用的 T1 API Adapter（**Gemini** `functionDeclarations`/`functionCall`/`functionResponse`；**Qwen** & **Doubao** OpenAI 兼容 `tools`/`tool_calls`/`role: "tool"`）提供真实多轮工具拦截与结果回传汇总闭环。
   - **诚实降级**：所有 `autonomousToolCalling: 'unsupported'` 平台（如 `meta-muse`、`gemini-web`、`antigravity` 等）调用 `assertSupportsNativeFunctionCalling()` 时直接返回 `400 UNSUPPORTED_AUTONOMOUS_TOOL_CALLING` 与明确原因，仅通过手动入口或原生会话工作，**绝不假装执行或伪造回复**。
3. **安全基线（100% 对齐 `RHEA-655` `dcfad1c`）**：
   - `shared_workspace` 互见 / `isolated_account` 绝对不可见、不可发现、委派返 `403 ISOLATED_ACCOUNT_DENIED`。
   - 最小必要授权上下文：传入 `includesFullHistory: true` 直接硬拒 `403`；未列在 `authorizedExcerptIds` 的摘录自动丢弃；请求或响应命中密钥/Cookie/Token 模式直接拦截（`SECRET_DETECTED_IN_PAYLOAD` / `SECRET_LEAK_BLOCKED`）。
   - 完整复用 `src/shared/hub/delegationGuard.ts`（`evaluateDelegationGuard` + `HubStore` 持久化防循环 trace/hop 计数 + 向下钳制预算 + DEC-103 C 有界只读 `ScopedTrustLease`）。
   - **严禁伪造 `humanApproved: true`**：需要人工审批的子任务由服务端 `store.createDelegationApprovalTicket()` 签发真实单次绑定票据并落入 `approval_required`（返回 `approvalId`）；仅在服务端经人工批准并经 `store.consumeApprovedDelegationTicket()` 核销后方可执行。
   - 结果以 `frameUntrustedBotReply` 非信任数据帧回传主 Bot 汇总，并自动以带归属来源的 `parallel_delegation_batch` 记录写回原主 Bot 私聊会话（不建群聊、不污染目标私聊主线）。

---

## 二、用户指定优先级的真实平台接入、授权与异常回退矩阵

按用户确认及补充顺序：**1. Muse → 2. Codex（含 ChatGPT / Codex 原会话）→ 3. Gemini（API）与 Gemini Web → 4. Antigravity → 5. Grok → 6. 其他已存在原平台能力**。

| 优先级 | 平台 (`platformId`) | ADR-002 层级 | 配置入口与真实授权模式 | 可用执行模式（Hub 云 / 桌面节点 / MCP） | 自主工具调用支持度 (`capabilities.ts`) | 本地凭据零上传边界 | 异常与离线回退策略 | 用户亲自授权后的真实账户验收步骤（Phase 2） |
|---|---|---|---|---|---|---|---|---|
| **P1** | **Meta Muse** (`meta-muse`) | **T4** | 桌面端 `AddBotDialog` → `usePlatformLogin` Electron 隔离分区登录（`src/main/muse/museSessionManager.ts:1-18`）+ `Noise_XX` WSS（`src/main/muse-native/gateway.ts:1-18`） | **仅本机授权执行节点（Zone 3）**；不可注册为 Hub 云连接器（`POST /connectors` 硬拒 `403 LOCAL_NODE_ONLY`）；可作为 `fresh-session` 协作目标（需桌面节点在线） | **`unsupported`**（使用专有 `connectors.list`/`egress.approvals`，无官方外接 MCP Client 或宿主函数调用接口；由手动入口或 Hub 编排调用） | 严禁上传 Electron `persist:*` Cookie、Notary 或 `Noise_XX` 密钥至 Hub；全部保留本机安全存储 | 桌面节点离线时诚实落入 `node_offline`（**`503 EXECUTION_NODE_OFFLINE`**）并提供原生入口 `https://muse.ai`；触发 `egress.approvals` 时强制路由至审批门禁，绝不绕过 | 1) 用户在桌面端登录本人 Muse 账号并启动本机执行节点上报在线心跳；2) Web 端验证在线可发消息与被主 Bot 委派；3) 关闭桌面端，验证 Web 端与并发子任务立刻诚实返回 `503 EXECUTION_NODE_OFFLINE` + `https://muse.ai` 外链 |
| **P2** | **Codex（含 ChatGPT / Codex 原会话）** (`dot`) | **T2**（待官方服务端 OAuth） | 桌面端 `AddBotDialog` → `src/main/dot/dotLogin.ts` / `dotAuth.ts:613,1001`（ChatGPT 浏览器登录或用户本机导入 AT/RT，支持 Calpico 房间模式与原生 Codex Cloud App-Server `wss://codex-cloud-backend.chatgpt.com/`，`src/main/dot/dotClient.ts:84,1522`） | **会话执行**：本阶段仅走**本机授权执行节点**（`403 LOCAL_NODE_ONLY`，原因 `OFFICIAL_OAUTH_PENDING`）；**自主协作入口**：支持标准 **MCP Streamable HTTP**（ChatGPT / Dot Developer Mode Custom MCP / Codex MCP Client 直接接入 `src/main/mcp/friendNetworkTools.ts`） | **`mcp_native`**（原生支持标准 MCP 工具发现与调用，作为主 Bot 自主调用 `botark.friends.*` 并发问询其他好友） | 严禁上传 ChatGPT 浏览器分区 Cookie、AT/RT JWT 到 Hub；MCP 通道仅使用短期可吊销独立作用域 Bearer/OAuth Token | 桌面节点离线时对话返回 `503 EXECUTION_NODE_OFFLINE` + `https://chatgpt.com/dots`；默认 Calpico 模式 `isolatedDelegation: 'none'`（避免污染主房间，作目标委派时必须显式允许并审批）；MCP Token 吊销后即时硬拒 `403 TOKEN_REVOKED` | 1) 用户在桌面端登录 ChatGPT/Dot 或在本人 Codex 客户端配置回环/受权 BotArk MCP URL 与独立 Token；2) 在 Codex 对话输入「帮我找 Gemini 和 Muse 问问 X」；3) 核验 MCP `botark.friends.discover` + `delegate_parallel` 真并发执行与原会话自然汇总 |
| **P3-A** | **Gemini (API)** (`gemini`) | **T1**（云端原生可用） | Web/Hub「添加连接器」→ `CloudConnectorPanel` → `POST /api/hub/v1/connectors`（用户在 Hub 主动录入本人 `x-goog-api-key` + 可选模型，加密存于 Trust Zone 2B `0600` `connectors-vault.json`；`src/main/gemini/geminiHttpCore.ts`） | **Hub 云连接器（PC 关机可用）** + 桌面本地可选；支持 `ephemeral-stateless` 历史隔离委派 | **`native_function_calling`**（通过 `src/main/hubPrototype/t1ToolCallingAdapter.ts` 接入真实 `functionDeclarations`/`functionCall`/`functionResponse` 多轮工具闭环） | 仅保存用户在 Hub 显式录入的 API Key 密文（HKDF + AES-256-GCM），绝不读取/迁移桌面 SQLite Key 或本地代理配置；错误体与出站帧强制过密钥泄漏检测 | API 401/429/5xx 仅返回脱敏错误码（`UPSTREAM_HTTP_401` 等，绝不回显请求头或密钥）；单任务超时独立转入 `timeout` 可幂等重试，不影响并发兄弟任务 | 1) 用户在 Web/Hub 录入本人 Gemini API Key 并点击 `test` 验活；2) 关闭桌面端，验证 Web 端直连流式对话与被 Codex 并发委派；3) 以 Gemini 为主 Bot 验证原生 `functionCall` 自主发现并并发咨询 Qwen/Doubao |
| **P3-B** | **Gemini Web** (`gemini-web`) | **T4** | 桌面端 Google 登录窗口（`src/main/gemini-web/geminiWebLogin.ts`）+ 隔离分区 Cookie（含 `OSID`）调 `BardChatUi batchexecute`（`src/main/gemini-web/geminiWebClient.ts`） | **仅本机授权执行节点（Zone 3）**；`POST /connectors` 硬拒 `403 LOCAL_NODE_ONLY`；**严禁隐式路由或回退到 `gemini` API Key** | **`unsupported`**（网页 `batchexecute` 协议无官方 MCP Client 或函数调用声明，取消仅 `local-abort-only`） | 严禁上传 Google 分区 Cookie（`__Secure-1PSID`/`OSID`）到 Hub；仅留桌面受保护分区 | 桌面节点离线时诚实落入 `node_offline`（`503 EXECUTION_NODE_OFFLINE`）并提供 `https://gemini.google.com/app`；非图片附件（仅支持 ≤10 张 PNG/JPEG/WebP/GIF）快速失败 `unsupported` | 1) 用户在桌面端完成 Google 分区登录并上线执行节点；2) 验证 Web 端经桌面节点发消息与独立会话委派；3) 断线验证 `503` 提示且绝不误用 Gemini API Key |
| **P4** | **Antigravity** (`antigravity`) | **T4** | 桌面端 Google 隔离分区登录（`src/main/antigravity/antigravityLogin.ts:1-18`）+ 分区 `ses.fetch` 调用 `JetskiRemoteAgentProxyService`（`antigravityClient.ts:1-18`） | **仅本机授权执行节点（Zone 3）**；`POST /connectors` 硬拒 `403 LOCAL_NODE_ONLY`；可作为 `fresh-session`（`StartCascade`）协作目标 | **`unsupported`**（桌面浏览器分区 RPC 无官方外部 MCP Client 或宿主 function calling 入口；手动触发或原生会话使用） | 严禁上传 Google 分区 Cookie 与本机诊断凭据；所有身份状态严格留本机 | 桌面节点离线返 `503 EXECUTION_NODE_OFFLINE` + `https://antigravity.google.com`；外发附件不支持时诚实提示；出现 `needs_approval` 活动时引导至 Antigravity Web 人工确认 | 1) 用户在桌面端登录 Antigravity 分区并保持执行节点在线；2) 核验 Web 端查看环境/Agent 与发起协作；3) 离线验证 `503` 与原生网页直达 |
| **P5（用户追加重点）** | **Grok** (`grok`) | **T2**（待官方服务端 OAuth） | 桌面端 `AddBotDialog` → `src/main/grok/grokLogin.ts:1-18`（`authenticator.cursor.sh` + PKCE 轮询）+ Connect-RPC（`src/adapters/grokbot/connectClient.ts`），支持单账号同步全部服务端 Bot，且已接入 `src/main/mcp/dispatchServer.ts` | **会话执行**：本阶段仅走**本机授权执行节点**（`POST /connectors` 按 `reject_all_t2_until_approved` 硬拒 `403 LOCAL_NODE_ONLY`，原因 `OFFICIAL_OAUTH_PENDING`）；**自主协作入口**：支持 **Grok Custom MCP** 客户端接入 `src/main/mcp/friendNetworkTools.ts`；作目标时支持 `fresh-session`（`StartFreshGrokBotConversation`） | **`mcp_native`**（`capabilities.ts` 已核实 `mcpClientNative: true`，可经授权 Custom MCP 自主调用 `botark.friends.*`；需先完成合规授权配置） | 严禁挪用或上传桌面 PKCE 客户端凭据/Refresh Token 到 Hub；严禁假冒登录或伪造云端在线状态 | 1) 试图云端托管录入时直接 `403 LOCAL_NODE_ONLY (OFFICIAL_OAUTH_PENDING)`；2) 桌面执行节点离线时返回 `503 EXECUTION_NODE_OFFLINE` + `https://x.ai/bot`；3) 触发高风险/未签约委派时进入 `approval_required` 携带真实 `approvalId` | 1) 用户在桌面端完成本人 Grok PKCE 登录并同步服务端 Bot；2) 开启桌面执行节点后，验证 Web 端经节点收发与作为 `fresh-session` 并发目标被 Codex 问询；3) 在已授权 Grok Custom MCP 环境测试 `botark.friends.discover` / `delegate_parallel`；4) 离线关闭桌面端，核验 `503` 与 `https://x.ai/bot` 回退 |
| **P6-1** | **Qwen (API)** (`qwen`) | **T1**（云端原生可用） | Web/Hub 主动选择区域（`cn`/`intl` 白名单域名）并录入本人 DashScope API Key（`src/main/qwen/qwenHttpCore.ts`） | **Hub 云连接器（PC 关机可用）** + 桌面可选；支持 `ephemeral-stateless` 隔离委派 | **`native_function_calling`**（`t1ToolCallingAdapter.ts` OpenAI 兼容 `tools`/`tool_calls`/`role: "tool"` 闭环） | 仅存 Hub 录入密文；禁重定向、2 MiB 上限、错误体不回显 | HTTP 401/429/超时脱敏回退；不支持附件快速拒绝 `unsupported` | 用户在 Hub 录入本人 DashScope Key → `test` 验活 → 验证并发目标与自主工具调用 |
| **P6-2** | **Doubao (API)** (`doubao`) | **T1**（云端原生可用） | Web/Hub 录入本人火山方舟 Ark API Key + 已开通模型 ID（固定官方域名，`src/main/doubao/doubaoHttpCore.ts`） | **Hub 云连接器（PC 关机可用）** + 桌面可选；支持 `ephemeral-stateless` 隔离委派 | **`native_function_calling`**（`t1ToolCallingAdapter.ts` OpenAI 兼容 `tools`/`tool_calls`/`role: "tool"` 闭环） | 仅存 Hub 录入密文；过滤 `reasoning_content`；错误体不回显 | 404 精准提示“先在火山方舟控制台开通模型”；单任务超时独立可重试 | 用户开通模型并录入 Ark Key → `test` 验活 → 验证并发目标与自主工具调用 |
| **P6-3** | **Hermes** (`hermes`) | **T3**（独立私网网关） | 独立可达私网网关 URL + 独立授权 Bearer Token（`hub_private_gateway`）；本机 `127.0.0.1:8642` 留桌面 | **Hub 私网网关（独立部署时 PC 关机可用）** 或 桌面节点；支持 `~/.hermes/config.yaml` `mcp_servers` | **`mcp_native`**（可配置 `mcp_servers` 接入 `botark.friends.*`） | 不读取桌面 `~/.hermes/config.yaml` 到 Hub；私网网关 DNS 防重绑定校验 | 网关不可达返回 `UPSTREAM_UNAVAILABLE` / 离线回退；会话 404 自动轮换 | 部署独立私网网关并录入 URL+Token → `test` 探测 `/health` → 验证流式与 MCP 委派 |
| **P6-4** | **DS-Bot** (`ds-bot`) | **T3**（仅独立私网 `channel`/`mcp`） | 独立私网 `channel`/`mcp` 网关 URL + Token；`relay`（Noise_IK）强制留桌面 | **仅独立私网 `channel`/`mcp`** 可入 Hub；`relay` 硬拒 `403 LOCAL_NODE_ONLY` | **`unsupported`**（DS-Bot 对 BotArk 是 MCP Server，非已核实外部 MCP Client） | 不上传本机 Secret Vault 或 Noise 配对密钥 | `relay` 模式禁止云端冒充在线；`isolatedDelegation: 'none'` 默认禁止污染主频道 | 对独立私网 `channel`/`mcp` 网关验活；`relay` 模式在桌面节点验证 |
| **P6-5** | **Hark / Cue / Today / Orca** | **T4 / T2(Cue)** | 各自桌面端隔离登录（Hark Google 分区、Cue WS/OpenAPI、Today 本机凭据、Orca 本机 CLI） | **全部仅本机授权执行节点**（`403 LOCAL_NODE_ONLY`）；Today/Orca 仅支持单聊（`groupChat: false`, `isolatedDelegation: 'none'`） | **`unsupported`**（均无官方外接 MCP Client 或宿主函数调用接口） | 严禁上传任何本地凭据、Cookie 或 CLI 配置 | 节点离线统一 `503 EXECUTION_NODE_OFFLINE` + 官方网页入口；Hark `refusesRoomFrame=true` 自动退回纯助手帧 | 按需在桌面执行节点登录并核验离线 `503` 诚实降级 |

---

## 三、零重复渲染与 Merge Train 5 行接线指南

为确保与并行任务 `RHEA-655`（安全返修）与 `RHEA-657`（`unslop-ui` 主界面减法）零冲突，本分支不直接修改其独占文件，仅导出以下清晰接口供集中批次合流 5 行接线：

### 1. 前端双视图严格职责分离（零重复协作轨迹）
- **消息内单行安静状态（`ParallelDelegationInlineSlot` → `variant="inline"`）**：
  - 嵌入 `LunaChatPane.tsx` 对应消息气泡内：`<ParallelDelegationInlineSlot conversationId={convId} messageId={msg.id} />`。
  - 默认折叠为**单行素色文案**（例如 `正在咨询 Gemini、Muse` / `已咨询 Gemini、Muse · 查看详情`），无彩色左竖条、无正常态彩色徽章、无技术术语堆砌，保持聊天正文区域最大；仅异常/风险态使用彩色提示。
  - **零重复硬约束**：`selectBatchesForMessage` 按 `sourceMessageId` / `originWriteBackMessageId` 精确归属且按 `batchId` 去重；未传 `messageId` 的兜底槽默认 `unboundOnly={true}`（`selectUnboundBatchesForConversation`），确保同一 `batchId` **绝不在主聊天顶端与消息流里重复渲染**。
- **折叠右侧栏 / 工作台详细轨迹（`ParallelDelegationInspectorSection` → `variant="inspector"`）**：
  - 嵌入 `HubConversationInspector.tsx` 或工作台抽屉：`<ParallelDelegationInspectorSection conversationId={convId} />`。
  - 完整呈现每个并发子目标状态、耗时、重试次数、错误/审批票据/节点离线外链、可展开带来源归属的原回复与**单条独立重试/取消**按钮（独立 `taskBusyByKey`，零全局 `delegationBusy` 阻塞）。

### 2. 后端工具引擎接线（合并批次 ≤ 5 行）
```ts
const autonomousEngine = new AutonomousDelegationToolsEngine({ store, vault, fetchImpl })
// 1) MCP Streamable HTTP（供 Codex / Grok / Hermes 接入）
const friendMcp = await startFriendNetworkMcpServer({ engine: autonomousEngine, authenticate })
// 2) T1 API 原生 Function Calling（供 Gemini / Qwen / Doubao 主 Bot 自主调用）
const result = await runGeminiAutonomousToolLoop({ endpoint, model, userPrompt, engine: autonomousEngine, ctx, callerRoute, sourceConversationId, verifiedHumanTurnTrigger: true })
```

---

## 四、两阶段验证策略

- **阶段 1（本次已完成自动化实测）**：全部在本地临时 `127.0.0.1` 回环端口运行，零触碰 `/srv/botark-hub-lab/` 与真实账号：
  1. 双独立合成 Bot（本地回环 **Gemini** + **Partner Qwen**）真并发 E2E（含并发栅栏与耗时实证，证明真并发而非串行）；
  2. Codex 经真实 MCP Streamable HTTP（`src/main/mcp/friendNetworkTools.ts`）自主调用 `botark.friends.discover` → `botark.friends.delegate_parallel` → `botark.friends.retry_task` → `botark.friends.get_batch_status` → `botark.friends.cancel_task`；
  3. 混合故障隔离与安全红线实测：目标 A 成功、目标 B 首次超时后幂等重试成功（二次同 key 不重发）、离线 T4（Muse）返 `node_offline` (`503 EXECUTION_NODE_OFFLINE`)、`isolated_account` 不可发现且直调返 `403`、循环委派被 `delegationGuard` 阻断、超 `maxConcurrency=4` 返 `429`、未审批调用诚实落入 `approval_required` 并携带真实服务端 `approvalId`（绝不伪造 `humanApproved: true`）、结果带来源归属写回原 Codex 私聊且零历史/凭据泄漏；
  4. T1 原生 Function Calling 闭环单测（Gemini `functionCall`/`functionResponse`、Qwen & Doubao `tool_calls`/`role: "tool"`）及不支持平台诚实拒绝 `UNSUPPORTED_AUTONOMOUS_TOOL_CALLING`；
  5. 前端 `parallelDelegationStore.ts` + `ParallelDelegationBatchCard.tsx`（`inline` / `inspector` 双视图、独立 per-task busy、零重复渲染、异常态彩色徽章约束）单测。
- **阶段 2（留待用户亲自授权后实测）**：按第二节矩阵优先级（Muse → Codex → Gemini/Gemini Web → Antigravity → Grok → 其他）由用户本人完成各平台真实登录/Key 录入后再执行真实账号端到端验收。
