# RHEA-689 封闭平台 Local Node Relay、透明能力门禁与跨 Bot 协作增量契约（FROZEN v1）

- **Contract ID**: `rhea-689-closed-platform-relay-contract/v1`
- **Extends**: `rhea-680-collab-contract/v1`（[`docs/architecture/rhea-680-background-friend-collab-contract.md`](./rhea-680-background-friend-collab-contract.md)）——本文件为面向封闭平台（非 API Key）的增量契约，**严禁修改或破坏已冻结的 `RHEA-680` v1 契约及其既有测试向量**
- **Architecture Mode**: **Rust-First 单一新功能后端（`rust/botark-hub`，面向 `18852` 独立 Hub）+ 共享客户端（`src/shared/`）**
- **Status**: **FROZEN（Phase A0 · `RHEA-692` 冻结产出，完整沉淀 `RHEA-689` 预研验收结论及独立源码复核补正，作为 Phase A / B / C / D 单一规范源）**
- **Source / Tracking Issues**: `RHEA-689`（封闭平台跨 Bot 找好友预研审计）→ `RHEA-692`（Phase A0 契约与黄金测试向量冻结）
- **Baseline Commit**: `3cb7860f043b95da084c7c8fceb0000776003260`（`main` @ `3cb7860`，已合入 PR #32 `RHEA-680`、PR #33 `RHEA-678`、PR #34 `RHEA-679`）
- **Version Discipline**: 严格遵循 `0.27.x` 补丁递增纪律（当前仓库 `package.json` 基线为 `0.27.0`；后续阶段仅按补丁递增，不擅自发版或跳大版本）
- **Golden Test Vectors**: [`docs/architecture/rhea-689-closed-platform-test-vectors.json`](./rhea-689-closed-platform-test-vectors.json)
- **Legacy TS Hub 历史基线边界（`18842` / `src/main/hubPrototype/`）**：
  - 严禁向旧 TS Hub（`src/main/hubPrototype/`）新增 Local Node Relay、封闭平台能力门禁或外部 MCP 新功能；`18842` 仅作历史基线与回滚路径保留，不触碰其网络/安全边界与现网数据。

---

## 0. 设计目标、源码基线实证与独立复核补正

### 0.1 安全、合规与架构红线（Fail-Closed）
1. **凭据与隐私零越界**：严禁读取、迁移或传输真实 API Key、Bearer Token、`whsec_` Webhook 密钥、浏览器 Cookie（`__Secure-1PSID` / `__Secure-3PSID` / `OSID` / `SAPISID` / `SIDCC`）、Electron Partition（`persist:*`）或本机 CLI 凭据。所有 T2/T4 封闭平台登录态严格保留在桌面执行节点（Trust Zone 3），**零上传 Hub**。
2. **绝不绕过第三方平台限制、绝不伪造能力**：不支持自动工具调用的平台绝不假装原生 Function Calling/MCP；无隔离会话的平台绝不静默污染用户主私聊；未完成真实账号授权实测的平台一律保持 `pending_live_authorization` 诚实降级。
3. **单一后端与单一协作状态机**：所有新后端能力仅面向 `rust/botark-hub` + `src/shared/` 共享类型声明，100% 复用 `RHEA-680` 的 `FriendCollabThread`（`cth_<uuidv7>`）、`FriendCollabRun`（`fcr_<uuidv7>`）、`CollabThreadMemory` 与四元组 `(hubId, providerId, accountId, botId)`，不另造第二套后台协作协议。
4. **合成自动化与真实实测严格分离**：开发与 CI 阶段全程仅使用 `127.0.0.1` 回环合成节点与合成上游（S1–S12），严禁触碰 `18842` / `18852` 现网数据，不开放公网；真实账号实测项（L1–L8）标注 `executionMode: "live_user_authorized_only"`，仅在用户显式授权后执行。
5. **Wire 字段命名一致**：所有 HTTP / WS / JSON 持久化与测试向量字段严格采用 **`camelCase`**（Rust `#[serde(rename_all = "camelCase")]` 与 `src/shared/` TypeScript 声明 1:1 对齐）。

### 0.2 基线源码实证与【独立复核补正 #1】：`delegation.rs` 双路径断层精确闭环定义

在基线 `3cb7860f043b95da084c7c8fceb0000776003260` 上经源码逐行核验，Rust Hub 当前面向 T2/T4 封闭平台（`can_enroll_in_hub: false`，见 `rust/botark-hub/src/connectors.rs:289-769`）存在**两条不同的在线断层路径**，外加桌面节点尚无消费端：

| 断层位置（精确源码路径） | 桌面节点离线行为（现状） | 桌面节点在线行为（现状缺陷） | Phase B 强制闭环目标 |
| :--- | :--- | :--- | :--- |
| **路径 A：`delegate_parallel`**<br>`rust/botark-hub/src/delegation.rs:1557-1678` | 诚实返回 `503 EXECUTION_NODE_OFFLINE` + `nativeWebUrl`（`1569-1580`） | 通过节点在线检查后继续调用 `inner.vault.find_active_by_route(&ctx.tenant_id, &task.target_route)`（`1611-1616`）；因 T2/T4 平台禁止入 Hub Vault，必然落入 **`503 CONNECTOR_NOT_ENROLLED`**（`1670-1677`） | 当 `requires_desktop == true` 且目标具备隔离会话且节点在线时，严禁查询 Hub Cloud Vault，直接创建/推进 `FriendCollabRun` 并入队至 **`LocalNodeCollabRelay`** 租约队列 |
| **路径 B：`create_delegation`**<br>`rust/botark-hub/src/delegation.rs:795-824`（配合 `706-725` 离线门禁） | 诚实返回 `503 EXECUTION_NODE_OFFLINE`（`706-725`） | 在 `requires_desktop == true` 时落盘一条 `status = "queued"` 的 `DelegationRecord` 并直接返回 **`200 OK`（`status: "desktop_node_dispatched"`）**；但因 `rust/botark-hub/src/server.rs:53-305` 无任何中继认领端点且 `src/main/desktopServer/localExecutionNode.ts:36-272` 仅发 `POST /api/hub/v1/nodes/status` 心跳，形成**无消费端的静默挂起（Silent Hang）** | **必须与路径 A 同步收口**：废止“无人消费的静默 `queued` + 假 `desktop_node_dispatched`”，统一收敛至 `RHEA-680` `FriendCollabRun`（`fcr_<uuidv7>`）+ `LocalNodeCollabRelay`（`claim` / `heartbeat` / `complete`）租约状态机，返回真实 `runId` / `collabThreadId` 与可追踪运行态 |
| **附带源码演进与资产缺口** | — | 1. `src/adapters/grokbot/GrokBotAdapter.ts:665-728` 已补齐 `receiptSessionId`，但群聊仍未预调 `StartFreshGrokBotConversation`，`capabilities.ts:154` 与 `context_governance.rs:1431` 保守维持 `returnsStableSessionId: false`；<br>2. `src/main/muse-native/methods.ts:130-132,269-293,326-340` 已登记 `custom_connectors.*` / `peers.*` / `shared_agents.*`，但 `sharedAgentNoise.ts:1-25` 证实 Msg3 ticket 尚未抓包验证，严禁标为可用；<br>3. `rust/botark-hub/src/grok_routine.rs:1-2827` 已实现并在 `lib.rs:9` 导出，但尚未挂载至 `server.rs`；外部 MCP 工具 `src/main/mcp/friendNetworkTools.ts:1-120` 尚在 TS 原型层 | Phase B 完成 Local Node Relay 与双路径收口；Phase C 迁入 Rust 原生外部 MCP（`friend_mcp.rs`）并挂载 `grok_routine.rs` 至 `server.rs` + `FriendCollabRun` |

