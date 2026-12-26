# BotArk P0 现状审计、缺陷分级清单与量化回归基线

- **任务编号**：`RHEA-613`（父任务 `RHEA-612`）
- **目标仓库**：`https://github.com/lthero-big/botark`（仅在 fork 独立分支工作，不直推 `main`、不动上游 `qybaihe/botark`）
- **冻结基线 Commit**：`41c02d01faca80a3448e1b9ae9e6bb2bf5992234`（BotArk `v0.27.0`；审计时 fork `main` 与 upstream `main` 0 commit 偏移，另有一条 `android-apk-test` 分支 `3b899f5`）
- **关联基准套件**：`tests/benchmarks/p0-group-baseline.test.ts`
- **并行分工说明**：本文档与 `tests/benchmarks/p0-group-baseline.test.ts` 负责冻结基线源码审计、3-Bot × 10 轮重复传历史量化基线与缺陷分级清单；离线/乱序/重复投递、上下文隔离、引用编辑删除、超时与 `AbortSignal` 故障注入回归测试由兄弟任务 `RHEA-617` 独占承接，避免文件冲突。

---

## 1. 现有已实现能力盘点（事实核实，不误判为缺失）

以下能力经源码路径核实，在冻结基线 `41c02d01` 中**已存在**（但存在下文第 3 节列出的边界与缺陷，不得在架构评审中误标为“完全缺失”）：

| 能力域 | 基线现状（已实现） | 源码证据 (`file:line`) |
| --- | --- | --- |
| 群聊串行 `@Mention` / `[HANDOFF]` 接力与 `[FINAL]` 终止 | 支持 CJK/英文 `@ExactName` 解析、显式 `[HANDOFF] ["<botId>"]`、防礼貌语误触发接力、以及 `[FINAL]` 结束本轮 | `src/renderer/src/rooms/model.ts:242-320`, `src/renderer/src/rooms/roomStore.ts:1697-1778` |
| 有状态会话增量 `cursor` 与 `briefKey` | 若适配器返回稳定 `sessionId`（或 `hermesSessionKey`），`roomStore` 会推进 `member.cursor` 并记录 `briefKey`，后续轮次切换为 `compactFrame` 并只传 `cursor` 之后的新消息 | `src/renderer/src/rooms/model.ts:461-585`, `src/renderer/src/rooms/roomStore.ts:1268,1725-1737` |
| 有界本地工作记忆与 Prompt 预算预设 | 支持 `RoomMemory` 增量折叠（`digest` / `decisions` / `artifacts` / `archive`）、区分 `human` 与 `bot` 决策、本地绝对路径与 URL query 脱敏、`compact/default/large/custom` 预算预设 | `src/renderer/src/rooms/roomMemory.ts:1-1408` |
| 房间分支（Branch）与结论回传 | 支持从指定消息分叉出独立本地群聊，并将用户确认的结论作为用户归属消息回传父群聊 | `src/renderer/src/rooms/roomStore.ts:787-824` |
| 本地持久化 Outbox（0600 权限与崩溃保护） | 支持按客户端 `id` 幂等入队、冲突检测、`0600` 原子落盘、`rendererUnavailable()` 防已 ACK 项双发、未 ACK 项转 `paused` | `src/main/outbox/outboxStore.ts:1-371` |
| 移动端本地/Tailscale 伴侣同步 | 支持 QR 配对、SHA-256 哈希 Bearer Token（`0600`）、能力协商、基于 `epoch`/`revision` 的增量快照补丁（`applySnapshotPatch`）、2 分钟 TTL 内存态 `clientMessageId` 发送去重与 409 冲突检测 | `src/main/mobileSync/mobileSyncServer.ts:1-2437`, `src/renderer/src/services/mobileSnapshotBuilder.ts:1-796` |
| PeerSync 独立点对点房间协议 | 具备独立于本地 `CollabRoom` 的签名 roster / message / 隔离执行适配器基础设施 | `src/main/peersync/room-hub.ts:1-120`, `src/main/peersync/isolated-adapters.ts` |

---

## 2. 量化回归基线（Before 证据：3-Bot × 10 轮）

### 2.1 可复现运行命令

