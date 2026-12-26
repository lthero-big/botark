# ADR-002: 独立可自部署 Hub、同步安全威胁模型、BotArk/Multica 权责边界与跨 Bot 私聊委派协议

- **状态**: Proposed（待 `Lthero` 架构与安全门禁评审拍板）
- **关联任务**: `RHEA-615`（父任务 `RHEA-612`，覆盖 Project Overview rev 5 & rev 6）
- **冻结源码基线**: `lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`
- **对应共享契约与独立安全/护栏单测**:
  - `src/shared/hub/types.ts`
  - `src/shared/hub/delegationGuard.ts` + `src/shared/hub/delegationGuard.test.ts`
  - `src/shared/hub/syncSecurityGuard.ts` + `src/shared/hub/syncSecurityGuard.test.ts`

---

## 1. 现有基础设施审计与复用盘点

基于冻结源码基线的可复用能力与缺口：

| 现有模块 | 源码路径 | 已具备能力（保留复用） | 现有缺口（本 ADR 解决） |
|---|---|---|---|
| **Mobile Sync Bridge** | `src/main/mobileSync/mobileSyncServer.ts:1-260`<br>`src/shared/mobileSync.ts:1-600`<br>`src/main/mobileSync/mobileSyncCrypto.ts:1-72` | QR 配对、设备 SHA-256 Token 认证、能力协商降级（`snapshot-patch-v1`, `decisions-v1`, `live-runs-v1` 等）、AES-256-GCM（兼容 Apple CryptoKit）、发送指纹去重。 | 强依赖某台桌面常开；全量快照+补丁而非持久单调游标事件流；无多端离线冲突恢复；无短期凭证轮换与防重放 Nonce/Seq 校验。 |
| **持久化 Outbox** | `src/main/outbox/outboxStore.ts:1-371`<br>`src/shared/outbox.ts:1-200` | `0600` 原子持久化、`claim -> ack -> release` 状态机、崩溃恢复不盲目重发（`rendererUnavailable()`：已 ACK 删除防双发，未 ACK 转 `paused`）。 | 仅服务单台桌面本地 Renderer；需泛化为跨设备离线变更队列与服务端 CAS 冲突解决。 |
| **Dispatch MCP Server** | `src/main/mcp/dispatchServer.ts:1-260`<br>`dispatchGrok.ts` / `dispatchRegistry.ts`<br>`dispatchPolicy.ts` / `dispatchApprovals.ts`<br>`dispatchAuditLog.ts` / `activeRuns.ts` | 标准 `StreamableHTTPServerTransport`、多 Token 与吊销、分类策略（`credentials`/`payment` 硬拒绝）、Decision Inbox 人工审批、敏感词脱敏审计日志、`ActiveRunsRegistry` 默认拒绝范围隔离。 | **仅限 Grok Bot**；`DispatchTaskRegistry` 仅内存态（1h TTL / 100 条）；无跨平台好友通讯录、无 `request_id` 幂等、无原线程回传绑定、无并行比较与防循环互问护栏。 |
| **MCP Client Hub** | `src/main/mcp/hub.ts:1-120` | 已集成 `@modelcontextprotocol/sdk` 的 `StreamableHTTPClientTransport`、`SSEClientTransport`、`StdioClientTransport`。 | 轻量对接 Multica 官方 MCP 时可直接复用，无需另造调度器或复制凭据。 |

---

## 2. 独立可自部署 Hub 架构（不依赖桌面常开）

### 2.1 四域信任边界与总体拓扑

Hub 可独立部署在用户自管服务器/私有网络中，负责**会话/消息/事件持久化、设备身份注册与撤销、细粒度服务端授权、同步游标、在线状态与审计**；桌面端降级为**可选本地能力桥接节点（Desktop Bridge Node）**，仅在用户显式授权且在线时暴露本地 Adapter、本地文件或本地 MCP 工具。

