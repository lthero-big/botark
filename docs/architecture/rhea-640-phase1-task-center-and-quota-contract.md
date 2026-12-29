# RHEA-640 Phase 1 统一任务中心与多账号真实额度可观测 Rust-First 独立契约（FROZEN v1）

- **Contract ID**: `rhea-640-phase1-task-center-and-quota/v1`
- **Architecture Mode**: **Rust-First 唯一新功能后端（`rust/botark-hub`，优先适配 `18852`）+ 共享前端契约类型（`src/shared/hub/`）**
- **Status**: **FROZEN（Stage 1 · `RHEA-822` 纯文档零冲突产出，作为 Stage 2 `RHEA-823` 与 Stage 3 `RHEA-824` 的唯一规范源）**
- **Parent Issue**: `RHEA-640`（`BotArk Rust Hub 后续增强：任务中心、额度调度、协作记录与跨端通知`）
- **Baseline Commit**: `70c8d66b05a18f75bef55b46d5874878a8d38d8f`（`main` @ `70c8d66`）
- **Golden Test Vectors**: [`docs/architecture/rhea-640-phase1-test-vectors.json`](./rhea-640-phase1-test-vectors.json)
- **Target Consumers**:
  - **Stage 2 (`RHEA-823`)**：`rust/botark-hub/src/{models,server,connectors,delegation,hub_state,friend_mcp,security}.rs` 与 `rust/botark-hub/src/hub_state/{connector_dedup,relay}.rs`（唯一后端实现）+ `src/shared/hub/` `camelCase` 1:1 共享契约类型与纯函数守卫；
  - **Stage 3 (`RHEA-824`)**：共享 Web / 桌面 / 移动适配前端任务中心与多账号额度面板（含合成预览、390px 小屏响应式、浅色/深色主题及旧 `18842` TS 基线 `404` 优雅降级）。
- **Rust-First 唯一后端红线与 `18842` 历史基线保留**：
  - 所有 Phase 1 后端能力**仅落地 `rust/botark-hub`**（优先适配 `18852`）；**严禁在旧 TS Hub（`src/main/hubPrototype/`）规划、新增或同步任何 `RHEA-640` 后端功能**；
  - 既有 TS Hub（`18842`）仅保留为历史基线与回滚路径，不删除、不改网络与安全保护、不触碰真实 Key、不破坏既有 TS 单元与 `tests/hub-security/` 安全回归测试；
  - 开发与自动化验收全程使用合成数据与隔离回环合成上游，不触碰真实凭据、不开放公网。

---

## 0. `main@70c8d66` 源码实查基线与安全红线

### 0.1 已核实代码基线（仅基于 `main@70c8d66` 真实源码）

| 模块 / 文件（`main@70c8d66`） | 现状事实（已实查） | `RHEA-640` Phase 1 复用与扩展点 |
| --- | --- | --- |
| `rust/botark-hub/src/models.rs` | 已存在 `SecurityAuditEntry`（L598）、`HubAccountCollaborationPolicy`（L1493）、`RelayJobPurpose`（L1766）、`OfflineQueuePolicy`（L1795）、`GroupRelayJobState`（11 态，L1833）、`GroupRelayJobRecord`（L1887）、`HubDelegationRecord`（L1970）、`FriendCollabRunState`（12 态，L2707）、`FriendCollabRun`（L2872）、`ConnectorRunDedupState`（6 态，L2998）、`PersistedConnectorRunDedupEntry`（L3018）、`PersistedCollabRunInternal`（L3060）、`EventLogSnapshot`（L3177）、`StoredConnectorRecord`（L3384） | 直接将 4 类运行记录只读投影为 `UnifiedRunView`（禁止第二套运行状态真相源）；在 `EventLogSnapshot` 以 `#[serde(default)]` 增量持久化幂等控制账本、非敏感额度观测快照与用户显式授权池 |
| `rust/botark-hub/src/hub_state.rs` | 已存在 `ALLOWED_AUDIT_ACTIONS`（L126）、`COLLAB_RUN_WS_ALLOWLIST_KEYS`（L342）、`ActiveCollabRunHandle`（L388）、`ActiveRunEntry`（含 `AbortHandle` + `cancel_tx`，L434）、启动三引擎对账（`reconcile_collab_runs_on_startup_locked` + `reconcile_connector_run_dedup_on_startup_locked` + `reconcile_group_relay_jobs_on_startup_locked`，L720–722）、`push_audit_with_metrics`（L1103）、`project_event` WS 白名单（L5285–5368）、`cancel_active_run`（L9898）、`list_delegations`（L14646）、`list_collab_runs`（L17768）、`cancel_collab_run`（L17851） | 聚合投影 `list_unified_runs` / `get_unified_run`；实现统一幂等取消与重试控制面；扩展 `ALLOWED_AUDIT_ACTIONS` / `ALLOWED_AUDIT_REASONS` 与 `task_run.updated` WS 白名单；扩展启动收敛覆盖 `cancel_pending` 与活跃 `delegation` |
| `rust/botark-hub/src/hub_state/connector_dedup.rs` | 已存在 `ConnectorRunFlightRegistry`、`LeaderFlightGuard`（`Drop` 保证 `AbortHandle::abort()` 时清理 `active_runs` 并落终态 `Cancelled`/`Revoked`/`Failed`）与 `connector_run_dedup_ledger` | 直接作为 `runKind: 'connector_run'` 的活跃态与终态投影数据源，并承接 `remote_hub` `AbortHandle` 立即终止 |
| `rust/botark-hub/src/hub_state/relay.rs` | 已存在 `reconcile_group_relay_jobs_on_startup_locked`（L1300）、`fail_group_relay_jobs_node_offline_locked`（L1857）、`list_group_relay_jobs`（L2935）、`cancel_group_relay_job`（L2965）与 `/api/hub/v1/nodes/{node}/collab-jobs/{claim,heartbeat,complete}` | 直接作为 `runKind: 'local_relay'`（含 `direct_dm` / `group_chat_relay` / `auto_friend_collab`）投影源；补齐在线租约 `cancel_pending → cancelled` 握手与节点离线时严禁伪造取消的 `503 EXECUTION_NODE_OFFLINE` + `node_offline` 收敛 |
| `rust/botark-hub/src/delegation.rs` | 已存在 `execute_collab_run`（L2897）、`retry_collab_run`（L3522）、`cancel_task_with_hub`（L2488）、`cancel_batch_with_hub`（L2577） | 统一重试入口对 `friend_collab` 复用 `retry_collab_run` 并统一幂等键语义 |
| `rust/botark-hub/src/connectors.rs` | 已存在 14 平台目录（T1: `gemini`/`qwen`/`doubao`；T3: `hermes`/`ds-bot`；T2/T4 本地: `antigravity`/`meta-muse`/`grok`/`dot`/`hark`/`gemini-web`/`cue`/`today`/`orca`），目前仅在 `ConnectorStreamOutcome.usage` 临时透传 `usageMetadata`（L3423）与 `usage`（L3701、L3862），`map_upstream_error`（L2393）映射 HTTP `429`，尚未解析/持久化限流响应头与账号级观测快照 | 在 HTTP 响应链路白名单提取 `x-ratelimit-*` / `retry-after` / HTTP `429` 与 `usageMetadata`/`usage`，按 `(hubId, providerId, accountId, connectorId)` 写入非敏感 `AccountQuotaSnapshot`，无额度信息强制返回 `unknown` |
| `rust/botark-hub/src/friend_mcp.rs` | 已存在 `/mcp/friends` Streamable HTTP JSON-RPC 2.0，提供 `botark.friends.{discover,delegate_parallel,get_status,cancel}` 与 `allowedTools`/`allowedTargetRouteKeys`/防伪造/撤权/防重放护栏 | 按 `RHEA-690` 去重决议新增 `botark.tasks.list_active_runs`（别名 `list_active_runs`）与 `botark.tasks.stop_run`（别名 `stop_run`）及 fail-closed 作用域二次校验 |
| `rust/botark-hub/src/relay_caps.rs` | 已存在 `RoomRelayRuntimeState`、`reserve_relay_turn_locked`（L518）、`complete_relay_turn_locked`（L949）、`release_relay_reservation_locked`（L997） | `remote_hub` / `local_node` 取消进入终态前确保调用 `release_relay_reservation_locked` 释放群聊接力占位 |
| `rust/botark-hub/src/security.rs` & `error.rs` | 已存在 `assert_no_secrets`、`redact_secrets_in_text`、`DEFAULT_HTTP_REPLAY_SKEW_MS = 60_000`、`HubError::to_wire_json()`（HTTP `429` 自动附带 `Retry-After` 头，L153–164） | 复用统一错误信封、`Retry-After` 自动计算、HTTP 防重放与密钥零泄漏红线 |
| `rust/botark-hub/src/server.rs` | 已注册 `/api/hub/v1/connector-runs`（L411）、`/api/hub/v1/delegations`（L422）、`/api/hub/v1/collab/runs*`（L468–477）、`/api/hub/v1/conversations/{id}/relay-jobs*`（L192–198）、`/api/hub/v1/nodes/{node}/collab-jobs/*`（L379–394）、`/mcp/friends`（L494） | 新增 `/api/hub/v1/tasks/runs*` 与 `/api/hub/v1/accounts/quotas*` 路由，保持既有全部端点 100% 向后兼容 |
| `src/shared/hub/{friendCollab,types,botAvailability,localAccountStatus}.ts` | `friendCollab.ts` 已冻结 `FriendCollabRun` / 12 态 FSM；`botAvailability.ts` 已冻结 `DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS = 90_000`；`src/renderer/src/workspace/liveRunsModel.ts` 已冻结 `FRIEND_COLLAB_STUCK_THRESHOLD_MS = 120_000` | Stage 2 在 `src/shared/hub/` 新增 1:1 `camelCase` 共享类型与纯函数守卫（含旧 `18842` `404` 优雅降级判定），Stage 3 共享前端直接消费 |
| `docs/architecture/rhea-680-background-friend-collab-contract.md` §7.3 | 已冻结 `FriendCollabRun` 作为 `RHEA-640` `runKind: 'friend_collab'` 标准子实体的 7 项零返工映射 | 本文档直接承接并扩展为 4 类运行实例同构契约 |

