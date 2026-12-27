# RHEA-680 后台好友协作与可持续内部协作线程 Rust-First 独立契约（FROZEN v1）

- **Contract ID**: `rhea-680-collab-contract/v1`
- **Architecture Mode**: **Rust-First 单一新功能后端（`rust/botark-hub`，优先适配 `18852`）+ 共享前端契约类型（`src/shared/`）**
- **Status**: **FROZEN（Batch A0 · RHEA-683 冻结产出，作为 RHEA-685 / RHEA-686 / RHEA-687 单一规范源）**
- **Parent Issue**: `RHEA-680`（`[P0 协作架构] 后台好友任务与连续上下文（不堆独立聊天）`）
- **Baseline Commit**: `aa5ec454dc9259818643d391d39275f8bc0c341d33`（`main` @ `aa5ec45`）
- **Golden Test Vectors**: [`docs/architecture/rhea-680-test-vectors.json`](./rhea-680-test-vectors.json)
- **Target Consumers**:
  - **Batch B (`RHEA-685`)**：`src/shared/` 共享契约类型声明 + `rust/botark-hub/src/{models,hub_state,delegation,context_governance,server,storage}.rs`（唯一新功能后端，优先适配 `18852`）
  - **Batch C (`RHEA-686`)**：共享 Web / 桌面 / 移动端客户端（`src/renderer/src/services/hubClient.ts`、`hubConnectionStore.ts`、`LunaHubWorkspace.tsx`、`LunaChatPane.tsx`、`HubConversationInspector.tsx`、`liveRunsModel.ts`、`BotList.tsx`、`android/.../HubClient.kt`、`LiveRunsSection.kt`、`LiveRunsSection.swift`，优先适配 `18852` Rust Hub，并对旧基线优雅降级）
  - **Batch D (`RHEA-687`)**：Rust Hub 合成上游全量回归验收（T1–T8）与交接 Dot 在 `18852` 环境执行真实 Gemini 复验（T9）
- **Legacy TS Hub 历史基线边界（`18842` / `src/main/hubPrototype/`）**：
  - 战略明确采用 **Rust-First**：仅在 `rust/botark-hub` 实现后台好友协作新功能后端（原重复 TS 引擎工单 `RHEA-684` 已取消，不再要求 TS Hub 重复实现新功能或 TS↔Rust 新功能双栈对拍）。
  - 既有 TS Hub（`18842` / `src/main/hubPrototype/`）**仅保留为历史基线与回滚路径**：不新增后台好友协作后端引擎、不删除、不改动既有网络/安全保护边界、不迁移真实 Key，并保证既有 TS 单元与安全回归测试零破坏。

---

## 0. 设计目标、安全红线与端到端数据流

### 0.1 解决的核心问题（`main` @ `aa5ec45` 现状实证）
1. **普通列表堆积临时会话**：现状每次 A 咨询 B 均创建一条 `kind: 'delegation'` 会话，且 `list_conversation_previews` 全量返回，导致 Web/桌面/移动端普通会话列表持续堆积一次性临时对话。
2. **身份语义失真**：现状 `delegation` 会话以人类 `ctx.actorId` 作为出站作者，伪装成人类私信而非真实 Bot A 四元组代表用户在后台咨询 Bot B。
3. **连续咨询冷启动失忆**：现状 Rust `invoke_connector_upstream`（及历史 TS 基线）未维护线程级增量摘要与游标，同一主题连续咨询每轮彻底失忆。
4. **运行态易失与 `runId` 割裂**：并行批次仅驻留进程内存，缺少持久化状态机、实时撤权中止与重启零重发收敛；多套 ID（`run_` / `batch_` / `task_` / `preq_` / `del_`）无法统一接入 Active Runs 与原会话折叠卡。

### 0.2 安全与合规红线（Fail-Closed）
- 严禁读取、迁移或传输真实 API Key、Bearer Token、浏览器 Cookie、Electron Partition（`persist:*`）、OSID、`__Secure-1PSID` 或本地 CLI 凭据；任何明文凭据在入站/出站/WS/记忆/审计路径一律 fail-closed 拦截。
- 开发、单测与 CI 阶段全程仅使用合成上游（synthetic upstream）与隔离测试目录，不触碰存量真实用户数据、不开放公网；真实 Gemini 复验仅在合流与安全部署后由 Dot 在 `18852` Rust Hub 环境执行（T9），不以设计审核或合成模拟替代真实环境验收。
- 所有 JSON Wire 字段严格采用 **`camelCase`**（Rust 后端 `rust/botark-hub` 统一 `#[serde(rename_all = "camelCase")]`，与 `src/shared/` TypeScript 共享类型声明 1:1 严格对齐）。

### 0.3 端到端数据流

```mermaid
flowchart LR
  U["用户在原会话 (DM / Group) 触发 A 找 B"] --> H["独立 Rust Hub (rust/botark-hub)"]
  H --> G["权限 / 隔离 / 防环 / 幂等去重 / 并发门禁"]
  G --> T["解析或复用 FriendCollabThread (cth_...)<br/>compute_collab_scope_key (SHA-256)"]
  T --> C["增量上下文编译器<br/>仅本线程 CollabThreadMemory + 近 K 轮 + 本轮核心问题"]
  C --> R["持久化 FriendCollabRun (fcr_...)<br/>状态机推送 WS: collab_run.updated"]
  R --> B["调用目标 Bot B 上游<br/>真实 Bot A 四元组 (authorKind='bot', 非人类私信)"]
  B --> S["写入内部协作归档 & 仅成功时推进 B 游标"]
  S --> A["归属摘要回传 Bot A 汇总至原会话"]
  R -. 仅活跃态可见, 终态自动移除 .-> AR["Active Runs 活跃运行条 / 面板"]
  S -. 普通会话列表零新增 .-> F["原会话 RHEA-677 折叠卡 + 协作历史归档"]
```

---

## 1. 会话分层与旧历史兼容（Session Surface Layering）

### 1.1 `HubConversation.surface` 语义与缺省推断

在 `src/shared/` 共享契约类型与 Rust 后端持久化模型中扩展可选字段 `surface`：

```ts
export type ConversationSurface = 'inbox' | 'internal_collab'
```

- **共享类型声明（`src/shared/`）**：`HubConversation.surface?: ConversationSurface`、`LightweightConversationPreview.surface?: ConversationSurface`。
- **Rust 后端模型（`rust/botark-hub/src/models.rs`）**：`#[serde(default, skip_serializing_if = "Option::is_none")] pub surface: Option<String>`。
- **确定性缺省推断函数（`resolve_conversation_surface`，Rust 后端唯一权威执行，前端兼容读取遵循同一规则）**：
  1. 若持久化记录显式存在 `surface === 'inbox'` 或 `surface === 'internal_collab'` → 直接返回该值。
  2. 否则若 `kind === 'delegation'` → 推断为 `'internal_collab'`。
  3. 否则（`kind === 'dm'` 或 `kind === 'group'`）→ 推断为 `'inbox'`。

### 1.2 `GET /api/hub/v1/conversations/previews` 过滤规则

| 请求查询参数 | 生效过滤规则 | 返回集合 | 错误行为 |
| --- | --- | --- | --- |
| 无参数（默认） | `resolvedSurface === 'inbox'` | 仅用户主动 `dm` / `group` | — |
| `?surface=inbox` | `resolvedSurface === 'inbox'` | 仅用户主动 `dm` / `group` | — |
| `?surface=internal_collab` | `resolvedSurface === 'internal_collab'` | 仅受权可见的内部协作归档会话 | — |
| `?surface=all` | 不过滤 `surface` | 当前主体受权可见的全部会话 | — |
| `?includeInternal=true`（未传 `surface`） | 等价于 `surface=all` | 当前主体受权可见的全部会话 | — |
| `?includeInternal=false`（未传 `surface`） | 等价于 `surface=inbox` | 仅用户主动 `dm` / `group` | — |
| 同时传 `surface=inbox&includeInternal=true` | 显式 `surface` 优先 | 仅 `inbox`（显式参数不被布尔开关覆盖） | — |
| `?surface=<非法值>` | Fail-closed 拒绝 | — | `400 INVALID_INPUT` |

