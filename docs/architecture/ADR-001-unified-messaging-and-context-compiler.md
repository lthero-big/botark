# ADR-001: 统一消息领域模型与四层增量上下文编译器架构

- **状态**: Proposed（待 `Lthero` 架构评审拍板）
- **关联任务**: `RHEA-615`（父任务 `RHEA-612`）
- **冻结源码基线**: `lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`
- **对应共享契约与原型实现**:
  - `src/shared/hub/types.ts`
  - `src/shared/hub/contextCompiler.ts`
  - `src/shared/hub/contextCompiler.test.ts`

---

## 1. 背景与冻结基线源码审计

### 1.1 现状诊断：事实、风险与假设（附代码路径证据）

以下结论严格基于冻结 Commit `41c02d01faca80a3448e1b9ae9e6bb2bf5992234` 的源码审计：

#### 已验证事实（Facts）

| 领域 | 现有源码路径 | 现状事实 |
|---|---|---|
| **DM 私聊模型** | `src/renderer/src/types.ts:36-70, 199-231`<br>`src/renderer/src/store/workspaceStorage.ts:1-120` | `Bot` 与 1-on-1 会话强耦合，`messages` 以 `Record<botId, ChatMessage[]>` 存于浏览器 `localStorage` 分片（`bothub-workspace-v1:bot:<botId>`）。具备 `replyToId`/`replyQuote`、`delivery`（`sending/accepted/sent/failed/no-reply/superseded`）、`tools`/`media`/`widgets`，但**无**消息版本/编辑历史、撤回墓碑分离、表情、置顶、线程、已读回执、可见性 ACL 及全局单调序号。 |
| **本地群聊模型** | `src/renderer/src/rooms/model.ts:19-105`<br>`src/renderer/src/rooms/roomStorage.ts:30-50` | 独立于 DM 的 `CollabRoom` / `RoomMember` / `RoomMessage` 结构。支持串行 `@Mention` / `[HANDOFF]` 接力、`[FINAL]` 结束、`branchOrigin` 讨论分支、`RoomMemory` 摘要与 `RoomPromptBudget`。但 `member.cursor` 是脆弱的数组下标（配额裁剪时必须调用 `rebaseRoomAfterFrontTrim` 重算），且无消息级 ACL、无编辑/撤回模型、无参与方送达/已读状态。 |
| **PeerSync 群聊模型** | `src/shared/peerSync.ts:57-115`<br>`src/main/peersync/room.ts:19-145`<br>`src/main/peersync/bot-guardrails.ts:16-19` | 第三套独立群聊模型，具备 Ed25519 签名的 `RoomRoster` 哈希链、`epoch` + `lamport` 逻辑时钟、`certId`、`BOT_HOP_LIMIT = 3` 及按小时滚动速率/字节护栏。高价值安全原语可复用，但数据模型与本地 `CollabRoom` / DM 完全割裂。 |
| **群聊重复发送近期完整历史根因** | `src/renderer/src/rooms/roomStore.ts:1268, 1726`<br>`src/renderer/src/rooms/model.ts:435-580` | **核心缺陷定位**：`roomStore.ts:1268` 对无持久 `sessionId` 的成员强制重置 `{ ...member, cursor: 0, briefKey: undefined }`；`roomStore.ts:1726` 在 `reply.sessionRotated` 或 `!hasSession` 时将 `cursor` 归零。进入 `turnPrompt()`（`model.ts:447`）后，`rawCursor === 0` 会关闭 `compactFrame`，每轮重复注入完整 Room Frame、完整 Brief、完整 `RoomMemory` 及最近 `recentWindow`（默认 8 条）原始消息。 |
| **约束静默驱逐风险** | `src/renderer/src/rooms/roomMemory.ts:532-575` | `fitMemorySections()` 在字符超预算时的驱逐顺序为 `digest -> artifacts -> bot proposals -> human decisions -> notes`。当长对话触发紧凑预算时，早期人类约束/决策会被驱逐出注入窗口（仅进入默认不注入的 `archive`）。 |
| **无消息级可见性隔离** | `src/renderer/src/rooms/model.ts:458, 505-524` | `isContextMessage` 仅排除 `[TOOL]` 行，未做参与方权限或消息级可见性校验；同一房间内所有消息默认对全部 Bot 全集可见。 |

#### 风险（Risks）

1. **三套割裂消息模型推高维护与跨端成本**：DM、本地群聊、PeerSync 分别有独立的持久化、序列化、移动端投影与 UI 渲染，无法支撑统一的搜索、引用、线程与跨设备增量同步。
2. **无状态模型 Token 膨胀与缓存失效**：无状态 API（如 API-Key 路径的 Gemini/Qwen/Doubao）或发生会话轮换的有状态 Provider 每轮全量重放近期历史，且未分离稳定前缀与动态后缀，无法利用服务端 Prompt Caching。
3. **跨厂商上下文漂移与越权风险**：缺乏“人类完整历史 / Bot 可见历史 / 模型实际输入 / 长期记忆”四层边界，人类私密备注、已撤回消息或限定某 Bot 的指令存在被全集转发的隐患。