### 0.2 全局安全与合规红线（Fail-Closed）

1. **零凭据与零敏感载荷泄漏**：API Key、Bearer Token、Cookie、`Authorization`、`Set-Cookie`、`x-api-key`、`x-goog-api-key`、原始 HTTP 响应头映射、私钥、原始 Prompt/回复正文与内部堆栈严禁进入 `UnifiedRunView`、`AccountQuotaSnapshot`、WS 广播帧或 `SecurityAuditEntry`。
2. **零伪造状态与零伪造额度**：
   - 本地执行节点离线时严禁伪造 `cancelled` / `abortedUpstream: true`，必须显式落 `node_offline` 并返回 `503 EXECUTION_NODE_OFFLINE`；
   - 提供商无公开额度 API 或未返回任何额度/限流头时，强制返回 `observability: "unknown"`，严禁估算、硬编码或伪造额度。
3. **严格隔离边界**：`isolated_account` 默认 fail-closed，严禁跨未授权/隔离账户回退、迁移聊天历史或共享凭据，严禁自动轮换未授权账号以规避平台限流。
4. **严格 `camelCase` 对齐**：Rust 结构体统一 `#[serde(rename_all = "camelCase")]`，与 `src/shared/hub/` TypeScript 类型 1:1 严格对齐；所有新增持久化字段带 `#[serde(default)]` 向后兼容 encrypted-file 与 SQLite 后端。

---

## 1. 统一任务中心契约（`UnifiedRunView` & Control Plane）

### 1.1 四类运行实例同构投影与去重规则（单一真相源）

Rust Hub **禁止维护第二套独立的运行状态表**。`UnifiedRunView` 是对 4 类既有权威实体的确定性只读投影，承接 `RHEA-680` §7.3 与 `RHEA-690` 去重决议：

| `runKind` | 底层权威数据源（`main@70c8d66`） | 主键 `runId` | `executionTarget` 判定规则 | `cancelScope` 判定规则 | `sourceContextRef` 投影字段 |
| --- | --- | --- | --- | --- | --- |
| `friend_collab` | `EventLogSnapshot.collab_runs`（`FriendCollabRun`）+ `collab_run_internals`（`PersistedCollabRunInternal`） | `run.run_id`（`fcr_<uuidv7>`，直接复用） | 若 `internal.relay_node_id.is_some()` 或 `internal.lease_binding.is_some()` → `'local_node'`；否则 → `'remote_hub'` | `remote_hub` → `'remote_abort'`；`local_node` 且未 claim → `'local_queue_cancel'`；`local_node` 且已 claim → `'local_lease_revoke'` | `{ sourceConversationId, sourceMessageId, collabThreadId, topicKey, turnIndex }` |
| `connector_run` | `HubEngine.active_runs`（`ActiveRunEntry`）+ `EventLogSnapshot.connector_run_dedup_ledger`（`PersistedConnectorRunDedupEntry`） | `request_id`（沿用原 `requestId`） | 恒为 `'remote_hub'` | 恒为 `'remote_abort'` | `{ sourceConversationId, sourceMessageId, connectorId }` |
| `local_relay` | `EventLogSnapshot.group_relay_jobs`（`GroupRelayJobRecord`，覆盖 `direct_dm` / `group_chat_relay` / `auto_friend_collab`） | `job.job_id`（沿用原 `jobId`） | 恒为 `'local_node'` | `state` 为 `queued` / `queued_offline`（未 claim）→ `'local_queue_cancel'`；已 claim / `running` / `waiting_approval` / `cancel_pending` → `'local_lease_revoke'` | `{ sourceConversationId, sourceMessageId, jobPurpose }` |
| `delegation` | `EventLogSnapshot.delegations`（`HubDelegationRecord`，外部/兼容委派记录，仅含 `created_at_ms` / `updated_at_ms`） | `delegation.delegation_id`（`del_...`） | 若 `locality == "desktop_local_node"` 或 `execution_node_id.is_some()` → `'local_node'`；否则 → `'remote_hub'` | 无活跃句柄且已终态或旧只读委派 → `'read_only_unsupported'`；活跃远端 → `'remote_abort'`；活跃本地 → `'local_lease_revoke'` | `{ sourceConversationId }` |

> **`delegation` 时间戳确定性投影规则（针对 `HubDelegationRecord` 缺失 `startedAtMs`/`completedAtMs`）**：`HubDelegationRecord`（`rust/botark-hub/src/models.rs:1970`）仅持久化 `created_at_ms` 与 `updated_at_ms`，无独立排队阶段时间戳。投影为 `UnifiedRunView` 时固定设定 `startedAtMs = createdAtMs`；若已进入终态（`!isActive`）则 `completedAtMs = updatedAtMs`，否则 `completedAtMs = null`。由此确定性推导出 `queueWaitMs = 0`，终态 `durationMs = max(0, updatedAtMs - createdAtMs)`，活跃态 `durationMs = max(0, nowMs - createdAtMs)`，`idleMs = max(0, nowMs - updatedAtMs)`。

#### 跨数据源去重不变量（禁止双行重复）
1. **影子 `delegation` 抑制**：若某条 `HubDelegationRecord` 的 `delegation_conversation_id` 对应某条 `FriendCollabThread.backing_conversation_id` 且已存在对应 `FriendCollabRun`，投影 `GET /api/hub/v1/tasks/runs` 时**仅输出规范 `friend_collab` 记录**，抑制重复的 `delegation` 影子行。
2. **活跃 `connector_run` 合并**：同一 `request_id` 同时存在于内存 `active_runs` 与持久化 `connector_run_dedup_ledger` 时，合并为唯一一条 `UnifiedRunView`（以 `active_runs` 的实时状态为准）。
3. **跨 `runKind` 排序键**：统一按 `isActive DESC, isStuck DESC, updatedAtMs DESC, runId DESC` 确定性排序（支持 `cursor` 分页）。

### 1.2 统一状态机映射与 `isStuck` / 耗时推导公式