- **用户主动私聊强不变量**：用户主动打开与 Bot B 的 1:1 DM（`kind: 'dm'`、`surface: 'inbox'`）正常出现在默认列表中，其存储、游标、摘要与上游会话与 A→B 的内部协作线程（`surface: 'internal_collab'`）彻底隔离、永不混用。

### 1.3 存量 `kind: 'delegation'` 会话原地只读归档映射

- Rust Hub 启动加载存量 `event-log.json`（encrypted-file）或 SQLite 数据时，若发现 `kind === 'delegation'` 且无 `surface` 字段的存量会话：
  1. **原地兼容映射**：在内存与后续快照中推断/补齐 `surface: 'internal_collab'`，并在协作线程视图中投影为只读归档记录（`legacyDelegation: true`、`status: 'archived'`、`collabThreadId: "cth_legacy_<conversationId>"` 或稳定映射 ID）。
  2. **零破坏保留**：严禁删除任何历史消息、`revisions`、`contentSlotId`、附件记录或审计元数据。
  3. **立即降噪**：普通列表（默认 `surface=inbox`）立刻不再展示旧委派残留会话；用户可在原会话「协作历史归档」或显式 `GET /api/hub/v1/collab/threads?includeLegacy=true` / `GET /api/hub/v1/conversations/previews?surface=internal_collab` 中完整只读查阅。
  4. **只读语义**：`legacyDelegation: true` 归档记录不支持直接续写（尝试 `reopen` 返回 `409 LEGACY_THREAD_READ_ONLY`），用户可点击「基于原会话开启新主题」创建新的 `FriendCollabThread`。

---

## 2. 可持续内部协作线程（`FriendCollabThread`）与 `collabScopeKey` 规范化算法

> **命名与实名别名说明**：本契约冻结的规范实体全名为 **`FriendCollabThread`** 与 **`FriendCollabRun`**（在工单摘要或口头讨论中可简称 `CollabThread` / `CollabRun`）；Wire 协议与持久化存储严格保留全部 `camelCase` 字段与精确 12 态状态机枚举。

### 2.1 实体主键与线程状态

- **线程主键**：`collabThreadId = "cth_<uuidv7>"`（RFC 9562 UUIDv7，满足 `HUB_ID_RE = /^[a-z]{2,8}_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`）。
- **底层归档会话**：每条 `FriendCollabThread` 绑定唯一一个 `backingConversationId`（`conv_<uuidv7>`，`kind: 'delegation'`、`surface: 'internal_collab'`），用于承载该线程所有轮次的追加式消息记录与可物理擦除内容槽位（复用 `ErasableContentStore`）。
- **线程状态机**：
  ```ts
  export type FriendCollabThreadStatus = 'active' | 'archived' | 'closed_revoked'
  ```
  - `active → archived`：用户或系统调用 `POST /collab/threads/:id/archive` 归档。
  - `archived → active`：用户显式调用 `POST /collab/threads/:id/reopen` 重开，**前置条件**：当前实时重新计算的 `permissionBoundaryHash` 必须仍与线程记录一致且非 `legacyDelegation`；若权限边界已变更或隔离，必须 fail-closed 拒绝 `403 COLLAB_PERMISSION_REVOKED`。
  - `active | archived → closed_revoked`：账号切换 `isolated_account`、单对好友隔离、连接器吊销、Workspace Grant 撤销或主体撤权时强制转入；`closed_revoked` 为永久只读不可重开状态（再次授权后因 `permissionBoundaryHash` 变化自动落入全新 `collabScopeKey`）。
- **已归档线程的后续触发行为**：若同一 `(A→B, sourceConversationId, topicKey)` 的既有线程已处于 `archived`，后续新咨询默认不静默复活旧归档，而是由 Rust Hub 分配新主题键 `topic_<uuidv7>` 开启全新 `FriendCollabThread`（除非请求显式调用了 `reopen`）。

### 2.2 输入字段规范化规则（Rust Hub 权威实现，与黄金向量 100% 字节级一致）

计算 `permissionBoundaryHash` 与 `collabScopeKey` 前，必须执行完全确定的字段清洗与校验：

1. **字符串清洗**：对所有字符串字段执行前后空白裁剪（`.trim()`，仅移除 Unicode 空白）。
2. **禁止控制字符**：任何字段均不得包含 ASCII 控制字符（`0x00..=0x1F` 或 `0x7F`），否则拒绝 `400 INVALID_INPUT`。
3. **四元组路由键（`BotRouteTuple::route_key` / `formatBotRouteKey`）**：
   - `BotRouteTuple = { hubId, providerId, accountId, botId }`。
   - 四个分量裁剪后必须均非空，且任一分量不得包含 `"::"`。
   - 拼接为精确 UTF-8 字符串：`${hubId}::${providerId}::${accountId}::${botId}`。
4. **`topicKey` 规范化**：
   - 缺省（`None` / `null`）或裁剪后为空字符串 → 规范化为 `"default"`。
   - 非空时 UTF-8 字节长度必须在 `1..=128` 之间，不得包含 `"::"` 或 ASCII 控制字符；允许包含合法 UTF-8 字符（如中文主题名 `"topic_架构评审-01"`，按原始 UTF-8 编码直接序列化，不做转义或大小写折叠）。
   - 显式新建主题推荐使用 `"topic_<uuidv7>"` 或短 slug（如 `"topic_pricing-v2"`）。
5. **协作模式规范化**：
   - `callerMode` / `targetMode`：`"isolated"` 别名必须先规范化为 `"isolated_account"`；仅允许 `"shared_workspace"` 或 `"isolated_account"`。
   - `workspaceId`：缺省 / `None` / `null` / 空白 → 规范化为 `""`（空字符串）。
   - `pairIsolationState`：仅允许 `"allowed"` 或 `"isolated"`。
   - `grantVersion`：裁剪后字符串，同账号无显式 grant 时为 `""`；跨账号时为稳定的授权修订串（如 `"rev-1"` 或 `"${sourceRevision}:${targetRevision}:${grantId}"`）。

### 2.3 规范序列化与 SHA-256 算法（零分隔符注入）

为避免 `|` 拼接在极端字段值下的分隔符碰撞，同时确保 Rust 后端（`serde_json::to_string` + `sha2::Sha256`）与 RFC 8259 黄金向量脚本/共享纯函数（`JSON.stringify` + `src/shared/hub/crypto.ts#sha256Hex`）在**零外部 JCS 依赖**下输出 100% 字节级一致的 UTF-8 预映像，本契约冻结**固定顺序紧凑 JSON 字符串数组（带域分离版本前缀）**为唯一规范序列化格式：

#### (A) `permissionBoundaryHash`
1. 构造长度固定为 6 的 UTF-8 字符串数组（严格顺序，无多余空格）：
   ```json
   ["botark.collab_perm.v1", callerMode, targetMode, workspaceIdOrEmpty, pairIsolationState, grantVersion]
   ```
2. 按 RFC 8259 紧凑 JSON 序列化为 UTF-8 字节串（无键间空格，非 ASCII Unicode 标量直接以原始 UTF-8 字节输出，不转义 `/`）。
3. 计算 FIPS 180-4 SHA-256，输出 **64 位小写十六进制字符串**。