#### 假设（Assumptions）

- 现有 14 个平台 Adapter 仍将在短期内并行存在“有状态持久会话（Stateful）”和“无状态/易轮换会话（Stateless / Ephemeral）”两类能力形态（具体平台盘点由 `RHEA-618` 提供源码证据）。
- Stage 1 仅确立契约与纯算法模块，不直接修改 `roomStore.ts` / `botStore.ts` 运行时逻辑，待 ADR 评审后于 Stage 2 接入。

### 1.2 现有模块复用与重构边界

| 现有模块 | 策略 | 复用/演进说明 |
|---|---|---|
| `src/renderer/src/rooms/model.ts`（`splitMentionSegments`, `classifyRoomReply`, `cleanRoomReplyText`, `refusesRoomFrame`） | **直接复用** | 成熟的 `@Mention` 解析、流式协议标签清洗和 Hark 兼容规则继续保留。 |
| `src/renderer/src/rooms/roomMemory.ts`（`sanitizeArtifactPath`, `sanitizeArtifactUrl`, `extractMessageDecisions`） | **部分复用 + 升级** | 复用路径/URL 脱敏与决策提取启发式；将“可被驱逐的摘要”升级为带 `sourceMessageIds`、人工纠偏与人类约束强保留保证的 `TraceableSummaryEntry`。 |
| `src/renderer/src/rooms/roomStore.ts`（`cursor` 数组下标、`turnPrompt` 组装） | **Stage 2 替换** | 替换为基于单调 `ConversationSeq` 的 `BotConversationCursor` 与 `src/shared/hub/contextCompiler.ts`。 |
| `src/main/peersync/room.ts`（签名域、Lamport 校验） | **原语复用** | 在独立 Hub 与端到端可信扩展中参考其规范化签名与防时钟跳跃校验。 |

---

## 2. 交互对标（非界面照搬）

- **对标 Telegram（消息生命周期与跨端一致性）**：
  - 每条消息拥有全局稳定 ID、会话内单调递增 `seq`、可追溯版本 `version`（支持编辑历史）、撤回/删除与审计元数据分离、回复/引用（`parentMessageId` + `references`）、转发、表情反应、置顶、分页游标、以及参与方维度的送达/已读水位（`Delivery` + `ConversationReadWatermark`）。
- **对标 Reddit（树状讨论与话题/治理）**：
  - 支持基于任意消息开启 `Thread`（可选 `inherit` 继承主干上下文或 `thread_only` 独立上下文隔离），支持由任意消息分叉出子会话（`parentConversationId` + `branchFromMessageId`），并支持参与方角色（`owner/admin/moderator/coordinator/bot/observer`）、禁言/屏蔽、轮次与速率上限、人工一键暂停（`humanStopped`）与不信任 Bot 提示词隔离（`isolateUntrustedBotPrompts`）。

---

## 3. 统一消息领域模型

所有契约已形式化定义于 `src/shared/hub/types.ts`（零运行时依赖，同时兼容 Node 与 Web TypeScript 编译）。

### 3.1 核心实体关系图

```mermaid
erDiagram
    CONVERSATION ||--o{ PARTICIPANT : "has members"
    CONVERSATION ||--o{ MESSAGE : "orders by seq"
    CONVERSATION ||--o{ THREAD : "contains"
    CONVERSATION ||--o{ ARTIFACT : "references"
    CONVERSATION ||--o{ HUB_EVENT : "emits"
    CONVERSATION ||--o{ DECISION_DOCUMENT : "converges"
    CONVERSATION ||--o{ EXTERNAL_TASK_REF : "links read-only"

    THREAD ||--o{ MESSAGE : "groups"
    MESSAGE ||--o{ DELIVERY : "tracks per recipient"
    MESSAGE ||--o| RUN : "triggers"
    PARTICIPANT ||--o| BOT_CURSOR : "tracks lastProcessedSeq"
```

### 3.2 关键实体与不变量

1. **`Conversation`（统一私聊与群聊）**：
   - `kind: 'dm' | 'group' | 'boardroom' | 'delegation'`。**私聊（DM）即 2 参与方会话**，不再维护独立的 `Bot -> ChatMessage[]` 异构模型；`delegation` 是跨 Bot 委派产生的隔离可追踪子会话；`boardroom` 是面向收敛决策稿的多 Bot 讨论室。
   - 会话维护单调递增 `lastSeq`，取代易漂移的数组索引。
