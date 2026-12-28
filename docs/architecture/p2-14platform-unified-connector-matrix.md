# BotArk 全 14 平台统一连接器与实测登录源码实证盘点矩阵（P2 · RHEA-653）

> **冻结基线**：`lthero-big/botark` `origin/integration/rhea-621-stage5-5branch-batch`（`56a8efbae06598ff7cee44a8de243004b7ab464e`）
> **架构依据**：
> - `docs/architecture/ADR-002-standalone-hub-and-cross-bot-delegation.md`（保持原文不变）
> - `docs/architecture/ADR-002-addendum-cloud-connector-vault.md`（RHEA-649 Trust Zone 2B 增补）
> - `src/shared/hub/cloudConnectorContract.ts`（RHEA-649 冻结 14 平台层级与 JSON 契约）
> - `src/adapters/capabilities.ts` & `src/adapters/platforms.ts`（14 平台声明式能力与入口注册表）
>
> **铁律与诚实边界**：
> 1. 绝不搬运桌面既有 Cookie、API Key、私钥、Electron `persist:*` 分区或本机 CLI 凭据到 Hub；
> 2. 绝不伪造 Mock 登录或将仅本机可用平台包装为云端在线；
> 3. 云端可用平台（T1 / 独立私网 T3）由用户在 Hub 侧主动录入并加密托管于独立 `0600` AES-256-GCM 文件 `connectors-vault.json`（Trust Zone 2B）；
> 4. 本机受限平台（T4 与尚未完成官方服务端 OAuth 合规审核的 T2）在纯 Web 模式通过已授权桌面执行节点安全调用，桌面离线时诚实返回 `503 EXECUTION_NODE_OFFLINE` 并提供官方原生网页入口。

---

## 一、总览矩阵（全 14 平台 · 零遗漏）