```ts
export type UnifiedRunKind = 'friend_collab' | 'connector_run' | 'local_relay' | 'delegation'
export type UnifiedExecutionTarget = 'remote_hub' | 'local_node'
export type UnifiedCancelScope =
  | 'remote_abort'
  | 'local_lease_revoke'
  | 'local_queue_cancel'
  | 'read_only_unsupported'

export type UnifiedRunActiveState =
  | 'queued'
  | 'queued_offline'
  | 'compiling_context'
  | 'waiting_approval'
  | 'dispatching'
  | 'claimed'
  | 'running'
  | 'waiting_reply'
  | 'synthesizing'
  | 'cancel_pending'

export type UnifiedRunTerminalState =
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'revoked_cancelled'
  | 'node_offline'

export type UnifiedRunState = UnifiedRunActiveState | UnifiedRunTerminalState
```

#### 状态映射表（无损保留 `rawState`）

| 来源类型 | 来源状态 | 映射后 `UnifiedRunState` | `isActive` |
| --- | --- | --- | --- |
| `friend_collab` | 12 态原样保留（`queued`..`synthesizing`, `completed`..`node_offline`）；若 `internal.cancel_requested == true` 且为本地已 claim 租约活跃态 → `cancel_pending` | 同名 12 态 / `cancel_pending` | 活跃态 `true`，6 终态 `false` |
| `connector_run` | `in_flight` → `running`；`completed` → `completed`；`failed` → `failed`；`timed_out` → `timeout`；`cancelled` → `cancelled`；`revoked` → `revoked_cancelled` | 对应 6 态 | 仅 `running` 为 `true` |
| `local_relay` | 11 态原样保留（`queued`, `queued_offline`, `claimed`, `running`, `waiting_approval`, `completed`, `revoked_cancelled`, `cancelled`, `node_offline`, `failed`, `timeout`）；在线租约收到取消意图待节点确认 → `cancel_pending` | 对应 11 态 / `cancel_pending` | 活跃态（含 `cancel_pending`）`true`，6 终态 `false` |
| `delegation` | `queued`/`pending` → `queued`；`running`/`in_progress` → `running`；`completed` → `completed`；`failed` → `failed`；`timeout`/`timed_out` → `timeout`；`cancelled` → `cancelled`；`revoked`/`revoked_cancelled` → `revoked_cancelled`；`node_offline` → `node_offline` | 对应统一态 | 仅 `queued`/`running` 为 `true` |

#### 耗时与 `120s` `stuck` 确定性公式（`serverTimeMs = nowMs`）

- **`stuckThresholdMs`**：默认 **`120000`**（对齐 `liveRunsModel.ts:121` `FRIEND_COLLAB_STUCK_THRESHOLD_MS` 与 `RHEA-690`），服务端可配置区间 `[30000, 600000]`。
- **`queueWaitMs`**：
  - 对 `delegation`：因 `HubDelegationRecord` 无独立排队阶段记录，投影固定 `startedAtMs = createdAtMs`（终态 `completedAtMs = updatedAtMs`，活跃态 `completedAtMs = null`），恒得 **`queueWaitMs = 0`**；
  - 对其余 3 类（`friend_collab` / `connector_run` / `local_relay`）：
    - 若 `startedAtMs` 存在（对 `local_relay` 取 `claimedAtMs ?? startedAtMs`）：`max(0, startedAtMs - createdAtMs)`；
    - 否则若 `completedAtMs` 存在：`max(0, completedAtMs - createdAtMs)`；
    - 否则：`max(0, nowMs - createdAtMs)`。
- **`durationMs`**：
  - 若 `completedAtMs` 存在（含终态 `delegation` 投影值 `updatedAtMs`）：`max(0, completedAtMs - (startedAtMs ?? createdAtMs))`；
  - 否则若 `startedAtMs` 存在（含活跃态 `delegation` 投影值 `createdAtMs`）：`max(0, nowMs - startedAtMs)`；
  - 否则：`0`。
- **`idleMs`**：`max(0, nowMs - lastActivityAtMs)`，其中 `lastActivityAtMs = updatedAtMs || startedAtMs || createdAtMs`。
- **`isStuck`**：
  ```text
  isStuck = isActive
            && state !== 'waiting_approval'
            && state !== 'queued_offline'
            && idleMs >= stuckThresholdMs
  ```
  - 终态恒为 `false`；
  - `waiting_approval`（等待人工显式审批）与 `queued_offline`（用户显式确认的离线队列，由 `expiresAtMs` TTL 治理）不误报为静默卡死；
  - 所有执行中活跃态（`queued`、`compiling_context`、`dispatching`、`claimed`、`running`、`waiting_reply`、`synthesizing`、`cancel_pending`）在 `idleMs === 119999` 为 `false`，`idleMs >= 120000` 为 `true`。

### 1.3 `UnifiedRunView` 冻结数据结构（Rust ↔ `src/shared/hub/` 1:1 `camelCase`）

```ts
export interface UnifiedRunSourceContextRef {
  sourceConversationId: string
  sourceMessageId?: string
  collabThreadId?: string
  topicKey?: string
  turnIndex?: number
  connectorId?: string
  jobPurpose?: 'direct_dm' | 'group_chat_relay' | 'auto_friend_collab'
}

export interface UnifiedRunUsageSummary {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  elapsedMs: number
  providerId?: string
  model?: string
  source: 'provider_usage' | 'estimated_context_audit' | 'local_timing_only'
}

export type UnifiedCancellationOutcome =
  | 'queued_cancelled'
  | 'remote_interrupted'
  | 'local_wait_aborted'
  | 'cancel_pending'
  | 'node_offline_unconfirmed'
  | 'revoked_cancelled'

export interface UnifiedRunView {
  runId: string
  runKind: UnifiedRunKind
  tenantId: string
  hubId: string
  accountId: string
  initiatedByActorId: string
  executionTarget: UnifiedExecutionTarget
  executionNodeId?: string
  nodeDisplayName?: string
  state: UnifiedRunState
  rawState: string
  isActive: boolean
  stageLabel: string
  correlationId?: string
  batchId?: string
  retryOfRunId?: string
  sourceContextRef: UnifiedRunSourceContextRef
  callerRoute?: BotRouteTuple
  callerDisplayName?: string
  targetRoute?: BotRouteTuple
  targetRouteKey?: string
  targetDisplayName?: string
  targetAccountAlias?: string
  createdAtMs: number
  startedAtMs?: number
  updatedAtMs: number
  completedAtMs?: number
  queueWaitMs: number
  durationMs: number
  idleMs: number
  stuckThresholdMs: number
  isStuck: boolean
  errorCode?: string
  errorMessage?: string
  retryable: boolean
  recoveryAction?: 'retry_turn' | 'wait_desktop_node' | 'reauthorize_connector' | 'manual_review'
  cancelScope: UnifiedCancelScope
  cancellationOutcome?: UnifiedCancellationOutcome
  usageSummary?: UnifiedRunUsageSummary
}
```

> **强隐私不变量**：`UnifiedRunView` **绝不包含** `coreQuestion`、`prompt`、`rawPrompt`、`finalText`、`replyText`、`replySummary`、`rawResponse`、`responsePayload`、`systemPrefix`、`authorizedExcerpts`、`instruction`、`providerSessionId`、`collabProviderSessionId` 或任何凭据/原始响应头。

### 1.4 与 `RHEA-680`/`686` Active Runs 及 `RHEA-677` 原会话折叠卡的分层去重关系

| 视图层级 | 负责工单 | 权威数据源 | 展示边界与交互职责 | 严禁重复建设 |
| --- | --- | --- | --- | --- |
| **L1 · 原会话折叠协作卡** | `RHEA-677` / `RHEA-686` | `GET /api/hub/v1/collab/threads/{id}` + `collab_run.updated` | 仅展示当前会话内某轮协作的上下文摘要、展开审阅（`coreQuestion`/`replySummary`/`contextAudit`）与快捷取消/重试 | 不再造第二套任务详情卡片 |
| **L2 · 顶部轻量 Active Runs 条** | `RHEA-680` / `RHEA-686` (`liveRunsModel.ts`) | `GET /api/hub/v1/tasks/runs?activeOnly=true`（兼容旧 `GET /api/hub/v1/collab/runs?activeOnly=true`） | 仅展示当前**活跃态**运行条（终态自动移除），提供 `stuck` 徽章与一键跳转任务中心或原会话 | 不维护第二套本地状态机，不混入历史终态列表 |
| **L3 · 全局统一任务中心** | `RHEA-640`（Stage 2 `RHEA-823` / Stage 3 `RHEA-824`） | `GET /api/hub/v1/tasks/runs` + `POST .../cancel` / `retry` + `task_run.updated` WS | 跨 4 类 `runKind` 的全局队列、运行态、终态历史、筛选、耗时/用量摘要、120s `stuck` 告警、区分本地/远端的可审计幂等取消与重试 | 禁止在前端本地拼装假状态或复制后端存储 |