#### (B) `collabScopeKey`
1. 计算 `callerRouteKey = callerRoute.route_key()` 与 `targetRouteKey = targetRoute.route_key()`。
2. 构造长度固定为 8 的 UTF-8 字符串数组（严格顺序，无多余空格）：
   ```json
   ["botark.collab_scope.v1", tenantId, hubId, callerRouteKey, targetRouteKey, sourceConversationId, topicKey, permissionBoundaryHash]
   ```
3. 按 RFC 8259 紧凑 JSON 序列化为 UTF-8 字节串。
4. 计算 FIPS 180-4 SHA-256，输出 **64 位小写十六进制字符串**。

#### 强不变量（所有黄金测试向量见 `rhea-680-test-vectors.json`）
- **同主题复用**：相同 `(tenantId, hubId, callerRouteTuple, targetRouteTuple, sourceConversationId, topicKey, permissionBoundaryHash)` 必命中同一 `collabScopeKey` 与同一 `active` `collabThreadId`，连续咨询按序累加 `turnCount`（`turnIndex = 1, 2, 3...`）。
- **定向隔离（`A→B ≠ B→A`）**：数组下标 3（`callerRouteKey`）与下标 4（`targetRouteKey`）严格有序，B 找 A 必然产出不同 `collabScopeKey` 与独立线程及独立授权。
- **多维硬隔离**：`topicKey`、`sourceConversationId`、任一路由分量（`hubId`/`providerId`/`accountId`/`botId`）或 `permissionBoundaryHash` 任一维度变更，均必然产出完全不同的 `collabScopeKey`，严禁串用上下文或游标。

### 2.4 `FriendCollabThread` 完整数据结构（`src/shared/` ↔ Rust `models.rs` 1:1 `camelCase` 对齐）

```ts
export interface FriendCollabThread {
  collabThreadId: string                 // "cth_<uuidv7>" (legacy 只读映射除外)
  tenantId: string
  hubId: string
  collabScopeKey: string                 // 64-char lowercase hex SHA-256
  sourceConversationId: string           // 发起协作的原 DM 或群聊 ID (surface='inbox')
  backingConversationId: string          // 承载内部消息归档的 conversationId (surface='internal_collab')
  callerRoute: BotRouteTuple             // 真实发起方 Bot A 四元组
  callerRouteKey: string
  callerDisplayName: string
  targetRoute: BotRouteTuple             // 真实目标方 Bot B 四元组
  targetRouteKey: string
  targetDisplayName: string
  targetAccountAlias?: string
  topicKey: string                       // 规范化后主题键，默认 "default"
  topicLabel?: string                    // 可选人类可读主题标题（最多 80 字符）
  permissionBoundaryHash: string         // 64-char lowercase hex SHA-256
  status: FriendCollabThreadStatus       // 'active' | 'archived' | 'closed_revoked'
  turnCount: number                      // 已完成或已编号轮次数（从 0 开始，每轮成功/发起单调递增）
  memoryVersion: number                  // 关联 CollabThreadMemory 当前版本号（初始 0）
  lastRunId?: string                     // 最近一次 FriendCollabRun.runId
  collabProviderSessionId?: string       // 有状态提供商本线程专属 sessionId（绝不复用用户主动 DM session）
  legacyDelegation?: boolean             // 仅存量 kind='delegation' 兼容映射为 true（只读）
  createdByActorId: string               // 触发创建该线程的人类主体审计 ID
  createdAtMs: number
  updatedAtMs: number
  archivedAtMs?: number
  revokedAtMs?: number
  revokedReason?: string
}
```

---

## 3. 后台好友任务运行实例（`FriendCollabRun`）与有限状态机

### 3.1 统一主键与真实 Bot A 发起者身份

- **统一 `runId`**：`fcr_<uuidv7>`（RFC 9562 UUIDv7），作为后台好友任务在 Rust Hub（`18852`）、Web、桌面 Active Runs、移动端与未来 `RHEA-640` 全局任务中心的唯一稳定运行实例 ID。
- **关联标识**：保留可选 `batchId`（多目标并发批次）与必选 `correlationId`（防环/跳数追踪链路 ID）。
- **真实 Bot A 发起者四元组（严禁伪装人类私信）**：
  - 写入 `backingConversationId` 的出站协作请求必须走 Rust Hub 服务端内部受信任通道（`InternalBotAuthor`），字段冻结如下：
    - `authorKind`: `'bot'`
    - `authorId`: `callerRouteKey`（即 `hubId::providerId::accountId::botId`）
    - `authorDisplayName`: `callerDisplayName`
    - `authorRoute`: `callerRoute`（真实 Bot A 四元组）
    - `metadata`:
      ```json
      {
        "kind": "friend_collab_request",
        "runId": "fcr_...",
        "collabThreadId": "cth_...",
        "collabScopeKey": "<64-hex>",
        "topicKey": "default",
        "turnIndex": 1,
        "sourceConversationId": "conv_...",
        "sourceMessageId": "msg_...",
        "initiatedByActorId": "user_alice"
      }
      ```
  - 写入 `backingConversationId` 的目标回复：
    - `authorKind`: `'bot'`
    - `authorId`: `targetRouteKey`
    - `authorDisplayName`: `targetDisplayName`
    - `authorRoute`: `targetRoute`
    - `metadata`:
      ```json
      {
        "kind": "friend_collab_reply",
        "runId": "fcr_...",
        "collabThreadId": "cth_...",
        "topicKey": "default",
        "turnIndex": 1,
        "sourceConversationId": "conv_...",
        "sourceMessageId": "msg_...",
        "replyToRunRequestMessageId": "msg_..."
      }
      ```
  - **防伪造约束**：外部 HTTP/WS 客户端调用 `POST /messages` 时，若尝试伪造 `authorKind: 'bot'` 或 `metadata.kind` 为 `friend_collab_request` / `friend_collab_reply`，服务端必须 fail-closed 拒绝 `403 FORBIDDEN`。

### 3.2 有限状态机（完整保留 6 活跃态 + 6 终态）

```ts
export type FriendCollabActiveState =
  | 'queued'
  | 'compiling_context'
  | 'waiting_approval'
  | 'dispatching'
  | 'waiting_reply'
  | 'synthesizing'

export type FriendCollabTerminalState =
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'revoked_cancelled'
  | 'node_offline'

export type FriendCollabRunState = FriendCollabActiveState | FriendCollabTerminalState
```

- **Active Runs 列表不变量**：
  - `isActive = ACTIVE_STATES.includes(state)`。
  - **仅活跃态**（6 种，对应工单摘要中的排队/执行中细粒度阶段）出现在 `GET /api/hub/v1/collab/runs?activeOnly=true` 与前端 Active Runs 运行条/面板中。
  - **任意终态**（6 种，`completed` / `failed` / `timeout` / `cancelled` / `revoked_cancelled` / `node_offline`）自动且确定性地从 Active Runs 活跃列表移除；终态结果与错误/重试入口仅保留在原会话折叠协作卡与协作历史归档中。

#### 合法状态跃迁矩阵（严格校验，非法跃迁拒绝）