| # | Platform ID | 名称 | ADR-002 层级 | 真实认证模式 (`capabilities.ts`) | 执行位置 (`locality`) | Web 独立可用（PC 关机可聊） | 依赖桌面执行节点（Zone 3） | 官方原生网页入口 (`platforms.ts`) | 面向用户的真实授权实测路径 |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `antigravity` | Antigravity | **T4** | `browser-session`（Google 登录窗口 + 持久分区） | `desktop_local_node` | 否（`403 LOCAL_NODE_ONLY`） | 完整会话 / 模型切换 / 云沙盒 / Agents | `https://antigravity.google.com` | 在桌面端登录 Google 分区并开启桌面执行节点；Web 端离线时提示 `503` + 原生网页直达 |
| 2 | `meta-muse` | Meta Muse | **T4** | `browser-session`（Electron 分区 + Noise_XX WSS） | `desktop_local_node` | 否（`403 LOCAL_NODE_ONLY`） | 全套对话 / Approvals / Computer / Connectors / Files / Goals / Memory / Quota / Schedules / Skills | `https://muse.ai` | 在桌面端完成 Muse 登录并保持执行节点在线；Web 端离线时提示 `503` + 原生网页直达 |
| 3 | `grok` | Grok Bot | **T2**（待官方服务端 OAuth） | `oauth-pkce`（`authenticator.cursor.sh` + PKCE 轮询） | `desktop_local_node`（本阶段硬拒云托管） | 否（`403 LOCAL_NODE_ONLY`，原因 `OFFICIAL_OAUTH_PENDING`） | Connect-RPC 对话 / Sandbox / Agents / Rooms / Tasks / Automations / Connectors / MCP | `https://x.ai/bot` | 在桌面端完成 PKCE 登录并通过桌面执行节点同步；待官方服务端 OAuth 回调获批后再评估云托管 |
| 4 | `dot` | Dot | **T2**（待官方服务端 OAuth） | `hybrid-oauth-or-browser`（Calpico 分区 + OAuth/Token） | `desktop_local_node`（本阶段硬拒云托管） | 否（`403 LOCAL_NODE_ONLY`，原因 `OFFICIAL_OAUTH_PENDING`） | Calpico 对话 / Memory / Orbit Profiles / Library / Quota | `https://chatgpt.com/dots` | 在桌面端登录 Dot 并通过执行节点使用；官方客户端外部调用可另走标准 MCP 桥接（RHEA-625） |
| 5 | `hark` | Hark | **T4** | `browser-session`（Google 登录 + Cookie 探测） | `desktop_local_node` | 否（`403 LOCAL_NODE_ONLY`） | REST+SSE 对话 / Browser VM / Projects / Library / Scheduled Tasks / Billing | `https://app.hark.com` | 仅桌面端登录账号分区并经执行节点提供能力；Web 端离线时诚实降级 `503` + 原生网页直达 |
| 6 | `gemini` | Google Gemini (API Key) | **T1** | `api-key`（`x-goog-api-key`） | `hub_cloud_connector`（及桌面节点可选） | **是（PC 关机可用）** | 仅桌面本地 SQLite 历史/代理设置留本机 | `https://aistudio.google.com/apikey` / `https://gemini.google.com/app` | 在 Web/Hub「添加连接器」主动录入本人 Gemini API Key → `POST /api/hub/v1/connectors` → `test` 验活 → 直接流式对话与跨 Bot 委派 |
| 7 | `qwen` | Qwen (API Key) | **T1** | `api-key`（DashScope `Bearer` + `cn`/`intl` 区域白名单） | `hub_cloud_connector`（及桌面节点可选） | **是（PC 关机可用）** | 仅桌面本地 SQLite 历史/代理设置留本机 | `https://dashscope.console.aliyun.com/apiKey` | 在 Web/Hub 主动选择区域（`cn`/`intl`）并录入本人 DashScope API Key → `test` 验活 → 直接流式对话与跨 Bot 委派 |
| 8 | `doubao` | Doubao (API Key) | **T1** | `api-key`（火山方舟 Ark `Bearer` + 固定官方域名） | `hub_cloud_connector`（及桌面节点可选） | **是（PC 关机可用）** | 仅桌面本地 SQLite 历史/代理设置留本机 | `https://ark.volcengine.com/region:cn-beijing/apikey` | 先在火山方舟控制台开通模型，再于 Web/Hub 录入本人 Ark API Key 与模型 ID → `test` 验活（404 精准提示未开通模型）→ 直接流式对话与跨 Bot 委派 |
| 9 | `gemini-web` | Gemini Web (网页版) | **T4** | `browser-session`（Google 分区 Cookie 含 `OSID`） | `desktop_local_node` | 否（`403 LOCAL_NODE_ONLY`，**严禁映射到 `gemini` API**） | BardChatUi `batchexecute` 流式对话 / Gems / 图片上传（≤10 张）/ 云端会话列表 | `https://gemini.google.com/app` | 仅桌面端 Google 登录窗口使用，Web 端经已授权桌面节点或直达原生网页 |
| 10 | `hermes` | Hermes | **T3** | `local-gateway-token`（HTTP/SSE Bearer Token） | `hub_private_gateway`（独立部署）或 `desktop_local_node`（本机回环） | **是（当网关独立部署且 Hub 可达）** | 本机回环发现、`~/.hermes/config.yaml` 仅留桌面 | 无固定公网 URL（自托管 `https://<private-gw>`） | 部署独立可达的 Hermes API Server 后，在 Web/Hub 录入私网网关 URL + 独立授权 Token → `test` 探测 `/health` / `/v1/models` → 实时 SSE 流式对话与委派 |
| 11 | `cue` | Cue | **T2**（待 OpenAPI 合规核准） | `hybrid-apikey-or-browser`（Connect-RPC/WS + Manus OpenAPI Key） | `desktop_local_node`（本阶段硬拒云托管） | 否（`403 LOCAL_NODE_ONLY`，原因 `OFFICIAL_OAUTH_PENDING`） | Native WS 对话 / Sandbox Computer / Agents / Contacts / Automations / Skills / Files | `https://cue.im/` | 桌面端通过窗口或 OpenAPI Key 登录，Web 端经桌面执行节点调用或跳转 `https://cue.im/` |
| 12 | `ds-bot` | DS Bot | **T3**（仅独立私网 `channel`/`mcp`） | `local-gateway-token`（`channel` Cookie/Token、`mcp` Bearer、`relay` Noise_IK） | `hub_private_gateway`（仅独立私网 `channel`/`mcp`）或 `desktop_local_node`（`relay` 必须本机） | **条件可用（仅独立私网 `channel`/`mcp` 网关；`relay` 禁止作云托管）** | 依赖配对主机的 Noise `relay`、本机磁盘配置探测、本机 Secret Vault | 无固定公网 URL（自托管私网网关） | 对独立部署的 DS-Bot 私网 `channel`/`mcp` 网关录入 URL + 独立 Token → `test` 探测 → 流式对话与委派；`relay` 模式绑定必须走桌面执行节点 |
| 13 | `today` | Today | **T4** | `desktop-credential-import`（桌面本机凭据文件/导入） | `desktop_local_node` | 否（`403 LOCAL_NODE_ONLY`） | 粘性个人会话 1.5s 轮询 / Quota / Ideas / Connectors / Tasks / Automations / Memories | `https://today.ai` | 仅桌面端本机登录与轮询（`supportsCollabRooms=false`、`isolatedDelegation=none`）；Web 端仅经桌面节点查看或跳官方网页 |
| 14 | `orca` | Orca | **T4** | `local-cli`（`execFile` 执行本机 `orca` CLI `--json`） | `desktop_local_node` | 否（`403 LOCAL_NODE_ONLY`） | 本机或配对主机的 `orca agent send/wait/read` 与本机文件系统访问 | `https://orca.dev/docs/bots` | 仅安装并登录 `orca` CLI 的桌面执行节点可用（`supportsCollabRooms=false`、`isolatedDelegation=none`）；Web 端离线时诚实提示 `503` |

