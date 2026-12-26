# ADR-002: 独立可自部署 Hub、同步安全威胁模型、BotArk/Multica 权责边界与跨 Bot 私聊委派协议（v1.1 返修定稿）

- **状态**: Accepted（Stage 2 集成收敛定稿 — 已按 `Lthero` 在 `RHEA-621` 决策卡片拍板结果与找茬官第 2 轮条件完成 4-PR 单一 SSOT 收口）
- **关联任务**: `RHEA-615` / `RHEA-629`（父任务 `RHEA-612` / `RHEA-621`，覆盖 Project Overview rev 5 & rev 6，已收敛对齐 PR #5/#6/#7/#8/#11）
- **冻结源码基线**: `lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`
- **对应共享契约与独立安全/护栏单测**:
  - `src/shared/hub/crypto.ts`（FIPS 180-4 SHA-256 / HMAC-SHA256）
  - `src/shared/hub/types.ts`
  - `src/shared/hub/delegationGuard.ts` + `src/shared/hub/delegationGuard.test.ts`
  - `src/shared/hub/syncSecurityGuard.ts` + `src/shared/hub/syncSecurityGuard.test.ts`

---

## 1. 现有基础设施审计与复用盘点

| 现有模块 | 源码路径 | 已具备能力（保留复用） | 现有缺口（本 ADR 解决） |
|---|---|---|---|
| **Mobile Sync Bridge** | `src/main/mobileSync/mobileSyncServer.ts:1-260`<br>`src/shared/mobileSync.ts:1-600`<br>`src/main/mobileSync/mobileSyncCrypto.ts:1-72` | QR 配对、设备 SHA-256 Token、能力协商降级、AES-256-GCM（兼容 Apple CryptoKit）、发送指纹去重。 | 强依赖桌面常开；全量快照非持久游标事件流；无多端离线冲突恢复；无短期凭证 TTL 上限、Refresh 轮换/宽限窗与防重放校验。 |
| **持久化 Outbox** | `src/main/outbox/outboxStore.ts:1-371`<br>`src/shared/outbox.ts:1-200` | `0600` 原子持久化、`claim -> ack -> release` 状态机、崩溃恢复防双发。 | 仅服务单桌面 Renderer；需泛化为跨设备离线变更队列与服务端归属+CAS 冲突校验。 |
| **Dispatch MCP Server** | `src/main/mcp/dispatchServer.ts:1-260`<br>`dispatchGrok.ts` / `dispatchRegistry.ts`<br>`dispatchPolicy.ts` / `dispatchApprovals.ts`<br>`dispatchAuditLog.ts` / `activeRuns.ts` | 标准 `StreamableHTTPServerTransport`、多 Token 吊销、分类策略（`credentials`/`payment` 硬拒绝）、Decision Inbox 审批、脱敏审计、`ActiveRunsRegistry`。 | 仅限 Grok；`DispatchTaskRegistry` 仅内存态；无多平台好友目录、无 `isolatedDelegation` 能力检查、无服务端关联链总跳数与受限信任租约。 |
| **MCP Client Hub** | `src/main/mcp/hub.ts:1-120` | 已集成 `@modelcontextprotocol/sdk` `StreamableHTTPClientTransport` / `SSE` / `Stdio`。 | 轻量对接 Multica 官方 MCP 时可直接复用，不复刻执行调度器。 |

---

## 2. 独立可自部署 Hub 架构（不依赖桌面常开）

### 2.1 四域信任边界与总体拓扑

