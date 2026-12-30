# BotArk P0/P1：Bot 好友通讯录与跨 Bot 私聊委派原型（RHEA-619）

- **冻结源码基线**：`lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`
- **边界与分工**：
  - 全 14 平台 Provider 能力矩阵与声明表由 `RHEA-618` 负责，本文与原型**不重复盘点、不修改 `src/adapters/*`**。
  - 核心 Hub 存储、统一事件流与 ADR-001/002 由 `RHEA-615` / `RHEA-614` 负责；UI 组件由 `RHEA-620` / `RHEA-616` 负责。
  - **已同步最新用户决策**：不接入 Telegram 入口或桥接；仅参考成熟聊天 App 的私聊/线程/引用交互，专注 BotArk 内部跨 Bot 好友通讯录与私聊委派原型。
  - **零侵入交付**：本 PR 仅新增隔离目录 `src/shared/botDelegation/` 与本设计文档，**未修改**任何现有 Hub 存储、UI、Provider Adapter、Dispatch MCP 生产代码或公共配置。

---

## 1. 现有代码可复用资产与关键限制审计（基于真实源码）

### 1.1 可直接复用的现有安全与调度原语

| 模块路径 | 已有能力（事实） | 跨 Bot 委派阶段 2 复用方式 |
| :--- | :--- | :--- |
| `src/main/mcp/dispatchServer.ts` | Streamable HTTP `/mcp` 端点、多 Token Bearer 鉴权、运行中吊销（`isCallerRevoked`）、Cloudflare Access RS256 校验、执行前/审批后二次 scope 重验 | 升级 `list_agents` / `delegate_task` / `get_task_result` 为多平台 Bot 好友通讯录与跨 Bot 委派入口 |
| `src/main/mcp/dispatchPolicy.ts` | 操作分类策略（`read=allow`, `send=ask`, `manage=deny`, `tools=ask`, `credentials/payment=hard-deny`）与全局∩Token 交集裁剪（`effectiveDispatchTargets`） | 直接承接跨 Bot 委派策略分类与最小权限交集 |
| `src/main/mcp/dispatchApprovals.ts` | `DispatchApprovalCoordinator`：异步审批队列（默认 60s 超时、上限 20 条）、幂等决议、Token 吊销联动取消 | 复用为“新接收方 / 跨工作区 / 敏感上下文 / 显式桥接 / 自主发起”人工审批门禁 |
| `src/main/mcp/dispatchAuditLog.ts` | `redactDispatchSecrets`、`redactDispatchSummary` 与 `0600` 原子写入审计日志（脱敏 JWT/Bearer/API Key/卡号/C0 与 bidi 控制符） | 复用脱敏规则与持久化格式记录跨 Bot 委派审计事件 |
| `src/main/mcp/activeRuns.ts` | `ActiveRunsRegistry`（256 条上限、120s 卡死检测、脱敏白名单 `ActiveRunView`、`stop_run` AbortController 终止） | 挂载委派任务与并行 fan-out 子任务，实现统一观测与取消 |
| `src/main/peersync/taint.ts` & `bot-runner.ts` | `stripInvisible`、`ingestRemoteRoomText`（对 `[tool/handoff/final/decision/constraint]` 与 `@`/`＠` 加引号防提示注入）、`<<<UNTRUSTED` 隔离包裹、`AbortSignal.any` 超时取消竞态 | 复用到跨 Bot 回复回注主 Bot 时的 `frameUntrustedBotReply` 防护 |
| `src/main/peersync/bot-guardrails.ts` | 滚动窗口速率限制、单向递增时钟防回拨（`lastSeenAt`）、文件损坏 fail-closed 冷却窗 | 借鉴其单调时钟滚动窗口设计，用于跨 Bot `(caller -> target)` 配对限流 |
| `src/main/peersync/isolated-adapters.ts` | Fail-closed 白名单（`gemini` / `qwen` / `doubao`）与明确不支持原因表，绝不回退到有状态/带工具会话 | 与 `RHEA-618` 能力声明对接，区分原生隔离执行与需显式桥接/不支持平台 |
| `src/main/mcp/hub.ts` | 已集成 `@modelcontextprotocol/sdk` 的 `StreamableHTTPClientTransport` / `SSEClientTransport` / `StdioClientTransport` | 后续对接外部标准 MCP Bot / Multica 轻量连接器（按需授权，不复刻调度器） |