```mermaid
flowchart TB
    subgraph Z1["Trust Zone 1: Client Devices (不可信网络边缘)"]
        IOS["iOS / Android App"]
        WEB["Web Client"]
        DESK_UI["Desktop UI (Mac/Win/Linux)"]
    end

    subgraph Z2["Trust Zone 2: Standalone Hub Core (权威协调与安全边界)"]
        GATE["Sync Security Gate (Release Blocker)<br/>TLS 1.3 + 短凭证 + 防重放 + 5维授权 + 限流 + 审计"]
        EVENT["Monotonic Event Log & Sync Cursor API<br/>(HubEventStoreContract — 存储引擎暂不绑定 SQL)"]
        DIR["Authorized Bot Directory & Delegation Guard<br/>(防枚举 / 防循环 / 预算熔断 / 幂等)"]
        DEC["Decision Document Store & Multica MCP Client"]
    end

    subgraph Z3["Trust Zone 3: Desktop Bridge Node (本地私钥/Cookie 边界)"]
        KEYCHAIN["OS Keychain / Vault<br/>(Cookie / API Key / 私钥永不上传 Hub)"]
        LOCAL_ADP["Local Browser/CLI Adapters & Local Files<br/>(仅暴露用户显式勾选的 Bot/目录)"]
    end

    subgraph Z4["Trust Zone 4: Third-Party Providers & External Systems"]
        PROVIDERS["官方 API / 模型厂商 (Grok / Muse / Gemini / Dot ...)"]
        MULTICA["Multica MCP (Streamable HTTP + OAuth)<br/>研发项目/Issue/拆解/PR 权威系统"]
    end

    IOS & WEB & DESK_UI <-->|"TLS 1.3 + Short-Lived Token + Nonce/Seq"| GATE
    GATE --> EVENT
    GATE --> DIR
    GATE --> DEC
    Z2 <-->|"mTLS / 短期桥接凭证 (离线排队或显式失败)"| LOCAL_ADP
    KEYCHAIN --- LOCAL_ADP
    DIR -.->|"官方 API / 经桥接执行"| PROVIDERS
    DEC <-->|"用户审批后幂等提交 / 仅拉取权威状态"| MULTICA
```

### 2.2 增量事件同步游标与移动端轻负载协议

为兼顾 iOS/Android/Web 达到 Telegram 级聊天体验（冷启动快、弱网低流量、未读角标准确、附件按需加载），协议定义于 `src/shared/hub/types.ts`：

- **冷启动/列表轻投影（`LightweightConversationPreview`）**：仅返回 `conversationId`、`kind`、`title`、`lastSeq`、末条预览、`unreadCount`、`unreadMentionCount`、`pinned`、`activeRunCount`、`pendingApprovalCount`、`linkedExternalTaskCount`，不拉取完整历史。
- **增量游标拉取（`SyncCursorRequest` / `SyncCursorResponse`）**：
  - 客户端携带 `afterHubSeq`、`conversationIds?`、`limit` 与 `lightweightMedia: true`（媒体/附件仅传 `Artifact` 元数据与安全引用 URI，按需点击下载）。
  - 服务端返回有序事件切片 `events[]`、`nextHubSeq`、`latestHubSeq`、`hasMore` 及更新后的 `watermarks[]`（`ConversationReadWatermark`：多端已读/送达水位实时对齐）。
  - 若客户端离线过久导致 `afterHubSeq` 早于日志保留窗，返回 `requiresFullResync: true` 触发受控快照重同步。
- **桌面离线时的本地节点降级**：当目标 Bot 仅绑定于某台离线的 `Desktop Bridge Node` 时，Hub 明确区分三种策略：进入受控离线排队（带 TTL）、明确返回 `node_offline` 错误原因，或由用户/策略路由至另一台已授权在线节点；绝不伪造已送达。

### 2.3 离线队列、乱序、重放与冲突恢复