### 1.5 统一任务中心 REST 与 WS 契约

#### 1.5.1 HTTP 端点清单（全部落地 `rust/botark-hub/src/server.rs`）

| Method & Path | 认证与防重放 | 请求参数 / Body | 响应契约 | 关键错误码与 ACL |
| --- | --- | --- | --- | --- |
| `GET /api/hub/v1/tasks/runs` | `Bearer` (`sync:read`) + 活跃设备校验 | Query: `runKind?`（逗号分隔或单项）、`state?`、`activeOnly?: 'true'\|'false'`（默认 `false`）、`stuckOnly?: 'true'\|'false'`（默认 `false`）、`executionTarget?: 'remote_hub'\|'local_node'`、`sourceConversationId?`、`providerId?`、`accountId?`、`cursor?`、`limit?`（默认 `50`，上限 `200`） | `200 OK`: `{ ok: true, activeCount: number, stuckCount: number, runs: UnifiedRunView[], nextCursor?: string, serverTimeMs: number }` | `400 INVALID_INPUT`（非法枚举值）、`401 UNAUTHORIZED`、`403 DEVICE_REVOKED`、`403 FORBIDDEN`（指定了非参与者的 `sourceConversationId` 或其他账号的私有 `accountId`） |
| `GET /api/hub/v1/tasks/runs/{runId}` | `Bearer` (`sync:read`) + 活跃设备校验 | Path: `runId` | `200 OK`: `{ ok: true, run: UnifiedRunView, serverTimeMs: number }` | `401 UNAUTHORIZED`、`403 DEVICE_REVOKED`、`403 FORBIDDEN`（同租户无权访问）、`404 NOT_FOUND`（不存在或跨租户隐藏） |
| `POST /api/hub/v1/tasks/runs/{runId}/cancel` | `Bearer` (`sync:write`) + 活跃设备校验 + HTTP 防重放（`X-Hub-Timestamp`, `X-Hub-Nonce`, 可选 `X-Hub-Client-Seq`） | Body: `{ idempotencyKey?: string, reason?: string }`（亦支持 `Idempotency-Key` 请求头；同时传入必须一致否则 `400 INVALID_INPUT`；缺省时服务端必填要求：Stage 2/3 客户端**必须提供** `idempotencyKey`，缺省返回 `400 INVALID_INPUT`） | `200 OK`（立即终态或幂等重放/终态重复取消）或 `202 Accepted`（在线 `local_node` 租约进入 `cancel_pending`）：`{ ok: true, run: UnifiedRunView, deduplicated: boolean, alreadyTerminal: boolean, terminalStatePreserved: boolean, stateChanged: boolean, cancelPending: boolean, abortedUpstream: boolean, cancellationOutcome?: UnifiedCancellationOutcome }` | `400 INVALID_INPUT`、`401 UNAUTHORIZED` / `401 REPLAY_DETECTED`、`403 DEVICE_REVOKED` / `403 FORBIDDEN` / `403 SECRET_REJECTED`、`404 NOT_FOUND`、`409 IDEMPOTENCY_CONFLICT`、`503 EXECUTION_NODE_OFFLINE`（本地节点离线取消） |
| `POST /api/hub/v1/tasks/runs/{runId}/retry` | `Bearer` (`sync:write`) + 活跃设备校验 + HTTP 防重放 | Body: `{ idempotencyKey: string, topicKey?: string }`（支持 `Idempotency-Key` 请求头等价） | `201 Created`（首次创建新运行实例）或 `200 OK`（同键同载荷幂等重放）：`{ ok: true, deduplicated: boolean, run: UnifiedRunView, retriedFromRunId: string }` | `400 INVALID_INPUT`、`401 UNAUTHORIZED` / `401 REPLAY_DETECTED`、`403 DEVICE_REVOKED` / `403 FORBIDDEN` / `403 COLLAB_PERMISSION_REVOKED` / `403 ISOLATED_ACCOUNT_DENIED`、`404 NOT_FOUND`、`409 IDEMPOTENCY_CONFLICT`、`409 RUN_NOT_RETRYABLE`、`429 CONCURRENCY_LIMIT_EXCEEDED` |

#### 1.5.2 幂等键（`idempotencyKey`）规范化与冲突语义

1. **规范控制键 `taskControlIdempotencyKey`**：
   - 紧凑 UTF-8 JSON 数组（长度 7，所有分量先 `.trim()`）：
     ```json
     ["botark.task_ctrl.v1", tenantId, accountId, actorId, action, runId, idempotencyKey]
     ```
     其中 `action` 为 `"cancel"` 或 `"retry"`。计算 SHA-256 输出 64 位小写 hex（验证示例：`ctrl_key_cancel_base` → `48fbc9a7ff4939984ef6c56f16a87a1f2f1c6815b9191348a0f60fddf96b4471`）。
2. **载荷哈希 `taskControlPayloadHash`**：
   - 紧凑 UTF-8 JSON 数组（长度 5）：
     ```json
     ["botark.task_ctrl_payload.v1", action, runId, normalizedReasonOrEmpty, normalizedTopicKeyOrEmpty]
     ```
     计算 SHA-256 输出 64 位小写 hex（示例：`payload_cancel_user_requested` → `e35ccdf6fa2bd502a576c955b8688764267f9f07508528051ed61ef7f90bc793` vs `payload_cancel_stuck_timeout_conflict` → `7444527dded57e1f468622426b8c7c865e8541175ebd46ab919a3b7499360e3e`）。
3. **严格语义**：
   - **同键同载荷**：直接返回首次缓存的结果与 `deduplicated: true`，零重复上游中止/重试派发；
   - **同键异载荷**：**最高优先级 fail-closed 返回 `409 IDEMPOTENCY_CONFLICT`**，不改变运行状态，写入 `task.run_cancel_denied` / `task.run_retry_denied` 审计记录；
   - **终态重复取消幂等安全**：对已处于任意终态（`completed` / `failed` / `timeout` / `cancelled` / `revoked_cancelled` / `node_offline`）的任务发起新键取消，**绝不覆盖原终态**（如 `completed` 保持 `completed`），返回 `200 OK`、`alreadyTerminal: true`、`terminalStatePreserved: true`、`stateChanged: false`、`abortedUpstream: false`，并记录 `reasonCode: "ALREADY_TERMINAL"` 审计条目。（注：既有 `/api/hub/v1/collab/runs/{runId}/cancel` 保持 `RHEA-680` 原有兼容语义，确保既有回归零破坏。）

#### 1.5.3 严格区分 `remote_hub` vs `local_node` 取消状态机

```mermaid
stateDiagram-v2
  [*] --> RemoteActive: executionTarget = remote_hub
  RemoteActive --> cancelled: AbortHandle / CancellationToken 立即终止 (HTTP 200, abortedUpstream=true)

  [*] --> LocalQueued: executionTarget = local_node (queued / queued_offline, 未 claim)
  LocalQueued --> cancelled: Hub 直接撤销排队 (HTTP 200, cancellationOutcome=queued_cancelled)

  [*] --> LocalClaimedOnline: local_node 已 claim 且节点在线 (heartbeat <= 90s)
  LocalClaimedOnline --> cancel_pending: 标记 cancelRequested=true + 撤销 Relay 授权 (HTTP 202)
  cancel_pending --> cancelled: 节点 /complete 确认 outcome=cancelled (remote_interrupted / local_wait_aborted)
  cancel_pending --> node_offline: 租约超时或节点断线 (NODE_OFFLINE_CANCEL_UNCONFIRMED)

  [*] --> LocalClaimedOffline: local_node 已 claim 且节点离线 (heartbeat > 90s / offline)
  LocalClaimedOffline --> node_offline: 严禁伪造 cancelled! 撤销租约并返回 HTTP 503 EXECUTION_NODE_OFFLINE (node_offline_unconfirmed)
```