```mermaid
flowchart TB
    subgraph Z1["Trust Zone 1: Client Devices (iOS / Android / Web / Desktop UI)"]
        IOS["iOS / Android Native App"]
        WEB["Web Client"]
        DESK_UI["Desktop UI (Mac/Win/Linux)"]
    end

    subgraph Z2["Trust Zone 2: Standalone Hub Core (权威协调与零信任边界)"]
        GATE["Sync Security Gate (Release Blocker)<br/>前置IP限流 -> 强制TLS 1.3 -> 模糊401防枚举<br/>-> 短凭证(<=15m)+签名+64宽滑窗防重放 -> 2D实时授权"]
        STOR["三组最小存储抽象 (暂不绑定 SQL/DB)<br/>EventLogStore (主体下推+不透明游标)<br/>ErasableContentStore (物理擦除正文槽)<br/>SecurityStateStore (重启持久化吊销/防重放/配对票)"]
        DIR["Authorized Bot Directory & Delegation Guard<br/>(防枚举 / 向下裁剪预算 / 服务端总跳数 / Scoped Lease)"]
        DEC["DecisionDocument Store & Multica MCP Client"]
    end

    subgraph Z3["Trust Zone 3: Desktop Bridge Node (本地私钥/Cookie 物理隔离边界)"]
        KEYCHAIN["OS Keychain / Vault<br/>(Cookie / API Key / 私钥永不上传 Hub)"]
        LOCAL_ADP["Local Browser/CLI Adapters & Local Files<br/>(仅暴露显式勾选的 Bot/目录)"]
    end

    subgraph Z4["Trust Zone 4: Third-Party Providers & External Systems"]
        PROVIDERS["官方 API / 模型厂商 (Grok / Muse / Gemini / Dot ...)"]
        MULTICA["Multica MCP (Streamable HTTP + OAuth)<br/>研发项目/Issue/拆解/PR 权威系统"]
    end

    IOS & WEB & DESK_UI <-->|"TLS 1.3 + Short Token(<=15m) + HMAC/Ed25519 + 64-Window"| GATE
    GATE --> STOR
    GATE --> DIR
    GATE --> DEC
    Z2 <-->|"mTLS / 短期桥接凭证 (离线排队或显式失败)"| LOCAL_ADP
    KEYCHAIN --- LOCAL_ADP
    DIR -.->|"官方 API / 经桥接执行"| PROVIDERS
    DEC <-->|"审批后双幂等键提交 / 只读同步权威状态"| MULTICA
```

### 2.2 移动端轻负载增量游标协议与三组最小存储抽象（暂缓 SQL/DB 选型）

1. **移动端 Telegram 级轻负载同步（`src/shared/hub/types.ts`）**：
   - `LightweightConversationPreview` 驱动冷启动会话列表（仅含末条预览、未读/提及角标、`boardroomMode`、在途运行/审批/外链任务计数）。
   - `SyncCursorRequest` / `SyncCursorResponse` 使用**绑定主体的不透明游标 `OpaqueSyncCursor`**（消除连续全局 `hubSeq` 泄露隐藏房间事件量的侧信道），默认 `lightweightMedia: true` 按需加载附件，并随包同步 `ConversationReadWatermark`。
2. **三组最小存储抽象（DEC-105 C — 仍暂不做 SQL/数据库选型）**：
   - 遵循 `Lthero` 要求，P0/P1 不绑定 PostgreSQL/SQLite 或引入重型外部服务，但收口为三组清晰抽象接口以支撑 PR #5 集成安全放行条件：
     1. **`EventLogStore`**：`readEventsForPrincipal(principal, request)` 将租户/账号/成员权限下推至查询层，返回绑定主体的不透明游标，事件元数据仅含 `contentRef`。
     2. **`ErasableContentStore`**：独立存放加密正文槽，支持 `eraseContent(contentRef)` 物理删除，与 Append-Only 事件日志天然解耦。
     3. **`SecurityStateStore`**：以原子持久化保证设备注册、吊销列表、一次性 `PairingTicket`、Refresh 轮换状态与防重放滑窗在**进程重启后不丢失**。

---

## 3. Hub 同步安全架构与威胁模型（发布阻断项 / Release Blocker — Overview rev 6）

> **发布阻断原则**：**严禁“先公开暴露服务、再补安全”**。以下控制已完整落地于 `src/shared/hub/syncSecurityGuard.ts` 并经 `syncSecurityGuard.test.ts` 独立负向验证，与 PR #5（`RHEA-622`）及 PR #8（`RHEA-624`）全链路对齐。

### 3.1 STRIDE 威胁模型与强制控制矩阵