在仓库根目录安装依赖（跳过 Electron 二进制下载以避免多任务并发争抢资源）并执行轻量 Vitest 基准套件：

```bash
npm ci --ignore-scripts --no-audit --no-fund
npx vitest run --config vite.web.config.mts --root . tests/benchmarks/p0-group-baseline.test.ts
```

### 2.2 实验设计与口径说明

- **合成脱敏数据**：100% 合成群聊脚本，不含任何真实私聊内容、账号 Cookie 或密钥。
- **统一工作负载**：3 位成员（`@Dot` / `@Grok` / `@Muse`）执行完全相同的 **10 轮**群聊协作，覆盖三个阶段：
  - **Phase 1（T1–T4）**：初始 Brief（含显式 `[CONSTRAINT]`、一条无前缀自然语言约束及 `[Reference: RFC-P0-sync.md]` 附件引用）→ 自然 `@Mention` 接力至 `[FINAL]`；
  - **Phase 2（T5–T7）**：带引用的二次追问与需求修订（`[Reference: Quote @Muse Turn 3]`）→ 接力至 `[FINAL]`；
  - **Phase 3（T8–T10）**：断连重连/会话轮换后的收敛与最终签收。
- **对比模式**：
  1. `stateful`：3 个 Bot 全程返回稳定 `sessionId`；
  2. `stateless`：适配器不返回 `sessionId`（与源码中 `GrokBotAdapter.ts:693`、`DsBotAdapter.ts:426-430` 真实行为一致）；
  3. `session-rotated`：Phase 2 与 Phase 3 模拟重连/上游会话重建，返回新 `sessionId` 触发 `sessionRotated = true`（`roomStore.ts:1216,1728`）。
- **指标定义**：
  - `Est. Input Tokens`：沿用仓库现有 `scripts/bench/room-prompt-memory.bench.test.ts:16` 口径 `Math.ceil(chars / 4)`；
  - `Dup Msg Bytes`：同一 Bot 在之前轮次已收到过的 `[Author] ...` 完整历史消息体在本轮被重复发送的 UTF-8 字节数；
  - `Dup Frame/Brief Bytes`：同一 Bot 在之前轮次已收到过的房间框架、协议说明、Brief 与 Memory 行重复发送的 UTF-8 字节数；
  - `Dup Rate`：`(Dup Msg Bytes + Dup Frame/Brief Bytes) / Total UTF-8 Bytes`。

### 2.3 总计对比表（实测输出）

| Mode | Success | Total Chars | Total UTF-8 Bytes | Est. Input Tokens | Dup Msg Bytes | Dup Frame/Brief Bytes | Total Dup Bytes | Dup Rate | Cursor Resets | Explicit Constraint | Natural Constraint | Avg Latency | P95 Latency |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `stateful` | 10/10 (100%) | 15,251 | 15,257 | 3,816 | 0 | 1,994 | 1,994 | **13.1%** | 0 | 4/10 | 4/10 | 1.29ms | 1.57ms |
| `stateless` | 10/10 (100%) | 30,118 | 30,196 | 7,533 | 7,950 | 5,883 | 13,833 | **45.8%** | 7 | 10/10 | 7/10 | 1.13ms | 1.67ms |
| `session-rotated` | 10/10 (100%) | 22,905 | 22,965 | 5,729 | 3,290 | 3,061 | 6,351 | **27.7%** | 6 | 7/10 | 4/10 | 1.22ms | 1.51ms |

> 关键对比结论（事实）：
> - `stateless` 相比 `stateful`：总发送字符数 **+97.5%**（`30,118` vs `15,251`），估算 Input Tokens **+97.4%**（`7,533` vs `3,816`），历史消息体重复发送 `7,950` 字节（`stateful` 为 `0`），整体重复率高达 **45.8%**（T8 单轮峰值 **68.7%**），`cursor` 归零 **7 次**（每 Bot 首轮之后每轮归零）。
> - `session-rotated` 相比 `stateful`：总字符数 **+50.2%**（`22,905` vs `15,251`），总重复字节 `6,351`（**27.7%**，T8 单轮峰值 **57.4%**），每次会话轮换均立即把 `cursor` 重置为 `0`。
> - 即使是 `stateful` 模式：仍有 `1,994` 字节（**13.1%**）的协议框架与短 Brief 重复开销，且 T8 单轮重复率达 **46.1%**。