2. **`Participant`**：
   - 统一表达人类（`human`）、Bot（`bot`）与系统（`system`），携带 `role`、`status`、`canSend` 及 `visibleFromSeq`（新加入 Bot 默认不可回溯读取入群前历史）。
3. **`Message`（版本、引用、ACL 与删除/审计分离）**：
   - 稳定 `id` + 会话内单调 `seq` + `idempotencyKey`（多设备去重）。
   - 编辑递增 `version` 并记录 `revisions[]`。
   - **可见性 ACL（`VisibilityAcl`）**：支持 `all`、`human_only`（人类私密笔记，永不发送给任何 Bot）、`allowlist`（仅指定 Bot 可见）、`denylist`（排除指定 Bot）。默认拒绝未知策略（Fail-Closed）。
   - **删除内容与审计元数据分离（`MessageRedaction`）**：消息撤回/删除时，清空 `text` 正文，仅在 `redaction` 中保留 `deletedAtMs`、`deletedBy`、`mode`（`retracted | tombstoned | purged`）及原文摘要 `auditHash`。上下文编译器与同步流绝不向 Bot 透出已撤回正文。
4. **`Artifact`**：
   - 附件、代码、日志统一抽象为带独立 `acl` 的引用实体（`hub_blob | local_desktop_ref | external_url`），按权限按需取回，禁止默认把大文件或本机绝对路径塞入 Prompt。
5. **`Run` & `Delivery`**：
   - `Run` 统一记录每次模型执行的生命周期（`queued -> connecting -> streaming -> waiting_tool / waiting_approval -> completed | failed | cancelled | timed_out`）与 Token 估算。
   - `Delivery` 记录消息对每个接收方/设备的投递状态机（`queued -> sending -> accepted -> delivered -> read` 及 `failed | no_reply | superseded | cancelled`）。
6. **`HubEvent`**：
   - 所有状态变更以不可变事件写入事件流，每条事件携带全局单调 `hubSeq` 与会话内 `conversationSeq`、幂等键与因果链 `causedByEventId`。

---

## 4. 四层上下文隔离架构与上下文编译器

### 4.1 四层数据流

```mermaid
flowchart LR
    L1["Layer 1: 人类完整聊天历史<br/>(含私密笔记/撤回墓碑/全线程)"]
    ACL["Layer 2 过滤器<br/>(VisibilityACL + visibleFromSeq<br/>+ Thread隔离 + Redaction清洗)"]
    L2["Layer 2: Agent 可见历史<br/>(按 targetBotId 严格隔离)"]
    L4["Layer 4: 跨会话长期记忆<br/>(默认拒绝跨房间; 须显式授权)"]
    MODE{"Provider Session 模式<br/>& 是否发生 Rotation?"}
    SD["Stateful Delta 编译<br/>(仅发 seq > cursor 增量<br/>+ edited_delta + 显式引用)"]
    SR["Stateless Prefix Rebuild<br/>(稳定缓存前缀 stablePrefix<br/>+ 不可丢失约束 + 可追溯摘要<br/>+ 有界近期动态后缀)"]
    L3["Layer 3: 模型实际输入<br/>CompiledContextReport<br/>(可观测报告 + nextCursor)"]

    L1 --> ACL --> L2 --> MODE
    L4 -.->|"显式授权校验"| MODE
    MODE -->|"stateful & !rotated & cursor>0"| SD --> L3
    MODE -->|"stateless / rotated / 首次加入"| SR --> L3
```

### 4.2 双编译模式设计（对应 `src/shared/hub/contextCompiler.ts`）

1. **有状态增量模式（`stateful_delta`）**：
   - 触发条件：`cursor.sessionMode === 'stateful'` 且存在有效 `providerSessionId` 且 `!sessionRotated` 且 `cursor.lastProcessedSeq > 0`。
   - 仅编译 `seq > cursor.lastProcessedSeq` 的新增可见消息、较上次投递版本更高的编辑消息（`edited_delta`），以及当前触发消息显式引用的历史可见消息（`quoted_reference`）。
   - 当会话发生断线重连或上游 `sessionRotated === true` 时，自动降级至 `stateless_prefix_rebuild` 重建完整上下文，同时递增 `providerSessionGeneration`，确保不丢失任何早期约束。
2. **无状态/轮换前缀重建模式（`stateless_prefix_rebuild`）**：
   - 将输出严格拆分为 `stablePrefix` + `dynamicSuffix`，并计算 `prefixHash`（FNV-1a）：
     - **`stablePrefix`（可命中模型厂商 Prompt Cache）**：会话身份/角色声明 + 人类权威优先级声明 + Brief + **受保护人类约束与决策列表（`human_binding`，永远优先预留配额，绝不静默丢弃）** + 可追溯早期摘要（`TraceableSummaryEntry`，每条标注 `sourceMessageIds`、`coveredSeqRange`、版本及人工纠偏备注 `humanCorrectionNote`）+ 显式授权的 Layer 4 长期记忆。
     - **`dynamicSuffix`（轮次动态内容）**：按剩余 Token/字符预算从尾向前选取有界近期窗口 + 显式引用消息 + 当前触发消息；因预算被移出近期窗口的消息在 `excludedReasons` 中记录为 `budget_evicted_to_summary`。