---

## 二、逐平台源码实证详情（Adapter / 认证 / 前端专属组件 / 能力边界）

### 1. `antigravity`（Google Antigravity · T4 本机执行节点）
- **Adapter 与主进程源码**：
  - `src/adapters/antigravity/AntigravityAdapter.ts`、`src/adapters/capabilities.ts:97-119`
  - `src/main/antigravity/antigravityLogin.ts:1-18`（`BrowserWindow` + 隔离 Electron `persist:*` 分区，`GetUserProfile` 验活）、`antigravityClient.ts:1-18`（通过分区 `ses.fetch` 调用 `aicode.clients6.google.com/$rpc/...JetskiRemoteAgentProxyService/*`）、`antigravityCredentials.ts`、`antigravityDiagnostics.ts`、`antigravityIpc.ts`
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:116-127`（`tabs: ['overview', 'computer' (Environments), 'members' (Agents)]`，`supportsWebSession: true`）
  - 专属右栏组件：`src/renderer/src/components/antigravity/AntigravityInfoSections.tsx:45,180,312,431`（`AntigravityAccountAndModelSection`、`AntigravityConversationsSection`、`AntigravityEnvironmentsSection`、`AntigravityAgentsSection`）
  - 添加入口：`src/renderer/src/components/add-bot/AddBotDialog.tsx` + `src/renderer/src/hooks/usePlatformLogin.ts`（桌面 `openLogin` 窗口登录）
- **能力切分与实测接入路径**：
  - Web 独立执行：**不支持**（`POST /api/hub/v1/connectors` 硬拒 `403 LOCAL_NODE_ONLY`）。
  - 依赖桌面执行节点：会话流式、模型切换、云端环境/Agent 列表、原生 `WebSessionPane`。
  - 官方原生网页入口：`https://antigravity.google.com`（离线降级时提供受控 HTTPS 外链）。

### 2. `meta-muse`（Meta Muse · T4 本机执行节点）
- **Adapter 与主进程源码**：
  - `src/adapters/meta-muse/adapter.ts`、`src/adapters/meta-muse/electronBridge.ts`、`src/adapters/capabilities.ts:122-145`
  - `src/main/muse/museSessionManager.ts:1-18`（Electron Session + `BrowserWindow` + `WebContentsViewManager`）、`src/main/muse-native/gateway.ts:1-18`（`Noise_XX` over `wss://hatch.metaaivm.com/v1/noise` + HTTP-over-Noise RPC + NDJSON 订阅）、`controlPlane.ts`、`quota.ts`、`schedules.ts`、`files.ts`
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:24-36`（`tabs: ['overview', 'library', 'computer', 'members' (Sharing)]`，`supportsWebSession: true`）
  - 专属右栏与实时状态组件：`src/renderer/src/components/muse/` 全套真实组件——`ApprovalsSection.tsx:65`、`AgentDiagnosticSection.tsx:49`、`ComputerSection.tsx:21`、`ConnectorsSection.tsx:13`、`FilesSection.tsx:247`、`GoalsSection.tsx:40`、`IdeaCardsSection.tsx:146`、`InviteSection.tsx:13`、`MemorySection.tsx:136`、`MuseBrowserCard.tsx:22`、`PeersSection.tsx:66`、`PermissionsSection.tsx:132`、`ProxySection.tsx:182`、`QuotaSection.tsx:34`、`SchedulesSection.tsx:75`、`SessionsSection.tsx:24`、`SharedAgentsSection.tsx:82`、`SkillsSection.tsx:42`；配合全局 `DecisionInbox.tsx` / `LiveRunsPanel.tsx` / `QuotaOverviewStrip.tsx`
- **能力切分与实测接入路径**：
  - Web 独立执行：**不支持**（`403 LOCAL_NODE_ONLY`；禁止上传 Cookie、notary 或 Noise 凭据）。
  - 依赖桌面执行节点：全部对话、egress 审批（Approvals）、云电脑/浏览器卡片、文件/记忆/定时/配额/连接器。
  - 官方原生网页入口：`https://muse.ai`。