| 威胁类别 | 典型攻击/失效场景 | 强制安全控制（`syncSecurityGuard.ts`） | 独立负面测试覆盖 |
|---|---|---|---|
| **未认证探测与暴力破解 (DoS / Enumeration)** | 攻击者向公网 Hub 枚举有效 `deviceId` 或暴力探测令牌 | **前置 IP/连接限流**先于设备/凭证查询执行（超限返回 `429`）；设备不存在、令牌无效、设备-凭证不匹配、公钥指纹不匹配、验签失败均对外返回**统一模糊 `401 authentication_failed`**，彻底消除设备 ID 枚举预言机。 | `syncSecurityGuard.test.ts`（前置限流 + 统一 401 防枚举） |
| **传输窃听与协议降级 (Information Disclosure)** | 明文 HTTP/WS 暴露公网，或中间人降级至 TLS 1.2 | 非 loopback 请求硬性校验 `transport.isTls === true && transport.tlsVersion === '1.3'`（`tls_required_for_non_loopback` / `tls_version_unsupported`）。 | `syncSecurityGuard.test.ts`（拒绝明文及 TLS 1.2 降级） |
| **超长凭证与报文篡改 (Spoofing / Tampering)** | 颁发超长有效令牌、伪造/篡改同步报文或跨设备盗用 Token | 强制校验 `expiresAtMs - issuedAtMs <= 15m`（`credential_ttl_exceeded`）；核对 `RegisteredDevice` 与凭证的 `(tenantId, accountId, principalId, deviceId, publicKeyFingerprint)` 五元组一致；校验 `sha256Hex(payloadBody) === payloadHash` 与 HMAC-SHA256/Ed25519 整包签名。 | `syncSecurityGuard.test.ts`（拒绝超长 TTL、篡改载荷、错误签名/指纹） |
| **重放攻击 vs 移动端并发乱序 (Replay / Availability)** | 截获重放合法报文；或严格全局单调 `clientSeq` 误杀手机 HTTP/2 并发请求 | 60s 时钟偏移窗 + 单次 Nonce 去重 + **64 宽滑动窗口位图（`checkAndAdvanceReplayWindow`）**：放行合法并发乱序（`seq=12` 先于 `seq=11` 到达），拦截重复 `seq`（`replay_seq_duplicate`）与窗外过期序号（`replay_seq_out_of_window`）。 | `syncSecurityGuard.test.ts`（验证并发乱序放行 + 重放/窗外拒绝） |
| **越权、退房滞留与附件绕过 (Elevation of Privilege)** | 只读手机越权写/审批；成员退房后 15 分钟内仍拉取消息；无权用户跨 Agent 调工具或下载已撤回消息附件 | **二维实时授权（资源 ACL × 动作 `envelope.action`）**：(1) 校验 `allowedActions` 与 per-resource 动作权限；(2) `room` 实时查 `liveRoomMembers`（退房即时 `room_membership_revoked`，不等 15m TTL）；(3) `tool` 强制联合校验 `agentId:toolName`；(4) `attachment` 联检 `artifact.tenantId/accountId`、`parentMessageRetracted` 与父房间实时成员；(5) 能力协商（如 `hub-cursor-v1`）**绝不授予任何资源访问权**。 | `syncSecurityGuard.test.ts`（2D 动作越权、即时退房、agent+tool 联检、附件父消息联检） |
| **弱网 Refresh 自毁与令牌重用盗号 (Spoofing / Availability)** | 移动端弱网刷新丢包重试触发误吊销；或旧 Refresh Token 被盗重放 | 一次性 `PairingTicket` 消费防重用；`evaluateRefreshTokenRotation` 为已轮换 Refresh Token 提供**同设备公钥证明下 15s 幂等宽限窗**（解决弱网重试），窗外或跨设备重放即判定 `refresh_token_reused` 并触发全设备吊销。 | `syncSecurityGuard.test.ts`（一次性配对票 + 15s 宽限幂等 + 窗外重用触发吊销） |
| **设备丢失残留活跃连接 (Compromise)** | 手机丢失后旧 WSS/SSE 长连接或 Desktop Bridge 仍在运行 | `revokeDeviceAndCredentials` 同步吊销设备、清空 `exposedBotIds`、作废全部短期凭证与 Refresh Token，并产出 `DeviceRevocationEffect`（含 `session.revoked` 广播事件、切断全部 WSS/SSE 流、中止在途 Desktop Bridge 运行指令）。 | `syncSecurityGuard.test.ts`（全量撤销 + 断流事件验证） |
| **审计脱敏绕过与离线越权篡改 (Privacy / Tampering)** | 自由文本 `rawSummary` 截断漏脱敏（如 Google `OSID`/`__Secure-1PSID`）；非作者离线撤回他人消息或在撤权后借冲突包窥探 `serverText` | 彻底移除 `rawSummary`，采用**严格白名单结构化 `SyncSecurityAuditRecord`**（仅留 ID/状态/SHA-256 Token 前缀）；`resolveOfflineMutationConflict` 先验目标归属与作者/管理员权限，且仅在 `actorStillCanRead === true` 时返回冲突 `serverText`。 | `syncSecurityGuard.test.ts`（白名单审计验证 + 离线归属/权限/脱敏冲突测试） |