| 当前状态 | 允许跃迁的下一状态 | 说明 |
| --- | --- | --- |
| `queued` | `compiling_context`, `cancelled`, `revoked_cancelled`, `failed` | 串行队列出队进入上下文编译；排队期间可取消、撤权中止或因 Hub 重启收敛为 `failed` |
| `compiling_context` | `waiting_approval`, `dispatching`, `cancelled`, `revoked_cancelled`, `failed` | 上下文编译完成进入审批或派发；密钥拦截/预算超限/重启转 `failed` |
| `waiting_approval` | `dispatching`, `cancelled`, `revoked_cancelled`, `timeout`, `failed` | 审批通过进入派发；拒绝/撤销/超时/重启转对应终态 |
| `dispatching` | `waiting_reply`, `node_offline`, `cancelled`, `revoked_cancelled`, `timeout`, `failed` | 上游请求已发出进入等待回复；桌面节点离线诚实转 `node_offline` |
| `waiting_reply` | `synthesizing`, `cancelled`, `revoked_cancelled`, `timeout`, `failed`, `node_offline` | 收到目标回复进入归属摘要与游标提交阶段；中止/超时/断链转终态 |
| `synthesizing` | `completed`, `cancelled`, `revoked_cancelled`, `failed` | 写入线程归档、更新 `CollabThreadMemory`、推进游标并回传原会话后转 `completed` |
| **任意终态** (`completed` \| `failed` \| `timeout` \| `cancelled` \| `revoked_cancelled` \| `node_offline`) | **无（∅）** | **终态不可逆**！重试必须通过 `POST /collab/runs/:runId/retry` 创建新实例（新 `fcr_<uuidv7>` 且 `retryOfRunId = 原 runId`），绝不将终态实例改回活跃态 |

### 3.3 `FriendCollabRun` 完整数据结构

```ts
export interface FriendCollabRun {
  runId: string                          // "fcr_<uuidv7>"
  tenantId: string
  hubId: string
  collabThreadId: string                 // "cth_<uuidv7>"
  collabScopeKey: string                 // 64-char hex
  batchId?: string                       // 群聊/多目标并发批次 ID
  correlationId: string                  // 防环/跳数追踪 ID
  sourceConversationId: string           // 原 DM/群聊 ID
  sourceMessageId: string                // 触发本轮协作的原会话消息 ID
  callerRoute: BotRouteTuple
  callerRouteKey: string
  callerDisplayName: string
  targetRoute: BotRouteTuple
  targetRouteKey: string
  targetDisplayName: string
  targetAccountAlias?: string
  initiatedByActorId: string             // 触发者人类审计 ID
  topicKey: string
  turnIndex: number                      // 本线程内单调轮次号（1-based）
  state: FriendCollabRunState
  stageLabel: string                     // 面向前端的简短阶段文案键/短标签（非敏感）
  idempotencyKey: string                 // 调用方或重试幂等键
  dedupKey: string                       // 64-char hex 持久化去重键
  retryOfRunId?: string                  // 若为重试实例，指向原失败 runId
  retryable: boolean                     // 仅失败/超时/重启中断/节点离线等可重试终态为 true；revoked_cancelled 为 false
  errorCode?: string                     // 如 HUB_RESTART_INTERRUPTED / UPSTREAM_TIMEOUT / COLLAB_PERMISSION_REVOKED / EXECUTION_NODE_OFFLINE
  errorMessage?: string                  // 脱敏可读错误说明（严禁含密钥或堆栈）
  recoveryAction?: 'retry_turn' | 'wait_desktop_node' | 'reauthorize_connector' | 'manual_review'
  nativeWebUrl?: string                  // 仅 T2/T4 桌面节点离线时返回官方原生入口 URL
  coreQuestion: string                   // 仅存服务端受权读接口，严禁放入 WS 广播帧
  replySummary?: string                  // 归属摘要，仅存服务端受权读接口
  outboundMessageId?: string             // backingConversationId 内出站请求消息 ID
  inboundMessageId?: string              // backingConversationId 内目标回复消息 ID
  contextAudit?: CollabContextAudit
  createdAtMs: number
  startedAtMs?: number
  updatedAtMs: number
  completedAtMs?: number
}
```

---

## 4. 增量上下文编译（`CollabThreadMemory`）与双模式游标

### 4.1 最小上下文与防泄漏红线
1. **禁止复制完整人类私聊**：若请求携带 `includesFullHistory: true`，必须 fail-closed 返回 `403 FULL_HISTORY_FORBIDDEN`。
2. **禁止跨会话串上下文**：编译 `FriendCollabRun` 上下文时，只允许读取当前 `collabThreadId` 对应的 `CollabThreadMemory` 与 `backingConversationId` 内消息，**严禁**读取：
   - 用户与 Bot A 的原私聊全量历史；
   - 用户主动与 Bot B 的普通私聊（`surface: 'inbox'`）历史或 session；
   - 其他 `topicKey`、其他 `sourceConversationId`、其他账号或反向 `B→A` 线程的任何消息。
3. **密钥与敏感凭据 Fail-Closed 拦截**：
   - 出站前对 `coreQuestion`、授权摘录与线程摘要执行密钥扫描与脱敏校验；若出站请求包含明文密钥/Token/Cookie，直接 fail-closed 拒绝 `403 SECRET_REJECTED`（不发上游、不推进游标）。
   - 入站目标回复先经敏感凭据扫描与不可信数据隔离包装（防恶意提示注入污染 Bot A 与原会话），若检测到受限凭据泄漏则脱敏并计入 `redactedSecretCount`（严重凭据泄漏拦截报错）。

### 4.2 `CollabThreadMemory` 数据结构与编译规则

存储键：`${tenantId}::${collabThreadId}`（持久化于 Rust Hub encrypted-file / SQLite 存储层的 `collabThreadMemories`）。

```ts
export interface CollabThreadMemoryEntry {
  entryId: string                        // "ctm_<runId>"
  collabThreadId: string
  runId: string                          // 精确追溯到产生该条目的 FriendCollabRun
  turnIndex: number
  coreQuestion: string                   // 本轮提炼后的核心问题（脱敏）
  coreAnswer: string                     // 本轮目标 Bot 核心答复摘要（脱敏）
  constraints: string[]                  // 保留的关键约束（不可静默丢弃）
  decisions: string[]                    // 保留的关键结论（不可静默丢弃）
  sourceMessageIds: string[]             // [outboundMessageId, inboundMessageId]
  coveredSeqRange: [number, number]      // backingConversationId 内覆盖 seq 区间
  version: number
  updatedAtMs: number
}

export interface CollabThreadMemory {
  version: number
  collabThreadId: string
  collabScopeKey: string
  coveredTurnCount: number
  coveredSeq: number
  entries: CollabThreadMemoryEntry[]
  artifactRefs: Array<{
    ref: string
    kind: 'file' | 'url' | 'reference'
    runId: string
    messageId: string
    seq: number
  }>
  updatedAtMs: number
}
```

#### 编译输入三段式组成（在 `rust/botark-hub/src/context_governance.rs` 受 `ContextBudget` 严格约束）
1. **线程摘要前缀（`systemPrefix`）**：由 `CollabThreadMemory.entries` 确定性编译，标注 `collabThreadId`、`topicKey`、每轮 `turnIndex` 与 `runId` 溯源标记，确保关键约束与历史结论不丢失。
2. **近期相关问答（近 `K` 轮）**：从本 `backingConversationId` 读取最近 `K` 轮已完成问答（默认 `K = 3`，服务端允许范围 `1..=6`，按 Token 预算向下裁剪，遵循零嵌套引用膨胀剥离规则）。
3. **本轮核心问题与授权摘录**：本轮提炼后的 `coreQuestion` + 用户显式授权的最小摘录（按 `authorizedExcerptIds` 与 `maxContextChars` 裁剪）与授权附件引用（受 `maxAttachments` 与 Artifact ACL 门禁）。

### 4.3 无状态与有状态提供商双模式游标规则