### 3. `grok`（Grok Bot · T2 待官方服务端 OAuth）
- **Adapter 与主进程源码**：
  - `src/adapters/grokbot/GrokBotAdapter.ts`、`src/adapters/capabilities.ts:147-170`
  - `src/main/grok/grokLogin.ts:1-18`（`BrowserWindow`/外部浏览器 + `authenticator.cursor.sh` + PKCE 轮询）、`connectClient.ts:1-10`（Connect-RPC `aiserver.v1.*`）、`grokAuthStore.ts`、`grokWatchManager.ts`、`grokSandAuth.ts`
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:37-49`（`tabs: ['overview', 'library', 'computer' (Sandbox), 'members' (Agents)]`）
  - 专属右栏组件：`src/renderer/src/components/grok/GrokInfoSections.tsx:59,2295-2304`（`GrokAccountAuthSection`、`GrokAgentsAndRoomsSection`、`GrokSessionsSection`、`GrokTasksAndSubagentsSection`、`GrokAutomationsSection`、`GrokMemoriesAndSkillsSection`、`GrokConnectorsAndMcpSection`、`GrokFilesSection`、`GrokComputerSection`、`GrokMembersSection`）
  - 添加入口：`AddBotDialog.tsx:100-108,147-166`（支持单账号同步全部服务端 Bot）
- **能力切分与实测接入路径**：
  - Web 独立执行：**本阶段不支持**（按已确认决策 `reject_all_t2_until_approved` 返回 `403 LOCAL_NODE_ONLY`，原因码 `OFFICIAL_OAUTH_PENDING`，严禁挪用桌面 PKCE 客户端身份）。
  - 依赖桌面执行节点：Connect-RPC 对话、SandBox、子任务、定时任务、审批与连接器管理。
  - 官方原生网页入口：`https://x.ai/bot`。

### 4. `dot`（OpenAI Dot · T2 待官方服务端 OAuth）
- **Adapter 与主进程源码**：
  - `src/adapters/dot/DotAdapter.ts`、`src/adapters/capabilities.ts:172-194`
  - `src/main/dot/dotLogin.ts`、`src/main/dot/dotAuth.ts`（Electron 分区同步、OAuth/手工 Token 导入）、`src/main/dot/dotClient.ts`（Calpico `messagingRoomId` + Orbit）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:63-74`（`tabs: ['overview', 'memory', 'library' (Pages)]`，`supportsWebSession: true`）
  - 专属右栏组件：`src/renderer/src/components/dot/DotInfoSections.tsx`（`DotCredentialsAndQuotaSection`、`DotGoalAndThreadsSection`、`DotLibrarySection`、`DotOrbitProfilesSection`）
- **能力切分与实测接入路径**：
  - Web 独立执行：**本阶段不支持**（`403 LOCAL_NODE_ONLY`，原因码 `OFFICIAL_OAUTH_PENDING`；严禁同步桌面分区 Cookie/Token）。
  - 依赖桌面执行节点：Calpico 房间对话、记忆、Orbit 角色与页面库；另外 `isolatedDelegation: 'none'`（默认单一持久房间，非经明确允许不作为会污染主对话的委派目标）。
  - 官方原生网页入口：`https://chatgpt.com/dots`（外部 Dot 官方客户端调用 Hub 好友则由 RHEA-625 标准 MCP 入口提供）。

### 5. `hark`（Hark · T4 本机执行节点）
- **Adapter 与主进程源码**：
  - `src/adapters/hark/HarkAdapter.ts`、`src/adapters/capabilities.ts:196-218`
  - `src/main/hark/harkLogin.ts`（Google 登录 + Cookie 探测）、`harkSession.ts`、`harkClient.ts`（REST + SSE）、`harkWebView.ts`
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:50-62`（`tabs: ['overview', 'library', 'computer', 'members' (Devices)]`，`supportsWebSession: true`）
  - 专属右栏组件：`src/renderer/src/components/hark/HarkInfoSections.tsx`（`HarkBillingSection`、`HarkComputerSection`、`HarkConnectorsSection`、`HarkConversationsSection`、`HarkHomeCardsSection`、`HarkInviteAndSessionsSection`、`HarkLibrarySection`、`HarkScheduledTasksSection`）以及 `HarkBrowserCard.tsx`、`HarkProjects.tsx`、`HarkScreenshot.tsx`
- **能力切分与实测接入路径**：
  - Web 独立执行：**不支持**（`403 LOCAL_NODE_ONLY`）。
  - 依赖桌面执行节点：实时对话、云端浏览器卡片、项目、定时任务、账单查看（且 `refusesRoomFrame=true`）。
  - 官方原生网页入口：`https://app.hark.com`。