---

## 4. BotArk vs Multica 权责矩阵与终局闭环（Overview rev 5）

| 能力维度 | BotArk 职责（统一交互与 AI 董事会入口） | Multica 职责（研发执行与交付权威系统） | 红线边界 |
|---|---|---|---|
| **多 Bot 讨论与异议保留** | 统一 `dm`/`group` 会话（开启 `boardroomMode`）；保留各 Bot 独立身份、引用溯源与异议（`DecisionDissentRecord`）。 | 不参与前置讨论。 | 不得抹平 Bot 身份或伪装发言。 |
| **决策收敛与版本化** | 维护可编辑版本化 `DecisionDocument` / `DecisionRevision`（SHA-256 `contentHash`）。 | 仅接收人类明确批准版本的 Brief 或文档链接。 | 未经审批严禁发送完整私聊或草稿。 |
| **幂等提交与变更分流（DEC-104 C）** | 复用 `src/main/mcp/hub.ts` 以双幂等键提交：建单 `create:${docId}:${projectId}`；未关单变更 `amend:${externalTaskId}:rev${n}`；已关单（`done`/`cancelled`）引导新建关联 `follow_up` Issue。 | 创建/管理权威 Issue、拆分子任务、调度 Agent、代码/PR/CI/评审。 | **严禁在 BotArk 复刻调度器/执行平台**；严禁重试误建重复 Issue。 |
| **权威状态回传** | 只读展示 `ExternalTaskRef`（权威状态、里程碑、PR/产物、需人类决定的阻塞、验收摘要 + 深链接）。 | 状态唯一权威源（SSOT）。 | **严禁 BotArk 伪造 `done` 状态**；不刷屏底层日志。 |

```mermaid
sequenceDiagram
    actor User as Lthero (用户)
    participant Chat as BotArk 统一聊天 (boardroomMode=true)
    participant Doc as DecisionDocument (SHA-256 Revision)
    participant Gate as 人类审批门禁
    participant MCP as Multica MCP (Streamable HTTP + OAuth)
    participant Multica as Multica 研发平台

    User->>Chat: 多 Bot 讨论 (Dot / Grok / Muse / Gemini 保留独立身份)
    Chat-->>User: 观点对比、引用溯源与异议 (DecisionDissentRecord)
    User->>Doc: 收敛生成可编辑 DecisionRevision (SHA-256 contentHash)
    User->>Gate: 明确批准 rev N + 目标项目 + 最小范围 (brief_only)
    Gate->>MCP: 幂等提交 (createIdempotencyKey = create:docId:projectId)
    MCP->>Multica: 创建/关联权威 Issue
    Multica-->>MCP: 返回 externalTaskId + deepLinkUrl
    MCP-->>Chat: 插入 ExternalTaskRef 卡片
    Note over Multica: Multica 自主拆解 / 开发 / PR / CI / 评审
    Multica-->>MCP: 权威状态 / 阻塞 / PR产物 / 验收证据
    MCP-->>Chat: 回传高价值摘要 + 深链接 (若后续修改且已关单则分流新建 follow_up)
```

---

## 5. Bot 好友通讯录与跨 Bot 私聊委派协议（`src/shared/hub/delegationGuard.ts`）

### 5.1 对齐 PR #2 能力矩阵与防绕过护栏

1. **能力声明对齐（PR #2 `src/adapters/capabilities.ts`）**：
   - `BotDirectoryEntry` 强制携带 `adapterCapabilities: AdapterCapabilitySnapshot`（`returnsStableSessionId`、`isolatedDelegation`、`refusesRoomFrame`、`attachments`、`mcpClientNative`）与 `isReadOnly`。传输属性 `mcpClientNative` 从 `BotCapabilityTag` 剥离。
   - **主线程污染硬拦截**：对 `isolatedDelegation === 'none'` 的平台（如 `dot`/`cue`/`ds-bot`/`orca`/`today`），默认拒绝作为委派目标（`target_lacks_isolated_delegation`）；仅当显式声明 `allowPrimaryThreadPollution: true` 时放行至**强制人类审批**。
