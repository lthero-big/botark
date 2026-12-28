# RHEA-662 Live QA 定点修复契约增量文档（TS ↔ Rust Stage 2 对齐基线）

- **来源任务**：`RHEA-674`（Stage 1 TS/Web 定点修复，基于 `origin/main` `e9233b365922ff6f854ce4a744e132e799f55101`）
- **目标消费者**：`RHEA-675`（Stage 2 Rust Hub 契约同步）及 Web / 桌面 / 移动端客户端
- **分支策略**：同一锁定分支 `fix/rhea-662-live-qa-batch` 合流后统一开唯一 PR 跑单次 CI

---

## 1. Bot 发送者四元组与服务端防伪造契约（Defect 3）

### 1.1 存储与 HTTP/JSON 响应字段（`HubMessage` / `HubMessageRecord`）

在保留原有 `authorId`、`authorKind`、`authorDeviceId` 字段完全向后兼容的基础上，扩展以下可选字段：

```json
{
  "messageId": "msg_...",
  "conversationId": "conv_...",
  "seq": 12,
  "authorId": "hub-id::gemini::acct-owner::gemini-alpha",
  "authorKind": "bot",
  "authorDisplayName": "Gemini Alpha",
  "authorRoute": {
    "hubId": "hub-id",
    "providerId": "gemini",
    "accountId": "acct-owner",
    "botId": "gemini-alpha"
  },
  "authorDeviceId": "hub-bot:gemini:gemini-alpha",
  "text": "**核验结论**：43 * 12 = 516",
  "version": 2,
  "status": "active",
  "metadata": {
    "sourceConnectorId": "conn_...",
    "providerId": "gemini",
    "botId": "gemini-alpha",
    "requestId": "run_...",
    "streaming": false,
    "completed": true
  }
}
```

### 1.2 服务端内部写入权限边界（严禁外部伪造）

1. **外部 HTTP 入口（`POST /api/hub/v1/conversations/:id/messages`、`PATCH .../messages/:msgId`）**：
   - 必须**完全忽略或拒绝**请求体中的 `botAuthor`、`authorKind`、`authorId`、`authorDisplayName`、`authorRoute`。
   - 人类客户端提交的消息必须始终以已认证会话的 `ctx.actorId` 及对应 `participant.kind`（`'human'`）落盘。
2. **服务端内部 Bot 写回通道（TS：`HubStore.postMessage(ctx, input, { botAuthor })` / `editMessage(ctx, input, { botAuthor })`）**：
   - 仅允许服务端内部组件调用：
     - `cloudConnectorRuntime.executeConnectorRun`（流式增量创建/编辑与终态完成）
     - `cloudConnectorRuntime.executeControlledDelegation`（受控委派回写原会话）
     - `autonomousDelegationTools`（独立好友私信会话回写 `friend_dm_reply` 及批量回写 `parallel_delegation_batch`）
   - `botAuthor` 校验规则：
     - `authorRoute` 必须通过四元组规范化校验，且 `authorRoute.hubId === this.hubId`；
     - `authorKind` 强制为 `'bot'`；
     - `authorId` 默认使用规范化四元组键 `hubId::providerId::accountId::botId`；
     - `authorDeviceId` 使用服务端内部标识 `hub-bot:<providerId>:<botId>`；
     - `audit.createdBy` 仍记录触发本次执行的 `ctx.actorId`，保留完整审计可追溯性。
   - `editMessage` 内部流式更新权限：当提供内部 `botAuthor` 且 `record.authorKind === 'bot' && record.authorId === botAuthor.authorId` 时允许更新，避免非 owner 群成员触发 Bot 流式编辑时报 `403`。

### 1.3 WS 投影事件载荷（`message.created` / `message.edited`）

- `message.created` 事件：
  - `event.actorId` 为有效发送者 ID（Bot 消息即 `botAuthor.authorId`）
  - `payload` 新增白名单投影字段：`authorDisplayName`、`authorRoute`、`metadata`（仅经 `secretGuard` 校验后的非敏感元数据）
- `message.edited` 事件：
  - `payload` 新增白名单投影字段：`metadata`（包含 `requestId`、`streaming`、`completed` 等运行态信号，驱动前端 `thinking -> replying -> completed` 生命周期）

### 1.4 前端向后兼容判定与运行态契约

- 判定是否为 Bot 消息：
  1. `msg.authorKind === 'bot'` 或存在 `msg.authorRoute`；
  2. 兼容历史测试库已落盘记录：`metadata.sourceConnectorId` 非空、或 `metadata.botId` 非空、或 `metadata.kind ∈ {'delegation_result', 'friend_dm_reply', 'parallel_delegation_batch'}`。