### 2.4 逐轮明细表（Turns 1–10 实测输出）

| Turn (Bot) | Stateful Cursor | Stateful Prompt | Stateless Cursor | Stateless Prompt | Rotated Cursor | Rotated Prompt |
| --- | --- | --- | --- | --- | --- | --- |
| T1 (Dot) | `0->2` | 1,511 (378 tok, 0.0% dup) | `0->0` | 1,512 (378 tok, 0.0% dup) | `0->2` | 1,518 (380 tok, 0.0% dup) |
| T2 (Grok) | `0->3` | 1,897 (475 tok, 0.0% dup) | `0->0` | 1,898 (475 tok, 0.0% dup) | `0->3` | 1,904 (476 tok, 0.0% dup) |
| T3 (Muse) | `0->4` | 2,292 (573 tok, 0.0% dup) | `0->0` | 2,293 (574 tok, 0.0% dup) | `0->4` | 2,299 (575 tok, 0.0% dup) |
| T4 (Dot) | `2->5` | 1,369 (343 tok, 9.5% dup) | `0->0` | 2,690 (673 tok, 54.5% dup) | `2->5` | 1,376 (344 tok, 9.9% dup) |
| T5 (Grok) | `3->7` | 1,535 (384 tok, 8.5% dup) | `0->0` | 3,191 (798 tok, 49.3% dup) | `3->0` | 1,542 (386 tok, 8.9% dup) |
| T6 (Muse) | `4->8` | 1,548 (387 tok, 8.5% dup) | `0->0` | 3,545 (887 tok, 55.5% dup) | `4->0` | 1,555 (389 tok, 8.9% dup) |
| T7 (Dot) | `5->9` | 1,576 (394 tok, 25.4% dup) | `0->0` | 3,879 (970 tok, 60.9% dup) | `5->0` | 1,583 (396 tok, 25.7% dup) |
| T8 (Muse) | `8->11` | 869 (218 tok, 46.1% dup) | `0->0` | 3,656 (914 tok, 68.7% dup) | `0->0` | 3,662 (916 tok, 57.4% dup) |
| T9 (Dot) | `9->12` | 943 (236 tok, 42.4% dup) | `0->0` | 3,684 (921 tok, 67.0% dup) | `0->0` | 3,690 (923 tok, 55.6% dup) |
| T10 (Grok) | `7->13` | 1,711 (428 tok, 23.4% dup) | `0->0` | 3,770 (943 tok, 38.3% dup) | `0->0` | 3,776 (944 tok, 35.9% dup) |

### 2.5 本地会话无状态 REST 路径的 O(N²) 叠加放大（实测输出）

对于 `gemini` / `qwen` / `doubao`（`geminiClient.ts:200-204`、`qwenClient.ts:165-177`、`doubaoClient.ts:159-171`），适配器分配本地 `sessionId` 使 `roomStore` 推进 `cursor`，但每次 HTTP 请求均发送 `[...localSessionHistory, currentTurnPrompt]`，导致**每一轮的 `turnPrompt` 包装壳（框架 + Brief + 增量消息）与历史回复在网络层逐轮累加**：

| 指标（10 次调用） | 实测值 |
| --- | ---: |
| 累计 `turnPrompt` 净字节数 | `6,824` bytes |
| 累计 HTTP 线上实际发送字节数 | `46,956` bytes（**6.88x 放大**） |
| 逐次 HTTP 载荷字节数（Call 1 → Call 10） | `1,118 → 1,913 → 2,708 → 3,503 → 4,298 → 5,093 → 5,888 → 6,683 → 7,478 → 8,274`（Call 10 为 Call 1 的 **7.40x**） |

---

## 3. 缺陷分级清单（严格区分：事实 / 风险 / 假设）

### 3.1 事实（Facts — 均附源码路径与实测输出）