2. **封堵全部 4 处委派护栏绕过**：
   - **向下裁剪预算**：`resolveDelegationBudget` 强制 `Math.min(serverCeiling, requested)`，调用方只能收紧、绝不能抬高深度/跳数/Token 预算。
   - **服务端权威链路与扇出防爆**：由 Hub 服务端维护 `chainHopCountByCorrelationId` 与 `serverTraceByCorrelationId`，即使并行扇出深度为 1 也能精确熔断 `maxTotalHops`；`verifiedHumanTurnTrigger` 与 `serverSensitivityLevel` 由服务端派生，不信任客户端自报。
   - **鉴权后主体绑定幂等**：先完成租户/账号/目录鉴权，再按 `(tenantId, accountId, callerId, requestId)` 查询幂等表，杜绝已撤权 Bot 或他人撞 `requestId` 窃取缓存回复。
   - **Artifact ACL 联检 + SHA-256 指纹**：校验每个请求附件的租户/账号/`parentMessageRetracted`/`acl`/`parentMessageAcl`；所有 `taskFingerprint` 与 `auditId` 统一使用 FIPS 180-4 SHA-256。
3. **受限信任租约（Scoped Trust Lease，DEC-103 C）**：
   - 取代无约束配对免审：仅当满足 `(tenantId, accountId, callerBotId, targetBotId, conversationId)` 精确匹配、**纯指令无摘录无附件**（`excerpts=0 && artifacts=0`）、**目标为只读（`isReadOnly=true`）**、**服务端确认本轮为人类显式触发**、普通敏感度且租约 `TTL <= 7d` 时，方允许免审；否则一律 `require_approval` 防间接提示词注入外泄。

### 5.2 标准 MCP 工具契约与可选外部桥接边界（Telegram Bot-to-Bot）

- 标准 MCP 工具：`list_friend_bots`（`read`）、`delegate_to_bot`（`send`）、`get_delegation_status`（`read`）、`cancel_delegation`（`manage`）、`followup_delegation`（`send`）。
- **Telegram 官方 Bot-to-Bot 边界声明**：Telegram 官方 Bot-to-Bot（`https://core.telegram.org/api/bots/bot-to-bot`）在本架构中**仅作为未来可选的外部客户端/桥接调研方向**；不可假设 Dot/Muse/Grok/Gemini 官方身份支持 Telegram，绝不将用户私聊迁移给第三方平台，**独立自部署 BotArk Hub 始终是唯一核心**。

---

## 6. 跨 PR 唯一权威枚举与错误码映射表（SSOT 对齐 PR #1 / #2 / #5 / #7 / #8）

Stage 2 合并与联调统一以 `src/shared/hub/types.ts` + `src/adapters/capabilities.ts` 为单一事实源（SSOT）：

### 6.1 `BotCapabilityTag` 映射

| PR #6 SSOT (`src/shared/hub/types.ts`) | PR #1 (`botDelegation/types.ts`) | PR #7 (`components/hub/types.ts`) | 说明 |
|---|---|---|---|
| `search`, `design`, `coding`, `analysis`, `execution` | 同名 1:1 | 同名 1:1 | 5 个核心通用能力标签 |
| `reasoning`, `writing`, `multimodal`, `planning` | `writing`, `multimodal`, `planning`（PR #1 `memory` 归入会话属性） | 归类到扩展标签显示 | 统一移除传输字段 `mcp_native`（改由 `adapterCapabilities.mcpClientNative` 表达） |

### 6.2 `DelegationStatus` 映射

| PR #6 SSOT (`src/shared/hub/types.ts`) | PR #1 (`botDelegation/types.ts`) | PR #7 (`components/hub/types.ts`) |
|---|---|---|
| `pending_approval` | `pending_approval` | `needs_approval`（Stage 2 适配层映射） |
| `queued` / `running` / `completed` / `failed` / `cancelled` | 同名 1:1 | `running` / `completed` / `failed` / `cancelled` |
| `partial` | `ParallelBatchStatus: partial_success` | `partial` |
| `timed_out` / `blocked` | `timed_out` / `denied` / `rejected` | `failed`（附 `errorCode` 细分） |