- 命中上述任一条件的消息：
  - 一律渲染为**左侧 Bot 气泡**，绝不判定为 `isOwn` 右侧用户气泡；
  - 匹配参与者时仅匹配 `participant.kind === 'bot'`，防止历史记录因 `authorId === ownerId` 误显用户昵称；
  - 正文统一使用原生 `<MarkdownText />` 渲染；
  - 运行态三处联动（左侧会话列表、居中顶栏胶囊、消息时间线底部）由 `activeBotRunsByConversationId` 驱动（`thinking` / `replying` / `consulting_friends`），结束/报错/取消/断连/撤权必确定性归零，所有动画带 `motion-reduce:animate-none`。

---

## 2. 自然语言好友识别、问题提炼与结构化私信回环（Defect 1 + A6）

### 2.1 自然语言好友意图与多形态名称匹配（`detectAutonomousFriendTargets`）

- 触发意图覆盖中英文常见私信/咨询表达：
  - 中文：`问一下 / 问问 / 问下 / 咨询 / 请教 / 私聊 / 私信 / 转问 / 转告 / 发消息给 / 给…发消息 / 向…问(确认|核验|核实|求证) / 找…(问|聊|看|评估|对比|分析|确认|核验|核实|算|查|帮忙) / 让…(比较|对比|看看|评估|分析|回答|给意见|给建议|确认|核验|核实|帮|算|查) / 联系… / 帮我(问|找|联系|拉|私聊|私信|转问)`
  - 英文：`ask / consult / check with / ping / compare with / dm / message / reach out to / forward to / get ... opinion`
- 名称匹配优先级（仅针对 `discoverFriends` 返回的**已授权可见非隔离好友**）：
  1. 精确 `botId` 或完整 `disambiguationLabel`（无歧义）
  2. 规范化 `displayName`（去除中英文括号/分隔符/多余空白，支持去空格紧凑匹配）
  3. 唯一 `accountAlias`（仅当可见好友中唯一且非泛词时）
  4. 唯一区分后缀/标识（如两只同平台 Gemini 命名为 `Gemini Alpha` 与 `Gemini Beta` 时，`Beta` 可无歧义匹配后者；单字符后缀如 `A`/`B` 对英文字母 `a`/`i` 限定需位于中文/显式前缀旁以防英文冠词误匹配）
  5. 唯一 `providerId`（仅当可见好友中该平台仅 1 位时）
- 强安全红线：
  - 跨账号同名好友若未带 `accountAlias`/`botId` 消歧，必须记入 `ambiguousNames` 且**不得猜测路由**；
  - `isolated_account` 与单对关系隔离的好友绝不进入可见目录，绝不泄露存在性；
  - 载荷或回复命中密钥正则立即 `403` fail-closed。

### 2.2 独立问题提炼与无自指协作上下文（`distillFriendConsultationPrompt`）

- 输入：`{ rawPrompt, callerDisplayName, targetDisplayName, targetRoute? }`
- 处理：
  1. 剥离外层元指令（如 `请帮我问一下 @Beta`、`请 Alpha 找 Beta 私聊`、`Ask @QwenFriend`）及尾部面向主 Bot 的汇总尾巴（如 `，然后汇总给我`、`then summarize for me`）；
  2. 产出纯净 `coreQuestion`；
  3. 组装无自指的 `promptForFriend`：明确标明 `发起好友`、`接收方`、说明由发起好友代用户咨询、要求接收方直接回答核心问题且**不要再转发或联系自己/其他 Bot**。
- 批量并行咨询时，按每个目标好友分别生成独立 `instruction`，互不串名。

### 2.3 受控好友目录摘要与单跳结构化私信回环

- 当 1:1 DM 对话存在已授权可见好友且启发式未预先触发时：
  - 向主 Bot 注入 `[已授权好友协作目录与私信能力]`（仅含可见好友名称、`botId`、`accountAlias`、`providerId`、能力标签、在线状态；零密钥、零隔离账号）；
  - 若主 Bot 输出 `[[BOTARK_FRIEND_DM]] {"targets":[...],"question":"..."} [[/BOTARK_FRIEND_DM]]`：
    - 流式写回阶段拦截指令块前缀，防止原始指令块落盘暴露给用户；
    - 严格按 `discoverFriends` 校验目标并执行真实隔离好友私信（`executeAutonomousFriendDmTurn`，复用全部授权/去重/限深/防环/并发护栏）；
    - 将归属结果通过 `frameUntrustedBotReply` 包装后回传主 Bot 完成**单跳**最终汇总（禁止二次回环）；
    - 若目标未授权或歧义，主 Bot 如实说明且不暴露隔离账号。