| ID | 级别 | 缺陷标题 | 根因代码路径 (`file:line`) | 实测证据 / 量化影响 |
| --- | --- | --- | --- | --- |
| **DEF-P0-01** | **P0** | 无 `sessionId` 适配器导致群聊每轮 `cursor` 归零并全量重发近期历史 | `src/adapters/grokbot/GrokBotAdapter.ts:590,689,693`、`src/adapters/dsbot/DsBotAdapter.ts:426-430`、`src/renderer/src/rooms/roomStore.ts:1268,1725-1729`、`src/renderer/src/rooms/model.ts:468-585` | `GrokBotAdapter` 与 `DsBotAdapter` 的 `SendReceipt` 均不返回 `sessionId`，触发 `hasSession = false` → 每轮 `cursor = 0`、`briefKey = undefined`、`compactFrame = false`，重发最多 `recentWindow=8` 条完整历史（含 Bot 自身发言）+ 完整框架 + Brief + Memory。3-Bot×10 轮总 Token 放大 **+97.4%**，重复率 **45.8%**（T8 达 **68.7%**）。 |
| **DEF-P0-02** | **P0** | 会话轮换/重连（`sessionRotated`）直接将 `cursor` 归零触发整窗重放 | `src/renderer/src/rooms/roomStore.ts:1216,1728-1729` | 任意一次上游会话变更导致 `finalSessionId !== requestedSessionId` 时，`sessionRotated` 置 `true`，`cursor` 立即清零，下一轮全量重放 8 条消息与完整框架/Memory。实测总字符 **+50.2%**，T8 重复率 **57.4%**。 |
| **DEF-P0-03** | **P0** | 本地会话无状态 REST 提供商存在“游标增量 + 全量历史重放”双重叠加 | `src/main/gemini/geminiClient.ts:200-204`、`src/main/qwen/qwenClient.ts:165-177`、`src/main/doubao/doubaoClient.ts:159-171` | 适配器返回本地 `sessionId` 欺骗 `roomStore` 进入有状态模式，但主进程每次 HTTP 请求把完整历史 `[...getContents(), user]` 全部重传，其中每条 `user` 均夹带重复的 `turnPrompt` 协议壳。10 次调用线上总字节放大 **6.88x**（`46,956` vs `6,824` bytes）。 |
| **DEF-P0-04** | **P0** | 跨端同步强绑定桌面进程，无独立 Hub、无持久化事件游标、重启清空幂等表 | `src/main/mobileSync/mobileSyncServer.ts:1-10,358-370,630-647,722-739,2381-2425` | `MobileSyncServer` 仅寄生于 Electron 主进程：桌面退出即全端断联；`stopListening()` 将 `syncEpoch`/`syncRevision` 归零；发送/建群/结论/决策幂等表（`sends` 等）纯内存态（2 分钟 TTL、上限 512 条），桌面重启后同 `clientMessageId` 重试会导致重复投递；补丁失序或断连重连无事件游标回放，只能触发全量快照重拉。 |
| **DEF-P1-01** | **P1** | 移动端快照硬截断为最近 60 条消息且无游标分页 API | `src/renderer/src/services/mobileSnapshotBuilder.ts:30-31` | `MAX_MESSAGES_PER_BOT = 60`、`MAX_MESSAGES_PER_ROOM = 60`，超出 60 条的历史在移动端完全不可见，且 `mobileSyncServer` 未提供按消息游标向前分页拉取接口。 |
| **DEF-P1-02** | **P1** | 有状态模式下仍每轮重复发送框架模板、短 Brief 及同轮 Brief/`[User]` 双重回显 | `src/renderer/src/rooms/model.ts:482-521,580-590` | 即使 `compactFrame = true`，每轮仍发送完整房间标题/成员/Bot ID/协议说明；`room.brief.length <= 240` 时每轮重发完整 `Human brief:`；新 Brief 首轮同时输出 `Human brief: <text>` 与 `[User] <text>` 两份相同正文。3-Bot×10 轮 `stateful` 重复开销仍占 **13.1%**（T8 单轮达 **46.1%**）。 |
| **DEF-P1-03** | **P1** | `RoomMemory` 对无前缀自然语言约束与预算溢出归档约束存在静默遗漏 | `src/renderer/src/rooms/roomMemory.ts:348-376,1166-1231`、`src/renderer/src/rooms/model.ts:575-577` | (1) `extractMessageDecisions()` 仅识别行首 `[CONSTRAINT]`/`Constraint:`/`Must`/`禁止` 等显式前缀，句中自然语言约束不会被提取；一旦被后续 Brief 替代并滚出 `recentWindow=8`，`digest` 150 字符截断即导致静默丢失（基准测试 T8–T10 中 `Natural Constraint` 降至 `false`，专用单测已复现）。(2) 紧预算下 `preselectRenderMemory()` 按 `takeNewestWithinBudget` 淘汰早期显式 `[CONSTRAINT]` 人类约束至 `archive`，而 `turnPrompt` 从未传入 `includeArchive: true`，导致早期核心约束从 Prompt 静默消失（专用单测已复现）。 |
| **DEF-P1-04** | **P1** | 群聊消息模型缺失治理字段，`retryRoomBrief` 重复追加用户消息 | `src/renderer/src/rooms/model.ts:62-80`、`src/renderer/src/rooms/roomStore.ts:1372-1396` | `RoomMessage` 缺少 `replyToId`、`threadId`、编辑 `version`/`editedAt`、`deletedAt` 以及每 Bot 可见性 ACL（`visibleToBotIds`），导致默认全成员可见、无法原地编辑/撤回；`retryRoomBrief()` 失败后直接调用 `submitBrief(id, '@' + name + ' ' + brief)` 追加第二条重复用户消息（实测产出 `@Grok @Grok ...`）。 |
| **DEF-P1-05** | **P1** | Outbox 无退避重试计数，且 `submitBrief` 会静默清空同房间其他成员的离线排队任务 | `src/main/outbox/outboxStore.ts:266-277`、`src/renderer/src/rooms/roomStore.ts:1954` | `adapter-error` 会直接暂停整个目标队列直至人工恢复，无自动重试上限/退避状态；新调用 `submitBrief()` 时无条件执行 `useOutboxStore.getState().clearRoom(id)`，清空该房间尚未开始发送的所有离线延迟轮次。 |
| **DEF-P2-01** | **P2** | `RoomMemory` 产物路径正则误把普通英文斜杠词识别为文件路径 | `src/renderer/src/rooms/roomMemory.ts:116,401-409` | 基准测试 Turn 8 真实输出中，`BARE_PATH_RE` 将正文中的 `frame/brief`、`edit/retry` 误提取为 `Artifacts & references` 列表项，占用有限的 `memoryMaxChars` 预算。 |