1. **`remote_hub` 取消**：
   - 立即触发 `ActiveRunEntry.abort_handle.abort()`（`connector_run`）和/或 `ActiveCollabRunHandle.cancel_tx.send(true)`（`friend_collab`），释放 `room_relay_states` 占位（`release_relay_reservation_locked`），立即落终态 `cancelled`（`abortedUpstream: true`，`cancellationOutcome: "remote_interrupted"` 或 `"queued_cancelled"`），绝不写入延迟到达的脏回复、绝不推进 `botCursors`。
2. **`local_node` 取消（绝不在节点离线时伪造终止）**：
   - **未 claim 排队态（`queued` / `queued_offline`）**：节点尚未领取，Hub 直接撤销并返回 `200 OK`、`state: "cancelled"`、`cancellationOutcome: "queued_cancelled"`、`abortedUpstream: false`。
   - **已 claim 且节点在线（心跳距今 `<= DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS = 90_000 ms` 且 `status != "offline"`）**：
     - Hub 立即吊销该 run 的短期附件授权（`invalidate_relay_grants_for_run`），在租约元数据写入 `cancelRequested = true`，将统一投影态转为 **`cancel_pending`**，返回 **`202 Accepted`**（`cancelPending: true`、`abortedUpstream: false`、`cancellationOutcome: "cancel_pending"`）；
     - 节点下次 `POST /api/hub/v1/nodes/{node}/collab-jobs/{lease}/heartbeat` 收到 `{ cancelRequested: true, runState: "cancel_pending" }`；
     - 节点调用 `POST .../complete` 回传 `outcome: "cancelled"` 及诚实 `cancellationOutcome`（`"remote_interrupted"` 或 `"local_wait_aborted"`）后，转入终态 `cancelled`；
     - 若处于 `cancel_pending` 期间节点失联或租约过期，收敛为 **`node_offline`**（`errorCode: "NODE_OFFLINE_CANCEL_UNCONFIRMED"`、`cancellationOutcome: "node_offline_unconfirmed"`）。
   - **已 claim 且节点离线（心跳超时 `> 90_000 ms` 或 `status == "offline"`）**：
     - **严禁返回 `state: "cancelled"` 或 `abortedUpstream: true`**；
     - Hub 撤销租约与附件授权（防止节点重连后回写脏回复），将记录收敛为 **`node_offline`**（`errorCode: "EXECUTION_NODE_OFFLINE_CANCEL_UNCONFIRMED"`、`cancellationOutcome: "node_offline_unconfirmed"`），写入审计条目 `task.run_cancel_denied`（`reasonCode: "EXECUTION_NODE_OFFLINE"`），并返回显式失败 **`HTTP 503 EXECUTION_NODE_OFFLINE`**（`details` 包含 `runId`, `executionTarget: "local_node"`, `executionNodeId`, `state: "node_offline"`, `leaseRevoked: true`, `abortedUpstream: false`, `cancellationOutcome: "node_offline_unconfirmed"`）。

#### 1.5.4 白名单审计日志（`SecurityAuditEntry`）与 WS 白名单增量事件（`task_run.updated`）

1. **审计条目扩展（复用 `models.rs:598` `SecurityAuditEntry` 与 `hub_state.rs:1103` `push_audit_with_metrics`）**：
   - 新增白名单 `ALLOWED_AUDIT_ACTIONS`：
     - 任务控制：`task.run_cancelled`、`task.run_cancel_pending`、`task.run_cancel_denied`、`task.run_retried`、`task.run_retry_denied`、`task.mcp_list_active_runs`、`task.mcp_stop_run`、`task.mcp_scope_denied`；
     - 额度调度：`quota.routing_previewed`、`quota.account_selected`、`quota.routing_denied`、`quota.pool_updated`。
   - 新增白名单 `ALLOWED_AUDIT_REASONS`：`ALREADY_TERMINAL`、`CANCEL_PENDING`、`EXECUTION_NODE_OFFLINE`、`IDEMPOTENCY_CONFLICT`、`RUN_NOT_RETRYABLE`、`MCP_SCOPE_DENIED`、`ISOLATED_ACCOUNT_DENIED`、`ALL_AUTHORIZED_ACCOUNTS_RATE_LIMITED`、`UNAUTHORIZED_ACCOUNT_IN_POOL`。
   - 必填审计字段：`actorId`、`deviceId`、`tenantId`、`conversationId`、`resourceKind: "unified_run"`、`resourceId: runId`、`reasonCode`，以及白名单结构化 `metrics`：`{ runKind, executionTarget, cancelScope, reasonCategory, idempotentReplay, nodeOnline, cancellationOutcome }`。**严禁**将自由文本 `reason` 原文、Prompt、回复正文或凭据写入 `SecurityAuditEntry`（自由文本 `reason` 仅映射为白名单枚举 `reasonCategory: "user_requested" | "stuck_timeout" | "permission_revoked" | "mcp_stop" | "other"`）。
2. **WS 增量事件 `task_run.updated` 白名单（精确 30 个顶层键）**：
   - `TASK_RUN_WS_ALLOWLIST_KEYS`:
     `runId`, `runKind`, `executionTarget`, `executionNodeId`, `sourceConversationId`, `sourceMessageId`, `collabThreadId`, `correlationId`, `batchId`, `retryOfRunId`, `callerRoute`, `callerDisplayName`, `targetRoute`, `targetDisplayName`, `targetAccountAlias`, `state`, `isActive`, `isStuck`, `stageLabel`, `cancelScope`, `cancellationOutcome`, `retryable`, `errorCode`, `recoveryAction`, `queueWaitMs`, `durationMs`, `startedAtMs`, `updatedAtMs`, `completedAtMs`, `usageSummary`。
   - 嵌套对象递归过滤：`callerRoute`/`targetRoute` 仅保留 4 元组（`hubId`, `providerId`, `accountId`, `botId`）；`usageSummary` 仅保留 `{ promptTokens, completionTokens, totalTokens, elapsedMs, providerId, model, source }`；所有显示标签过 `redact_secrets_in_text`；一切白名单外字段一律丢弃。
   - 可见性裁剪：复用 `ProjectedHubEvent` 与活跃参与者 / 同 `tenantId` + 同 `accountId` 校验，已吊销设备立即断链不收帧。

#### 1.5.5 外部 MCP（`rust/botark-hub/src/friend_mcp.rs`）`RHEA-690` 二次校验契约

在 `/mcp/friends` 工具目录新增 2 个标准工具（同步复用 `authenticate_friend_mcp`、`check_device_active`、`check_no_spoofed_identity_fields`、`assert_no_secrets` 与 HTTP 防重放）：

1. **`botark.tasks.list_active_runs`**（兼容别名 `list_active_runs`）：
   - 必须命中 `principal.allowed_tools`（缺省未授权 → `403 TOOL_SCOPE_DENIED`）；
   - 仅返回 `isActive == true` 且同 `tenantId`、caller 有权访问的 `UnifiedRunView`；
   - **二次作用域过滤与防计数泄漏**：若 `principal.allowed_target_route_keys` 为 `Some(set)`，必须按 `targetRouteKey ∈ set` 过滤后**重新计算 `activeCount` 与 `stuckCount`**；若参数显式指定了不在 `set` 内的 `targetRouteKey`，直接 fail-closed 返回 `403 TARGET_SCOPE_DENIED`；
   - 参数包含 `accountId` / `tenantId` / `callerRoute` / `actorId` 等伪造字段一律返回 `403 IDENTITY_SPOOF_FORBIDDEN`；
   - 写入 `task.mcp_list_active_runs`（或拒绝时 `task.mcp_scope_denied`）审计日志。
2. **`botark.tasks.stop_run`**（兼容别名 `stop_run`）：
   - 属于写操作（加入 `is_mutating_tool`），强制校验 HTTP 防重放头与写权限（`allowedTools` + 设备令牌回退路径要求 `sync:write`）；
   - **fail-closed 作用域二次校验（在任何取消/中止动作之前执行）**：
     1. 校验底层设备仍活跃（`403 DEVICE_REVOKED`）；
     2. 校验 `run` 属于 `principal.ctx.tenant_id` 且 `principal.ctx` 具备会话参与者或所有权；
     3. 若 `principal.allowed_target_route_keys` 为 `Some(set)`，**必须校验 `run.targetRouteKey ∈ set`**，不命中立即返回 `403 TARGET_SCOPE_DENIED`（零状态变更、零上游 Abort，写入 `task.mcp_scope_denied`）；
     4. 若 `principal.default_source_conversation_id` 锁定且 `strict_bound_caller` 生效，必须校验会话范围；
   - 通过全部校验后委派至统一取消引擎，完整继承 `remote_hub`（`200 cancelled`）与 `local_node`（在线 `202 cancel_pending` / 离线 `503 EXECUTION_NODE_OFFLINE` + `node_offline_unconfirmed`）语义，并写入 `task.mcp_stop_run` 审计日志。