### 2.4 长多轮上下文不丢失（补充 1 / A5·A6 回归修复）与群聊引用聚焦（补充 2 / G4）

- **无状态上下文 `systemPrefix` 必注不变量**：在 `cloudConnectorRuntime.ts` 中，当 `compiledTurn.systemPrefix.trim().length > 0` 且存在任一高优先级条件（`RoomMemory` 含 `constraint`/`decision`、`humanNotes`、`preservedConstraintIds.length > 0` 或 `excludedReasons` 含 `budget_evicted_to_summary`）时，**必须**将 `compiledTurn.systemPrefix` 安全合并进 `effectiveSystemInstruction`（保留原有 `opened.config.systemInstruction`，严格会话隔离，严禁跨会话混入 `kind: 'delegation'` 好友私聊或群聊上下文）。
- **人类关键记忆事实与历史 Bot 元数据兼容（`hubContextGovernance.ts`）**：
  - `HUMAN_CONSTRAINT_RE` 识别人类声明的关键记忆/代号/暗语/口令/持久化约定（`记住 / 请记住 / 保存 / 我的代号 / 你的代号 / 随机代号 / 代号 / 暗语 / 暗号 / 口令 / remember / codename / passphrase / secret code`），归类为带 `sourceMessageIds` 的高优先级可追溯条目，不随普通摘要被预算挤掉；
  - `isBotAuthor` 兼容持久化 `authorKind === 'bot'`、`authorRoute` 及历史 `metadata.sourceConnectorId` / `metadata.botId` / `metadata.kind ∈ {'delegation_result', 'friend_dm_reply', 'parallel_delegation_batch'}`，即使服务重启后清空内存态 `extraBotReplyMessageIds` 仍准确还原 `assistant` / `user` 角色，不污染历史合并。
- **群聊引用回复范围限定（G4）**：
  - 全链路透传 `messageId`（`triggerMessageId`）与 `replyToMessageId`：`hubConnectionStore.ts` → `executeHubConnectorRun` → `POST /api/hub/v1/connector-runs` → `compileTurnForBot`。
  - 当群聊触发消息显式携带 `replyToMessageId`（如 G4 引用 G2）时：
    1. `hubContextGovernance.ts` 确保被引用目标消息（G2）必在编译历史中，同时将位于被引用目标与触发消息之间、未针对该 Bot 且非绑定约束的未处理群消息（如 G3）从 `geminiHistory` / `openAiHistory` 待答轮次中过滤，游标仍正常推进至 `triggerMessage.seq` 防止后续重复响应；
    2. `cloudConnectorRuntime.ts` 注入 `[Reply Scope]` 聚焦指令，保证目标 Bot 仅核验引用中的目标消息而不串答更早未处理消息。

### 2.5 Web 标准消息 Markdown 渲染统一（补充 3）

- `LunaChatPane.tsx` 中 Bot 回复统一复用原生 `<MarkdownText text={msg.text} />`（与 `RoomView.tsx` / `MessageBubble.tsx` 一致），支持粗体、无序/有序列表、行内代码、围栏代码块等渲染，同时严格安全转义（禁止原始 `<script>` 等危险标签执行）。

---

## 3. 统一群聊元数据、自然语言多 Bot 路由与接力护栏（Defect 2）

### 3.1 `POST /api/hub/v1/conversations` 群聊元数据扩展

当 `kind === "group"` 时，支持并持久化以下字段（省略时取安全默认值）：

| 字段 | 类型 | 默认值 | 校验约束 |
| --- | --- | --- | --- |
| `groupMode` | `"auto" \| "manual"` | `"auto"` | 非法值返回 `400 INVALID_INPUT` |
| `maxTurns` | `integer` | `8` | 必须为 `1..24` 闭区间整数，否则返回 `400 INVALID_INPUT` |

- `HubConversation` 快照及 `conversation.created` 事件载荷同步返回 `groupMode` 与 `maxTurns`。
- `kind === "dm"` 或 `"delegation"` 时忽略/不设置 `groupMode` 与 `maxTurns`。

### 3.2 群聊路由与接力护栏（`src/shared/hub/groupRouting.ts`）

- 人类消息路由优先级：
  1. 结构化点击的 `mentions` 芯片（四元组）
  2. 文本内显式 `@BotName` / `@botId`
  3. 清晰自然语言单/多 Bot 指定（无需字面 `@`，支持全名、规范化名、唯一区分后缀、唯一平台名；同名跨号仍严守消歧）
  4. 仅 `groupMode === "auto"` 且未命中具体成员时，支持广播词（`大家/所有人/两位/各位/你们都/everyone`）触发全员并行