| 提供商类型 | 典型平台 | 上游上下文传递方式 | 游标与会话绑定键 | 游标推进规则 |
| --- | --- | --- | --- | --- |
| **无状态提供商**（`stateless` 或 `returnsStableSessionId === false`） | `gemini`, `qwen`, `doubao`, `grok`, `ds-bot` | 取消“单条冷启动 prompt”硬编码；传入 `systemPrefix`（含 `CollabThreadMemory`）+ 增量 `geminiHistory` / `openAiHistory`（近 `K` 轮）+ 本轮 `coreQuestion` | `botCursors["${tenantId}::${collabThreadId}::${targetRouteKey}"]` | **仅在目标回复成功送达并写入线程归档（`completed`）后推进**；`failed` / `timeout` / `cancelled` / `revoked_cancelled` / `node_offline` / `HUB_RESTART_INTERRUPTED` 严禁推进 |
| **有状态提供商**（`stateful` 且 `returnsStableSessionId === true`） | `meta-muse`, `hark`, `hermes`, `antigravity`, `gemini-web` | 首次（`turnIndex === 1`）或 session 轮转时发送 `systemPrefix` + `coreQuestion` 并绑定 `collabProviderSessionId`；后续轮次仅发本轮增量 `coreQuestion` + 新增授权摘录 | 线程专属 `thread.collabProviderSessionId` + `botCursors["${tenantId}::${collabThreadId}::${targetRouteKey}"]`（严禁复用用户主动 DM session） | 仅在 `completed` 时推进游标；若上游 session 失效/轮转，自动用 `CollabThreadMemory` 重建（记录 `modeUsed: 'stateless_collab_rebuilt'`） |
| **无隔离委派能力平台**（`isolatedDelegation === 'none'`） | `dot`, `cue`, `ds-bot`, `orca`, `today` | 遵循默认 fail-closed 约束（除非明确配置合规桥接）；T2/T4 桌面执行节点离线时诚实返回 `node_offline`（`503 EXECUTION_NODE_OFFLINE` + `nativeWebUrl`） | — | 不推进游标、不伪造在线 |

### 4.4 `CollabContextAudit` 可观测审计结构

```ts
export interface CollabContextAudit {
  modeUsed: 'stateful_collab_delta' | 'stateless_collab_rebuilt'
  includedRunIds: string[]
  memoryVersion: number
  recentTurnsIncluded: number
  estimatedTokens: number
  transmittedBytes: number
  droppedExcerptCount: number
  droppedArtifactCount: number
  redactedSecretCount: number
  includesFullUserDm: false              // 强不变量，恒为 false
}
```

---

## 5. 并发去重、防环撤权、WS 白名单推送与重启恢复

### 5.1 持久化幂等去重键（`dedupKey`）

- 规范预映像（固定 8 元素紧凑 JSON 字符串数组，UTF-8）：
  ```json
  ["botark.collab_dedup.v1", tenantId, sourceConversationId, sourceMessageId, callerRouteKey, targetRouteKey, topicKey, idempotencyKey]
  ```
- `dedupKey = sha256Hex(utf8(canonicalDedupJson))`（64 位小写 hex）。
- 同时计算请求业务内容哈希 `payloadHash = sha256Hex(utf8(JSON.stringify(["botark.collab_payload.v1", coreQuestion.trim(), authorizedExcerptIdsSorted, authorizedArtifactIdsSorted])))`。
- **幂等行为（跨 Rust Hub 重启持久生效）**：
  - 若 `collabDedupLedger[dedupKey]` 已存在且 `payloadHash` 一致 → 不再发起上游调用，直接返回既有 `FriendCollabRun` 与 `{ deduplicated: true }`。
  - 若 `collabDedupLedger[dedupKey]` 已存在但 `payloadHash` 冲突 → fail-closed 拒绝 `409 IDEMPOTENCY_CONFLICT`。
  - 重试端点 `POST /collab/runs/:runId/retry` 必须携带全新的 `retryIdempotencyKey`（若复用同一个 `retryIdempotencyKey` 则返回对应的重试实例 `deduplicated: true`）。

### 5.2 并发控制与防环护栏
- **同线程串行队列**：同一 `collabThreadId` 同一时刻最多 1 个执行中（`compiling_context`..`synthesizing`）任务（`maxInFlightPerThread = 1`），后续请求按 FIFO 停留在 `queued`，确保 `turnIndex`、`CollabThreadMemory` 与 `botCursors` 严格有序不写乱。
- **异目标受控并行**：不同 `targetRouteKey`（如 A 同时咨询 B 与 C，或群聊多目标并发）允许真正并行执行，硬上限 **`HARD_MAX_PARALLEL_CONCURRENCY = 4`**（单批次 / 单源会话活跃并发上限），超限 fail-closed 返回 **`429 CONCURRENCY_LIMIT_EXCEEDED`**。
- **防环与跳数上限**（在 `rust/botark-hub/src/delegation.rs` 强制执行，常量与 `src/shared/hub/delegationGuard.ts` 一致）：
  - 持久化 `traceByCorrelation` 与 `hopsByCorrelation`；
  - `maxDepth <= 3`、`maxTotalHops <= 8`、`maxRoundsPerChain <= 6`（服务端向下钳制，调用方不可调高）；
  - 检测到 `self_delegation_forbidden`、`cycle_detected`（例如 `A → B → A`）、`duplicate_hop_in_chain`、`max_depth_exceeded`、`max_hops_exceeded` 时，一律 fail-closed 拒绝 **`403 DELEGATION_GUARD_BLOCKED`**（附具体 `denyCode`）；
  - 单次人类消息触发默认限制 `maxAutoHopsPerTrigger = 1`，杜绝 A↔B 乒乓循环。

### 5.3 实时撤权中止（Rust `CancellationToken` 唯一后端实现）

以下任意安全策略变更事件触发时，Rust Hub 必须在同事务/同状态锁更新路径内定位所有受影响的活跃 `FriendCollabRun` 与 `FriendCollabThread`：
1. 账号协作模式切换为 `isolated_account` 或离开目标 `workspaceId`；
2. 单对好友设置隔离（`PATCH /api/hub/v1/friends/relationships` `isolated: true`）；
3. 目标或发起方连接器被禁用/删除/吊销凭据；
4. Workspace Contact Grant 被撤销或过期；
5. 发起方设备被吊销（`device.revoked`）或用户被移出原会话（`participant.removed`）。

**强制收敛动作（Rust `tokio_util::sync::CancellationToken`）**：
- Rust Hub 立即调用对应运行句柄的 `CancellationToken::cancel()`，即时中止正在进行的 HTTP/SSE 上游调用或队列等待。
- 活跃 `FriendCollabRun` 立即转入终态 `revoked_cancelled`（`retryable: false`、`errorCode: 'COLLAB_PERMISSION_REVOKED'`、`completedAtMs: nowMs`），**不写入延迟到达的脏回复、不推进 `botCursors`**。
- 受影响 `FriendCollabThread` 状态置为 `closed_revoked`（`revokedAtMs: nowMs`、`revokedReason`）。
- 推送 `collab_run.updated` 与 `collab_thread.updated` WS 事件（使客户端 Active Runs 立即移除），并写入允许列表结构化审计日志。

### 5.4 WS 投影事件白名单（Rust `hub_state.rs` + `src/shared/` 共享类型对齐）

在 Rust `rust/botark-hub/src/hub_state.rs`（`project_event`）与 `src/shared/` 共享事件类型中新增 2 类事件，沿用现有 `ProjectedHubEvent` 信封（`eventId`, `conversationId = sourceConversationId`, `visibleSeq`, `type`, `actorId`, `occurredAtMs`, `payload`）与主体可见性过滤（仅 `sourceConversationId` 内同 `tenantId` 已授权活跃参与者可见）：