### 6. `gemini`（Google Gemini API Key · **T1 云端原生可执行**）
- **Adapter 与主进程源码**：
  - `src/adapters/gemini/adapter.ts`、`src/adapters/capabilities.ts:220-243`
  - **纯 HTTPS SSE 内核（本次 RHEA-653 抽离）**：`src/main/gemini/geminiHttpCore.ts`（零 Electron 依赖、零 Store 依赖、零 `accountProxy` 依赖；完整保留 `models` 分页过滤、`:streamGenerateContent?alt=sse`、UTF-8 分片 SSE 解析、`groundingMetadata` 引用渲染、超时与 `AbortSignal` 取消、错误体防回显）
  - 桌面薄包装：`src/main/gemini/geminiClient.ts`（100% 保持既有导出，通过 `geminiStore.ts` + `proxyFetch` 调用 `geminiHttpCore`）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:75-82`（`tabs: ['overview']`，`supportsWebSession: true`）
  - 专属组件：`GeminiConnectForm.tsx`、`GeminiAccountsSettingsPanel.tsx`、`GeminiInfoSections.tsx`
- **能力切分与实测接入路径**：
  - **Web 端独立可执行（PC 关机可用）**：支持在 Hub 侧显式录入用户本人 Gemini API Key（可选配置模型/temperature/systemInstruction/grounding，默认锁定官方 `https://generativelanguage.googleapis.com`），支持实时流式回复、`AbortSignal` 中断、连通性测试与 `ephemeral-stateless` 跨 Bot 安全委派。
  - 官方申请/网页入口：`https://aistudio.google.com/apikey` / `https://gemini.google.com/app`。

### 7. `qwen`（Alibaba DashScope Qwen API Key · **T1 云端原生可执行**）
- **Adapter 与主进程源码**：
  - `src/adapters/qwen/adapter.ts`、`src/adapters/capabilities.ts:245-268`
  - **纯 HTTPS SSE 内核（本次 RHEA-653 抽离）**：`src/main/qwen/qwenHttpCore.ts`（严格白名单 `dashscope.aliyuncs.com` / `dashscope-intl.aliyuncs.com`、禁重定向、2 MiB 响应上限、`[DONE]` 提前结束、超时与 `AbortSignal` 取消、错误体脱敏）
  - 桌面薄包装：`src/main/qwen/qwenClient.ts`（100% 保持既有导出与单测行为）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:83-90`（`tabs: ['overview']`）
  - 专属组件：`QwenConnectForm.tsx`、`QwenAccountsSettingsPanel.tsx`、`QwenInfoSections.tsx`
- **能力切分与实测接入路径**：
  - **Web 端独立可执行（PC 关机可用）**：在 Hub 侧选择 `cn` / `intl` 区域并录入用户本人 DashScope API Key，即可实时 SSE 流式聊天、取消与跨 Bot 委派（注意 `attachments: 'none'`，纯文本对话）。
  - 官方申请入口：`https://dashscope.console.aliyun.com/apiKey`。

### 8. `doubao`（Volcengine Ark Doubao API Key · **T1 云端原生可执行**）
- **Adapter 与主进程源码**：
  - `src/adapters/doubao/adapter.ts`、`src/adapters/capabilities.ts:270-293`
  - **纯 HTTPS SSE 内核（本次 RHEA-653 抽离）**：`src/main/doubao/doubaoHttpCore.ts`（固定 `https://ark.cn-beijing.volces.com/api/v3/chat/completions`、禁重定向、过滤 `reasoning_content` 不污染正文、404 精准提示“请先在火山方舟控制台开通所选模型”、`[DONE]` 提前结束与 `AbortSignal` 取消）
  - 桌面薄包装：`src/main/doubao/doubaoClient.ts`（100% 保持既有导出与单测行为）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:91-98`（`tabs: ['overview']`）
  - 专属组件：`DoubaoConnectForm.tsx`、`DoubaoAccountsSettingsPanel.tsx`、`DoubaoInfoSections.tsx`
- **能力切分与实测接入路径**：
  - **Web 端独立可执行（PC 关机可用）**：在火山方舟控制台开通模型后，在 Hub 侧录入本人 Ark API Key 与模型 ID，即可实时 SSE 流式对话、取消与跨 Bot 委派（`attachments: 'none'`）。
  - 官方申请入口：`https://ark.volcengine.com/region:cn-beijing/apikey`。