1. **发送幂等**：客户端生成全局唯一 `idempotencyKey`，保留 `OutboxStore` 的 `claim -> ack -> release` 状态机语义（已 ACK 永不重发，未确认中断转为 `paused` 等待确认）。
2. **乱序收敛**：所有消息与状态变更由 Hub 分配权威单调 `hubSeq` 与 `conversationSeq`；客户端按 `conversationSeq` 排序渲染，忽略重复 `eventId`。
3. **离线编辑/撤回冲突（已由 `resolveOfflineMutationConflict` 实现并单测）**：
   - `idempotencyKey` 重复 -> 幂等返回 `deduplicated`。
   - **Tombstone-Wins（撤回优先）**：若消息已在服务端被撤回/删除，任何离线延迟到达的编辑均返回 `rejected_tombstoned`，绝不“复活”已删除正文。
   - **Optimistic Version CAS**：离线编辑必须携带 `baseVersion`；若与服务端当前 `version` 不一致，明确返回 `conflict_version_mismatch` 及 `serverText`，交由客户端合并或提示用户，禁止静默 Last-Write-Wins 覆盖。

### 2.4 存储引擎选型明确暂缓（符合 `Lthero` 要求）

> **重要边界**：本阶段**暂不做 SQL/数据库选型**（不在 P0/P1 绑定 PostgreSQL/SQLite 或引入重型外部数据库服务）。所有持久化交互均收敛于 `src/shared/hub/types.ts` 中的抽象接口 `HubEventStoreContract`（`appendEvent` / `readEventsSince` / `getLatestHubSeq`），P0/P1 仅以轻量内存/合成数据集完成协议、并发与安全验证，待架构评审后再独立评估持久存储后端。

---

## 3. Hub 同步安全架构与威胁模型（发布阻断项 / Release Blocker）

> **发布阻断原则（Project Overview rev 6）**：**严禁“先公开暴露服务、再补安全”**。以下每一条安全控制均为独立 Hub 上线前的硬性发布阻断门禁，已在 `src/shared/hub/syncSecurityGuard.ts` 中形式化实现，并在 `src/shared/hub/syncSecurityGuard.test.ts` 中完成独立负面验证。

### 3.1 STRIDE 威胁模型与强制控制矩阵

| 威胁类别 | 典型攻击/失效场景 | 强制安全控制（契约与实现） | 独立负面测试覆盖 |
|---|---|---|---|
| **传输窃听/中间人 (Information Disclosure)** | 自部署 Hub 误以明文 HTTP/WS 暴露至局域网或公网 | 强制 `TLS 1.3`（`HubTransportContext.isTls === true`）；仅严格本机 loopback（`127.0.0.1`/`::1`）允许开发态非 TLS，非 loopback 明文请求一律硬拒绝（`tls_required_for_non_loopback`）。 | `syncSecurityGuard.test.ts`（拒绝非 TLS 远程请求） |
| **凭证泄露与长期滥用 (Spoofing)** | 长期静态 Bearer Token 泄露后被无限期利用，或跨设备盗用 | 禁止长期静态同步令牌；使用绑定单设备与单账号的**短期会话凭证**（`ShortLivedSessionCredential`，默认 TTL <= 15 分钟并支持轮换），强校验 `credential.deviceId === envelope.deviceId`、过期与吊销状态。 | `syncSecurityGuard.test.ts`（拒绝过期凭证、吊销凭证、跨设备盗用） |
| **重放攻击与乱序注入 (Tampering / Replay)** | 攻击者截获合法同步包并重放，或伪造过期/乱序请求 | 每个请求包（`SignedSyncEnvelope`）强制校验三重防重放：(1) 时间戳偏移窗 `<= 60s`（`replay_timestamp_skew`）；(2) 单次 Nonce 去重（`replay_nonce_reused`）；(3) 每设备严格单调递增 `clientSeq`（`replay_seq_regression`）。 | `syncSecurityGuard.test.ts`（覆盖 Nonce 重放、时钟偏移、序号回退） |
| **越权访问与横向移动 (Elevation of Privilege)** | 合法设备尝试读取未授权房间、调用受限工具、下载私密附件或访问他人账号 | **服务端五维细粒度授权（Default Deny）**：每次请求在服务端校验 `room`（`allowedConversationIds`）、`account`（`allowedAccountIds`）、`device`（`allowedDeviceIds`）、`tool`（`allowedToolNames`）、`attachment`（`allowedArtifactIds`），并强制 `credential.accountId === envelope.accountId` 杜绝跨账号泄漏。 | `syncSecurityGuard.test.ts`（5 维越权全拒绝 + 跨账号拒绝） |
| **设备丢失或桌面被控 (Repudiation / Compromise)** | 手机丢失或旧笔记本退役，原凭证仍存活 | **即时原子撤销（`revokeDeviceAndCredentials`）**：标记设备 `revokedAtMs`、置为离线、立即清空其 `exposedBotIds`（切断本地桥接能力）并同步吊销该设备名下全部未过期短期会话凭证。 | `syncSecurityGuard.test.ts`（模拟设备丢失并验证所有旧凭证瞬间失效） |
| **密钥与私聊外泄 (Privacy Boundary)** | 同步模块误将浏览器 Cookie、API Key、OAuth Refresh Token 或本地私密文件上传至 Hub | **本地优先硬边界**：所有平台登录态/Cookie/密钥仅存储于本机 OS Keychain（复用 `credentialVault.ts` + `mobileSyncCrypto.ts` 的 AES-256-GCM 封装），严禁写入 `HubEvent` 或同步载荷；所有审计日志与摘要强制经 `redactSecretsInText` 脱敏。 | `syncSecurityGuard.test.ts` + `delegationGuard.test.ts`（密文脱敏验证） |
| **滥用与拒绝服务 (DoS)** | 异常客户端或恶意脚本高频刷同步/委派接口 | 每设备滑动窗口限流（`rate_limit_exceeded`）+ 跨 Bot 委派深度/跳数/轮数/Token 预算熔断。 | `syncSecurityGuard.test.ts`（超限拒绝） |