> **Phase B 验收铁律**：任何仅修复 `delegate_parallel` 而遗留 `create_delegation` 静默挂起的实现，或仅修复 `create_delegation` 而遗留 `delegate_parallel` 返 `503 CONNECTOR_NOT_ENROLLED` 的实现，均视为**未达标**。两条路径必须共享同一 `FriendCollabRun` + `LocalNodeCollabRelay` 调度入口。

### 0.3 端到端闭环架构

```mermaid
flowchart LR
  subgraph Callers["发起入口（绝不伪造能力）"]
    C1["BotArk Web / 桌面 / 移动 UI<br/>(用户显式触发)"]
    C2["官方 MCP 客户端<br/>(Dot / Grok / Hermes)"]
  end

  subgraph Hub["Rust Hub 唯一权威后端 (rust/botark-hub)"]
    G["权限 / 四元组 / 防环 / 幂等 / 能力门禁<br/>(ClosedPlatformCollabCapability)"]
    FSM["RHEA-680 唯一协作引擎<br/>FriendCollabThread (cth_) + FriendCollabRun (fcr_)<br/>CollabThreadMemory (仅本线程增量摘要)"]
    R1["T1 / T3 云直连执行器"]
    R2["Local Node Relay 租约协调器<br/>(claim / heartbeat / complete)"]
    R3["Grok Routine Webhook + MCP 回调<br/>(grok_routine.rs)"]
  end

  subgraph Node["已授权桌面执行节点 (Zone 3 · 零凭据上传)"]
    W["LocalExecutionNode Relay Worker<br/>(主动出站 HTTPS/TLS 1.3 + Bearer + Replay)"]
    AD["原版隔离适配器<br/>Grok / Muse / Gemini Web / Hark / Antigravity / Dot(Codex)"]
  end

  C1 --> G
  C2 --> G
  G --> FSM
  FSM --> R1
  FSM --> R2
  FSM --> R3
  W -- "1. 主动出站 claim / heartbeat / complete" --> R2
  W --> AD
```

---

## 1. 三大真实通道与全 14 平台能力审计矩阵

### 1.1 三大真实通道定义

| 通道编号 | 通道名称 | 适用前提与信任边界 | 离线 / 不可用行为 |
| :--- | :--- | :--- | :--- |
| **通道 ①** | **Local Node Relay**（已授权桌面适配器 + 本地执行节点） | 用户已在桌面端完成对应平台合法登录并启用 Local Execution Node；凭据/Cookie/Partition/CLI 严格留在桌面 Zone 3，零上传 Hub | 桌面节点离线默认 **fail-closed** 返回 `503 EXECUTION_NODE_OFFLINE` + `nativeDeepLinkUrl`；仅显式允许短队列策略时入 `queued`（TTL ≤ 15 min） |
| **通道 ②** | **Official Protocol / MCP / Routine / Formal API** | 平台官方明确提供标准 MCP Client、Routine Triggers Webhook + MCP 回传或正式开放 API，且用户完成独立 OAuth / Bearer 授权 | 授权缺失、吊销或官方计划未开放时诚实拒绝（`401` / `403`），绝不绕过第三方限制或伪造登录 |
| **通道 ③** | **Transparent Capability Gating + 原会话深链 / 用户显式桥接** | 平台原生不支持外部自主工具调用，或缺少隔离会话能力（自动发消息会污染用户主私聊） | UI 诚实展示限制原因，提供「打开官方原会话」深链或「用户显式确认后手动桥接」，禁止自动后台投递 |

### 1.2 全 14 平台封闭协作能力矩阵（9 个 T2/T4 封闭平台 + 2 个 T3 自托管 + 3 个 T1 云直连对照）

> **证据分级标签**：`[已验证事实]` = 冻结基线源码/单测实证 ｜ `[平台能力限制]` = 第三方平台协议/产品边界决定 ｜ `[待真实账号授权实测]` = 协议/文档存在但须用户本人实号确认