#### 1.5.6 Hub 重启收敛语义（`upstreamCallsOnRestart === 0`）

延续 `hub_state.rs:720-722` 启动对账钩子，端口监听前同步执行确定性收敛：

| `runKind` | 重启前状态 | 重启后确定状态 | `errorCode` | `retryable` | 关键不变量 |
| --- | --- | --- | --- | --- | --- |
| `friend_collab` | 任意活跃态（含 `cancel_pending`） | `failed` | `HUB_RESTART_INTERRUPTED` | `true` | `upstreamCallsOnRestart === 0`，不推进 `botCursors` |
| `connector_run` | `in_flight` / `running` | `failed` | `HUB_RESTART_INTERRUPTED` | `true` | `upstreamCallsOnRestart === 0` |
| `local_relay` | `queued_offline`（未过 TTL 且 Bot 未撤权） | **`queued_offline`（保留）** | `null` | `false` | 严格沿用 `RHEA-769` P0-3：`upstreamCallsOnRestart === 0`，待节点主动拉取；若已过 `expiresAtMs` → `timeout`（`OFFLINE_QUEUE_TTL_EXPIRED`, `retryable: true`）；若 Bot 已撤权 → `revoked_cancelled` |
| `local_relay` | `queued` / `claimed` / `running` / `waiting_approval` | `failed` | `HUB_RESTART_INTERRUPTED` | `true` | `upstreamCallsOnRestart === 0` |
| `local_relay` | `cancel_pending` | **`node_offline`** | `NODE_OFFLINE_CANCEL_UNCONFIRMED` | `false` | `cancellationOutcome = "node_offline_unconfirmed"`，严禁伪造 `cancelled` |
| `delegation` | 活跃态（`queued` / `running` / `pending`） | `failed` | `HUB_RESTART_INTERRUPTED` | `true` | `upstreamCallsOnRestart === 0` |
| 任意 `runKind` | 6 种终态之一 | **保持原样不变** | 保持不变 | 保持不变 | 保留未过期 `taskControlIdempotencyLedger`（默认 TTL 24h） |

---

## 2. 多账号真实额度可观测与授权调度契约

### 2.1 真实可观测原则与隔离建模（绝不伪造额度）

#### 2.1.1 严格四元组隔离键 `quotaScopeKey`

每条额度观测快照严格按 `(tenantId, hubId, providerId, accountId, connectorId)` 隔离（租户内唯一对应四元组 `(hubId, providerId, accountId, connectorId)`）：

- 规范预映像（长度 6 的紧凑 UTF-8 JSON 字符串数组，各分量 `.trim()`）：
  ```json
  ["botark.quota_scope.v1", tenantId, hubId, providerId, accountId, connectorId]
  ```
- `quotaScopeKey = sha256Hex(utf8(preimage))`（64 位小写 hex；验证示例：`quota_scope_gemini_owner` → `6a3d8ae90ae335fbee8ed1b161883a9e555742e8537c02c57e6852c4f4888716`）。

#### 2.1.2 四态 `observability` 枚举与真实性硬红线

```ts
export type QuotaObservability =
  | 'provider_reported'
  | 'header_observed'
  | 'usage_only'
  | 'unknown'

export type AccountQuotaStatus = 'ok' | 'low' | 'rate_limited' | 'unknown'
```

| `observability` | 唯一合法触发条件 | 允许展示的字段 | 禁止行为 |
| --- | --- | --- | --- |
| `provider_reported` | 提供商官方额度 API 或受权适配器返回了可核验的官方限额与重置时间 | 展示真实 `limit`、`remaining`、`resetAtMs`、`observedAtMs`、`source: "official_quota_api"`；`quotaStatus` 按真实值判定（`remaining === 0` 或 429 → `rate_limited`；`limit > 0 && remaining / limit <= 0.15` → `low`；其余 → `ok`） | 严禁返回凭据、Cookie 或未脱敏原始响应体 |
| `header_observed` | `connectors.rs` 在真实上游 HTTP 响应中捕获白名单限流头或 HTTP `429` | 仅解析小写白名单头：`x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`, `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-tokens`, `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`, `retry-after`；支持 delta 秒/Go 时长（如 `15s`、`1m30s`、`500ms`）、UNIX 时间戳与 HTTP-date 归一化为 `resetAtMs`；记录 `observedAtMs` 与 `source`（`http_ratelimit_headers` / `http_429_retry_after`） | **严禁保存原始响应头 Map**；`authorization`/`set-cookie`/`x-api-key`/`x-goog-api-key` 等非白名单头必须在解析层立即丢弃 |
| `usage_only` | 上游仅返回请求用量（如 Gemini `usageMetadata`、Qwen/Doubao/Hermes/DS-Bot `usage`）而无任何限流/额度响应头 | 仅展示累计已观测计数 `observedUsage`（`requestCount`, `promptTokens`, `completionTokens`, `totalTokens`, `lastUsageAtMs`），`source: "response_usage_metadata"`、`reasonCode: "USAGE_OBSERVED_LIMIT_UNKNOWN"`；**序列化固定输出窗口占位对象 `requestsWindow: { limit: null, remaining: null, resetAtMs: null }` 与 `tokensWindow: { limit: null, remaining: null, resetAtMs: null }`**（与 `unknown` 的顶层 `null` 明确区分） | **`limit`、`remaining`、`resetAtMs` 强制为 `null`，`quotaStatus` 强制为 `"unknown"`**；严禁根据已用 token 反推剩余额度 |
| `unknown` | 平台无公开额度 API 且未观测到任何限流头或用量（或本地/闭源平台 `desktop_local_node`） | **强制返回** `observability: "unknown"`、`quotaStatus: "unknown"`、`source: "none"`、**顶层 `requestsWindow: null`、`tokensWindow: null`**、`resetAtMs: null`、`observedAtMs: null`、`reasonCode: "PROVIDER_QUOTA_NOT_EXPOSED" \| "NO_QUOTA_HEADERS_OBSERVED"` | **严禁估算、硬编码、补默认值、绘制虚假进度条或伪造额度数字** |

#### 2.1.3 14 平台真实可观测基线（对齐 `connectors.rs` 目录 L321–776）

| 平台 Tier / Locality | 平台 ID | 默认无请求前状态 | 真实请求后最高合法 `observability` |
| --- | --- | --- | --- |
| T1 `hub_cloud_connector` | `gemini`, `qwen`, `doubao` | `unknown` (`NO_QUOTA_HEADERS_OBSERVED`) | 上游返回 `x-ratelimit-*` / `retry-after` / `429` → `header_observed`；仅返回 `usageMetadata`/`usage` → `usage_only`；有官方额度接口上报 → `provider_reported` |
| T3 `hub_private_gateway` | `hermes`, `ds-bot` | `unknown` (`NO_QUOTA_HEADERS_OBSERVED`) | 同上（网关返回真实限流头 → `header_observed`；仅返回 `usage` → `usage_only`；否则 `unknown`） |
| T2/T4 `desktop_local_node` | `antigravity`, `meta-muse`, `grok`, `dot`, `hark`, `gemini-web`, `cue`, `today`, `orca` | **`unknown` (`PROVIDER_QUOTA_NOT_EXPOSED`)** | 独立 Rust Hub 绝不持有其浏览器 Cookie 或本地会话凭据；默认恒为 `unknown`，除非后续经明确授权的受控适配器上报不含凭据的官方结构化限额遥测（`provider_reported`） |

#### 2.1.4 `AccountQuotaSnapshot` 冻结数据结构（Rust ↔ `src/shared/hub/` 1:1 `camelCase`）