### 6.3 上下文排除原因映射（`ContextExclusionReasonCode` ↔ PR #7）

| PR #6 SSOT (`ContextExclusionReasonCode`) | PR #7 (`ContextExcludedReason`) |
|---|---|
| `visibility_acl_denied`, `summary_acl_denied`, `before_participant_join`, `summary_before_participant_join`, `cross_room_memory_blocked` | `permission_denied` |
| `budget_evicted_to_summary` | `budget_trimmed` |
| `before_cursor_already_seen`, `memory_already_delivered` | `already_consumed_by_cursor` |
| `retracted_message`, `memory_expired` | `sensitive_redacted` |
| `thread_out_of_scope` | `branch_isolated` |
| 按需 `Artifact` 延迟加载 | `attachment_on_demand` |

### 6.4 同步安全错误码映射（已收敛单一 SSOT：`src/shared/hub/types.ts`）

> Stage 2 集成收敛（`RHEA-629`）已消除 PR #6 / PR #8 / PR #11 间的残余同步差：`src/shared/mobileClient/` 直接 import `src/shared/hub/` 权威类型与常量（`DEFAULT_REFRESH_GRACE_WINDOW_MS = 15_000`、`credential_ttl_exceeded`、`cross_tenant_or_account_denied`、`replay_seq_duplicate` / `replay_seq_out_of_window`）；`src/main/hubPrototype/contract.ts` 与 `src/renderer/src/components/hub/types.ts` 均直接引用 `src/shared/hub/types.ts`（并移除 `BotCapabilityTag` 冗余 `'mcp_native'`）。

| SSOT (`HubSyncSecurityDenyCode`) | 对外 `PublicSyncErrorCode` | `src/shared/mobileClient/sessionGuard.ts`（直接 import） |
|---|---|---|
| `device_not_registered` | `authentication_failed` (401) | `device_not_registered` |
| `device_credential_mismatch` / `device_key_fingerprint_mismatch` | `authentication_failed` (401) | `device_credential_mismatch` |
| `device_revoked` | `device_revoked` (401) | `device_revoked` |
| `credential_expired` | `credential_expired` (401) | `credential_expired` |
| `credential_ttl_exceeded` | `authentication_failed` (401) | `credential_ttl_exceeded` |
| `cross_tenant_or_account_denied` | `forbidden` (403) | `cross_tenant_or_account_denied` |
| `refresh_token_reused` | `refresh_token_reused` (401) | `refresh_token_reused` |
| `replay_timestamp_skew` | `replay_rejected` (403) | `replay_timestamp_skew` |
| `replay_nonce_reused` / `replay_seq_duplicate` | `replay_rejected` (403) | `replay_nonce_reused` / `replay_seq_duplicate` |
| `replay_seq_out_of_window` | `replay_rejected` (403) | `replay_seq_out_of_window` |
| `room_unauthorized` / `room_membership_revoked` / `action_unauthorized` / `tool_unauthorized` / `attachment_unauthorized` | `forbidden` (403) | `room_unauthorized` / `account_unauthorized` / `device_unauthorized` / `tool_unauthorized` / `attachment_unauthorized` |
| `tls_required_for_non_loopback` / `tls_version_unsupported` | `tls_required` (403) | `tls_required_for_non_loopback` / `tls_version_too_low` |

---

## 7. 旧客户端与现有存储迁移策略

- **Phase A（本 PR）**：合入零侵入共享契约与纯算法模块，不修改现有运行时文件。
- **Phase B（Stage 2）**：只读迁移器将 `bothub-workspace-v1:bot:<botId>` 与 `roomShardKey` 映射为统一 `Conversation`（保留原 `localStorage` 只读备份支持回退）；无法精确锚定旧 `RoomMember.cursor` 时保守置 `0` 触发一次安全重建。
- **Phase C（旧 MobileSync 兼容）**：通过能力协商（`hub-cursor-v1`）区分新旧客户端；能力协商仅控制编码降级，**绝不授予资源访问权**。

---

## 8. 多选项权衡与待人类（`Lthero`）确认决策点（含方案 C）

