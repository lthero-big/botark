# ADR-001: 统一消息领域模型与四层增量上下文编译器架构（v1.1 返修定稿）

- **状态**: Proposed（已吸收 `RHEA-612` 第 1 轮对抗评审修订，待 `Lthero` 最终拍板）
- **关联任务**: `RHEA-615`（父任务 `RHEA-612`）
- **冻结源码基线**: `lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`
- **对应共享契约与原型实现**:
  - `src/shared/hub/crypto.ts`（纯同步 FIPS 180-4 SHA-256 / HMAC-SHA256）
  - `src/shared/hub/types.ts`
  - `src/shared/hub/contextCompiler.ts`
  - `src/shared/hub/contextCompiler.test.ts`

---

## 1. 背景与冻结基线源码审计

### 1.1 现状诊断：事实、风险与假设（附精确代码路径证据）

以下结论严格基于冻结 Commit `41c02d01faca80a3448e1b9ae9e6bb2bf5992234` 的源码审计：

#### 已验证事实（Facts）

| 领域 | 现有源码路径 | 现状事实 |
|---|---|---|
| **DM 私聊模型** | `src/renderer/src/types.ts:36-70, 199-231`<br>`src/renderer/src/store/workspaceStorage.ts:1-120` | `Bot` 与 1-on-1 会话强耦合，`messages` 以 `Record<botId, ChatMessage[]>` 存于浏览器 `localStorage` 分片（`bothub-workspace-v1:bot:<botId>`）。具备 `replyToId`/`replyQuote`、`delivery`、`tools`/`media`/`widgets`，但**无**消息版本/编辑历史、撤回墓碑分离、表情、置顶、线程、已读回执、可见性 ACL 及全局单调序号。 |
| **本地群聊模型** | `src/renderer/src/rooms/model.ts:19-105`<br>`src/renderer/src/rooms/roomStorage.ts:30-50` | 独立于 DM 的 `CollabRoom` / `RoomMember` / `RoomMessage` 结构。支持串行 `@Mention` / `[HANDOFF]` 接力、`[FINAL]` 结束、`branchOrigin` 讨论分支、`RoomMemory` 摘要与 `RoomPromptBudget`。但 `member.cursor` 是脆弱的数组下标（裁剪时须调用 `rebaseRoomAfterFrontTrim` 重算），且无消息级 ACL、无编辑/撤回模型、无参与方送达/已读状态。 |
| **PeerSync 群聊模型** | `src/shared/peerSync.ts:57-115`<br>`src/main/peersync/room.ts:19-145`<br>`src/main/peersync/bot-guardrails.ts:16-19` | 第三套独立群聊模型，具备 Ed25519 签名的 `RoomRoster` 哈希链、`epoch` + `lamport` 逻辑时钟、`certId`、`BOT_HOP_LIMIT = 3` 及按小时滚动速率/字节护栏。高价值安全原语可复用，但数据模型与本地 `CollabRoom` / DM 完全割裂。 |
| **群聊重复发送近期完整历史根因** | `src/renderer/src/rooms/roomStore.ts:1268, 1726`<br>`src/renderer/src/rooms/model.ts:451` | **核心缺陷定位**：`roomStore.ts:1268` 对无持久 `sessionId` 的成员强制重置 `{ ...member, cursor: 0, briefKey: undefined }`；`roomStore.ts:1726` 在 `reply.sessionRotated` 或 `!hasSession` 时将 `cursor` 归零。进入 `turnPrompt()`（`model.ts:451`）后，`rawCursor === 0` 会关闭 `compactFrame`，每轮重复注入完整 Room Frame、完整 Brief、完整 `RoomMemory` 及最近 `recentWindow`（默认 8 条）原始消息。更严重的是，对无状态 REST 适配器（`gemini`/`qwen`/`doubao`），适配器自身又维护本地历史 `getContents()`，叠加后产生 `RHEA-613` 实测的 `6.88x` 线上输入放大。 |
| **约束静默驱逐风险** | `src/renderer/src/rooms/roomMemory.ts:715-760` | `fitMemorySections()` 在字符超预算时的驱逐顺序为 `digest -> artifacts -> bot proposals -> human decisions -> notes`。当长对话触发紧凑预算时，早期人类约束/决策会被驱逐出注入窗口（仅进入默认不注入的 `archive`）。 |
| **无消息级可见性隔离** | `src/renderer/src/rooms/model.ts:481` | `isContextMessage` 仅排除 `[TOOL]` 行，未做参与方权限或消息级可见性校验；同一房间内所有消息默认对全部 Bot 全集可见。 |