| `providerId` | Tier & 认证 | 发起方（Caller A）可行通道 | 被咨询方（Target B）可行通道与隔离度 | 取消语义 (`cancellationSemantics`) | 原生入口深链 (`nativeDeepLinkUrl`) | 现状分级与核心限制 | 源码 / 文档证据 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`dot`**<br>(ChatGPT / Dot / Codex) | **T2** · `hybrid-oauth-or-browser` (`OFFICIAL_OAUTH_PENDING`) | **通道 ② 优先**：Developer Mode 原生 Streamable HTTP MCP Client（`botark.friends.*`）；**通道 ① 辅助**：Hub 显式编排 | **默认通道 ③（硬拒 `403 TARGET_NO_ISOLATED_SESSION`）**：Calpico 单持久 `messagingRoomId`（`isolatedDelegation: 'none'`）；<br>**条件通道 ①（待 L3 实测）**：Codex App-Server `thread/start` 隔离线程（须用户显式策略放行） | `server_interrupt` (`turn/interrupt` / `runtime/pause`) | `https://chatgpt.com/dots` | `[已验证事实]` 文本 MCP 入口可行；`[平台能力限制]` 官方实时语音动态 MCP 写操作受计划/策略限制；Calpico 单房间禁自动写入；`[待真实账号授权实测]` L1/L2/L3 | `src/adapters/capabilities.ts:172-194`<br>`src/adapters/dot/DotAdapter.ts:36-40`<br>`src/main/dot/dotClient.ts:84,313-324,1522,1782`<br>`docs/dot/protocol.md:50-108`<br>`rust/botark-hub/src/connectors.rs:413-444` |
| **`grok`**<br>(Grok Bot / xAI Sand) | **T2** · `oauth-pkce` (`OFFICIAL_OAUTH_PENDING`) | **通道 ② 潜在**：存在 `GetGrokBotAgentCustomMcp` / `UpdateGrokBotAgentCustomMcp`；**通道 ① 可用**：Hub 编排 | **通道 ①（已验证最成熟）**：桌面节点 `StartFreshGrokBotConversation`（`fresh_session`）；<br>**通道 ②（官方异步）**：Routine Triggers Webhook (`200/202`) + `botark_grok_routine_callback` | 通道 ①：`server_interrupt` (`InterruptGrokBotAgentRun`)；<br>通道 ②：`local_wait_aborted` | `https://x.ai/bot` | `[已验证事实]` `dispatchGrok.ts` 与 `grok_routine.rs` 已闭环设计，`GrokBotAdapter.ts:728` 回传 `receiptSessionId`；`[平台能力限制]` 消费级语音不支持通用 MCP；T2 禁入 Hub Vault；`[待真实账号授权实测]` L5/L6 | `src/adapters/capabilities.ts:147-170`<br>`src/adapters/grokbot/GrokBotAdapter.ts:665-728`<br>`src/main/mcp/dispatchGrok.ts:78-115`<br>`rust/botark-hub/src/grok_routine.rs:1-55`<br>`rust/botark-hub/src/connectors.rs:380-412` |
| **`meta-muse`**<br>(Meta Muse / Hatch) | **T4** · `browser-session` (`Noise_XX` WSS + Electron 分区) | **仅通道 ③**（`autonomousToolCalling: 'unsupported'`，无已验证通用外部 MCP Client） | **通道 ①（可行）**：桌面节点 `session.start` + `chat.stream`（`fresh_session`）；命中 `egress.approvals` 须穿透至 `waiting_approval` | `server_interrupt` (`chat.stop_turn`) | `https://muse.ai` | `[已验证事实]` `session.start` / `chat.stream` / `egress.approvals` 已证实；`[平台能力限制]` 无通用外部 MCP Client；`shared_agents.*` Msg3 ticket 缺失严禁标可用；`[待真实账号授权实测]` L4 | `src/adapters/capabilities.ts:122-145`<br>`src/adapters/meta-muse/adapter.ts:34-43`<br>`src/main/muse-native/methods.ts:91,130-132,269-293,321,326-340`<br>`src/main/muse-native/sharedAgentNoise.ts:1-25`<br>`rust/botark-hub/src/connectors.rs:347-379` |
| **`gemini-web`**<br>(Google Gemini 网页版) | **T4** · `browser-session` (Google Cookie + host-only `OSID`) | **仅通道 ③**（`BardChatUi batchexecute` 无外部 MCP Client） | **通道 ①（受限可行）**：桌面节点 `StreamGenerate`（`sessionId: undefined` 开新会话，`fresh_session`）；仅支持 ≤10 张图片；**严禁隐式路由至 `gemini` API Key** | **`local_wait_aborted`**（无远端中断 RPC，仅中止本地流） | `https://gemini.google.com/app` | `[已验证事实]` 协议解析完备；`[平台能力限制]` Cookie 易过期、无 SLA、无远端 cancel RPC；`[待真实账号授权实测]` L7 | `src/adapters/capabilities.ts:295-318`<br>`docs/gemini-web/README.md:33-147`<br>`rust/botark-hub/src/connectors.rs:584-614`<br>`rust/botark-hub/src/context_governance.rs:1553-1575` |
| **`hark`**<br>(Hark Pro) | **T4** · `browser-session` (Google `better-auth` Cookie) | **仅通道 ③**（`refusesRoomFrame: true`，无外部 MCP Client） | **通道 ①（受限可行）**：桌面节点 `POST /api/conversations` (`createConversation`，`fresh_session`) + 纯助手提示词（严禁注入 `[TOOL]` 框）；`/secrets/reveal` 默认禁代理 | `server_interrupt` (`pause-agent` / `stop-tool`) | `https://app.hark.com` | `[已验证事实]` `refusesRoomFrame=true` 已证实；`[平台能力限制]` 拒绝多 Agent `[TOOL]` 帧；`[待真实账号授权实测]` L8 | `src/adapters/capabilities.ts:196-218`<br>`docs/hark/protocol.md:1-200`<br>`rust/botark-hub/src/connectors.rs:445-476`<br>`rust/botark-hub/src/context_governance.rs:1463-1484` |
| **`antigravity`**<br>(Google Antigravity) | **T4** · `browser-session` (`SAPISIDHASH` + gRPC-Web) | **仅通道 ③**（无外部 MCP Client / 宿主函数调用） | **通道 ①（受限可行）**：桌面节点 `StartCascade`（`fresh_session`）；不支持外发附件；出现 `needs_approval` 必须转 `waiting_approval` 并引导网页确认 | `server_interrupt` (`CancelCascade`) | `https://antigravity.google.com` | `[已验证事实]` `StartCascade` / `CancelCascade` 已证实；`[平台能力限制]` 审批无法在 BotArk 内直接决策；`[待真实账号授权实测]` L8 | `src/adapters/capabilities.ts:97-119`<br>`src/main/antigravity/antigravityClient.ts:140,638-655`<br>`rust/botark-hub/src/connectors.rs:314-346` |
| **`cue`**<br>(Manus Cue) | **T2** · `hybrid-apikey-or-browser` (`OFFICIAL_OAUTH_PENDING`) | **仅通道 ③**（未证实外接自定义 MCP Client） | **默认通道 ③（硬拒 `403 TARGET_NO_ISOLATED_SESSION`）**：`cueOpenApi.ts:286` 缺省回落 `IM_TASK` 污染主对话（`isolatedDelegation: 'none'`）；仅显式指定独立子 Agent 会话且用户确认时可评估通道 ① | `server_interrupt` (`cancelCueNativeTurn` / `task.stop`) | `https://cue.im/` | `[已验证事实]` Native WS 与 OpenAPI 双通道已实现；`[平台能力限制]` 缺省污染 `IM_TASK`，T2 禁入 Hub Vault；`[待真实账号授权实测]` 独立临时会话 RPC | `src/adapters/capabilities.ts:345-367`<br>`src/main/cue/cueOpenApi.ts:14,232-239,283-293`<br>`rust/botark-hub/src/connectors.rs:650-681` |
| **`orca`**<br>(Orca Local CLI) | **T4** · `local-cli` (`execFile orca --json`) | **仅通道 ③**（`groupChat: false`，无 MCP Client） | **仅通道 ③（硬拒 `403 TARGET_NO_ISOLATED_SESSION`）**：CLI 强绑定单一 Home Chat，无流式、无附件、审批留 App | `server_interrupt` (终止 CLI 子进程) | `https://orca.dev/docs/bots` | `[已验证事实]` CLI `agent send/wait/read` 已验证；`[平台能力限制]` 自动后台必污染 Home Chat，严禁自动后台委派 | `src/adapters/capabilities.ts:417-439`<br>`docs/orca/README.md:36-119`<br>`rust/botark-hub/src/connectors.rs:743-768` |
| **`today`**<br>(Today) | **T4** · `desktop-credential-import` | **仅通道 ③**（`groupChat: false`，无 MCP Client） | **仅通道 ③（硬拒 `403 TARGET_NO_ISOLATED_SESSION`）**：单一粘性个人线程 + 1.5s HTTP 轮询，无流式/附件 | `local_wait_aborted`（中止本地轮询） | `https://today.ai` | `[已验证事实]` 凭据导入与轮询已证实；`[平台能力限制]` 单一粘性主线程，仅支持原会话/手动桥接 | `src/adapters/capabilities.ts:393-415`<br>`src/main/today/todayClient.ts:28-29,425-437`<br>`rust/botark-hub/src/connectors.rs:716-742` |
| **`hermes`**<br>(T3 自托管网关对照) | **T3** · `local-gateway-token` | **通道 ② 优先**：原生 `mcp_servers` YAML 客户端 | **Hub 私网网关直连**（独立部署时 PC 关机可用）或 **通道 ①**（本机 `127.0.0.1` 回环）；`fresh_session` | `server_interrupt` (`POST /v1/runs/{id}/stop`) | `null`（私有网关无固定公开页） | `[已验证事实]` 独立私网可独立云执行；本机回环依赖桌面节点 | `src/adapters/capabilities.ts:320-343`<br>`rust/botark-hub/src/connectors.rs:615-649` |
| **`ds-bot`**<br>(T3 自托管网关对照) | **T3** · `local-gateway-token` (`channel` / `mcp` / `relay`) | **仅通道 ③**（对 BotArk 是 MCP Server，非外部 MCP Client） | **默认通道 ③（硬拒 `403 TARGET_NO_ISOLATED_SESSION`）**：`isolatedDelegation: 'none'`（固定频道/群通道）；`relay` (Noise_IK) 硬拒云托管 | `server_interrupt` (`stopRun`) | `null`（私有网关无固定公开页） | `[已验证事实]` `channel`/`mcp` 独立私网可入 Hub，但默认无隔离会话 | `src/adapters/capabilities.ts:369-391`<br>`rust/botark-hub/src/connectors.rs:682-715` |
| **`gemini`**<br>(T1 云 API 对照) | **T1** · `api-key` | 经 Hub / 工具编排 | **Hub 云直连**（`hub_cloud_direct`，`ephemeral_stateless`，PC 关机可用） | `server_interrupt`（HTTP Abort） | `https://gemini.google.com/app` | `[已验证事实]` T1 云端独立执行；严禁与 `gemini-web` 混用 | `rust/botark-hub/src/connectors.rs:477-513` |
| **`qwen`**<br>(T1 云 API 对照) | **T1** · `api-key` | 经 Hub / 工具编排 | **Hub 云直连**（`hub_cloud_direct`，`ephemeral_stateless`，PC 关机可用） | `server_interrupt`（HTTP Abort） | `https://dashscope.console.aliyun.com` | `[已验证事实]` T1 云端独立执行，锁定官方 DashScope 域名 | `rust/botark-hub/src/connectors.rs:514-548` |
| **`doubao`**<br>(T1 云 API 对照) | **T1** · `api-key` | 经 Hub / 工具编排 | **Hub 云直连**（`hub_cloud_direct`，`ephemeral_stateless`，PC 关机可用） | `server_interrupt`（HTTP Abort） | `https://ark.volcengine.com` | `[已验证事实]` T1 云端独立执行，锁定官方火山方舟域名 | `rust/botark-hub/src/connectors.rs:549-583` |