3. **编译可观测性（用户透明审查）**：
   - 每次编译返回 `CompiledContextReport`：`compiledPrompt`、`stablePrefix`、`dynamicSuffix`、`prefixHash`、`estimatedTokens`、`totalBytes`、`duplicateBytes`、`duplicateRate`、`includedIds`、`includedDetails`、`excludedReasons`、`preservedConstraintIds`、`droppedConstraintIds`、`layerStats`。前端透视抽屉（`RHEA-620`）可直接消费此结构展示“发给每个 Bot 的精确内容与原因”。

### 4.3 3 Bot × 10 轮合成基准实测数据

以下数据由 `npx vitest run src/shared/hub/contextCompiler.test.ts` 实测生成（合成场景：Dot/Grok/Muse 三 Bot 协作 10 轮共 30 次模型调用，内含 2 条早期人类绑定约束、1 条 `human_only` 私密备注、1 条仅限 Dot 的 `allowlist` 指令、第 5 轮显式引用、第 6 轮 Grok 断线 `sessionRotated`、第 7 轮历史消息编辑、第 8 轮消息撤回）：

| 编译策略 | 总估算 Input Tokens | 较旧版 Token 降幅 | 总发送字节 (UTF-8) | 重复历史字节 (UTF-8) | 重复字节率 | 较旧版重复字节降幅 | 稳定前缀缓存命中率 | 越权消息泄露 | 人类约束静默丢失 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **旧版重放基线**（模拟 `roomStore.ts:1268,1726` 无 ACL + 归零重放） | 19,028 | — | 76,078 | 27,675 | 36.38% | — | N/A | **11 次** | 未强保护 |
| **新版 Stateful Delta**（含第 6 轮 Grok 轮换重建） | **11,212** | **-41.1%** | 44,792 | **1,638** | **3.66%** | **-94.1%** | N/A | **0** | **0** |
| **新版 Stateless Prefix Rebuild**（无持久会话，窗口=3+可追溯摘要） | **13,504** | **-29.0%** | 53,981 | **5,319** | **9.85%** | **-80.8%** | **100.0%** (27/27) | **0** | **0** |

> 说明：数据严格基于合成载荷实测，未夸大压缩率。Stateful 模式下剩余 3.66% 重复字节仅来源于第 5 轮显式引用与第 6 轮 Grok 断线会话轮换后的安全重建；Stateless 模式下 27/27 次热身后续轮次均命中完全一致的 `prefixHash`，可叠加模型厂商服务端前缀缓存进一步降低实际计费。

---

## 5. 多选项权衡与待人类（`Lthero`）确认决策点

| 决策编号 | 议题 | 方案 A（推荐） | 方案 B | 风险与可逆性 |
|---|---|---|---|---|
| **DEC-001** | **已撤回/删除消息的审计留存粒度** | **推荐 A**：正文立即物理清空（`text = ""`），仅保留不可逆 `auditHash` + 时间/操作者元数据，对 Bot 不可见。 | 保留加密软删除正文 N 天供管理员恢复。 | **中高风险（隐私合规不可逆）** — 需 `Lthero` 确认是否允许保留软删除副本或必须立即清空正文。 |
| **DEC-002** | **无状态模型摘要生成触发方式** | **推荐 A**：先用确定性规则提取约束/决策/产物引用 + 人工可编辑 `TraceableSummaryEntry`；后续按房间可选挂载廉价小模型做异步周期摘要（须人工核验标记）。 | 每轮强制调用 LLM 自动重写全量摘要。 | **中风险（成本与幻觉漂移）** — 方案 A 零额外模型调用且 0 幻觉丢失约束。 |
| **DEC-003** | **新加入群聊的 Bot 默认可见历史范围** | **推荐 A**：`visibleFromSeq = joinedAtSeq`（默认不可见入群前原文，仅看入群后增量与明确授权的摘要）。 | 默认可见全量历史。 | **中风险（隐私边界）** — 符合禁止默认全集转发原则，可按需由人类显式放宽单次授权。 |
| **DEC-004** | **Layer 4 跨房间长期记忆默认策略** | **推荐 A**：严格按 `conversationId` 隔离，跨房间引用必须显式勾选授权（`explicitlyAuthorized: true`）。 | 允许同一用户的同类 Bot 共享个人长期记忆库。 | **高风险（跨场景串扰/隐私泄露）** — 需 `Lthero` 确认默认严格隔离边界。 |