#### 风险（Risks） & 假设（Assumptions）

- **风险**：三套割裂消息模型推高跨端维护成本；无状态 REST 适配器若未配合 `bypassAdapterLocalHistory` 跳过本地历史重放，将发生二次 `O(N²)` Token 膨胀；若摘要/引用片段/长期记忆未继承消息级 ACL，将成为越权侧信道。
- **假设**：现有 14 个平台 Adapter 的持久会话能力严格以 PR #2（`src/adapters/capabilities.ts`）源码盘点为准，本模块以同构表 `DEFAULT_PLATFORM_CAPABILITIES` 与 `supportsStatefulCursorForCapability` 对齐。

### 1.2 现有模块复用与重构边界

| 现有模块 | 策略 | 说明 |
|---|---|---|
| `src/renderer/src/rooms/model.ts`（`splitMentionSegments`, `classifyRoomReply`, `cleanRoomReplyText`, `refusesRoomFrame`） | **直接复用** | 保留成熟的 `@Mention` 解析、流式协议清洗与 Hark 兼容逻辑。 |
| `src/renderer/src/rooms/roomMemory.ts`（`sanitizeArtifactPath`, `sanitizeArtifactUrl`, `extractMessageDecisions`） | **部分复用 + 升级** | 升级为带 `VisibilityAcl`、不可变分块标记、人工纠偏与 `sourceMessageIds` 的 `TraceableSummaryEntry`。 |
| `src/renderer/src/rooms/roomStore.ts`（数组下标 `cursor`、`turnPrompt`） | **Stage 2 替换** | 替换为基于单调 `ConversationSeq`、连续推进及独立 `threadCursors` 的 `BotConversationCursor` 与 `contextCompiler.ts`。 |

---

## 2. 交互对标（非界面照搬）

- **对标 Telegram**：全局稳定消息 ID、会话内单调 `seq`、可追溯编辑 `version`/`revisions`、两级撤回与物理擦除分离、回复/引用（受 ACL 投影保护，防 `snippet` 滞留泄露）、转发、表情反应、置顶、分页游标与多端已读水位（`Delivery` + `ConversationReadWatermark`）。
- **对标 Reddit**：任意消息开启树状 `Thread`（支持 `inherit` 或 `thread_only` 独立上下文与独立游标 `threadCursors`）、任意消息分叉子会话（`parentConversationId` + `branchFromMessageId`）、参与方角色治理、禁言/屏蔽、速率与轮次限制、人工一键停止（`humanStopped`）及不信任 Bot 提示词隔离。

---

## 3. 统一消息领域模型（`src/shared/hub/types.ts`）

### 3.1 核心实体关系图

```mermaid
erDiagram
    CONVERSATION ||--o{ PARTICIPANT : "has members"
    CONVERSATION ||--o{ MESSAGE : "orders by seq"
    CONVERSATION ||--o{ THREAD : "contains"
    CONVERSATION ||--o{ ARTIFACT : "references"
    CONVERSATION ||--o{ HUB_EVENT : "emits metadata + contentRef"
    CONVERSATION ||--o{ DECISION_DOCUMENT : "converges when boardroomMode=true"
    CONVERSATION ||--o{ EXTERNAL_TASK_REF : "links read-only"

    THREAD ||--o{ MESSAGE : "groups"
    MESSAGE ||--o{ DELIVERY : "tracks per recipient"
    MESSAGE ||--o| RUN : "triggers"
    PARTICIPANT ||--o| BOT_CURSOR : "tracks contiguous seq + threadCursors"
```