### 3.2 发布阻断检查清单（Release Gate）

1. [x] 契约层强制非 loopback 拒绝明文传输（无 TLS 不启动公网监听）
2. [x] 短期会话凭证 + 设备强绑定 + 过期/撤销即时拦截
3. [x] 三重防重放（Nonce + 时间窗 + 单调 `clientSeq`）
4. [x] 服务端五维资源授权（room / account / device / tool / attachment）与跨账号隔离
5. [x] 设备丢失一键撤销（同步废止设备、桥接 Bot 与全部会话凭证）
6. [x] 审计日志自动脱敏与滑动窗口限流
7. [ ] Stage 2 运行时实现接入 mTLS/TLS 证书校验与 OS Keychain 集成测试（阻塞公网部署）

---

## 4. BotArk vs Multica 权责矩阵与终局闭环（Overview rev 5）

### 4.1 权责边界矩阵

| 能力维度 | BotArk 职责（统一交互与 AI 董事会入口） | Multica 职责（研发执行与交付权威系统） | 严禁越界红线 |
|---|---|---|---|
| **多 Bot 讨论与异议保留** | 统一私聊/群聊/董事会会话；保留各 Bot 独立身份、风格与反对意见（`DecisionDissentRecord`）及消息溯源。 | 不参与前置自由讨论。 | BotArk 不得抹平 Bot 身份或伪装其他 Bot 发言。 |
| **决策收敛与版本化** | 维护可编辑、版本化的 `DecisionDocument` / `DecisionRevision`（背景、目标、决定、范围/非目标、需求、技术约束、验收标准、风险、依赖、待决事项、`contentHash`）。 | 仅接收用户明确批准的指定版本 Brief 或文档链接作为单一需求事实源。 | 未经人类明确审批，严禁把完整私聊或草稿自动发往 Multica。 |
| **任务提交与防重** | 用户批准后，通过标准 Multica MCP（复用 `src/main/mcp/hub.ts`）以确定性 `idempotencyKey` 提交，记录 `ExternalTaskRef`。 | 创建/关联权威 Issue、Project、Squad 与依赖。 | 严禁无幂等键盲目重试导致重复建单与范围漂移。 |
| **任务拆解、调度与代码执行** | **不负责**。仅展示只读任务卡片（`ExternalTaskRef`）与深链接。 | 自主拆分 Sub-Issue、Agent 调度、代码开发、PR、CI 测试、评审与交付。 | **严禁在 BotArk 复刻项目管理系统、任务调度器或代码执行平台。** |
| **状态同步与结果回传** | 按需拉取高价值变更（权威状态、里程碑、PR/产物、需人工拍板的阻塞、最终结果摘要与验收证据），回传原聊天并提供深链接。 | 作为状态唯一权威源（SSOT）。 | BotArk **严禁伪造 `done` 状态**；不刷屏推送底层执行日志。 |