### 1.3 高频跨封闭平台「A 找 B」组合速查

| 典型组合 | 可行判定 | 真实执行链路 | 关键约束与降级 |
| :--- | :--- | :--- | :--- |
| **Dot (A) → Grok (B)** | **可行（双通道）** | 路径 1（推荐）：Dot 官方 MCP → Rust Hub `botark.friends.*` → Local Node Relay → `StartFreshGrokBotConversation`；<br>路径 2（无桌面异步）：Rust Hub → Grok Routine Webhook + `botark_grok_routine_callback` | 路径 1 需桌面节点在线；路径 2 需真实授权且取消为 `local_wait_aborted` |
| **Dot (A) → Muse (B)** | **可行（通道 ② + ①）** | Dot 官方 MCP → Rust Hub → Local Node Relay → Muse `session.start` + `chat.stream` | 离线返 `503 EXECUTION_NODE_OFFLINE` + `https://muse.ai`；命中 `egress.approvals` 转 `waiting_approval` 绝不绕过 |
| **Dot (A) → Gemini Web (B)** | **受限可行（通道 ② + ①）** | Dot 官方 MCP → Rust Hub → Local Node Relay → `geminiWebClient` (`sessionId: undefined`) | 严禁静默切 `gemini` API Key；取消为 `local_wait_aborted`；Cookie 过期转 `degraded_error` |
| **Grok (A) → Muse / Gemini Web / T1 (B)** | **条件可行（通道 ②/① + ①/T1）** | 若实号验证 Grok Custom MCP 可用则直调 Rust Hub MCP；否则由用户在 BotArk 内显式触发 Hub 编排 | 未完成 L6 实号验证前诚实标注 `pending_live_authorization` |
| **Muse / Gemini Web / Hark / Antigravity (A) → 任意 B** | **仅支持用户显式桥接 / Hub 编排** | 平台无外部 MCP Client；由用户在原会话触发 BotArk UI，经 Rust Hub 创建 `FriendCollabRun` 后回传归属摘要 | UI 强制展示「不支持该 Bot 自主调用工具，由 BotArk 显式桥接」，零假装原生工具调用 |
| **任意 A → Dot (Calpico) / 缺省 Cue / Orca / Today / 默认 DS Bot (B)** | **默认硬拒（通道 ③）** | `isolatedDelegation === 'none'`，自动发消息将污染目标主对话 | Rust Hub 硬拒 `403 TARGET_NO_ISOLATED_SESSION`，UI 展示 `manual_bridge_or_deeplink` + 原生入口深链 |

---

## 2. 透明能力声明与三态门禁契约（`ClosedPlatformCollabCapability`）

### 2.1 共享数据结构（`src/shared/hub/botAvailability.ts` ↔ `rust/botark-hub/src/models.rs`）

在 `/api/hub/v1/connectors/catalog` 与 `/api/hub/v1/directory/bots/availability` 中新增正交字段 `closedPlatformCollabCapability`（严禁前端自行硬编码猜测平台能力）：

```ts
export type ClosedPlatformCollabUiMode =
  | 'auto_background_collab'     // 「支持自动后台咨询」
  | 'requires_local_node_online' // 「需已授权本地节点在线」
  | 'manual_bridge_or_deeplink'  // 「仅支持原会话跳转/手动桥接」

export type CollabVerificationStatus =
  | 'verified_synthetic'
  | 'verified_live_authorized'
  | 'pending_live_authorization'
  | 'platform_unsupported'

export type ClosedPlatformTransportChannel =
  | 'hub_cloud_direct'
  | 'local_node_relay'
  | 'official_routine_webhook_mcp'
  | 'none_manual_bridge_only'

export type ClosedPlatformCancellationSemantics =
  | 'queued_only'
  | 'server_interrupt'
  | 'local_wait_aborted'

export interface CallerCollabCapability {
  autonomousViaOfficialMcp: boolean
  autonomousViaHostFunctionCalling: boolean
  manualHubOrchestration: boolean
  verificationStatus: CollabVerificationStatus
  honestLimitation?: string
}

export interface TargetCollabCapability {
  canAutoBackgroundConsult: boolean
  transportChannel: ClosedPlatformTransportChannel
  isolatedSessionMode: 'ephemeral_stateless' | 'fresh_session' | 'none'
  cancellationSemantics: ClosedPlatformCancellationSemantics
  requiresDesktopNodeOnline: boolean
  requiresHumanApprovalOnHighRisk: boolean
  offlineFallbackPolicy: 'fail_closed' | 'queue_until_ttl'
  nativeDeepLinkUrl?: string | null
  verificationStatus: CollabVerificationStatus
  honestLimitation?: string
}

export interface ClosedPlatformCollabCapability {
  providerId: string
  tier: 'T1' | 'T2' | 'T3' | 'T4'
  /** UI 唯一驱动字段：Web / 桌面 / Android / iOS 严格共用 */
  uiBadgeMode: ClosedPlatformCollabUiMode
  callerSupport: CallerCollabCapability
  targetSupport: TargetCollabCapability
}
```

### 2.2 `uiBadgeMode` 确定性解析规则（Rust Hub 权威计算）

输入：平台目录项 `catalogEntry`（`connectors.rs`）、实时可用性状态 `availabilityState`（`botAvailability.ts` / `availability.rs`）、账号/单对隔离态 `isIsolated`（`isolated_account` 或单对隔离）、节点实时在线态 `desktopNodeOnline`（心跳在 `90_000ms` 内且暴露该 `targetRouteKey`）。

按以下**严格优先顺序**判定（不可颠倒）：

1. **规则 1（无隔离会话目标强门禁）**：若 `catalogEntry.isolatedDelegation === 'none'`（即 `dot` Calpico 默认、`cue` 缺省、`orca`、`today`、`ds-bot` 默认）→ 恒定返回：
   - `uiBadgeMode = 'manual_bridge_or_deeplink'`
   - `targetSupport.canAutoBackgroundConsult = false`
   - `targetSupport.transportChannel = 'none_manual_bridge_only'`
   - `targetSupport.isolatedSessionMode = 'none'`
   - 任何尝试自动后台咨询的写入请求必须硬拒 **`403 TARGET_NO_ISOLATED_SESSION`**。
2. **规则 2（账号隔离 / 单对隔离 / 吊销）**：若 `isIsolated === true` 或 `availabilityState === 'revoked'` → 返回：
   - `uiBadgeMode = 'manual_bridge_or_deeplink'`
   - `targetSupport.canAutoBackgroundConsult = false`
   - `honestLimitation` 显式标注账号隔离/关系隔离/已吊销（不泄露其他账号详情）。
3. **规则 3（T1 云直连 & T3 独立私网网关就绪）**：若 `effectiveLocality ∈ {'hub_cloud_connector', 'hub_private_gateway'}` 且 `availabilityState === 'cloud_ready'` 且 `isolatedDelegation !== 'none'` → 返回：
   - `uiBadgeMode = 'auto_background_collab'`
   - `targetSupport.canAutoBackgroundConsult = true`
   - `targetSupport.transportChannel = 'hub_cloud_direct'`
   - `targetSupport.requiresDesktopNodeOnline = false`。