### 3.2 关键收口设计与不变量

1. **`ConversationKind` 收敛为 `'dm' | 'group' | 'delegation'`**：
   - 私聊（DM）即两方会话；**“AI 董事会”改为可开关模式 `boardroomMode?: boolean` + `activeDecisionDocId`**，避免普通群聊或私聊演进为决策收敛时出现 `group -> boardroom` 不可逆类型迁移。
2. **事件元数据与可擦除正文槽分离（CQRS 轻分离）**：
   - `HubEvent` 携带 `tenantId`、`accountId`、`visibility: VisibilityAcl` 与可选 `contentRef`；正文存放于可物理擦除的 `ErasableContentStore`，彻底消除“Append-Only 事件日志与物理清空撤回正文冲突”的结构矛盾。
3. **两级撤回与投影清除（`MessageRedaction` + `sanitizeMessageReferencesForBot`）**：
   - 撤回时清空 `Message.text` 与 `revisions[]`；引用该消息的 `MessageReference.snippet` 在投影和编译阶段自动清空，杜绝引用卡片残留原文；仅保留服务端加盐 HMAC-SHA256 `auditHash`。
4. **附件双重授权元数据（`Artifact`）**：
   - `Artifact` 同时记录自身 `acl`、`parentMessageAcl` 与 `parentMessageRetracted`，确保附件严格继承父消息受众并支持独立撤权。

---

## 4. 四层上下文隔离架构与上下文编译器（`src/shared/hub/contextCompiler.ts`）

### 4.1 四层数据流与安全不变量

```mermaid
flowchart LR
    L1["Layer 1: 人类完整历史<br/>(含私密笔记/撤回墓碑/全线程)"]
    ACL["Layer 2 严格过滤器<br/>Message/Summary/Snippet/L4 统一 ACL<br/>+ visibleFromSeq/joinGrant + Redaction"]
    L2["Layer 2: Agent 可见视图"]
    CAP{"PR #2 能力门禁<br/>supportsStatefulCursor<br/>& !rotated & !retractedDelivered?"}
    SD["Stateful Delta<br/>连续游标推进(遇预算缺口停步)<br/>+ threadCursors + deliveredMemoryIds去重"]
    SR["Stateless Structured Rebuild<br/>systemPrefix(可缓存) + turns[]<br/>+ bypassAdapterLocalHistory=true"]
    L3["Layer 3: CompiledContextReport<br/>(含 constraintBudgetExceededWarning<br/>& requiresSessionRotation)"]

    L1 --> ACL --> L2 --> CAP
    CAP -->|"true"| SD --> L3
    CAP -->|"false (含 gemini/qwen/doubao)"| SR --> L3
```

### 4.2 返修加固的核心正确性保证

1. **摘要与 Layer-4 记忆全链路 ACL + `visibleFromSeq` 过滤**：
   - `TraceableSummaryEntry` 携带 `visibility: VisibilityAcl`、`coveredSeqRange`、`shareableOnJoin` 与 `immutableChunk`；`compileContext()` 严格过滤未授权（`summary_acl_denied`）及早于 `visibleFromSeq`（`summary_before_participant_join`）的摘要。
   - `LongTermMemoryRef` 携带 `visibility`、`allowedBotIds`、`singleUse`、`expiresAtMs`；`stateful_delta` 通过 `cursor.deliveredMemoryIds` 去重（`memory_already_delivered`），不再每轮重复注入。
2. **连续游标推进与隔离线程独立游标（杜绝永久丢消息）**：
   - `stateful_delta` 若因 `budget.maxChars` 驱逐后续消息，`nextCursor.lastProcessedSeq` 严格停在**最后一条连续已投递消息的 `seq`**，绝不跨过缺口推进。
   - `thread.contextIsolation === 'thread_only'` 独立读写 `cursor.threadCursors[thread.id]`，绝不污染或跳过主干频道 `lastProcessedSeq`。