### 4.2 终局体验端到端数据流

```mermaid
sequenceDiagram
    actor User as Lthero (用户)
    participant Chat as BotArk 统一聊天 / AI 董事会
    participant Doc as DecisionDocument (版本化决策稿)
    participant Gate as 人类审批门禁
    participant MCP as Multica MCP (Streamable HTTP + OAuth)
    participant Multica as Multica 研发平台

    User->>Chat: 发起讨论 (Dot / Grok / Muse / Gemini 保留各自身份)
    Chat-->>User: 多方观点、引用溯源与异议 (DecisionDissentRecord)
    User->>Doc: 收敛生成可编辑 DecisionRevision (含 contentHash)
    User->>Gate: 明确批准 rev N + 指定目标项目/小队 + 最小分享范围 (brief_only)
    Gate->>MCP: 幂等提交 (idempotencyKey = docId:revN:projectId)
    MCP->>Multica: 创建/关联权威 Issue (单一事实源)
    Multica-->>MCP: 返回 externalTaskId + externalIdentifier + deepLinkUrl
    MCP-->>Chat: 插入 ExternalTaskRef 卡片 (仅绑定已批准版本)
    Note over Multica: Multica 自主拆解 / 编码 / PR / 测试 / 评审
    Multica-->>MCP: 权威状态变更 / 阻塞需人类决策 / 交付物 PR / 验收证据
    MCP-->>Chat: 回传高价值进度与最终摘要 + Multica 深链接 (不伪造状态)
```

---

## 5. Bot 好友通讯录与跨 Bot 私聊委派协议

### 5.1 从 Grok-Only `dispatchServer` 升级为多平台受权目录

现有 `src/main/mcp/dispatchServer.ts` 已具备高质量的安全底座（多 Token、分类策略、Decision Inbox 审批、脱敏审计、`ActiveRunsRegistry`），但绑定了 `dispatchGrok.ts` 的 `{ accountId, agentId }` 结构。升级路径：

1. **统一目录模型（`BotDirectoryEntry`）**：以稳定 `botId` 为主键，显式包含 `platformId`、`accountId`、`accountLabel`（**彻底区分同名不同账号，如两个名为 `Grok` 的工作/私人账号**）、`model`/`modelVersion`、`onlineStatus`、`capabilities[]`（`search/design/coding/analysis/execution/reasoning/multimodal/mcp_native`）、`groups[]`、`enabled`、`acceptsDelegation` 与 `visibilityPolicy`。
2. **防枚举原则**：`filterVisibleBots` 对 Bot 调用方仅返回其明确在 `allowedCallerBotIds` 内且启用接单的 Bot；对未授权存在 Bot 与不存在 Bot 返回**完全一致的模糊错误码** `target_not_found_or_unauthorized`，防止枚举私人账号。

### 5.2 委派协议与标准 MCP 工具契约