4. **规则 4（T2/T4 或本机回环 T3，具备 `fresh_session` 隔离能力）**：
   - 若 `desktopNodeOnline === true` 且 `availabilityState === 'local_online'` → 返回：
     - `uiBadgeMode = 'auto_background_collab'`
     - `targetSupport.canAutoBackgroundConsult = true`
     - `targetSupport.transportChannel = 'local_node_relay'`
     - `targetSupport.requiresDesktopNodeOnline = true`。
   - 若 `desktopNodeOnline === false`（`waiting_local_node` / `unconnected` / `degraded_error`）→ 返回：
     - `uiBadgeMode = 'requires_local_node_online'`
     - `targetSupport.canAutoBackgroundConsult = false`
     - `targetSupport.transportChannel = 'local_node_relay'`
     - `targetSupport.requiresDesktopNodeOnline = true`
     - `targetSupport.nativeDeepLinkUrl = catalogEntry.nativeWebUrl`。
   - （特例：`grok` 在显式启用官方 Routine Webhook 且完成用户授权且桌面离线时，可声明 `transportChannel = 'official_routine_webhook_mcp'`，但默认未授权前保持 `requires_local_node_online`）。
5. **规则 5（T1/T3 云端尚未配置或认证错误）**：当 T1/T3 处于 `unconnected` / `degraded_error` 时，`canAutoBackgroundConsult = false`，`uiBadgeMode = 'manual_bridge_or_deeplink'`，提示配置或重新授权，绝不假报在线。

---

## 3. 【独立源码复核补正 #2】`RHEA-680` v1 FSM 增量跃迁显式声明

### 3.1 与 `RHEA-680` v1 基线 FSM 的边界对齐
现行已冻结的 `docs/architecture/rhea-680-background-friend-collab-contract.md` §3.2 仅定义：
- `compiling_context -> waiting_approval`（执行前人类审批门禁）
- `waiting_approval -> dispatching`（审批通过后派发）

封闭平台在 Local Node Relay 执行期间存在**平台侧执行期审批（In-Flight Platform Approval）**：例如 Meta Muse 在 `chat.stream` 阶段触发 `egress.approvals`，或 Google Antigravity 在 Cascade 执行期间触发 `needs_approval`（对应 S7）。此时 `FriendCollabRun` 已处于 `dispatching` 或 `waiting_reply`，若不允许受控转入 `waiting_approval`，将导致无法诚实呈现待审批态。

### 3.2 版本化增量跃迁定义（`fsmProfile: "rhea-689-relay-delta/v1"`）

本规范**不修改** `RHEA-680` 的 12 态枚举集合（仍为 6 活跃态 + 6 终态），仅在满足**增量激活门禁**时受控追加 3 条合法边：

- **增量激活门禁（必须同时满足）**：
  1. Run 启用扩展剖面：`transportChannel === 'local_node_relay'` 或 `fsmExtensionFlags.includes('in_flight_platform_approval')`；
  2. 携带非空、已脱敏的 `platformApprovalRef`（如 `muse_egress_appr_...`、`ag_cascade_appr_...`）。

| 增量跃迁边 | 触发条件 | 附加校验与前置状态约束 | Active Runs 行为 |
| :--- | :--- | :--- | :--- |
| **`dispatching -> waiting_approval`** | `platform_approval_required_in_flight` | 须携带非空 `platformApprovalRef`；记录 `approvalEnteredFrom = 'dispatching'` | 保持活跃，`waitingOn = 'approval'`，展示平台审批引导与深链 |
| **`waiting_reply -> waiting_approval`** | `platform_approval_required_in_flight` | 须携带非空 `platformApprovalRef`；记录 `approvalEnteredFrom = 'waiting_reply'` | 保持活跃，`waitingOn = 'approval'`，绝不伪造完成或静默自动放行 |
| **`waiting_approval -> waiting_reply`** | `platform_approval_granted_resume_stream` | **仅当** `approvalEnteredFrom === 'waiting_reply'` 且当前租约 `leaseId` 仍有效、未被取消/撤权时允许恢复流式等待；若 `approvalEnteredFrom === 'compiling_context'` 或 `'dispatching'`，严禁跳过 `dispatching` | 保持活跃，`waitingOn = 'running'` |
| `waiting_approval -> dispatching` | `approval_granted`（沿用 `RHEA-680` v1） | 预审批通过或平台审批后需要重新派发 | 保持活跃，`waitingOn = 'running'` |
| `waiting_approval -> cancelled \| revoked_cancelled \| timeout \| failed` | 拒绝 / 撤权 / 审批超时 / Hub 重启（与 `RHEA-680` v1 100% 一致） | 进入终态，不推进 `botCursors` | 立即移出 Active Runs |

### 3.3 严格兼容铁律（严禁破坏 `rhea-680-test-vectors.json`）
1. **默认基线零破坏**：在默认 `rhea-680-v1` 校验模式（即 `transportChannel === 'hub_cloud_direct'` 或未携带 `platformApprovalRef`）下，FSM 跃迁表必须与 `docs/architecture/rhea-680-test-vectors.json#stateMachineVectors` **100% 字节级一致**，`dispatching -> waiting_approval`、`waiting_reply -> waiting_approval`、`waiting_approval -> waiting_reply` 仍保持禁止。
2. **既有非法边永不放开**：`queued -> completed`、`queued -> waiting_reply`、`dispatching -> queued`、`waiting_reply -> compiling_context`、`synthesizing -> dispatching` 以及**全部 6 个终态的任何出边**在所有剖面下均永久禁止。
3. **验证要求**：Phase B 的 `cargo test --locked` 必须**同时加载并通过** `docs/architecture/rhea-680-test-vectors.json` 与 `docs/architecture/rhea-689-closed-platform-test-vectors.json` 两份黄金向量。

---

## 4. `LocalNodeCollabRelay` 拉取/租约端点与运行态保障

### 4.1 主动出站安全前提（Pull / Lease）
- 桌面执行节点主动向 Rust Hub 发起 HTTPS/TLS 1.3（本地回环实验环境允许 `127.0.0.1` / `::1`）+ `Authorization: Bearer <deviceSessionToken>` + `X-Hub-Timestamp` + `X-Hub-Nonce` 防重放请求。
- Rust Hub 强制校验该令牌绑定的 `(tenantId, accountId, deviceId)` 与路径 `{nodeId}` 注册归属一致且设备未被吊销；**绝不**要求桌面节点开放任何入站监听端口，**绝不**在请求或响应中传输平台凭据。

### 4.2 3 个标准中继端点契约（仅新增于 `rust/botark-hub/src/server.rs`）