### 3.2 风险（Risks）

1. **跨厂商混合群聊的上下文漂移风险**：同一群聊内同时包含有状态 Bot（如 `dot`/`meta-muse`）和无状态 Bot（如 `grok`/`dsbot`）或本地重放 REST Bot（如 `gemini`/`qwen`/`doubao`）时，各成员看到的“人类历史 / 摘要 / 原始近期窗口”完全不一致，且无状态 Bot 在 T8 后丢失早期自然语言约束，极易出现结论矛盾与指令漂移。
2. **多套存储与协议割裂风险**：当前私聊（`botStore`）、本地群聊（`roomStore` + 分片 localStorage）、Peer 群聊（`peersync/room-hub.ts`）、移动端同步（`MobileSyncServer` 内存快照）各维护独立消息结构与 ID 空间，Stage 2 迁移至独立 Hub 统一消息模型时存在旧数据兼容与去重风险。
3. **长对话 Token 成本失控风险**：在 `gemini`/`qwen`/`doubao` 上进行 20+ 轮群聊时，由于 `O(N²)` 线上重放且未剥离重复协议壳，输入 Token 成本会随轮次平方级膨胀，并较早触及模型上下文上限。
4. **隐私边界越权转发风险**：由于缺少消息级 `visibleToBotIds` 权限控制与“发送前上下文透视”，群聊内任何敏感补充或引用默认对所有成员广播，不符合“禁止默认全集转发”的目标约束。

### 3.3 假设与测量边界（Assumptions）