```ts
export interface QuotaWindowMetric {
  limit: number | null
  remaining: number | null
  resetAtMs: number | null
}

export interface ObservedUsageCounter {
  requestCount: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  windowStartedAtMs: number
  lastUsageAtMs: number | null
}

export interface AccountQuotaSnapshot {
  quotaScopeKey: string                    // 64-char lowercase hex SHA-256
  tenantId: string
  hubId: string
  providerId: string
  accountId: string
  connectorId: string
  accountAlias?: string
  collaborationMode: 'isolated_account' | 'shared_workspace'
  observability: QuotaObservability
  quotaStatus: AccountQuotaStatus
  source:
    | 'official_quota_api'
    | 'http_ratelimit_headers'
    | 'http_429_retry_after'
    | 'response_usage_metadata'
    | 'none'
  reasonCode?:
    | 'PROVIDER_QUOTA_NOT_EXPOSED'
    | 'NO_QUOTA_HEADERS_OBSERVED'
    | 'USAGE_OBSERVED_LIMIT_UNKNOWN'
    | 'RATE_LIMITED_429'
  /**
   * 窗口结构序列化契约（与黄金测试向量 1:1 严格对齐）：
   * - `provider_reported` / `header_observed`：有对应窗口观测值时输出对象（未知子项为 `null`），未观测到的窗口可为 `null`；
   * - `usage_only`：固定输出 `{ limit: null, remaining: null, resetAtMs: null }`（显式标明已观测用量但窗口上限未知）；
   * - `unknown`：固定输出 `null`（表示无任何额度或用量观测）。
   */
  requestsWindow: QuotaWindowMetric | null
  tokensWindow: QuotaWindowMetric | null
  resetAtMs: number | null
  observedUsage: ObservedUsageCounter
  observedAtMs: number | null
  staleAfterMs: number                     // 默认 300000 ms (5 分钟)
  isStale: boolean
}
```

### 2.2 用户显式授权账号调度与隔离边界

#### 2.2.1 授权池模型（`AuthorizedRoutingPool`）

```ts
export type QuotaRoutingStrategy = 'explicit_priority' | 'highest_known_remaining'

export interface AuthorizedRoutingPool {
  poolId: string                           // "qpool_<uuidv7>"
  tenantId: string
  hubId: string
  ownerAccountId: string
  providerId: string
  name: string                             // 1..=80 字符，经 assert_no_secrets 校验
  strategy: QuotaRoutingStrategy
  /** 默认 false；必须由用户显式勾选开启同池已授权成员回退 */
  allowFallbackAcrossMembers: boolean
  memberAccountIds: string[]
  /** 有序候选连接器 ID 列表，决定 explicit_priority 顺序 */
  memberConnectorIds: string[]
  enabled: boolean
  revision: number
  createdAtMs: number
  updatedAtMs: number
}
```

#### 2.2.2 账号隔离与防规避红线（Fail-Closed）

1. **`isolated_account` 绝对零回退**：
   - 任何处于 `collaborationMode: 'isolated_account'`（含别名 `'isolated'`）的账号**禁止加入多账号回退池**（创建/更新池时 fail-closed 返回 **`403 ISOLATED_ACCOUNT_DENIED`**）；
   - 运行时每次评估（`routing-preview` 或实际选号）必须**实时重新核查** `HubAccountCollaborationPolicy`：若原本在池中的成员后续被切为 `isolated_account`、被移出 `shared_workspace` 或连接器被吊销，立即从候选集剔除（记录 `excludedConnectors`），绝不路由至该账号；
   - 当请求指向 `isolated_account` 且该账号受限（`rate_limited`）时，即使同租户/同提供商存在其他健康账号，也**必须 fail-closed 返回 `429 ALL_AUTHORIZED_ACCOUNTS_RATE_LIMITED`**（`isolatedAccountEnforced: true`, `rejectedCrossAccountFallback: true`），绝不跨账号回退、绝不迁移聊天历史、绝不共享凭据。
2. **未授权账号拦截**：池中出现非当前用户拥有且未在活跃 `shared_workspace` 显式授权的账号/连接器 → 立即拒绝 **`403 UNAUTHORIZED_ACCOUNT_IN_POOL`**。
3. **防限流规避声明**：授权池仅用于用户在已获授权的自有/团队工作区账号之间进行显式受控选择，**禁止**隐式自动轮换未授权账号，**禁止**为规避平台限流而绕过用户授权或隔离边界。
4. **全员受限 `429` 契约**：
   - 当所有已授权候选账号均处于 `rate_limited`（`resetAtMs == null || resetAtMs > nowMs`）时，必须返回 **`HTTP 429`** + 错误码 **`ALL_AUTHORIZED_ACCOUNTS_RATE_LIMITED`**；
   - `details.earliestResetAtMs` 取所有受限已授权候选账号中已知 `resetAtMs` 的最小值（若全部未知则为 `null`），同时返回 `details.resetObservability: "known" | "unknown"`；
   - **与 `rust/botark-hub/src/error.rs:153-163` 无缝对齐**：当 `earliestResetAtMs` 已知（非 `null`）时，`details` **必须同时提供 `retryAfterMs = max(1, earliestResetAtMs - nowMs)`**，确保 `HubError::into_response` 直接读取 `details.retryAfterMs` 自动计算并下发精确的 HTTP `Retry-After` 秒数响应头（`((retryAfterMs.max(1) + 999) / 1000).max(1)`）；当 `earliestResetAtMs` 为 `null` 时省略 `retryAfterMs`（`resetObservability: "unknown"`）。
5. **`unknown` 额度下的确定性选号**：当 `strategy === "highest_known_remaining"` 且所有可用候选账号的 `observability` 均为 `usage_only` 或 `unknown` 时，禁止编造比较分数，必须确定性回退至 `explicit_priority` 顺序并返回 `selectionReason: "explicit_priority_unknown_quota"`。

#### 2.2.3 额度与授权调度 HTTP 端点清单

| Method & Path | 认证与防重放 | 请求参数 / Body | 响应契约 | 关键错误码与审计 |
| --- | --- | --- | --- | --- |
| `GET /api/hub/v1/accounts/quotas` | `Bearer` (`sync:read`) + 活跃设备校验 | Query: `providerId?`, `accountId?`, `connectorId?`, `includeStale?: 'true'\|'false'`（默认 `true`） | `200 OK`: `{ ok: true, quotas: AccountQuotaSnapshot[], serverTimeMs: number }`（严格隔离：仅返回 caller 自己账号或活跃已授权同工作区池内可见的 `shared_workspace` 账号；绝不返回其他账号的 `isolated_account` 明细或任何凭据） | `401 UNAUTHORIZED`、`403 DEVICE_REVOKED`、`403 FORBIDDEN`（显式查询未授权 `accountId`） |
| `GET /api/hub/v1/accounts/quotas/pools` | `Bearer` (`sync:read`) + 活跃设备校验 | Query: `providerId?` | `200 OK`: `{ ok: true, pools: AuthorizedRoutingPool[] }` | `401 UNAUTHORIZED`、`403 DEVICE_REVOKED` |
| `PUT /api/hub/v1/accounts/quotas/pools/{poolId}` | `Bearer` (`sync:write`) + 活跃设备校验 + HTTP 防重放 | Body: `{ providerId, name, strategy, allowFallbackAcrossMembers, memberAccountIds, memberConnectorIds, enabled?, expectedRevision? }` | `200 OK` / `201 Created`: `{ ok: true, pool: AuthorizedRoutingPool }` | `400 INVALID_INPUT`、`403 ISOLATED_ACCOUNT_DENIED`、`403 UNAUTHORIZED_ACCOUNT_IN_POOL`、`403 SECRET_REJECTED`、`409 CONFIG_VERSION_CONFLICT`；写入 `quota.pool_updated` / `quota.routing_denied` 审计 |
| `DELETE /api/hub/v1/accounts/quotas/pools/{poolId}` | `Bearer` (`sync:write`) + 活跃设备校验 + HTTP 防重放 | Path: `poolId` | `200 OK`: `{ ok: true, deleted: true, poolId }` | `403 FORBIDDEN`、`404 NOT_FOUND`；写入 `quota.pool_updated` 审计 |
| `POST /api/hub/v1/accounts/quotas/routing-preview` | `Bearer` (`sync:read`) + 活跃设备校验 | Body: `{ providerId, preferredAccountId?, preferredConnectorId?, poolId?, conversationId?, isolatedRun? }` | `200 OK`: `{ ok: true, selectedAccountId, selectedConnectorId, selectedRouteKey, observability, quotaStatus, selectionReason, isolatedAccountEnforced, historyMigrated: false, credentialsShared: false, excludedConnectors: string[], candidatesEvaluated: Array<{ accountId, connectorId, observability, quotaStatus, resetAtMs, eligible, excludedReason? }> }` | 全受限 → `429 ALL_AUTHORIZED_ACCOUNTS_RATE_LIMITED`（`details` 含 `earliestResetAtMs` + `resetObservability`；当 `earliestResetAtMs` 已知时同步提供 `retryAfterMs = max(1, earliestResetAtMs - nowMs)` 供 `error.rs:153-163` 生成 `Retry-After` 头）；越权/隔离违规 → `403 ISOLATED_ACCOUNT_DENIED` / `403 UNAUTHORIZED_ACCOUNT_IN_POOL`；每次调用必写 `quota.routing_previewed` 或 `quota.routing_denied` 审计 |