### 9. `gemini-web`（Gemini Web 网页版 · T4 本机执行节点）
- **Adapter 与主进程源码**：
  - `src/adapters/gemini-web/GeminiWebAdapter.ts`、`src/adapters/capabilities.ts:295-318`
  - `src/main/gemini-web/geminiWebLogin.ts`（Google 登录窗口 + 持久分区 Cookie 含 `OSID`）、`geminiWebClient.ts`（BardChatUi `batchexecute` StreamGenerate）、`geminiWebAttachments.ts`（仅 PNG/JPEG/WebP/GIF）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:99-106`（`tabs: ['overview']`，`supportsWebSession: true`）
  - 专属右栏组件：`src/renderer/src/components/gemini-web/GeminiWebInfoSections.tsx:37,157`（`GeminiWebAccountSection`、`GeminiWebConversationsSection`）
- **能力切分与实测接入路径**：
  - Web 独立执行：**不支持**（`403 LOCAL_NODE_ONLY`，**严禁隐式路由至 `gemini` API Key**）。
  - 依赖桌面执行节点：网页会话对话、Gems、图片上传；取消仅 `local-abort-only`。
  - 官方原生网页入口：`https://gemini.google.com/app`。

### 10. `hermes`（Nous Hermes · **T3 独立私网网关可用 / 本机回环留桌面**）
- **Adapter 与主进程源码**：
  - `src/adapters/hermes/HermesAdapter.ts`、`src/adapters/capabilities.ts:320-343`
  - `src/main/hermes/hermesClient.ts:1-40`（`GET /health`、`/v1/models`、`POST /api/sessions/{id}/chat/stream` SSE、`/v1/chat/completions` 回退、`POST /v1/runs/{run_id}/stop`、`POST /v1/runs/{run_id}/approval`）、`hermesStore.ts`（本机回环发现仅留桌面）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:107-115`（`tabs: ['overview', 'computer' (Tools)]`）
  - 专属组件：`HermesAccountsSettingsPanel.tsx:25`、`HermesInfoSections.tsx:66,257,375,474,537`（`HermesServerSection`、`HermesSessionsSection`、`HermesJobsSection`、`HermesSkillsSection`、`HermesToolsetsSection`）
- **能力切分与实测接入路径**：
  - **Web 端独立可执行（条件）**：当 Hermes 网关部署于 Hub 网络可达的独立主机/私网时，可在 Hub 侧显式录入 `gatewayUrl` + 独立授权 `token`（`locality: 'hub_private_gateway'`），通过 `cloudConnectorRuntime.ts` 转发实时 SSE 与中断，PC 关机仍可用；若仅运行于用户个人电脑 `127.0.0.1:8642`，则必须作为桌面执行节点使用（禁止把本机回环伪装成云网关）。

### 11. `cue`（Manus Cue · T2 待 OpenAPI 合规核准）
- **Adapter 与主进程源码**：
  - `src/adapters/cue/CueAdapter.ts`、`src/adapters/capabilities.ts:345-367`
  - `src/main/cue/cueLogin.ts`、`cueDesktopHandoff.ts`（桌面子进程/协议回跳）、`cueChatSocket.ts`（Native Connect-RPC + WS）、`cueOpenApi.ts`（Manus OpenAPI Key 轮询）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:128-140`（`tabs: ['overview', 'library', 'computer', 'members' (Agents)]`，`supportsWebSession: true`）
  - 专属右栏组件：`src/renderer/src/components/cue/CueInfoSections.tsx:197-1051`（`CueAccountAuthSection`、`CueOverviewSection`、`CueSessionsSection`、`CueAutomationsSection`、`CueSkillsSection`、`CueFilesSection`、`CueComputerSection`、`CueConnectorsSection`、`CueAgentsSection`、`CueAgentContactsSection`）
- **能力切分与实测接入路径**：
  - Web 独立执行：**本阶段不支持**（按决策 `reject_all_t2_until_approved` 返回 `403 LOCAL_NODE_ONLY`，原因码 `OFFICIAL_OAUTH_PENDING`）。
  - 依赖桌面执行节点：全部 Native WS 与沙盒/技能/自动化/联系人能力。
  - 官方原生网页入口：`https://cue.im/`。