1. **`collab_run.updated` 允许字段白名单（严格 22 个字段）**：
   ```json
   [
     "runId",
     "collabThreadId",
     "collabScopeKey",
     "batchId",
     "sourceConversationId",
     "sourceMessageId",
     "callerRoute",
     "callerDisplayName",
     "targetRoute",
     "targetDisplayName",
     "targetAccountAlias",
     "topicKey",
     "turnIndex",
     "state",
     "stageLabel",
     "isActive",
     "retryable",
     "errorCode",
     "recoveryAction",
     "startedAtMs",
     "updatedAtMs",
     "completedAtMs"
   ]
   ```
2. **`collab_thread.updated` 允许字段白名单（严格 14 个字段）**：
   ```json
   [
     "collabThreadId",
     "collabScopeKey",
     "sourceConversationId",
     "callerRoute",
     "targetRoute",
     "topicKey",
     "topicLabel",
     "status",
     "turnCount",
     "lastRunId",
     "memoryVersion",
     "updatedAtMs",
     "archivedAtMs",
     "revokedAtMs"
   ]
   ```

- **必须剥离的敏感/大载荷字段（白名单之外一律丢弃）**：
  `rawPrompt`, `coreQuestion`, `rawResponse`, `replyText`, `replySummary`, `systemPrefix`, `geminiHistory`, `openAiHistory`, `apiKey`, `accessToken`, `refreshToken`, `cookie`, `cookies`, `authorization`, `signingKeyBase64Url`, `errorStack`, `collabProviderSessionId`。
- **WS 断线重连对账协议**：客户端 WS 重连成功后，必须并行/顺序调用 `GET /api/hub/v1/collab/runs?activeOnly=true` 与基于 `opaqueCursor` 的增量拉取，以服务端最新快照覆盖本地 Active Runs 集合，确保断线期间已结束任务确定性清零、原会话折叠卡状态完整。

### 5.5 Rust Hub 重启收敛规则（零重复发送上游）

Rust Hub（`rust/botark-hub`）在进程启动并完成持久化状态（encrypted-file 或 SQLite）加载后、对外开放 HTTP/WS 端口前，必须同步执行一次确定性恢复扫描 `reconcile_collab_runs_on_startup(now_ms)`：

1. 遍历全部持久化 `FriendCollabRun`：
   - **若 `state` 属于活跃态（`queued | compiling_context | waiting_approval | dispatching | waiting_reply | synthesizing`）**：
     - **绝对禁止**自动向第三方上游重新发起请求（`upstreamCallsOnRestart === 0`）；
     - 原地收敛为：
       - `state = 'failed'`
       - `errorCode = 'HUB_RESTART_INTERRUPTED'`
       - `errorMessage = 'Background collaboration interrupted by Hub restart; explicit retry required.'`
       - `retryable = true`
       - `recoveryAction = 'retry_turn'`
       - `completedAtMs = nowMs`
       - `updatedAtMs = nowMs`
     - 对应 `botCursors` **保持不推进**；
     - 追加一条 `collab_run.updated` 持久化事件（供客户端重连增量拉取收敛）。
   - **若 `state` 已属于终态（`completed | failed | timeout | cancelled | revoked_cancelled | node_offline`）**：保持原样不变。
2. 保留 `collabDedupLedger` 中所有未过期的已完成去重记录（默认 TTL 24h），确保重启后携带同一 `idempotencyKey` 的重放请求返回 `{ deduplicated: true }` 且 `upstreamCalls === 0`。

---

## 6. HTTP API 契约清单（8 个标准端点与向后兼容矩阵）

> 统一错误信封（与现有 Rust `rust/botark-hub/src/server.rs` 一致）：
> `{ "ok": false, "error": { "code": "<ERROR_CODE>", "message": "<sanitized message>", "details"?: { ... } } }`（兼容顶层 `code`/`error` 断言，严禁含密钥或堆栈）。

### 6.1 8 个核心端点契约总览（Rust Hub 唯一权威实现）

| # | Method & Path | Auth & 安全要求 | Query / Body 契约 | 响应契约（`200` / `201`） | 关键错误码与 ACL |
| --- | --- | --- | --- | --- | --- |
| **1** | `GET /api/hub/v1/conversations/previews` | `Bearer` (`sync:read`) | Query: `surface?: 'inbox' \| 'internal_collab' \| 'all'`（默认 `'inbox'`），`includeInternal?: 'true' \| 'false'` | `{ ok: true, surfaceFilter: 'inbox'\|'internal_collab'\|'all', previews: LightweightConversationPreview[] }`（每项含 `surface` 字段） | `400 INVALID_INPUT`（非法 `surface`）、`401 UNAUTHORIZED`、`403 DEVICE_REVOKED`；仅返回同 `tenantId` 且 `actorId` 为活跃参与者的会话 |
| **2** | `GET /api/hub/v1/collab/runs` | `Bearer` (`sync:read`) | Query: `activeOnly?: 'true' \| 'false'`（默认 `'false'`），`sourceConversationId?: string`，`collabThreadId?: string`，`limit?: number`（默认 `50`，上限 `200`） | `{ ok: true, activeCount: number, runs: FriendCollabRun[], serverTimeMs: number }`（按 `updatedAtMs DESC, runId DESC` 排序；`activeOnly=true` 仅返回 6 种活跃态） | `400 INVALID_INPUT`、`403 FORBIDDEN`（指定了非参与者的 `sourceConversationId` 或跨租户 `collabThreadId`） |
| **3** | `POST /api/hub/v1/collab/runs/:runId/cancel` | `Bearer` (`sync:write` + Replay 防重放) | Body（可选）: `{ reason?: string, idempotencyKey?: string }` | `{ ok: true, run: FriendCollabRun, alreadyTerminal: boolean, abortedUpstream: boolean }`（活跃态立即 `CancellationToken::cancel()` 并置 `cancelled`；已是 `cancelled` 幂等返回 `200 alreadyTerminal: true`） | `404 NOT_FOUND`（跨租户/不可见一律隐藏或 `403 FORBIDDEN`）、`409 RUN_ALREADY_TERMINAL`（已是 `completed`/`failed`/`timeout`/`revoked_cancelled`/`node_offline` 等非 `cancelled` 终态时返回） |
| **4** | `POST /api/hub/v1/collab/runs/:runId/retry` | `Bearer` (`sync:write` + Replay 防重放) | Body（必填）: `{ retryIdempotencyKey: string, topicKey?: string }` | `201 Created`（首次）或 `200 OK`（命中 `retryIdempotencyKey` 去重）：`{ ok: true, deduplicated: boolean, run: FriendCollabRun, retriedFromRunId: string }` | 仅允许 `retryable === true` 的终态（`failed` / `timeout` / `node_offline` / `HUB_RESTART_INTERRUPTED`）；活跃态或 `completed` → `409 RUN_NOT_RETRYABLE`；`revoked_cancelled` 或最新权限复核失败 → `403 COLLAB_PERMISSION_REVOKED` / `403 ISOLATED_ACCOUNT_DENIED` / `403 FRIEND_RELATIONSHIP_ISOLATED`；并发超限 → `429 CONCURRENCY_LIMIT_EXCEEDED`；去重冲突 → `409 IDEMPOTENCY_CONFLICT` |
| **5** | `GET /api/hub/v1/collab/threads` | `Bearer` (`sync:read`) | Query: `sourceConversationId?: string`，`status?: 'active' \| 'archived' \| 'closed_revoked' \| 'all'`（默认 `'all'`），`includeLegacy?: 'true' \| 'false'`（默认 `'true'`），`limit?: number`（默认 `50`，上限 `200`） | `{ ok: true, threads: FriendCollabThread[] }`（按 `updatedAtMs DESC` 排序；含旧版 `kind: 'delegation'` 映射的 `legacyDelegation: true` 归档） | `400 INVALID_INPUT`、`403 FORBIDDEN`（无权访问目标 `sourceConversationId`） |
| **6** | `GET /api/hub/v1/collab/threads/:collabThreadId` | `Bearer` (`sync:read`) | Query: `includeTurns?: 'true' \| 'false'`（默认 `'true'`），`runsLimit?: number`（默认 `50`，上限 `200`） | `{ ok: true, thread: FriendCollabThread, memory: CollabThreadMemory \| null, runs: FriendCollabRun[], messages?: HubMessage[] }`（`messages` 来自 `backingConversationId` 脱敏只读记录；含每轮 `contextAudit`） | `404 NOT_FOUND`、`403 FORBIDDEN`（非同租户或非 `sourceConversationId` 活跃参与者；跨账号隔离对象严格不可见） |
| **7** | `POST /api/hub/v1/collab/threads` | `Bearer` (`sync:write` + Replay 防重放) | Body: `{ sourceConversationId: string, callerRoute: BotRouteTuple, targetRoute: BotRouteTuple, topicKey?: string, topicLabel?: string, idempotencyKey?: string }` | `201 Created`（新建）或 `200 OK`（同 `collabScopeKey` 已存在 `active` 线程或命中 `idempotencyKey`）：`{ ok: true, created: boolean, thread: FriendCollabThread }`（若未传 `topicKey` 且默认主题已有线程，自动生成 `topic_<uuidv7>`） | `400 INVALID_INPUT`、`403 FORBIDDEN`、`403 ISOLATED_ACCOUNT_DENIED`、`403 FRIEND_RELATIONSHIP_ISOLATED`、`403 DELEGATION_GUARD_BLOCKED`（如自委派 `caller === target`） |
| **8** | `POST /api/hub/v1/collab/threads/:collabThreadId/archive` 与 `POST /api/hub/v1/collab/threads/:collabThreadId/reopen` | `Bearer` (`sync:write` + Replay 防重放) | Body（可选）: `{ reason?: string, idempotencyKey?: string }` | `200 OK`: `{ ok: true, thread: FriendCollabThread, changed: boolean }`（存在活跃 `FriendCollabRun` 时 `archive` 返回 `409 THREAD_HAS_ACTIVE_RUNS`，确保不半途截断；已归档再次 `archive` 幂等返回 `changed: false`；`reopen` 需复核当前实时权限边界哈希一致） | `404 NOT_FOUND`、`403 FORBIDDEN`、`403 COLLAB_PERMISSION_REVOKED`（`closed_revoked` 线程或权限边界已变化时禁止 `reopen`）、`409 LEGACY_THREAD_READ_ONLY`（存量只读归档禁止 `reopen`）、`409 THREAD_HAS_ACTIVE_RUNS` |