1. **合成负载与 Token 估算假设**：本基线使用 100% 合成英文/技术混合文本并通过 `Math.ceil(chars / 4)` 估算 Token（与 `scripts/bench/room-prompt-memory.bench.test.ts:16` 保持一致）；实际各厂商 tokenizer（尤其纯中文场景，约 1.5–2 字符/Token）下真实 Token 增幅与本基线字节/字符倍率高度正相关，但绝对 Token 数会随具体模型 tokenizer 变化。
2. **延迟口径假设**：基准测试中的 `Avg Latency / P95 Latency`（~1.1–1.7ms）反映的是 BotArk 本地编排与 `turnPrompt`/`roomMemory` 组装耗时（隔离掉外部网络波动），不代表真实远端模型 TTFT/流式生成耗时；真实端到端网络延迟需在 Stage 2 接入用户授权测试账号后补充对比。
3. **REST 线上载荷模拟假设**：Test 4 基于 `geminiClient.ts:200`、`qwenClient.ts:165`、`doubaoClient.ts:159` 实证代码逻辑（`[...getContents(), user]`）构造精确的本地历史累加模型，未向外部真实 API 发起联网付费调用。

---

## 4. 脱敏载荷样本对比（Turn 8 · `@Muse` 实测原样输出）

以下两段载荷均直接采集自 `tests/benchmarks/p0-group-baseline.test.ts` 第 8 轮（`@Muse`）的实际 `adapter.sendMessage({ text })` 入参（100% 合成脱敏数据）。

### 4.1 Stateful 模式（`cursor: 8 -> 11`，`869 chars / 218 est. tokens`，0 重复历史消息字节）

```text
Collaboration room: P0 Baseline (stateful). You are @Muse.

Members: @Dot, @Grok, @Muse.

Review, revise and choose a writer as needed.

Room protocol: hand off with @ExactName or [HANDOFF] ["<botId>"] on line 1 (never with [FINAL]). Bot IDs: @Dot = "bot_dot", @Grok = "bot_grok", @Muse = "bot_muse".

Use [FINAL] on its own first line only when no teammate needs to speak and you are giving the final answer.

Human brief: Phase 3 reconnect & convergence: @Muse confirm post-reconnect recovery metrics and coordinate final sign-off with @Dot and @Grok.

[Dot] [FINAL]
Turn 7 (Dot): Phase 2 summary complete. Verified quote reference propagation, lack of in-place edit semantics, and immediate cursor=0 fallback on session rotation.
[User] Phase 3 reconnect & convergence: @Muse confirm post-reconnect recovery metrics and coordinate final sign-off with @Dot and @Grok.
```

> 观察点：仅携带 T7 与 Phase 3 新消息，无历史消息重放；但 `Collaboration room: ...` 框架与 `Human brief:` + `[User]` 双重回显仍占 `401 / 869` 字节（46.1%）。

### 4.2 Stateless 模式（`cursor: 0 -> 0`，`3,656 chars / 914 est. tokens`，**4.21x 体积，68.7% 重复字节**）