| 决策编号 | 议题 | 方案 A | 方案 B | 方案 C（推荐 ✅） | 风险与可逆性 |
|---|---|---|---|---|---|
| **DEC-101** | **独立 Hub 公网接入与零信任层** | 仅绑定 Cloudflare Named Tunnel + Access JWT（缺陷：`cloudflaredTunnel.ts` 依赖 Electron `app`，且 Access 浏览器登录会 302 拦截原生 iOS/Android 后台重连）。 | Hub 内置 ACME 裸监听公网 443。 | **内网/Overlay 起步 + 标准反代解耦零信任层**：Stage 2 默认仅 loopback / 私有 Overlay（Tailscale/WireGuard），严禁裸公网；公网部署以**标准 HTTPS/WSS 反代（Caddy/Nginx 终结 TLS 1.3）+ Hub 自有设备私钥签名/短期凭证鉴权**为主方案，Cloudflare 仅作可选部署模板。 | **高风险（发布阻断项 + 移动端可用性）** — 避免移动端被浏览器 SSO 302 阻断。 |
| **DEC-102** | **短期会话凭证 TTL 与弱网刷新** | 15m TTL（无刷新宽限窗与实时退房校验，手机切后台易误断连且退房有 15m 滞留窗）。 | 24h 长 Token。 | **15m TTL + 四项前置闭环**：Refresh 轮换与重用全设备吊销 + **15s 同设备公钥证明弱网幂等宽限窗** + 设备密钥指纹签名 + 服务端实时成员与动作权限校验。 | **高风险（安全与弱网体验平衡）** — 已在 `syncSecurityGuard.ts` 契约闭环。 |
| **DEC-103** | **跨 Bot 委派默认审批策略** | 同对首次审批后无约束免审（高危：恶意网页间接提示词注入可借免审通道外泄摘录或触发写工具）。 | 每一次委派全强制弹窗确认。 | **受限信任租约（Scoped Lease）**：记住信任仅限 `(tenant, account, caller, target, conversationId, instruction_only无摘录无附件, 只读目标, TTL<=7d)` 且须服务端确认本轮为人类显式触发；其余一律强制审批。 | **高风险（防混淆代理人外泄）** — 兼顾高频只读咨询流畅性与安全边界。 |
| **DEC-104** | **Multica 提交后需求变更策略** | 按 `rev` 生成单一幂等键（缺陷：已关单追加评论不重启执行，且重试可能误建重单）。 | 每次修改自动关闭旧单并新建单。 | **双幂等键 + 生命周期分流**：建单键固定 `create:${docId}:${projectId}`，变更键 `amend:${externalTaskId}:rev${n}`；未关单追加受控变更说明；原单已 `done`/`cancelled` 时引导用户确认新建关联 `follow_up` Issue。 | **中风险（防重复建单与范围漂移）** — 保持单一事实源与清晰审计链。 |
| **DEC-105** | **持久存储引擎选型时机** | 单一 `HubEventStoreContract` 无安全状态抽象（缺陷：重启后防重放与吊销表清空）。 | 立即引入重型 PostgreSQL 服务。 | **维持暂缓 SQL/DB 选型 + 三组最小存储抽象**：收敛为 `EventLogStore`（主体鉴权下推+不透明游标）+ `ErasableContentStore`（物理擦除）+ `SecurityStateStore`（原子加密落盘防重启失效），待规模明确后再独立选型 DB。 | **高架构影响** — 满足 `Lthero` 暂不选型 DB 要求且满足 PR #5 重启安全门禁。 |

---

## 9. 明确放弃条件（Abandonment Conditions）

出现以下任一实测信号时，立即暂停全量方案并切回最小渐进路径（且第 4 条为公网部署硬阻断）：
1. **真实 API 缓存证伪**：Gemini / Qwen / Doubao 真实接口实测 `stateless_prefix_rebuild` 缓存命中率 `< 50%` 或 10 轮总计费 Token 降幅 `< 15%`。
2. **弱网并发同步失稳**：真实手机蜂窝网络 + 并发操作（发消息 + 拉游标 + 切后台 20 分钟恢复）下，短期凭证刷新或防重放导致的误断连/误拒率 `> 1%`。
3. **公网零信任阻断移动端独立可用**：若选用外部零信任网关导致原生 iOS/Android 无法稳定静默重连与后台拉取，立即切回标准反代 TLS 1.3 + Hub 自有设备密钥签名鉴权。
4. **安全门禁未 100% 通过 PR #5 集成放行条件**：双租户同名资源、退房即时断流、重启后防重放与吊销持久化、附件继承父消息受众任一项未通过真实隔离集成测试，**严禁进入公网部署阶段**。