| # | Method & Path | 鉴权与作用域 | 请求载荷（`camelCase`） | 响应契约（`200 OK`） | 关键错误码 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | `POST /api/hub/v1/nodes/{nodeId}/collab-jobs/claim` | `Bearer`（绑定 `nodeId` + `deviceId` + `accountId` + Replay） | `{ maxJobs?: number (默认 1, 上限 4), waitMs?: number (默认 20000, 上限 25000), supportedProviders?: string[], exposedBotKeys: string[] }` | `{ ok: true, serverTimeMs: number, leases: LocalNodeCollabJobLease[] }`（超时无任务返空数组 `[]`；认领成功将 `FriendCollabRun` 由 `queued`/`compiling_context` 推进至 `dispatching`，分配 `leaseId: "njl_<uuidv7>"` 与 `leaseExpiresAtMs = nowMs + 35_000`） | `401 UNAUTHORIZED`、`403 DEVICE_REVOKED`、`403 NODE_LEASE_MISMATCH`（`nodeId` 不归属当前设备/账号）、`429 RATE_LIMITED` |
| **2** | `POST /api/hub/v1/nodes/{nodeId}/collab-jobs/{leaseId}/heartbeat` | `Bearer` + Replay | `{ phase: 'dispatching' \| 'accepted_by_platform' \| 'streaming' \| 'waiting_platform_approval', acceptedAtMs?: number, platformApprovalRef?: string, platformApprovalUrl?: string, progressLabel?: string }` | `{ ok: true, leaseExpiresAtMs: number, runState: FriendCollabRunState, cancelRequested: boolean, revoked: boolean, cancelReason?: string }`（每 10s 续期 35s；上报 `acceptedAtMs` 固化幂等栅栏；`phase === 'accepted_by_platform' \| 'streaming'` 推进至 `waiting_reply`；`phase === 'waiting_platform_approval'` + `platformApprovalRef` 按 §3.2 推进至 `waiting_approval`） | `403 DEVICE_REVOKED`、`403 NODE_LEASE_MISMATCH`、`403 COLLAB_PERMISSION_REVOKED`（同步返回 `revoked: true` 供节点立即中断）、`409 NODE_LEASE_EXPIRED`、`409 RUN_ALREADY_TERMINAL` |
| **3** | `POST /api/hub/v1/nodes/{nodeId}/collab-jobs/{leaseId}/complete` | `Bearer` + Replay | `LocalNodeJobCompleteInput`（含 `outcome`, `replyText?`, `providerSessionId?`, `cancellationOutcome?`, `errorCode?`, `sanitizedError?`, `acceptedAtMs?`） | `{ ok: true, runId: string, state: FriendCollabRunState, cursorAdvanced: boolean, collabProviderSessionIdBound?: string }`（入库前执行 `assert_no_secrets`；仅 `outcome === 'completed'` 且权限有效时写入内部协作归档、更新 `CollabThreadMemory`、绑定线程专属 `collabProviderSessionId` 并推进 `botCursors`） | `403 COLLAB_PERMISSION_REVOKED`（运行中已撤权，零脏写）、`403 SECRET_REJECTED`（回复夹带敏感凭据）、`403 NODE_LEASE_MISMATCH`、`409 RUN_ALREADY_TERMINAL`（超时/取消/重启后迟到回传拒收）、`409 NODE_LEASE_EXPIRED` |