3. **已投递消息撤回联动有状态会话轮换**：
   - 若被撤回消息的 `id` 曾出现在 `cursor.deliveredVersions`，编译器自动置 `requiresSessionRotation = true`、记录 `retractedDeliveredIds`、切入安全重建并在前缀附加脱敏撤回声明（不含原文），清空 `providerSessionId` 并递增 `providerSessionGeneration`，防止上游有状态会话继续复述已撤回敏感内容。
4. **对齐无状态 REST（消除 `6.88x` 叠加放大）与 PR #2 能力矩阵**：
   - 编译器接入同构的 `supportsStatefulCursorForCapability(adapterCapabilities)`：确保 `gemini`/`qwen`/`doubao`（及默认 `returnsStableSessionId: false` 的未修复适配器）永不误入 `stateful_delta`。
   - 输出结构化 `systemPrefix`、`turns[]`（`role: 'user' | 'assistant'`）与 `bypassAdapterLocalHistory: true`，要求无状态 REST 适配器直接发送编译后的结构化轮次并跳过本地 `getContents()` 重放。
   - 当人类绑定约束超过 `reservedConstraintTokens` 时绝不静默丢弃，同时置 `constraintBudgetExceededWarning = true` 暴露给监控与 UI 透视器。

### 4.3 合成基准数据与验证口径声明（诚实校准）

> **重要验证口径声明**：下表数据来自 `src/shared/hub/contextCompiler.test.ts` 的**合成 `simulateLegacyPrompt` 单元测试夹具**（3 Bot × 10 轮，含 ACL 隐私隔离、引用、编辑、撤回、第 6 轮 Grok `sessionRotated` 及静态不变的测试摘要夹具），**用于验证编译器核心算法正确性与理论趋势，不代表已在 `RHEA-613`（PR #4）真实 `turnPrompt` + `roomMemory` + 无状态 REST（`6.88x`）基线或真实云端 API `cached_tokens` 上完成端到端达标验收**。
>
> **Stage 2 真实达标验收口径**：合入 Stage 2 接入层后，必须直接对接 `RHEA-617`（PR #3）的 `contract.ts` 与 `RHEA-613` 真实 `turnPrompt` 回归基线，并在 `gemini`/`qwen`/`doubao` 真实测试请求上核验响应体中的 `cached_tokens` / `cachedContentTokenCount`。

| 合成夹具对照策略 | 总估算 Tokens | 较合成基线变化 | 重复历史字节 (UTF-8) | 重复率 | 越权消息泄露 | 人类约束丢失 |
|---|---:|---:|---:|---:|---:|---:|
| 合成旧版重放夹具（`simulateLegacyPrompt`） | 19,028 | — | 27,675 | 36.38% | **11 次** | 未强保护 |
| 新版 `stateful_delta`（假设 `returnsStableSessionId=true`） | 11,212 | -41.1% | 1,638 | 3.66% | **0** | **0** |
| 新版 `stateless_prefix_rebuild`（`bypassAdapterLocalHistory=true`） | 13,504 | -29.0% | 5,319 | 9.85% | **0** | **0** |

---

## 5. 多选项权衡与待人类（`Lthero`）确认决策点（含方案 C）