### 1.2 现有代码无法直接满足目标场景的 7 个明确限制

1. **Grok-Only 硬编码**：`src/shared/dispatchMcp.ts` 中 `DispatchAgentTarget` 仅有 `{ accountId, agentId }`，缺少 `platformId`、稳定 `botId`、模型版本、能力标签与在线状态；`dispatchServer.ts:819` 硬编码 `platformId: 'grok'`；`dispatchGrok.ts:56-135` 仅支持 Grok RPC，无法从 Dot 委派到 Muse、Gemini 等其他 Bot。
2. **缺少 `request_id` 幂等去重**：`dispatchServer.ts:799` 每次调用 `delegate_task` 都用 `randomUUID()` 新建任务记录；调用方网络重传会直接重复触发下游对话与重复扣费。
3. **不支持隔离会话与续聊（RHEA-914/919 更正）**：上游 Grok `StartFreshGrokBotConversation` 实证返回 `400 failed_precondition`，因此 `runDelegatedGrokTask`（`dispatchGrok.ts`）已在调用前 fail-closed 拒绝，防止后台/MCP 委派污染官方主对话；跨端直聊改由方案 B 逐 Bot 显式授权主会话承接。
4. **缺少原线程路由与来源归属信封**：`DispatchTaskRecord` 不记录 `originConversationId` / `originThreadId` / `originMessageId` / `callerBotId` 及结构化来源卡，无法可靠把结果与可展开原始回复路由回原私聊线程，也无法在协议层保证“不伪装目标 Bot 直接发言”。
5. **缺少并行多 Bot 比较与部分成功收敛**：`delegate_task` 仅接受单个 `agent_id`，无 `batchId` 并发聚合、无部分成功状态、无仅针对失败目标的选择性重试（`retryFailedInParallel`）。
6. **缺少跨 Bot 调用链防循环护栏**：`dispatchServer.ts` 没有 `rootCorrelationId`、`visitedBotIds`、`depth`、`totalHops`、`spentChars` 与重复 prompt 签名检测，一旦多 Bot 互持 MCP/工具权限，存在 A→B→A 或 A→B→C→A 死循环风险。
7. **不支持无原生 MCP 平台的合规降级声明**：未区分 `native_mcp`、`hub_bridge`、`explicit_bridge_only`（如无官方 MCP 的 Web 端 Bot）和 `unsupported`（如粘性单线程 Bot），容易错误假设所有官方 Bot 可自动互通。

---

## 2. 隔离原型模块设计（`src/shared/botDelegation/`）

原型全部采用**纯同构 TypeScript**（无 Node/Electron/DOM 独占依赖，同时通过 `typecheck:node` 与 `typecheck:web`），可直接被独立 Hub、桌面 Main、Renderer 与移动端复用：

| 文件 | 职责 |
| :--- | :--- |
| `src/shared/botDelegation/types.ts` | Bot 好友精确身份、能力声明、原线程引用、上下文最小化、调用链防循环、同步/异步/并行委派、审批、审计与可插拔 Transport 契约 |
| `src/shared/botDelegation/directory.ts` | `BotFriendsDirectory`：注册/启停/分组/权限管理、同名多账号自动消歧（`disambiguatedName`）、按能力推荐、**未授权账号不可枚举（fail-closed）** |
| `src/shared/botDelegation/guardrails.ts` | 密钥/凭据检测与脱敏、私有全量历史阻断（`includesFullHistory`）、未授权片段自动剥离、防跨 Bot 提示注入引用包裹（`frameUntrustedBotReply`）、A→B→A/环路/深度/跳数/预算/重复签名检测、单调时钟配对限流、策略审批触发判定 |
| `src/shared/botDelegation/orchestrator.ts` | `CrossBotDelegationOrchestrator`：`request_id` 幂等与冲突检测、独立 `delegationConversationId` 与有状态 `targetSessionId` 续聊（`followUpDelegation`）、同步/异步执行、并行多 Bot 比较（`delegateParallel` / `cancelParallel` / `retryFailedInParallel`）、超时与 `AbortSignal` 取消、`onAccepted` 后防盲重试双发、审批挂起/恢复/拒绝、原线程回投信封（`impersonated: false`）与脱敏审计流 |
| `src/shared/botDelegation/mockAdapters.ts` | 零联网、零真实凭据的合成 Mock Transport 与标准好友目录（Dot、双账号 Grok、Meta Muse、Gemini API、Gemini Web 显式桥接降级、Today 不支持降级、未授权私密 Bot） |
| `src/shared/botDelegation/botDelegation.test.ts` | 覆盖通讯录、单次委派、幂等去重、隔离续聊、异步句柄、并行部分成功与选择性重试、超时/取消/离线恢复、`onAccepted` 防双发、隐私隔离/审批/合规降级、环路/深度/预算/限流的完整 Vitest 合成测试套件 |