| MCP 工具名 | 策略分类 | 输入关键字段 | 行为与保证 |
|---|---|---|---|
| `list_friend_bots` | `read` | `capability?`, `group?` | 仅返回当前主叫方受权可见的 `BotDirectoryEntry` 子集（不含内部凭据与未授权账号）。 |
| `delegate_to_bot` | `send` | `request_id`, `correlation_id`, `target_bot_id`, `mode` (`sync\|async\|parallel_compare`), `instruction`, `authorized_excerpt_ids?`, `authorized_artifact_ids?`, `sensitivity_level` | 经 `evaluateDelegationGuard` 校验后，在**独立可追踪 `delegationConversationId`** 执行；支持同步等待、异步轮询与多 Bot 并行比较；绝不污染已有私聊或自动建公开群；返回带 `DelegationProvenance`（不可伪装目标 Bot 身份）的摘要与可展开原文。 |
| `get_delegation_status` | `read` | `request_id` | 查询进度、部分成功结果、失败原因或待审批状态（仅创建方/同源会话可见）。 |
| `cancel_delegation` | `manage` | `request_id` | 通过 `AbortSignal` 取消在途委派并清理运行态。 |
| `followup_delegation` | `send` | `request_id`, `parent_request_id`, `instruction` | 在原 `delegationConversationId` 上续问，计入 `roundNumber` 护栏上限。 |

### 5.3 防循环互问护栏与最小上下文裁剪（`src/shared/hub/delegationGuard.ts`）

- **环路检测**：禁止自委派（`self_delegation_forbidden`）；基于 `trace[]` 祖先链拦截任意 2 节点或 N 节点环路（`Dot -> Grok -> Muse -> Dot` -> `cycle_detected`）；拦截同链内重复语义派单（`duplicate_hop_in_chain`）。
- **多层熔断**：默认 `maxDepth = 3`（对齐 `peersync/bot-guardrails.ts:16`）、`maxTotalHops = 8`、`maxRoundsPerChain = 6`、`maxTokensPerRequest = 4000`。
- **幂等去重**：相同 `request_id` + 相同任务指纹 -> 返回 `deduplicated`（确保消息只发一次）；相同 `request_id` + 不同载荷 -> 拒绝 `idempotency_conflict`。
- **最小授权上下文**：默认不转发任何历史摘录；仅放行 `authorizedExcerptIds` 显式白名单内的摘录并强制脱敏密文（`redactSecretsInText`），超出字符/附件预算部分安全裁剪并在 `DelegationAuditRecord` 记录。
- **审批策略**：首次向新接收方委派（`requireApprovalForNewCallers`）、敏感/跨工作区上下文、或非用户显式请求的自主转发，均触发 `require_approval` 进入 Decision Inbox 审批。

### 5.4 可选外部桥接调研边界：Telegram Bot-to-Bot

> **明确边界声明**：Telegram 官方 Bot-to-Bot 机制（`https://core.telegram.org/api/bots/bot-to-bot`）在本架构中**仅作为未来可选的外部客户端/桥接调研方向**，而非核心消息底座：
> 1. **不可假设第三方官方 Bot 支持 Telegram**：Dot、Muse、Grok、Gemini 等官方身份与会话协议各异，不能假设它们原生支持 Telegram Bot-to-Bot 或外部 MCP 自动互通；不支持原生 MCP/工具的平台只能走合规显式桥接或清晰声明降级限制。
> 2. **绝不将用户私聊迁移至第三方平台**：用户聊天历史、身份目录、权限审计与决策稿必须留在用户自主可控的**独立 BotArk Hub** 中，独立 Hub 始终是唯一核心。

---

## 6. 旧客户端与现有本地存储迁移策略

### 6.1 分阶段渐进迁移（零数据丢失、可回滚）

1. **Phase A（只读契约引入 — 本 PR）**：合入 `src/shared/hub/` 契约与纯算法模块，不改动现有 `botStore.ts` / `roomStore.ts` / `mobileSyncServer.ts`。
2. **Phase B（本地适配层与影子写入 — Stage 2）**：
   - 将 `bothub-workspace-v1:bot:<botId>`（DM）与 `roomShardKey`（`CollabRoom`）通过只读迁移器映射为统一的 `Conversation`（`kind: 'dm' | 'group'`）+ 单调 `seq` 消息流；原 `localStorage` 数据保留只读备份，支持一键回退。
   - `OutboxStore`（`botark-outbox.json`）升级键值为 `(conversationId, recipientId)`，保留既有未发送队列与 `acknowledged` 防双发标记。