### 4.3 Rust 与共享 TypeScript 结构体骨架（1:1 `camelCase` 对齐）

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNodeCollabJobLease {
    pub lease_id: String,                   // "njl_<uuidv7>"
    pub run_id: String,                     // RHEA-680 "fcr_<uuidv7>"
    pub collab_thread_id: String,           // RHEA-680 "cth_<uuidv7>"
    pub collab_scope_key: String,           // RHEA-680 64-hex
    pub dedup_key: String,                  // RHEA-680 64-hex
    pub target_route: BotRouteTuple,
    pub caller_route: BotRouteTuple,
    pub caller_display_name: String,
    pub topic_key: String,
    pub turn_index: u32,
    pub isolated_session_mode: String,      // 仅允许 "fresh_session"
    pub includes_full_history: bool,        // 强不变量：恒为 false
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collab_provider_session_id: Option<String>,
    pub system_prefix: String,              // 仅本线程 CollabThreadMemory 脱敏摘要
    pub core_question: String,              // 仅本轮脱敏问题
    pub authorized_excerpts: Vec<String>,
    pub lease_expires_at_ms: i64,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNodeJobHeartbeatInput {
    pub phase: String, // "dispatching" | "accepted_by_platform" | "streaming" | "waiting_platform_approval"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform_approval_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform_approval_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNodeJobCompleteInput {
    pub outcome: String, // "completed" | "failed" | "timeout" | "cancelled" | "auth_expired"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancellation_outcome: Option<String>, // "queued_cancelled" | "remote_interrupted" | "local_wait_aborted"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sanitized_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted_at_ms: Option<i64>,
}
```

### 4.4 `acceptedAtMs` 幂等栅栏、节点离线与重启零重发语义

| 异常场景 | `acceptedAtMs` 状态 | `FriendCollabRun` 收敛终态 | `errorCode` & `retryable` | 自动重发 / 游标推进 |
| :--- | :--- | :--- | :--- | :--- |
| 发起时桌面节点离线或心跳超过 `90_000ms` | `null` | `node_offline`（HTTP `503` + `nativeWebUrl`） | `EXECUTION_NODE_OFFLINE` / `retryable: true` | **不自动重发**，不推进游标；上线后显式 `POST /collab/runs/:id/retry` |
| 认领后尚未送达平台即租约过期（`35_000ms`）或节点离线 | `null` | `node_offline` | `EXECUTION_NODE_OFFLINE` / `retryable: true` | **不自动重发**，不推进游标 |
| 节点已上报 `acceptedAtMs`（平台已接收消息）后断链或租约过期 | 非空时间戳 | **`failed`** | `NODE_DISCONNECTED_AFTER_ACCEPT` / `retryable: true` | **绝对禁止自动重发**（防止第三方平台收到重复消息），不推进游标；迟到 `complete` 返 `409 RUN_ALREADY_TERMINAL` |
| 节点已上报 `acceptedAtMs` 后 Rust Hub 进程重启 | 非空时间戳 | **`failed`** | `HUB_RESTART_INTERRUPTED` / `retryable: true` | `upstreamCallsOnRestart === 0`，不推进游标；持久化 `dedupKey` 重放返 `deduplicated: true`；需用户显式新 `retryIdempotencyKey` 重试 |
| 目标平台登录态/Cookie 过期（如 Gemini Web `auth_expired`） | 任意 | `failed` | `PROVIDER_AUTH_EXPIRED` / `retryable: true`（`recoveryAction: 'reauthorize_connector'`） | 不推进游标，绝不回落至 `gemini` API Key |

### 4.5 连续上下文最小摘要投递与 `collabProviderSessionId` DM 隔离
1. **`includesFullHistory: false` 强不变量**：下发 `LocalNodeCollabJobLease` 前强制由 `RHEA-680` §4 增量编译器构造 `systemPrefix`（仅本线程 `CollabThreadMemory`）+ `coreQuestion` + `authorizedExcerpts`，绝不携带用户原私聊全量历史。
2. **同线程 3+ 轮复用**：
   - `turnIndex === 1`（或上游会话失效轮转）时，`lease.collabProviderSessionId = null`；桌面节点必须调用对应平台隔离建会话原语（Grok `StartFreshGrokBotConversation`、Muse `session.start`、Gemini Web `sessionId: undefined`、Hark `createConversation`、Antigravity `StartCascade`），并将生成的独立会话 ID 通过 `complete.providerSessionId` 回传，绑定到 `FriendCollabThread.collabProviderSessionId`。
   - `turnIndex >= 2` 时，Hub 下发同一 `collabProviderSessionId` 与本轮增量上下文，连续多轮记忆连贯。
3. **用户主动 DM 硬隔离**：`FriendCollabThread.collabProviderSessionId` 仅属于 `surface: 'internal_collab'` 的指定 `collabScopeKey`，**绝对禁止**读取、复用或写入用户主动与该 Bot 聊天的 `surface: 'inbox'` DM session。

### 4.6 三态诚实取消传播（`cancellationOutcome`）

| 取消时机 / 平台能力 | 节点与 Hub 动作 | 诚实回报值 (`cancellationOutcome`) | 迟到回传处理 |
| :--- | :--- | :--- | :--- |
| 任务仍在 Hub 队列尚未被节点发出至上游平台 | Hub 直接置 `cancelled`，移除出队列 | **`queued_cancelled`** | 迟到 `claim` 不可见；迟到 `complete` 返 `409 RUN_ALREADY_TERMINAL` |
| 已送达支持远端中断 RPC 的平台（`meta-muse` `chat.stop_turn`、`grok` 通道 ① `InterruptGrokBotAgentRun`、`hark` `pause-agent`、`antigravity` `CancelCascade`、`dot` `turn/interrupt`、`cue` `task.stop`） | Hub 在 `heartbeat`（或节点 WS）下发 `cancelRequested: true` → 节点调用远端中断 RPC → `complete` 确认 | **`remote_interrupted`** | 不写入归档，不推进 `botCursors`；后续重复回传返 `409 RUN_ALREADY_TERMINAL` |
| 已送达无公开远端中断 RPC 的平台（`gemini-web`、`today`、`grok` 通道 ② Routine Webhook） | 节点中止本地等待流 / Hub 中止等待回传，诚实提示远端可能仍在后台完成但结果将被丢弃 | **`local_wait_aborted`** | 迟到 `complete` 或 `botark_grok_routine_callback` 一律硬拒 **`409 RUN_ALREADY_TERMINAL`**，零归档写入、不推进 `botCursors` |

---

## 5. 安全隔离、凭据零泄漏与跨通道防循环护栏

### 5.1 四维作用域授权与实时撤权中止
- **认领与执行四维校验**：`tenantId` 一致 ∧ `shared_workspace` 策略允许 ∧ 非单对好友隔离 ∧ `node.accountId === targetRoute.accountId` ∧ `targetRouteKey ∈ node.exposedBotKeys` ∧ 节点设备未吊销。任一不满足立即 fail-closed 返回 `403`（`FORBIDDEN` / `ISOLATED_ACCOUNT_DENIED` / `FRIEND_RELATIONSHIP_ISOLATED` / `DEVICE_REVOKED` / `NODE_LEASE_MISMATCH`）。
- **运行中撤权即时收敛**：在途任务执行期间，若目标账号切为 `isolated_account`、单对好友设为隔离、目标连接器/节点被下线或绑定设备被吊销：
  1. Rust Hub 同事务触发 `CancellationToken::cancel()`，活跃 `FriendCollabRun` 立即转入终态 **`revoked_cancelled`**（`retryable: false`、`errorCode: 'COLLAB_PERMISSION_REVOKED'`），关联 `FriendCollabThread` 置为 **`closed_revoked`**；
  2. 下一次 `heartbeat` 返回 `{ cancelRequested: true, revoked: true, cancelReason: 'COLLAB_PERMISSION_REVOKED' }`，驱动桌面节点立即中断；
  3. 桌面节点随后若尝试调用 `complete` 提交结果，Rust Hub 必须硬拒 **`403 COLLAB_PERMISSION_REVOKED`**，零脏写、不推进游标。

### 5.2 入站 / 出站凭据零泄漏与 `security.rs` 增量要求
- **双端拦截**：Hub 下发 `LocalNodeCollabJobLease` 前（出站）及接收 `complete` 回传后（入站）均必须执行 `assert_no_secrets`；任何夹带以下模式的载荷一律硬拒 **`403 SECRET_REJECTED`**，且 WS 广播帧与审计日志零明文：
  - 既有 `rust/botark-hub/src/security.rs:416-455` 规则：`pem-private-key`、`openai-style-key`（`sk-...`）、`google-api-key`（`AIza...`）、`aws-access-key`、`github-token`、`slack-token`、`bearer-header`、`google-auth-cookie`（`SAPISID=` / `__Secure-1PSID=` / `__Secure-3PSID=` / `SIDCC=` / `OSID=`）、`vault-internal-ref`（`internal.*`）；
  - **Phase B 必须追加规则**：Standard Webhooks 密钥模式 `\bwhsec_[A-Za-z0-9+/=_-]{12,}\b` 与 Electron 分区路径模式 `\bpersist:[a-zA-Z0-9._:-]{2,}\b`。

### 5.3 跨通道统一防循环护栏
- **Local Node Relay**、**Rust 原生外部 MCP（`botark.friends.*`）** 与 **Grok Routine Webhook** 三条通道必须共享同一持久化 `traceByCorrelation` 与 `hopsByCorrelation` 账本：
  - 硬上限常量（调用方不可调高）：`maxDepth <= 3`、`maxTotalHops <= 8`、`maxRoundsPerChain <= 6`、`maxAutoHopsPerTrigger = 1`；
  - 检测以下任一条件一律 fail-closed 硬拒 **`403 DELEGATION_GUARD_BLOCKED`**（附 `details.denyCode`）：
    - `self_delegation_forbidden`（`A → A`）
    - `cycle_detected`（跨通道 `A → B → A` 或 `A → B → C → A`）
    - `duplicate_hop_in_chain`
    - `max_depth_exceeded`
    - `max_hops_exceeded`

### 5.4 WS 投影与脱敏审计白名单约束
- 严格继承 `RHEA-680` §5.4 的 `collab_run.updated` / `collab_thread.updated` 白名单剥离原则：`collabProviderSessionId`、`coreQuestion`、`replyText`、`systemPrefix`、`authorizedExcerpts`、平台审批原始载荷与一切凭据字段**永不**出现在 WS 广播帧或审计日志中。
- 审计记录仅写入脱敏结构化白名单字段：`runId`、`collabThreadId`、`nodeId`、`leaseId`、`callerRouteKey`、`targetRouteKey`、`transportChannel`、`cancellationOutcome`、`errorCode`、`atMs`。

---

## 6. 外部官方 MCP 与 Grok Routine 接入 `FriendCollabRun` 契约（Phase C）

### 6.1 Rust 原生外部 MCP（`botark.friends.*` → `rust/botark-hub/src/friend_mcp.rs`）
- 将 `src/main/mcp/friendNetworkTools.ts` + `RHEA-625` OAuth 2.1 / RFC 9728 安全内核迁入 `rust/botark-hub`，提供标准 Streamable HTTP MCP 工具：`botark.friends.discover`、`botark.friends.delegate_parallel`、`botark.friends.get_status`、`botark.friends.cancel`。
- 外部官方 MCP 客户端（如合成 Dot MCP Client）经 OAuth / Bearer 并发咨询「T1 云直连（如 `gemini`）+ Local Node Relay（如 `meta-muse`）」时：
  - 同一 `batchId` 下真并发执行（遵循 `HARD_MAX_PARALLEL_CONCURRENCY = 4`），各自产出标准 `FriendCollabRun`（`fcr_<uuidv7>`）；
  - 单目标失败或离线（如本地节点离线返 `node_offline`）不影响同批次其他已就绪目标完成（部分成功语义）；
  - 与内部协作共享同一 `correlationId` 跨通道防循环账本。

### 6.2 Grok Official Routine Webhook + MCP 回传接线（`rust/botark-hub/src/grok_routine.rs`）
- 将已导出于 `rust/botark-hub/src/lib.rs:9` 的 `grok_routine.rs` 挂载至 `server.rs` 并桥接至 `FriendCollabRun`：
  1. 默认 `allow_live_external_requests = false`，防止未授权触达真实 Grok 域名；
  2. Webhook `POST` 返回 HTTP `200` / `202` 时，**严格映射为 `FriendCollabRun.state = 'waiting_reply'`**（`awaitingMcpCallback: true`），**绝不伪造完成**；
  3. 仅当经 `127.0.0.1` / `::1`（非回环需 TLS，否则 `403 TLS_REQUIRED`）收到 Standard Webhooks HMAC-SHA256 验签通过且 5 元组（`requestId`, `tenantId`, `accountId`, `targetRoutineId`, `correlationId`）完全匹配的 `botark_grok_routine_callback` 后，方推进 `waiting_reply -> synthesizing -> completed`（或 `failed`）并推进游标；
  4. 用户取消时因无官方强停 Routine API，诚实回报 `cancellationOutcome = 'local_wait_aborted'`；取消或超时后任何迟到 `botark_grok_routine_callback` 一律硬拒 **`409 RUN_ALREADY_TERMINAL`**（零覆写、零推进游标）。

---

## 7. 错误码与 HTTP 状态码增量表

| 错误码 | HTTP Status | 来源 | 语义 |
| :--- | :--- | :--- | :--- |
| **`TARGET_NO_ISOLATED_SESSION`** | `403` | 本规范新增 | 目标平台 `isolatedDelegation === 'none'`（`orca` / `today` / Calpico `dot` / 缺省 `cue` / 默认 `ds-bot`），硬拒自动后台咨询以防污染主对话 |
| **`NODE_LEASE_MISMATCH`** | `403` | 本规范新增 | `nodeId` / `leaseId` 与当前认证令牌绑定的 `(tenantId, accountId, deviceId)` 不匹配 |
| **`NODE_LEASE_EXPIRED`** | `409` | 本规范新增 | 节点租约已超过 35s TTL 未续期，拒绝继续心跳或提交结果 |
| **`NODE_DISCONNECTED_AFTER_ACCEPT`** | *(run.errorCode)* | 本规范新增 | 节点已上报 `acceptedAtMs` 后断链/租约超时，收敛为 `failed`（`retryable: true`），严禁自动重发 |
| **`PROVIDER_AUTH_EXPIRED`** | *(run.errorCode)* | 本规范新增 | 桌面节点侧目标平台登录态/Cookie 过期，引导重新登录，严禁静默切其他渠道 |
| `EXECUTION_NODE_OFFLINE` | `503` | 复用 `RHEA-680` | 桌面执行节点离线或心跳超过 `90_000ms`（附 `nativeWebUrl`） |
| `COLLAB_PERMISSION_REVOKED` | `403` | 复用 `RHEA-680` | 运行中撤权中止或迟到 `complete` 被撤权拒绝 |
| `SECRET_REJECTED` | `403` | 复用 `RHEA-680` | 入站/出站载荷命中凭据/密钥/Cookie/Partition 拦截规则 |
| `DELEGATION_GUARD_BLOCKED` | `403` | 复用 `RHEA-680` | 跨通道防环、自委派、跳数或深度超限 |
| `FULL_HISTORY_FORBIDDEN` | `403` | 复用 `RHEA-680` | 尝试传入 `includesFullHistory: true` 或全量人类私聊 |
| `ISOLATED_ACCOUNT_DENIED` / `FRIEND_RELATIONSHIP_ISOLATED` | `403` | 复用 `RHEA-680` | 跨账号隔离或单对好友关系隔离 |
| `RUN_ALREADY_TERMINAL` | `409` | 复用 `RHEA-680` | 取消/超时/重启收敛后迟到 `complete` 或 `botark_grok_routine_callback` 被拒收 |
| `IDEMPOTENCY_CONFLICT` | `409` | 复用 `RHEA-680` | 同幂等键/去重键但载荷哈希冲突 |
| `CONCURRENCY_LIMIT_EXCEEDED` | `429` | 复用 `RHEA-680` | 超出并行硬上限（`HARD_MAX_PARALLEL_CONCURRENCY = 4`） |

---

## 8. 分阶段实施路线与双轨验收清单（S1–S12 + L1–L8）

### 8.1 分阶段实施路线（严格 `0.27.x` 补丁递增，零合并冲突）

| 阶段 | 核心交付范围（仅 Rust-First + `src/shared/`） | 前置依赖 | 退出门禁 |
| :--- | :--- | :--- | :--- |
| **Phase A0（`RHEA-692`，本批次）** | 冻结本契约文档与 `rhea-689-closed-platform-test-vectors.json`（纯文档 PR，零业务代码改动） | `RHEA-689` 验收通过 | 轻量 JSON/向量自洽校验通过 + GitHub CI 门禁全绿 |
| **Phase A** | 在 `rust/botark-hub/src/{models,connectors,availability,context_governance}.rs` 与 `src/shared/hub/botAvailability.ts` 落地 `ClosedPlatformCollabCapability` 及全端三态 UI 门禁 | `RHEA-685` & `RHEA-686` 合流 | S1 全 14 平台向量 100% 通过，零假占位 |
| **Phase B** | 实现 `LocalNodeCollabRelay`（`claim`/`heartbeat`/`complete`）、同时收口 `delegation.rs` 双路径（`795-824` & `1557-1678`）、接入 §3.2 受控 FSM 增量边与 `security.rs` 规则补齐、桌面端 `localExecutionNode.ts` Relay Worker | Phase A 完成 | `rhea-680-test-vectors.json` + `rhea-689-closed-platform-test-vectors.json`（S1–S10）`cargo test --locked` 全绿 |
| **Phase C** | 迁入 Rust 原生外部 MCP（`friend_mcp.rs`）并将 `grok_routine.rs` 挂载至 `server.rs` 与 `FriendCollabRun` | Phase B 完成 | S11–S12 回环 E2E 与安全负向测试 100% 通过 |
| **Phase D（人控实测门禁）** | 用户/Dot 在显式授权环境下逐平台执行 L1–L8 实测（Muse → Dot/Codex → Gemini Web → Antigravity → Grok），仅实测通过项更新 `verificationStatus = 'verified_live_authorized'` | Phase B/C 通过 + 用户显式授权 | L1–L8 实证留档，未通过项维持诚实降级 |

### 8.2 黄金测试向量覆盖矩阵（详见 `rhea-689-closed-platform-test-vectors.json`）

- **A 类（合成自动化门禁 S1–S12，零真实凭据、纯回环执行）**：
  - **S1**：全 14 平台（T1/T2/T3/T4）在节点在线/离线、隔离/未隔离、认证过期下的 `ClosedPlatformCollabCapability`、`uiBadgeMode` 与 `nativeDeepLinkUrl`；
  - **S2**：`LocalNodeCollabJobLease` 最小脱敏载荷（`includesFullHistory: false`）、完整中继闭环与普通 `inbox` 零增长；
  - **S3**：同线程连续 3 轮 `collabProviderSessionId` 复用与用户主动 DM 严格隔离；
  - **S4**：节点离线/心跳超时 `503 EXECUTION_NODE_OFFLINE` + `nativeWebUrl` 与重连后显式重试；
  - **S5**：`acceptedAtMs` 上报后断链/Rust Hub 重启收敛为 `failed`（`upstreamCallsOnRestart === 0`、不推进游标、迟到 `complete` 返 `409`）；
  - **S6**：三态诚实取消（`queued_cancelled` / `remote_interrupted` / `local_wait_aborted` + 迟到回传 `409`）；
  - **S7**：Muse `egress.approvals` 与 Antigravity `needs_approval` 执行期审批穿透（`rhea-689-relay-delta/v1`）；
  - **S8**：无隔离会话目标（`orca` / `today` / Calpico `dot` / 缺省 `cue` / 默认 `ds-bot`）硬拒 `403 TARGET_NO_ISOLATED_SESSION`；
  - **S9**：跨账号/单对隔离与运行中撤权即时 `revoked_cancelled` + 迟到 `complete` 返 `403 COLLAB_PERMISSION_REVOKED`；
  - **S10**：入站/出站合成敏感模式拦截 `403 SECRET_REJECTED` 与跨通道 `A → B → A` 循环拦截 `403 DELEGATION_GUARD_BLOCKED`；
  - **S11**：Rust 原生外部 MCP（`botark.friends.*`）并发咨询 T1 + Local Node 复用 `FriendCollabRun`；
  - **S12**：Grok Routine Webhook `202 -> waiting_reply -> callback -> completed` 及取消/超时迟到回传 `409`。
- **B 类（实号授权清单 L1–L8，`executionMode: "live_user_authorized_only"`）**：
  - 覆盖 Dot 文本 Custom MCP（L1）、Dot 实时语音边界（L2）、Dot Codex App-Server `thread/start` 隔离与 `CODEX_PLATFORM_INFERENCE_GUARD`（L3）、Meta Muse 实号与 `egress.approvals`（L4）、Grok 桌面节点独立会话（L5）、Grok 官方 Custom MCP / Routine Triggers（L6）、Gemini Web 现网 `batchexecute` 与隔离（L7）、Hark / Antigravity 实号隔离与降级（L8）。自动化套件读取此清单时必须跳过实号执行，**严禁伪造真实账号实测结论**。