### 12. `ds-bot`（DeepSeek Harness DS Bot · **T3 仅独立私网 `channel`/`mcp` 可用；`relay` 必须本机**）
- **Adapter 与主进程源码**：
  - `src/adapters/dsbot/DsBotAdapter.ts`、`src/adapters/capabilities.ts:369-391`
  - `src/main/dsbot/dsBotClient.ts:1-20`（三协议：`channel` HTTP+SSE `/api/bot` & `/api/bot/feed`、`mcp` Streamable HTTP `POST /mcp` Bearer、`relay` Noise_IK WS）、`dsBotRelay.ts:1-18`、`dsBotStore.ts:1-18`（Electron `safeStorage` + 磁盘配置探测）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:141-151`（`tabs: ['overview', 'memory', 'members' (Agents)]`）
  - 专属组件：`DsBotConnectForm.tsx:53`、`DsBotAccountsSettingsPanel.tsx:19`、`DsBotInfoSections.tsx:50-616`（`DsBotServerSection`、`DsBotQuestionsSection`、`DsBotUsageSection`、`DsBotSchedulesSection`、`DsBotMemorySection`、`DsBotTeamRosterSection`）、`DsBotSecretCard.tsx:44,438`
- **能力切分与实测接入路径**：
  - **Web 端独立可执行（条件）**：仅当独立部署了 Hub 可直达的私网 `channel` 或 `mcp` 网关时，允许以 `hub_private_gateway` 录入网关 URL + 独立 Token；**显式拒绝 `relay` 运输模式在云端托管**（`403 LOCAL_NODE_ONLY`，遵循 ADR-002 Addendum“不能以中继在线代替主机在线”）。
  - 依赖桌面执行节点：配对主机的 Noise `relay`、本机密钥卡片交互与本机磁盘发现。

### 13. `today`（Today · T4 本机执行节点）
- **Adapter 与主进程源码**：
  - `src/adapters/today/TodayAdapter.ts`、`src/adapters/capabilities.ts:393-415`
  - `src/main/today/todayClient.ts:1-18`（桌面 credentials 文件导入、`securityVault`、1.5s `GET /v1/messages` 轮询）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:160-167`（`tabs: ['overview']`）
  - 专属组件：`TodayAccountsSettingsPanel.tsx:25`、`TodayInfoSections.tsx:52-388`（`TodayQuotaSection`、`TodayIdeasSection`、`TodayConnectorsSection`、`TodayTasksSection`、`TodayAutomationsSection`、`TodayMemoriesSection`）
- **能力切分与实测接入路径**：
  - Web 独立执行：**不支持**（`403 LOCAL_NODE_ONLY`，严禁上传本机凭据文件）。
  - 依赖桌面执行节点：粘性个人对话轮询（不支持群聊 `groupChat: false`、不支持流式与附件、不支持隔离委派）。
  - 官方原生网页入口：`https://today.ai`。

### 14. `orca`（Orca CLI · T4 本机执行节点）
- **Adapter 与主进程源码**：
  - `src/adapters/orca/OrcaAdapter.ts`、`src/adapters/capabilities.ts:417-439`
  - `src/main/orca/orcaClient.ts:1-18`（`execFile` 调用本机 `orca status/bot list/bot chats/agent send/wait/read --json`）、`orcaStore.ts:1-18`（仅保存二进制路径、`--environment` 主机与 bot 名，认证完全托管于本机 Orca 运行时）
- **前端真实专属面板 / Guidelines / 实时状态组件**：
  - Inspector 规格：`src/renderer/src/components/info/platformInspector.ts:152-159`（`tabs: ['overview']`）
  - 专属组件：`OrcaConnectForm.tsx:22`、`OrcaAccountsSettingsPanel.tsx:17`
- **能力切分与实测接入路径**：
  - Web 独立执行：**不支持**（`403 LOCAL_NODE_ONLY`）。
  - 依赖桌面执行节点：通过运行 `orca` CLI 的桌面执行节点执行；不支持群聊/流式/附件/隔离委派。
  - 官方文档/网页入口：`https://orca.dev/docs/bots`。

---

## 三、全局共享实时状态与管理面板核实（与 RHEA-654 统一工作区对接）