3. **Phase C（旧 MobileSync 客户端兼容）**：
   - 沿用 `src/shared/mobileSync.ts` 的能力协商机制（如新增 `hub-cursor-v1` 能力标志）：新版 iOS/Android 客户端走增量 `SyncCursorRequest`；未升级的旧版 iOS 客户端继续通过兼容投影层消费 `MobileWorkspaceSnapshot`（只降级不崩溃）。

### 6.2 迁移风险与缓解

| 风险 | 缓解措施 |
|---|---|
| `localStorage` 历史配额裁剪导致旧 `RoomMember.cursor` 偏移 | 迁移时以最后一轮有效消息 ID 锚定 `BotConversationCursor.lastProcessedMessageId`；若无法匹配则保守将 `lastProcessedSeq = 0` 触发一次安全重建，确保不漏消息。 |
| 旧版 Mobile 客户端直接连入新 Hub | 严格能力协商，未声明 `hub-cursor-v1` 的客户端回退至兼容投影端点或提示升级，绝不发送无法解码的新枚举。 |
| 桌面本地凭据在启用 Hub 后被意外同步 | 序列化白名单机制：仅 `HubEvent` 声明字段可离开桌面，浏览器 Partition / Keychain / Cookie 物理隔离于 `Desktop Bridge Node`。 |

---

## 7. 多选项权衡与待人类（`Lthero`）拍板的高风险/不可逆决策点

| 决策编号 | 议题 | 方案 A（推荐） | 方案 B | 风险与可逆性 |
|---|---|---|---|---|
| **DEC-101** | **独立 Hub 的公网接入与零信任层** | **推荐 A**：默认仅内网/Tailscale + 强制 TLS 1.3；如需公网访问，要求用户显式启用 Named Cloudflare Tunnel + Access JWT（复用现有 `cloudflareAccess.ts`）或自有反向代理 mTLS，禁止裸公网端口。 | Hub 内置 ACME 自动申请公网证书并直接监听 `0.0.0.0:443`。 | **高风险（公网攻击面，发布阻断项）** — 需 `Lthero` 确认首版自部署网络边界。 |
| **DEC-102** | **短期会话凭证 TTL 与刷新策略** | **推荐 A**：Access Session Token TTL = 15 分钟 + Refresh 绑定设备公钥指纹（支持设备丢失即时全量吊销）。 | 24 小时会话 Token + 手动撤销。 | **高风险（设备丢失窗口期）** — 方案 A 将泄露暴露窗压缩至分钟级。 |
| **DEC-103** | **跨 Bot 委派默认审批模式** | **推荐 A**：对新接收方、敏感/跨工作区上下文、非用户显式请求的自主转交强制 `require_approval`；经用户批准的同对（`caller -> target`）常规咨询可记住信任以提升流畅度。 | 每一次跨 Bot 委派均强制人工点击确认。 | **中风险（安全 vs 体验权衡）** — 需 `Lthero` 确认是否允许“同对首次审批后常规咨询免打扰”。 |
| **DEC-104** | **Multica MCP 提交后需求变更策略** | **推荐 A**：生成新 `DecisionRevision`（rev N+1）并经用户确认后，以评论/受控变更说明同步至已关联的 `ExternalTaskRef`，不自动重复建新 Issue。 | 每次修改决策稿自动关闭旧 Issue 并新建 Issue。 | **中风险（防重复建单与范围漂移）** — 方案 A 保持单一 Issue 连续追溯。 |
| **DEC-105** | **持久存储引擎选型时机** | **推荐 A**：遵照当前指示暂不做 SQL/DB 选型，Stage 1–2 先通过 `HubEventStoreContract` 与轻量实现验证协议与安全，待多端同步规模明确后再独立 ADR 选型。 | 立即引入 PostgreSQL / Docker Compose。 | **高架构影响** — 延后绑定避免过早引入运维复杂度。 |