### 6.2 错误码增量清单（Rust `HubError` ↔ `src/shared/` 错误码对齐）

| 错误码 | HTTP Status | 语义 |
| --- | --- | --- |
| `FULL_HISTORY_FORBIDDEN` | `403` | 尝试传入 `includesFullHistory: true` 或整段人类 DM 历史 |
| `ISOLATED_ACCOUNT_DENIED` | `403` | 目标或发起账号处于 `isolated_account` 隔离模式 |
| `FRIEND_RELATIONSHIP_ISOLATED` | `403` | 单对好友关系处于隔离态 |
| `DELEGATION_GUARD_BLOCKED` | `403` | 防环/自委派/跳数或深度超限（`details.denyCode` 精确标识） |
| `COLLAB_PERMISSION_REVOKED` | `403` | 协作权限已被撤权或权限边界变化（运行中中止或禁止重试/重开） |
| `SECRET_REJECTED` | `403` | 出站请求/摘录检测到明文凭据或密钥 |
| `RUN_ALREADY_TERMINAL` | `409` | 对非 `cancelled` 终态任务发起取消 |
| `RUN_NOT_RETRYABLE` | `409` | 对活跃态或不可重试终态发起重试 |
| `THREAD_HAS_ACTIVE_RUNS` | `409` | 线程仍有运行中任务时尝试归档 |
| `LEGACY_THREAD_READ_ONLY` | `409` | 尝试重开存量 `kind: 'delegation'` 只读归档 |
| `IDEMPOTENCY_CONFLICT` | `409` | 相同去重键 / 幂等键但业务载荷哈希不一致 |
| `CONCURRENCY_LIMIT_EXCEEDED` | `429` | 超过并发上限（`HARD_MAX_PARALLEL_CONCURRENCY = 4`） |
| `EXECUTION_NODE_OFFLINE` | `503` | T2/T4 本地桌面执行节点离线（附 `nativeWebUrl`） |
| `HUB_RESTART_INTERRUPTED` | *(run.errorCode)* | Rust Hub 进程重启时残留非终态任务的收敛错误码（`retryable: true`） |
| `UPSTREAM_TIMEOUT` | *(run.errorCode)* | 上游超时收敛错误码（`retryable: true`，不推进游标） |

### 6.3 向后兼容与旧基线（`18842` TS Hub）优雅降级矩阵

| 场景 | 兼容与降级承诺 |
| --- | --- |
| 既有 `RHEA-630` / `653` / `656` / `662` / `665` / `668` 全部 HTTP/WS 路由 | 100% 保持路径、方法与响应字段兼容；`POST /api/hub/v1/friends/autonomous-dm` 与 `POST /api/hub/v1/connector-runs` 新增可选字段 `collabThreadId`、`collabRunId`、`topicKey`、`turnIndex`，旧字段（`batch`、`friendDmExchanges`）保持可读 |
| 统一前端（Web / 桌面 / 移动）连接 **Rust Hub（`18852`）** | 优先完整启用后台好友任务引擎、Active Runs 活跃条、原会话 `RHEA-677` 折叠卡绑定、WS 实时增量更新与协作历史归档抽屉 |
| 统一前端连接 **旧 TS 历史基线（`18842`）或任何未实现 `/api/hub/v1/collab/*` 的旧版 Hub** | 当 `/api/hub/v1/collab/runs` 或 `/api/hub/v1/collab/threads` 返回 `404` 时，客户端必须**优雅降级**：自动隐藏 Active Runs 活跃条与协作归档按钮、在本地会话列表过滤 `kind === 'delegation'` 不堆积进普通列表、保持正常 DM/群聊收发与既有功能可用、**绝不报错崩溃或轮询风暴** |
| 既有 TS Hub（`18842` / `src/main/hubPrototype/`）历史基线与回滚路径 | 保持冻结不动（不新增重复后台协作引擎、不删除、不改网络/安全保护、不迁移真实 Key），所有既有 TS 单元测试与 `tests/hub-security/` 安全回归测试保持 100% 绿灯零破坏 |
| 旧版 Web / 桌面 / Android / iOS 客户端连接新版 Rust Hub（`18852`） | 调用无参 `GET /api/hub/v1/conversations/previews` 自动仅获取 `inbox` 会话，**升级后端即立刻消除普通列表堆积**，零崩溃 |
| 旧版 Rust Hub 持久化文件（encrypted-file `event-log.json` / SQLite）升级启动 | 新增顶级字段（`collabThreads`, `collabRuns`, `collabThreadMemories`, `collabDedupLedger`）均带 `#[serde(default)]` 缺省空集合；存量 `kind: 'delegation'` 原地只读归档映射，零数据迁移破坏 |

---

## 7. 与 `RHEA-677` 折叠卡、`RHEA-640` 未来任务中心及跨端去重映射

### 7.1 复用 `RHEA-677` 原会话折叠协作卡（禁止造两套卡片）

Batch C（`RHEA-686`）直接复用 `RHEA-677` 交付的折叠协作卡组件与 `CollapsibleSection` 视觉原语，仅将数据源绑定到本契约：