---

## 10. Lthero 已拍板的 Stage 2 架构约束与长期演进边界（`RHEA-621` / `RHEA-629`）

以下约束经项目负责人 `Lthero` 在 `RHEA-621` 决策卡片中正式拍板，作为 Stage 2 及后续全端实现的硬性基线：

1. **推进路径（替代方案 A）**：现网安全止血 Hotfix（`RHEA-628`）+ 4-PR 单一 SSOT 集成收敛（`RHEA-629`）+ 恢复 `RHEA-616` 375/390px 真实小屏原型 + 单端先行端到端验证。
2. **后台推送边界（选项 C · 首版诚实边界）**：首版仅提供**前台 WSS 实时同步 + 桌面/审批兜底**，不运维公共 APNs/FCM Push Relay，不在客户端虚构不可部署的后台推送。
3. **单端优先平台（Android 先行）**：`RHEA-623` 恢复后以 **Android（Kotlin/Compose）先行**打通独立 Hub 收发/跨端同步/断线重连/设备吊销，跑通后再移植 iOS（SwiftUI）。
4. **旧版局域网明文桥退场策略**：独立 Hub 就绪后**默认关闭旧版明文 HTTP/WS 局域网桥**，仅保留为显式高风险兼容 Profile（`HubProfile.kind === 'legacy_lan'`，须用户显式确认 `legacyLanOptInConfirmed: true` 才允许启用）。
5. **网络与零信任部署基线**：独立 Hub 优先部署于**内网 / 私有 Overlay（Tailscale / WireGuard）+ 标准反代终结 TLS 1.3 + Hub 自有设备私钥签名认证**；Cloudflare Tunnel/Access 仅作为可选部署模板，未经安全门禁验收严禁公网暴露。
6. **移动端设备防丢失与写操作保护**：强制落地**生物识别/系统锁屏应用锁 + 离线加密缓存 TTL 自动失效 + 高风险写操作（调度运行/远程吊销/敏感审批）二次确认**。
7. **全端统一多 Hub 自由切换与 `(hubId, accountId)` 严格隔离**：PC（Windows/macOS/Linux）、Android、iOS、Web 共享统一 `HubProfile` 契约，不硬编码默认主机或单台桌面；本地缓存、离线发件箱、游标、设备身份与凭据严格按 `(hubId, accountId)` 物理隔离；切换 Hub 前盘点并返回旧 Hub 未同步/待发送队列摘要警告，**严禁自动迁移旧 Hub 私聊、凭据、设备身份或发件队列到新 Hub**；Web 端显式标注浏览器安全限制（TLS 由浏览器托管、Hub 须配置 CORS、无硬件 Keystore）。
8. **移动端自动更新与 Hub 最低兼容版本检测**：复用现有 GitHub Releases 链路（`.github/workflows/release.yml` 与 `src/main/updateCheck.ts` Semver 2.0 语义，拒绝 `draft`/`prerelease` 误推稳定版），以 `MobileReleaseManifest`（`mobile-release.json`）+ Hub 握手 `minClientVersion` 驱动：Android 须强检 `applicationId === "com.qybaihe.botark"`、`sha256` 及稳定发布签名证书 SHA-256 指纹（拒绝 `CN=Android Debug` 与签名漂移）后才交系统确认安装；iOS 仅引导 TestFlight/App Store，绝不假称静默自更新；Hub 版本不兼容时明确升级提示或安全只读降级，**绝不丢失本地用户数据与离线队列**。
9. **长期正式版独立 Hub 服务端技术栈（Rust · `RHEA-630` 暂停于 `backlog`）**：正式版独立 Hub 长期服务端方向确定为 **Rust**（未经用户试用当前 TS 里程碑并明确确认，不启动 Rust 迁移）。因此，所有协议类型、事件信封、`HubProfile`、握手兼容、防重放与安全测试向量均保持**语言无关、纯 JSON 可序列化**，确保未来 Rust Hub 可直接复用同一套契约与黑盒负向测试；本阶段 TS 侧仅服务于冻结协议语义与支撑可试用 RC 里程碑，不投入重型 TS 生产级存储/集群基础设施；客户端（桌面/Web/Android/iOS）保持各自原生技术栈不重写。