以下既有组件属于 14 平台统一外壳与实时运维底座，在纯 Web 模式下须与云连接器/桌面执行节点状态诚实联动，不得删除或 Mock 伪造：
- **实时任务与审批**：`src/renderer/src/components/sidebar/LiveRunsNavButton.tsx`、`src/renderer/src/components/workspace/LiveRunsPanel.tsx`、`LiveRunsOverviewPanel.tsx`、`DecisionInbox.tsx`、`QuotaOverviewStrip.tsx`
- **统一设置与安全中心**：`src/renderer/src/components/settings/SettingsView.tsx`、`PlatformAccountsSection.tsx`、`BotConnectionsSection.tsx`、`SchedulesSettingsSection.tsx`、`McpSettingsSection.tsx`、`DispatchMcpSettingsPanel.tsx`、`CredentialVaultSettingsPanel.tsx`、`GeneralSettingsSection.tsx`
- **统一右栏与添加弹窗**：`src/renderer/src/components/info/InfoPanel.tsx`、`src/renderer/src/components/info/platformInspector.ts`、`src/renderer/src/components/add-bot/AddBotDialog.tsx`

---

## 四、Hub 侧纯 JSON API 与桌面执行节点协议摘要（对接前端与 Rust Hub `RHEA-630`）

| 端点 | 方法 | 鉴权与作用域 | 行为与安全边界 |
|---|---|---|---|
| `/api/hub/v1/connectors/catalog` | `GET` | 已登录设备 (`sync:read`) | 返回全部 14 平台声明式能力、层级 (`T1`–`T4`)、支持执行位置、表单字段规范与官方网页入口 |
| `/api/hub/v1/connectors` | `GET` | 已登录设备 (`sync:read`) | 仅返回当前租户/账号授权可见的脱敏连接器列表（含 `connectorId`、四元组、`alias`、`state`、`keyVersion`、`keyFingerprint`、`lastTestedAtMs`、`lastTestStatus`），**绝不回传明文 Key/Secret** |
| `/api/hub/v1/connectors/:id` | `GET` | 已登录设备 (`sync:read`) | 返回单连接器脱敏状态 + 实时 `connectorState()` 评估结果 |
| `/api/hub/v1/connectors` | `POST` | 已登录设备 (`sync:write` + 重放保护) | 仅允许用户在 Hub 侧主动录入 T1 (`gemini`/`qwen`/`doubao`) API Key 或 T3 (`hermes`/`ds-bot` 非 `relay`) 私网网关 URL+Token，加密写入独立 `0600` `connectors-vault.json`；T4 与未核准 T2 统一硬拒 **`403 LOCAL_NODE_ONLY`**；自动按账号协作策略注册至 Hub 好友目录 |
| `/api/hub/v1/connectors/:id/test` | `POST` | 已登录设备 (`sync:write`) | 触发最小权限真实上游探测（Gemini `models`、Qwen/Doubao `max_tokens:1`、Hermes `/health`、DS-Bot `/api/bot` 或 `/mcp`），仅返回脱敏状态与错误码，绝不回显原始响应体/请求头 |
| `/api/hub/v1/connectors/:id` | `DELETE` | 已登录设备 (`device:manage` + 重放保护) | 物理擦除 `connectors-vault.json` 密文、递增吊销版本、中止该连接器所有在途 `AbortController`、写允许列表审计日志 |
| `/api/hub/v1/connector-runs` | `POST` | 已登录设备 (`sync:write` + 重放保护) | 对齐 `cloudConnectorContract.ts` `Command`（`execute` / `cancel`）：校验四元组与 `evaluateCommand`，执行 T1/T3 实时流式生成并将事件写入 `HubStore` + `/api/hub/v1/ws` 实时推送（所有出站帧经 `isPublicFrame` 密钥防漏校验）；若目标为 T4/T2 桌面节点且节点离线/心跳超时，明确返回 **`503 EXECUTION_NODE_OFFLINE`** + `nativeWebUrl` |
| `/api/hub/v1/delegations` | `POST` | 已登录设备 (`sync:write` + 重放保护) | 同一授权 `shared_workspace` 内跨 Bot 受控委派：`isolated_account` 严格返回 `403`；经 `src/shared/hub/delegationGuard.ts` 校验最小上下文、预算钳制、关联链防循环与幂等去重 → 调用目标 T1/T3 云连接器（或上报 T4 桌面节点离线 `503`）→ 将可溯源结果与任务状态写回原发起会话 |
| `/api/hub/v1/nodes/status` | `POST`/`GET` | 已登录设备 (`sync:write` / `sync:read`) | 复用 `HubStore` 既有桌面执行节点安全心跳与暴露 Bot 列表上报；心跳超过 TTL（默认 90s）自动判定离线 |