| 决策编号 | 议题 | 方案 A | 方案 B | 方案 C（推荐 ✅） | 风险与可逆性 |
|---|---|---|---|---|---|
| **DEC-001** | **已撤回/删除消息的审计留存与级联擦除** | 立即清空 `Message.text`，留无盐 `auditHash`（缺陷：`revisions[]`/摘要/`snippet`/Append-Only 日志残留原文，无盐哈希易字典逆推）。 | 保留加密软删除正文 N 天供恢复。 | **两级撤回 + 级联擦除 + 带盐 HMAC**：区分「撤回（对 Bot 清零 + 级联清空 `revisions[]`/`snippet`/失效摘要 + 触发受影响有状态会话轮换，本机可选 24h 加密 Undo）」与「彻底擦除（`ErasableContentStore` 物理删除正文槽 + 服务端加盐 HMAC-SHA256 审计）」。 | **高风险（隐私不可逆）** — 需 `Lthero` 确认是否需要本机 24h 加密 Undo。 |
| **DEC-002** | **无状态模型摘要生成触发方式** | 纯规则提取 + 人工手工编辑摘要（缺陷：漏掉无前缀自然语言约束，移动端手工维护成本高）。 | 每轮调用 LLM 重写全量摘要（缺陷：击穿 `stablePrefix` 缓存且成本高）。 | **不可变分块摘要 + 一键 `Pin as Constraint`**：规则提取 + 聊天内低摩擦一键置顶约束 + 仅在消息滚出近期窗口（每 8–12 轮）时异步追加**不可变历史分块摘要**（旧块永不改写以保住 Prompt Cache，严格继承源消息 ACL）。 | **中风险（缓存命中率与 UX）** — 兼顾自然语言约束保真与缓存稳定。 |
| **DEC-003** | **新加入群聊的 Bot 默认可见历史范围** | 严格 `visibleFromSeq = joinedAtSeq`（缺陷：新拉入群帮忙评审的 Bot 连入群前人类约束和 Brief 背景都看不到）。 | 默认可见全量历史（违反最小披露原则）。 | **默认隔离 + 入群三档显式勾选**：默认 `visibleFromSeq = joinedAtSeq`，邀请入群时由人类单次勾选：① 仅入群后（默认）；② 共享当前 Brief + 非私密人类约束 + 审定摘要（`brief_and_constraints`）；③ 共享最近 N 条公开消息（`recent_public_n`）；`human_only`/`allowlist` 始终硬隔离。 | **中风险（隐私与协作效率平衡）** — 默认安全且按需显式授权。 |
| **DEC-004** | **Layer 4 跨房间长期记忆与第三方云端记忆边界** | **推荐 A（加强版）**：Hub 侧严格按 `conversationId` 隔离，`LongTermMemoryRef` 补齐 `visibility` + `allowedBotIds` + 单次/有效期约束。 | 允许同类 Bot 默认共享个人长期记忆库。 | **边界诚实声明（必选补充）**：Hub 无法替 Dot/Grok/Muse 等官方有状态平台关闭其**厂商云端账号级记忆**；UI 与文档须明确提示：需要真正跨场景强隔离时，必须使用独立 `accountId` 或无状态 `isolatedRun`。 | **高风险（隐蔽跨房记忆串扰）** — 避免用户误信 Hub 隔离能关闭第三方云端记忆。 |

---

## 6. 明确放弃条件（Abandonment Conditions）

出现以下任一实测信号时，立即停止按当前全量方案推进并切换至最小渐进路径（先做 `RHEA-626` 定点修复 + 薄托管滑动窗口 + 精简摘要）：
1. **真实 API 缓存证伪**：在 Gemini / Qwen / Doubao 真实接口实测中，`stateless_prefix_rebuild` 的服务端 `cached_tokens` 命中率 `< 50%` 或 10 轮总计费 Token 降幅 `< 15%`。
2. **弱网并发同步失稳**：在真实手机蜂窝网络 + 并发操作（发消息 + 拉游标 + 切后台 20 分钟恢复）下，短期凭证刷新或防重放机制导致的误断连/误拒率 `> 1%`。
3. **公网零信任阻断移动端独立可用**：若选用特定零信任网关（如 Cloudflare Access）后原生 iOS/Android 后台重连遭遇 302 登录页拦截，立即放弃该网关绑定，切回标准反代 TLS 1.3 + Hub 自有设备私钥签名鉴权。
4. **安全门禁未 100% 通过 PR #5 集成放行条件**：双租户同名资源、退房即时断流、重启后防重放与吊销持久化、附件继承父消息受众任一项未通过真实隔离集成测试，**严禁进入公网部署阶段**。