---

## 3. 与并行子任务的接口对齐契约

- **与 `RHEA-618`（Adapter 能力矩阵）对齐**：
  - `BotCapabilityDeclaration` 的 `sessionPersistence` / `supportsIsolatedSession` / `supportsCancellation` / `supportsStreaming` / `supportsAttachments` / `supportsNativeMcp` 与 `RHEA-618` 的 `AdapterCapabilities` 保持字段语义一致；Stage 2 合并后可直接由 `getAdapterCapabilities(platformId)` 映射生成，无需修改原型内部编排逻辑。
- **与 `RHEA-615` / `RHEA-614`（后端共享协议与独立 Hub）对齐**：
  - `OriginThreadRef`（`conversationId`, `threadId`, `originMessageId`）、`requestId`、`delegationConversationId` 与 `DelegationAuditRecord` 均使用纯 JSON 可序列化结构，Stage 2 可直接持久化到 Hub 事件流并替换内存态 `Map`。
  - `resolveTransport(target)` 与 `onOriginThreadDelivery(envelope)` 均为依赖注入边界，便于后端无缝挂接真实 Adapter/MCP Transport 与 Hub 事件总线。
- **与 `RHEA-620` / `RHEA-616`（前端通讯录与委派追踪卡）对齐**：
  - `BotFriendPublicView` 直接满足 `BotDirectoryPanel` 所需的精确身份、同名消歧、能力标签、分组与在线状态字段；
  - `DelegationResultEnvelope` / `DelegationParallelResult` / `DelegationApprovalRecord` 直接映射 `DelegationTraceCard` 的来源归属、可折叠原始回复、部分成功态、审批卡片与取消/重试/追问操作。

---

## 4. 限制说明与待人类确认的架构决策（Stage 2 接入前）

1. **当前原型明确限制**：
   - 存储为进程内存态（`Map`），尚未接入持久化 Hub 事件库（避免与 `RHEA-614` / `RHEA-615` 冲突）。
   - 未改动 `dispatchServer.ts` 对外暴露的 MCP 工具集合；Stage 2 需将 `list_agents` / `delegate_task` 升级并新增 `request_id`、`follow_up`、`delegate_parallel` 等可选参数（保持向后兼容）。
   - 对于无官方 MCP 的外部 Bot（如 `gemini-web`、`meta-muse` 的客户端侧能力），原型默认标记为 `explicit_bridge_only` 或 `hub_bridge`，绝不假设自动互通或绕过厂商限制。
2. **需 `Lthero` 拍板的 Stage 2 决策点**：
   - **默认审批策略**：同一工作区内“用户显式点名委派”（`user_explicit`）首次联系新 Bot 是否必须弹审批卡，还是仅对“Bot 自主发起（`bot_autonomous`）/ 跨工作区 / 敏感数据 / 显式桥接”强制审批？
   - **幂等键保留窗口与持久化位置**：`request_id` 去重记录在独立 Hub 中保留多久（建议 24h）？
   - **默认防循环阈值**：`maxDepth=3`、`maxTotalHops=6`、`maxBudgetChars=64_000`、`maxCallsPerPairPerWindow=10/min` 是否符合实际董事会讨论与委派体验？