| `RHEA-677` 折叠卡槽位 | `RHEA-680` 契约数据源 | 展示规则 |
| --- | --- | --- |
| 头部参与者与方向 | `callerDisplayName → targetDisplayName`（同名时附 `targetAccountAlias`） | 不伪装人类私信，明确展示 Bot A 咨询 Bot B |
| 主题与轮次徽章 | `topicLabel \|\| topicKey` + `第 ${turnIndex} 轮` | 同主题连续咨询可清晰区分第 1/2/3 轮 |
| 状态与耗时 | `state` + `stageLabel` + `completedAtMs - startedAtMs` | 默认折叠；终态绝不常驻底部输入区上方 |
| 展开区内容 | `coreQuestion`、`replySummary` / 原文归属答复、`contextAudit` 简报 | 可展开审计；点击「查看历史」打开本线程归档抽屉 |
| 快捷操作 | 活跃态 → `POST /collab/runs/:id/cancel`；`retryable` 终态 → `POST /collab/runs/:id/retry` | 幂等按钮，尊重 `prefers-reduced-motion` |

### 7.2 桌面端 `liveRunsModel.ts` 与移动端 `LiveRunsSection` 映射

扩展 `src/renderer/src/workspace/liveRunsModel.ts` 的 `LiveRunItem` 联合类型，新增 `kind: 'friend_collab'` 分支（不修改现有 `'bot'` 与 `'room'` 分支行为）：

```ts
| (LiveRunBase & {
    kind: 'friend_collab'
    runId: string                        // "fcr_<uuidv7>"
    collabThreadId: string               // "cth_<uuidv7>"
    sourceConversationId: string         // 点击跳转回原会话
    callerDisplayName: string
    targetDisplayName: string
    topicKey: string
    turnIndex: number
    collabState: FriendCollabActiveState
  })
```

- **状态到 `waitingOn` 映射**（仅活跃态进入 Active Runs 列表）：
  - `waiting_approval` → `waitingOn: 'approval'`
  - `queued | compiling_context | dispatching | waiting_reply | synthesizing` → `waitingOn: 'running'`
  - 任意终态（含 `completed` / `failed` / `timeout` / `cancelled` / `revoked_cancelled` / `node_offline`）→ **立即从 Active Runs 列表移除**，错误提示与重试按钮在原会话折叠卡呈现。
- **移动端（Android `LiveRunsSection.kt` / iOS `LiveRunsSection.swift`）**：最小接入 `GET /api/hub/v1/collab/runs?activeOnly=true` 与 `POST /api/hub/v1/collab/runs/:runId/cancel`，展示 `callerDisplayName → targetDisplayName`、简短阶段与取消操作；主会话列表因后端默认 `surface=inbox` 自动零堆积。

### 7.3 面向 `RHEA-640` 未来全局任务中心的零返工映射

`RHEA-680` 不提前建设重型全局任务中心，而是将 `FriendCollabRun` 设计为 `RHEA-640` 的标准子实体（`runKind: 'friend_collab'`）：

| `RHEA-640` 未来任务中心字段 | `FriendCollabRun` 冻结字段（已就绪） |
| --- | --- |
| `taskId` / `runId` | `runId` (`fcr_<uuidv7>`) |
| `runKind` | 常量 `'friend_collab'` |
| `correlationId` / `parentRunId` | `correlationId` / `retryOfRunId` |
| `sourceContextRef` | `{ sourceConversationId, sourceMessageId, collabThreadId, topicKey, turnIndex }` |
| `lifecycleState` & `isActive` | 12 态有限状态机（6 活跃 + 6 终态） |
| `auditTrail` | `initiatedByActorId` + `contextAudit` + `dedupKey` + allowlisted `SecurityAuditEntry` |
| 控制面操作 | `POST /collab/runs/:runId/cancel`、`POST /collab/runs/:runId/retry` |

---

## 8. 持久化存储增量 Schema（Rust `models.rs` / encrypted-file / SQLite + `src/shared/` 对齐）

在 Rust Hub 持久化 `EventLogSnapshot`（`rust/botark-hub/src/models.rs`，保持 `schemaVersion: 1`，字段使用 `#[serde(default)]` 向后兼容缺省为空）及 SQLite 后端中新增 4 个持久化集合，并与 `src/shared/` 共享类型声明保持 `camelCase` 1:1 对齐：

```ts
export interface PersistedCollabDedupEntry {
  dedupKey: string                       // 64-char hex
  payloadHash: string                    // 64-char hex
  runId: string
  collabThreadId: string
  expiresAtMs: number
}

// Rust EventLogSnapshot 增量字段（#[serde(rename_all = "camelCase", default)]）
export interface EventLogSnapshotCollabDelta {
  collabThreads?: FriendCollabThread[]
  collabRuns?: FriendCollabRun[]
  /** Keyed by `${tenantId}::${collabThreadId}` */
  collabThreadMemories?: Record<string, CollabThreadMemory>
  /** Keyed by `dedupKey` (64-char hex) */
  collabDedupLedger?: Record<string, PersistedCollabDedupEntry>
}
```

- Rust 端 encrypted-file 后端与 SQLite 后端均须持久化上述 4 个集合，兼容加载存量 `kind: 'delegation'` 会话（原地只读归档映射），且重启恢复钩子在加载后立即执行第 5.5 节收敛逻辑。
- 对应 `botCursors` 复用既有键格式 `${tenantId}::${collabThreadId}::${targetRouteKey}`，与普通会话游标 `${tenantId}::${conversationId}::${botRouteKey}` 天然按主键隔离（`cth_...` 永不与 `conv_...` 碰撞）。

---

## 9. 黄金测试向量与 T1–T9 合成验收矩阵（Rust-First）

与本契约配套冻结的机器可执行黄金测试向量位于 [`docs/architecture/rhea-680-test-vectors.json`](./rhea-680-test-vectors.json)，涵盖：

1. `permissionBoundaryHashVectors` & `collabScopeKeyVectors`（同主题复用、缺省主题、空白裁剪、新主题隔离、B→A 反向隔离、异房间隔离、异账号隔离、权限边界变更隔离、UTF-8 中文主题）；
2. `conversationSurfaceVectors`（表面推断、`previews` 查询过滤矩阵、旧 `delegation` 只读归档）；
3. `stateMachineVectors`（合法跃迁、非法跃迁与重试新建实例语义）；
4. `wsProjectionWhitelistVectors`（`collab_run.updated` / `collab_thread.updated` 精确字段白名单与敏感字段剥离断言）；
5. `dedupAndConcurrencyVectors`（`dedupKey` 规范 SHA-256、冲突 `409`、同线程串行与异目标并发上限 `4`）；
6. `restartRecoveryVectors`（6 活跃态重启收敛为 `HUB_RESTART_INTERRUPTED` + 零上游重发 + 6 终态保持 + 重启后幂等去重）；
7. `t1ToT9AcceptanceMatrix`（T1–T8 Rust Hub 合成上游全量验收断言 + 既有 TS 安全基线零回归 + T9 Dot `18852` Rust Hub 真实 Gemini 复验交接标准）。

**强制门禁（Rust-First）**：
- Batch B（`RHEA-685`）的 Rust `cargo test --locked` **必须直接加载并 100% 通过** `docs/architecture/rhea-680-test-vectors.json` 全部断言；
- `src/shared/` 共享契约类型须通过 `npm run typecheck` 且与本契约 `camelCase` 字段 100% 一致；既有 TS 单元与安全回归测试须保持零破坏（不再要求 TS Hub 重复实现后台协作新引擎或 TS↔Rust 新功能双栈对拍）。