```text
Collaboration room: P0 Baseline (stateless). You are @Muse.

Members: @Dot, @Grok, @Muse.

Review, revise and choose a writer as needed.

To ask a teammate to speak next, use @ExactName in your request or put [HANDOFF] ["<botId>"] on the first line. Do not start with [FINAL] when handing off. [FINAL] immediately ends the round and prevents @mentions from being delivered. Bot IDs: @Dot = "bot_dot", @Grok = "bot_grok", @Muse = "bot_muse".

Use [FINAL] on its own first line only when no teammate needs to speak anymore and you are giving the final answer to the user.

Human brief: Phase 3 reconnect & convergence: @Muse confirm post-reconnect recovery metrics and coordinate final sign-off with @Dot and @Grok.

Room memory (earlier context):

Human decisions & constraints:
- [User] Keep p95 sync latency under 200ms and never push directly to main.

Artifacts & references:
- RFC-P0-sync.md · Dot
- frame/brief · Grok
- roomMemory.ts · Muse
- mobileSnapshotBuilder.ts · Muse
- edit/retry · User
- roomStore.ts · Muse

Earlier turns (10 turns folded):
- #1 User: [CONSTRAINT] Keep p95 sync latency under 200ms and never push directly to main. — Synthetic fixtures must stay backward compa…
- #2 Dot: Turn 1 (Dot): Audited room prompt framing and cursor lifecycle. Observed that stateless or rotated sessions reset cursor to 0… → 1 handoff

[Grok] Turn 2 (Grok): Measured token amplification when recentWindow=8 replays full transcripts. Each repeated message adds ~420 bytes of redundant context plus full collaboration frame boilerplate (~510 bytes). [DECISION] Track message-body duplicate bytes separately from frame/brief overhead bytes. @Muse please cross-check memory folding and mobile snapshot truncation.
[Muse] Turn 3 (Muse): Checked roomMemory.ts extraction rules and mobileSnapshotBuilder.ts caps. Confirmed MAX_MESSAGES_PER_ROOM=60 truncates older room history on mobile sync, while roomMemory only extracts prefixed constraint lines. Unprefixed constraints risk falling out of the 8-message window. @Dot please consolidate Phase 1 findings.
[Dot] [FINAL]
Turn 4 (Dot): Phase 1 summary complete. Confirmed three baseline pain points: (1) cursor=0 replay when sessionId is missing or rotated, (2) frame and short-brief repetition even on stateful turns, and (3) mobile snapshot 60-message window cap without cursor pagination.
[User] Phase 2 follow-up (revised requirement): @Grok incorporate quote references and check how edit/retry and session rotation impact duplicate payload bytes.

[Reference: Quote @Muse Turn 3]
Confirmed MAX_MESSAGES_PER_ROOM=60 truncates older room history on mobile sync, while roomMemory only extracts prefixed constraint lines.
[Grok] Turn 5 (Grok): Reviewing the quoted Phase 1 note and revised acceptance scope. Verified that RoomMessage lacks replyToId, edit version, and per-bot visibility ACL fields; follow-up edits append a new brief message. In stateless mode, every Phase 2 turn re-transmits Phase 1 messages verbatim. @Muse please evaluate reconnect and session rotation.
[Muse] Turn 6 (Muse): Audited session rotation handling in roomStore.ts lines 1216 and 1728. When finalSessionId !== requestedSessionId, sessionRotated flips true and resets cursor to 0, re-seeding full framing, brief, memory, and up to 8 recent messages. @Dot please verify outbox interaction during disconnect.
[Dot] [FINAL]
Turn 7 (Dot): Phase 2 summary complete. Verified quote reference propagation, lack of in-place edit semantics, and immediate cursor=0 fallback on session rotation.
[User] Phase 3 reconnect & convergence: @Muse confirm post-reconnect recovery metrics and coordinate final sign-off with @Dot and @Grok.
```

> 观察点：
> 1. `@Muse` 自己在 Turn 3 与 Turn 6 的发言以及 Turn 2/4/5/7 全部被原样重发；
> 2. `#1 User` 末尾的无前缀自然语言约束在 `Earlier turns` 摘要中被截断为 `Synthetic fixtures must stay backward compa…`，完整约束内容已丢失；
> 3. `Artifacts & references` 中出现了误匹配的非路径词 `frame/brief` 与 `edit/retry`。

---

## 5. Stage 2 改造对照验收门槛（After vs Before 基准目标）

后续上下文编译器（`RHEA-615` 协议 + Stage 2 集成）与独立 Hub 上线后，应在**同一套 3-Bot × 10 轮场景**上复跑并对比以下基线：

1. **有状态持久会话**：保持 `Dup Msg Bytes = 0`，将 `Dup Frame/Brief Bytes` 从 `1,994` bytes（13.1%）显著压低，并消除同轮 `Human brief:` 与 `[User]` 双重回显；
2. **无状态 / 会话轮换路径**：通过上下文编译器按预算结构化重建 + 稳定前缀缓存，将重复历史字节数相对基线（`13,833` bytes / 45.8%）大幅压降，并消除 `gemini`/`qwen`/`doubao` 的 `6.88x` 线上协议壳二次叠加；
3. **约束零静默遗漏**：显式约束与人工确认约束在紧预算与超过 `recentWindow` 后遗漏率为 `0%`（可追溯原消息 ID，不允许静默丢弃至未注入的 `archive`）；
4. **跨端与幂等**：独立 Hub 提供持久化事件流、游标分页（消除 60 条硬截断）与跨重启持久化 `clientMessageId` 幂等去重。