- 自主接力护栏（`resolveAutonomousGroupRelay`）：
  - `manual` 模式严禁自动接力；
  - 回复含 `[FINAL]` 立即终止；
  - 达到 `maxTurns` 上限立即终止；
  - 仅响应 Bot 回复中显式 `@同伴`，严禁自指回环（排除 `senderRoute`）与同轮重复触发（`alreadyTriggeredRouteKeys` 去重）；
  - 所有被命中的云端 Bot 并行执行并写回原群聊。

---

## 4. WS 重连、Ticket 签发与精确同步状态语义（Defect 4）

### 4.1 重连与认证联动规则

1. **令牌刷新联动复连**：`ensureValidAuth` 或 `refreshActiveToken` 成功轮换短期访问令牌后，若当前 `wsStatus !== 'connected'` 且非手动断开（`!wsManualDisconnected`）且非已撤权（`wsStatus !== 'revoked'`），客户端自动触发去抖（`120ms`）`connectActiveWs` 重新签发一次性 WS Ticket（`POST /api/hub/v1/ws/tickets`）并恢复实时流。
2. **可恢复错误指数退避**：`connectActiveWs` 遇到 `NETWORK_ERROR`、HTTP `401`（经一次自动刷新后仍可恢复）、`429`、`5xx` 或非预期断连时，统一进入 `wsStatus: 'reconnecting'` 并按上限 `15s` 的指数退避（`min(15000, 1000 * 2^attempt)`）自动重连，严禁永久停留在 `disconnected`。
3. **撤权立即终止**：收到 WS 关闭码 `4401`/`4403`、服务端推送 `session.revoked` 或 HTTP 返回 `DEVICE_REVOKED`/`403` 时，立即停止重连并执行 `handleSessionRevoked`（断流 + 清退短期令牌与本地敏感缓存）。
4. **主动健康复连**：浏览器 `online` 与 `visibilitychange (visible)` 事件在非手动断开且非撤权状态下主动触发健康复连。

### 4.2 顶栏同步状态精确映射

| 条件 | 顶栏展示 |
| --- | --- |
| `wsStatus === 'connected'` | 无异常告警 |
| `wsStatus === 'revoked'` 或 `connectionState === 'revoked'` | `授权已撤销` |
| `wsManualDisconnected === true` | `同步已暂停` |
| `connectionState === 'offline'` | `离线模式` |
| 其他（HTTP 正常可用，WS 重连/建连/短暂断开中） | `重连实时推送中 · HTTP 可用` |

---

## 5. Stage 2 Rust Hub（`RHEA-675`）逐项对齐检查表

1. **消息结构体与存储**：在 Rust `HubMessage` / 事件日志投影中支持 `authorDisplayName`、`authorRoute`、`metadata`；外部 HTTP `POST/PATCH /messages` 严格禁止客户端覆盖 `authorKind`/`authorId`；服务端内部云端连接器与委派写回填充真实 Bot 四元组（`authorKind = "bot"`）。
2. **会话元数据**：`POST /api/hub/v1/conversations` 校验并持久化群聊 `groupMode`（`"auto" | "manual"`，默认 `"auto"`）与 `maxTurns`（`1..24`，默认 `8`），并在快照与 `conversation.created` 事件中透出。
3. **云端连接器执行（`POST /api/hub/v1/connector-runs`）**：
   - 接收并透传 `messageId`（`triggerMessageId`）与可选 `replyToMessageId`，群聊引用回复时聚焦被引用目标并过滤中间未处理无关群消息作为待答指令，同时正常推进游标（§2.4）；
   - 自然语言好友检测与 `distillFriendConsultationPrompt` 对齐本契约 §2.1–§2.2；
   - 支持受控好友目录摘要与单跳 `[[BOTARK_FRIEND_DM]]` 结构化回环（§2.3）；
   - 无状态上下文编译在存在约束/决策/关键记忆事实（代号/暗语/口令）或发生 `budget_evicted_to_summary` 时必将 `systemPrefix` 合并入系统提示词，且重启后兼容历史 `metadata.sourceConnectorId`/`botId` Bot 角色判定（§2.4）。
4. **WS Ticket 与关闭码**：保持 `POST /api/hub/v1/ws/tickets` 在访问令牌有效（刷新后）即可立即签发新 ticket；设备撤权返回 `4401`、成员撤权返回 `4403`，临时故障返回 `5xx`/`429` 供客户端退避重连。