---

## 3. 持久化增量 Schema 与旧 `18842` TS 基线优雅降级

### 3.1 `EventLogSnapshot` 增量持久化字段（`rust/botark-hub/src/models.rs`）

全部新增字段使用 `#[serde(default, skip_serializing_if = "...")]`，保证 encrypted-file（`rust/botark-hub/src/storage/encrypted_files.rs`）与 SQLite（`rust/botark-hub/src/storage/sqlite_backend.rs`）加载存量数据文件零破坏：

```ts
export interface PersistedTaskControlIdempotencyEntry {
  idempotencyScopeKey: string              // 64-char hex (taskControlIdempotencyKey)
  payloadHash: string                      // 64-char hex (taskControlPayloadHash)
  action: 'cancel' | 'retry'
  runId: string
  resultRunId: string                      // cancel 时为原 runId，retry 时为新 runId
  httpStatus: number
  responseSnapshot: Record<string, unknown> // 脱敏非敏感控制响应快照
  createdAtMs: number
  expiresAtMs: number                      // 默认 24h TTL
}

export interface EventLogSnapshotPhase1Delta {
  /** Keyed by `taskControlIdempotencyKey` (64-char hex) */
  taskControlIdempotencyLedger?: Record<string, PersistedTaskControlIdempotencyEntry>
  /** Keyed by `quotaScopeKey` (64-char hex); ZERO secrets / ZERO raw headers */
  accountQuotaSnapshots?: Record<string, AccountQuotaSnapshot>
  authorizedRoutingPools?: AuthorizedRoutingPool[]
}
```

### 3.2 旧 TS Hub（`18842`）历史基线保留与前端 `404` 优雅降级契约

- 旧 TS Hub（`src/main/hubPrototype/`）**严禁新增** `/api/hub/v1/tasks/*` 或 `/api/hub/v1/accounts/quotas*` 端点；客户端连接 `18842` 请求上述端点将自然收到 HTTP **`404`**。
- 共享前端（Stage 2 在 `src/shared/hub/` 提供纯函数降级守卫，Stage 3 接入 UI）收到 `404` 时必须执行确定性优雅降级：
  1. 标记能力不支持（`supported: false`, `degradedReason: "legacy_ts_hub_18842_unsupported"`）；
  2. **立即停止**针对任务中心/额度端点的轮询重试（`stopPolling: true`，禁止轮询风暴）；
  3. 展示明确只读降级提示（“当前连接的是历史 TS 基线，任务中心与多账号额度需连接 Rust Hub”）；
  4. 绝不抛出未捕获异常，绝不伪造任何额度数字，普通 DM/群聊核心功能不受影响。

---

## 4. Phase 2 预留扩展点（仅声明边界，本阶段不提前实现）

以下能力按父单 `RHEA-640` 确认的 `phase1_task_and_quota` 分期决策严格留待 Phase 2，本契约仅预留无冲突扩展锚点：

1. **协作决策与成果记录（Phase 2A）**：
   - 预留关联键：`UnifiedRunView.runId` 与 `sourceContextRef.sourceConversationId` / `collabThreadId` 可被后续版本化决策记录（复用 `models.rs` `PersistedHubRoomMemory`、`TraceableSummaryEntry`、`RoomMemoryArtifactRef`、`ExternalTaskLink` 及 `types.ts` `DecisionDocument`）只读引用；Phase 1 不新增决策记录端点。
2. **跨端通知与已读水位（Phase 2B）**：
   - 预留事件源：`task_run.updated` 终态跃迁（`completed` / `failed` / `node_offline` / `waiting_approval`）及节点离线事件可作为 Phase 2 跨端通知引擎输入；`RHEA-690` 归口的主体级 `max(last_read_seq)`、`hub_state.rs` `unread_mention_count` 修复、会话静音/DND 偏好与移动端 `LocalNotificationPlanner` 对接留待 Phase 2 冻结实施。
3. **云端托管定时调度与会话分支（Phase 2C，`RHEA-690` 归口）**：
   - 后续 Hub Schedules 触发的托管任务将直接作为第 5 类扩展或映射到 `UnifiedRunView` 控制面，共享相同的幂等取消与 `node_offline` 诚实降级契约。

---

## 5. 机器可执行黄金测试向量清单（Stage 2 强制门禁）

配套黄金测试向量文件：[`docs/architecture/rhea-640-phase1-test-vectors.json`](./rhea-640-phase1-test-vectors.json)（100% 合成数据，所有 SHA-256 哈希均经标准算法精确生成），Stage 2（`RHEA-823`）的 Rust `cargo test --locked` **必须直接加载并 100% 通过**以下全部向量分组：

1. `canonicalKeyVectors`：`taskControlIdempotencyKey`、`taskControlPayloadHash`、`quotaScopeKey` 字节级预映像与 SHA-256 断言；
2. `unifiedRunProjectionVectors`：4 类 `runKind`（`friend_collab`、`connector_run`、`local_relay`、`delegation`）同构投影、影子 `delegation` 去重与零敏感正文泄漏；
3. `stuckBoundaryVectors`：120s（`119999ms` vs `120000ms`）边界、终态非 stuck、`waiting_approval`/`queued_offline` 停泊态非 stuck；
4. `idempotentCancelAndRetryVectors`：同键同载荷幂等重放、同键异载荷 `409 IDEMPOTENCY_CONFLICT`、终态（`cancelled`/`completed`）重复取消不破坏原终态、重试新建实例与不可重试拒绝；
5. `remoteVsLocalCancelStateMachineVectors`：`remote_hub` `AbortHandle` 即时取消、`local_node` 未 claim 取消、已 claim 在线 `202 cancel_pending → cancelled` 握手、节点离线 `503 EXECUTION_NODE_OFFLINE` + `node_offline`（严禁伪造 `cancelled`）及 `cancel_pending` 断线收敛；
6. `unauthorizedAccessAndRevocationVectors`：未认证 `401`、已撤权设备 `403 DEVICE_REVOKED`、跨账号/跨租户越权取消 `403`/`404`、HTTP 重放 `401 REPLAY_DETECTED`；
7. `mcpSecondaryScopeVectors`：`friend_mcp.rs` `botark.tasks.list_active_runs` / `botark.tasks.stop_run` 的工具范围、目标路由二次校验、防计数泄漏、防身份伪造、撤权设备拦截与本地离线诚实 `503`；
8. `quotaObservabilityParsingVectors`：`provider_reported`、`header_observed`（含 `x-ratelimit-*`、`retry-after`、HTTP `429`、低额度 15% 阈值与敏感头剥离）、`usage_only`（`usageMetadata` 强制 `limit/remaining/resetAtMs = null`）、强制 `unknown`（严禁伪造）；
9. `authorizedRoutingAndIsolationVectors`：`isolated_account` 零跨账号回退（`429`）、禁止将 `isolated_account`/未授权账号加入池（`403`）、已授权同工作区池回退成功（零历史迁移/零凭据共享）、运行时切换隔离立即剔除、全员受限 `429` 最早 `resetAtMs` 与未知 `null` 提示、全 `unknown` 额度回退 `explicit_priority`；
10. `wsWhitelistSanitizationVectors`：`task_run.updated` 严格白名单过滤与嵌套敏感字段剥离；
11. `restartConvergenceVectors`：重启零上游重发（`upstreamCallsOnRestart === 0`）、`queued_offline` 未过期保留/过期收敛、`cancel_pending → node_offline`、终态不变；
12. `legacyTs18842DegradationVectors`：旧 `18842` 端点 `404` 优雅降级、停止轮询与零未捕获异常。
