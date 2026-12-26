# BotArk P0 移动端同版能力差异矩阵、原生复用边界与安全接入审计

- **冻结源码基线**：`https://github.com/lthero-big/botark` `main` Commit `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`（`package.json` v0.27.0，`ios/BotArk/project.yml` v0.27.0，Android P1 parity `#311`）
- **关联任务**：父任务 RHEA-621（BotArk 移动端完整体验改造与安全接入） / 本子任务 RHEA-624；协同对齐 RHEA-614 / RHEA-615（独立 Hub 与安全契约）、RHEA-616（移动端交互原型）、RHEA-620（桌面通用组件）
- **审计原则**：所有现状结论严格绑定冻结基线源码 `file:line` 证据，明确区分**已核实事实**、**用户观察的真实边界**、**安全缺口/架构风险**与**需人类确认的高风险决策点**；不将未核实能力误报为缺失，不盲目重写现有原生客户端，不虚构配额数字，不泄露原始凭据/密钥。

---

## 1. 核心发现摘要与用户反馈事实核实

用户在 RHEA-621 中的直观观察是：**“手机端目前难以独立收发消息、主要依赖局域网桌面同步，桌面端有的调度、配额、实例、账号及管理能力在手机端明显缺失”**。

经对冻结基线 `41c02d01`（v0.27.0）的 Desktop、Android（Kotlin/Compose）和 iOS（SwiftUI）源码逐项核实，结论如下：

### 1.1 事实边界：哪些能力已存在（不可误报为缺失）

1. **并非完全无法在桌面离线时收发，但“原生跨网独立收发”仅限极少数路径**：
   - **Hermes 脱机直连（双端已实现）**：Android `DirectHermesClient.kt:67-365` 与 iOS `DirectHermesClient.swift:55-363` 均支持在桌面离线时直接以 SSE 调用 Hermes `/api/sessions/:id/chat/stream`（失败回退 `/v1/chat/completions`），并处理工具调用流与 Hermes 命令审批（`BotArkViewModel.kt:750-805`、`BotArkStore.swift:752-812`）。
   - **Standalone WebView 独立登录（双端已实现）**：Android `StandaloneWebScreen.kt:85-473` 与 iOS `StandaloneBotWebView.swift:9-340` 均允许在手机端添加 6 个 Web 平台（Antigravity、Meta Muse、Grok、Dot、Hark、Cue，见 `SyncProtocol.kt:130-134`）并在内嵌 WebView 中独立登录对话。但这是**割裂的网页容器**，无法纳入统一原生消息流、无法离线缓存搜索、无法参与协作群或跨 Bot 委派。
2. **Android 与 iOS 在 v0.27.0 已补齐多项 P1 伴侣能力（但全部强依赖局域网桌面桥接）**：
   - **协作群（Rooms）**：双端已实现群聊列表、收发、流式回复、任务进度、分支溯源（`branchOrigin`）、发送结论回主群（`sendConclusion`）、群记忆/预算检查（`memory`/`promptBudget`）、在手机端创建新协作群（`CreateRoomSheet`，依赖桌面回显 `room-create-v1`）（`RoomsScreen.kt`、`RoomsView.swift`、`BotArkViewModel.kt:808-996`、`BotArkStore.swift:847-1002`）。
   - **统一决策与审批收件箱（Decision Inbox / Approvals）**：双端已支持 `decisions-v1` 统一决策卡片、多选项快捷回复、`ds-bot-secret` 掩码写只密钥输入（`secret-input-v1`）、Mini App 安装/更新权限与代码预览审批、Dispatch MCP / Password Vault / Peer Sync 内部审批（`ApprovalsScreen.kt`、`ApprovalsView.swift`、`BotArkViewModel.kt:1032-1129`、`BotArkStore.swift:1126-1208`）。
   - **Live Runs 运行监控与中止**：双端已接入 `live-runs-v1`，展示进行中 Bot/群聊运行与卡住态，并支持中止运行（`LiveRunsSection.kt`、`LiveRunsSection.swift`、`DesktopBridgeClient.kt:460-489`、`DesktopBridgeClient.swift:662-685`）。
   - **提示词模板 `/` 补全与对话导出**：双端均支持拉取桌面提示词模板并变量填充、以及导出 Bot/群聊 Markdown/JSON 对话（`PromptTemplateSlashPopup.kt`、`PromptTemplateViews.swift`、`TranscriptExportMenu.kt`、`TranscriptExportSupport.swift`）。
   - **增量补丁同步与断线重连**：双端均实现 `snapshot-patch-v1` 增量补丁同步、`(epoch, revision)` 连续性校验与指数退避重连（`ReconnectBackoffPolicy.kt:11-75`、`BotArkStore.swift:28-107`）。

### 1.2 事实确认：用户反馈中确实成立的核心短板

1. **绝大多数平台与全部协作群强依赖局域网/Tailscale 桌面在线**：
   - 除 Hermes 直连与内嵌 WebView 外，其余同步过来的 Bot（Muse、Grok、Dot、Hark、Cue、Antigravity、Orca、DS Bot、Qwen、Doubao、Today、Gemini 等）以及全部协作群、审批、Live Runs、导出均走 `MobileSyncServer`（Electron 主进程内置 HTTP/WS 桥接，`mobileSyncServer.ts:363-440`）。桌面休眠或断网后，手机发送立即标记 `failed`（`BotArkViewModel.kt:797`、`BotArkStore.swift:810`），且**无持久化离线发送队列**（`SecureVault.kt:70` 与 `BotArkStore.swift:1456` 明确剥离 `withoutLocalRelayMessages`）。
2. **原生聊天软件基础体验仍有明显缺口**：
   - 手机端快照被硬截断为每个 Bot / 群聊仅最近 60 条消息（`mobileSnapshotBuilder.ts:28-29`），**无历史分页拉取**。
   - 双端**无消息搜索**（桌面有 `TranscriptSearchBar.tsx` + `Sidebar.tsx:127` 全局搜索）、**无消息引用回复**（桌面有 `MessageBubble.tsx:1038-1062` `quoteReplyMessage`）、**无消息编辑/撤回**（三端均缺）、**无失败消息一键重试**、**无会话未读计数**（仅有审批徽标 `inboxBadgeCount`）、**无 Bot 好友目录与跨 Bot 私聊委派**。
3. **桌面管理能力在移动端大面积缺失**：
   - **定时调度（Schedules）**：桌面有完整定时任务 CRUD/Cron/历史/手动触发（`src/shared/schedules.ts`、`SchedulesSettingsSection.tsx`），Android/iOS **完全缺失**。
   - **配额与使用量（Quota / Usage）**：桌面支持 `meta-muse`、`antigravity`、`dot` 三平台真实配额监控与切号推荐（`quotaOverview.ts:57`、`QuotaOverviewStrip.tsx`、`AccountQuotaHint.tsx`），Android/iOS **完全缺失**。
   - **平台账号/实例/连接健康管理**：桌面支持 14 个平台账号增删改/切号/重连/状态诊断（`settingsTabs.ts:10-25`、`SettingsView.tsx:89-99`），手机端仅能查看已配对桌面桥接状态与本地独立 Hermes/WebView，**无法查看或操作桌面各平台实例连接、重连或切换账号**。
   - **桌面级安全与扩展管理**：Password Vault、Dispatch MCP、Peer Sync、Proxy Pool、General & Security 设置等仅在桌面存在。
4. **现有移动同步存在多处发布阻断级安全缺陷（详见第 4 节）**：
   - 全链路明文 `http://` / `ws://`（无 TLS）、WebSocket URL Query 明文携带永久有效的 `deviceToken`、Android `usesCleartextTraffic="true"` 与 iOS `NSAllowsArbitraryLoads=true` 全局放开、Android `SecureVault` 异常静默降级为明文 `SharedPreferences`、本地对话缓存明文落盘（Android）、单密码哈希 KDF、无速率限制、无请求防重放窗口、无细粒度服务端资源鉴权。

---

## 2. 同版（v0.27.0）Desktop vs Android vs iOS 全量能力差异与分级矩阵

> 分级标准（遵循原生移动体验，不照搬桌面后台菜单）：
> - **P0（打开即用的核心聊天与跨网独立收发）**：启动即会话列表、私聊/群聊、Bot 通讯录与委派、跨网经 Hub 独立收发与流式、引用/重试/离线队列、搜索/未读/通知、受信设备安全接入。
> - **P1（高频移动管理、审批、实例与设备健康）**：统一审批/决策、Live Runs 监控与中止、平台实例/节点健康与只读配额、高频调度开关与运行状态、已配对设备查看与远程吊销。
> - **P2（低频桌面管理或无公开 API 时的显式只读/不支持降级）**：完整 Cron 编辑器、代理池、本地 Credential Vault 主库管理、Dispatch MCP/Tunnel 配置、多账号 OAuth/Cookie 登录抓取、完整本地系统设置（桌面专属或无公开 API 时必须显式展示只读/不支持，不伪造数据、不泄露密钥）。

| 能力域 | 具体能力项 | Desktop (v0.27.0) 源码证据 | Android (v0.27.0) 源码证据 | iOS (v0.27.0) 源码证据 | 移动分级 | 改造策略与降级规则 |
|---|---|---|---|---|---|---|
| **1. 账户与 Standalone Bot** | 14 平台账号新增/登录/多账号切换 | 完整支持 14 平台独立面板与 AccountSwitcher（`settingsTabs.ts:10-25`、`AccountSwitcher.tsx`） | 仅支持添加独立 Hermes 直连与 6 平台 WebView（`SyncProtocol.kt:130-134`、`BotArkViewModel.kt:611-690`）；无法管理桌面同步账号 | 与 Android 一致：独立 Hermes + 6 平台 `WKWebView`（`BotArkStore.swift:617-704`） | **P1/P2** | P1 展示只读账号健康与切号（经 Hub 授权接口）；OAuth/Cookie 抓取保留在桌面端或设备本地（P2），绝不上传原始 Cookie/密钥 |
| | Standalone WebView Cookie 隔离与清理 | Electron 独立 partition（`webContentsViewManager.ts`） | **缺隔离**：共用全局 `CookieManager.getInstance()`，移除 Bot 时不清理 Cookie（`StandaloneWebScreen.kt:283-286`、`BotArkViewModel.kt:692-706`） | **已隔离**：iOS 17+ 按 `botId` 独立 `WKWebsiteDataStore(forIdentifier:)`，移除时删除（`StandaloneBotWebView.swift:99,243`） | **P0（安全）** | Android 必须补齐注销/删除时 Cookie 与 WebStorage 清理，避免多账号串登 |
| **2. 平台实例连接** | 14 平台同步覆盖与能力协商 | 发出全部 14 平台，按 `orca-platform-v1` / `extended-platforms-v1` 过滤（`mobileSnapshotBuilder.ts:199`、`mobileSyncServer.ts:1066-1097`） | 枚举覆盖全部 14 平台并声明两项能力（`SyncProtocol.kt:19-74,734-743`） | 枚举覆盖全部 14 平台并声明两项能力（`DesktopBridgeClient.swift:179-189`） | **P0** | 保留协议能力协商机制，扩展到独立 Hub 节点能力声明（云端可执行 vs 仅桌面节点可执行） |
| | 实例在线状态、错误详情、重连控制 | 可单账号/批量重连与查看详细状态（`SettingsView.tsx:74-86`） | 仅能被动展示 `SyncedAccount.status` 圆点，**无法触发单平台实例重连**（`BotArkViewModel.kt:162-171`） | 与 Android 一致，仅被动展示状态（`BotArkStore.swift:380-388`） | **P1** | P1 增加“节点与实例健康”紧凑抽屉：区分 Hub 在线、桌面节点在线、各平台连接状态；无控制权限时 `read_only` |
| | Proxy Pool（代理池管理） | 完整代理池增删测活（`ProxyPoolSection.tsx`、`src/shared/proxyPool.ts`） | 无 | 无 | **P2** | 低频网络运维功能，移动端显式降级为“请在桌面端配置”（`unsupported`） |
| **3. Agent 与私聊 / 群聊** | 会话列表与分组/置顶/平台筛选 | 侧边栏分组、置顶、折叠、工作区画布（`Sidebar.tsx`、`WorkspaceCanvas.tsx`） | 启动即 `BotListScreen`：置顶、分组、平台过滤 Chip（`BotListScreen.kt:185-282,490-515`） | 启动即 `BotListView`：置顶、分组、平台过滤（`BotListView.swift`） | **P0** | 演进为成熟聊天软件式“统一会话列表”（置顶 + 最近活跃排序 + 未读数 + 在线/节点徽标） |
| | 协作群（Rooms）查看/发消息/创建/停止 | 完整群聊、任务进度、分支（`branchRoom`）、总结回传、记忆与预算（`roomStore.ts:792-850`） | 已支持列表、聊天、创建群、停止、任务进度、记忆查看、分支溯源与发送结论回主群（`RoomsScreen.kt`、`BotArkViewModel.kt:808-996`）；**不支持从手机端发起新建分支**；桌面离线不可发 | 与 Android 对齐（`RoomsView.swift:109-1395`、`BotArkStore.swift:847-1020`）；同样**不支持手机端发起分支**，桌面离线不可发 | **P0** | 接入独立 Hub 后，云端 Bot 参与的群聊在桌面离线时可独立推进；含本地节点 Bot 时显式标注节点状态 |
| | Bot 好友通讯录与跨 Bot 私聊委派 | 尚未落地独立 Hub 跨 Bot 委派（处于 P0/P1 架构期） | 无（仅按平台分组列表） | 无 | **P0** | 对齐 Project Overview：原生提供“好友/能力目录 + 私聊内委派状态卡片 + 可展开原始来源”，绝不伪装目标 Bot 回复 |
| **4. 消息生命周期与聊天体验** | 私聊消息收发与流式回复（含工具调用） | 完整流式、工具进度、Markdown/KaTeX、媒体渲染（`ChatArea.tsx`、`MessageBubble.tsx`） | 桌面在线经 HTTP/WS 桥接流式收发；桌面离线仅 Hermes 直连 SSE 可用（`BotArkViewModel.kt:708-805`、`ChatScreen.kt:142-460`） | 与 Android 对齐（`BotArkStore.swift:708-815`、`ChatView.swift`） | **P0** | 接入独立 Hub 实现跨网独立收发；区分云端 Bot（直达 Hub）与本地节点 Bot（桌面离线显式提示/排队） |
| | 附件发送与预览 | 拖拽/粘贴多类型文件与媒体预览（`attachmentDraft.ts`、`MediaPreview.tsx`） | 支持最多 4 个图片/视频/文件转 dataUrl 经桌面桥接发送；**桌面离线禁用**（`ChatScreen.kt:237-265`、`BotArkViewModel.kt:744-748`） | 支持 `PhotosPicker` 发送图片/视频；**桌面离线禁用**（`BotArkStore.swift:398-401,745-748`、`ChatView.swift`） | **P0** | 迁移到 Hub 受权附件上传/按引用拉取，不把大 Base64 内联塞进全量快照（规避当前 16 MiB WS 帧与 OOM 风险） |
| | 消息引用回复（Quote / Reply） | 支持单条消息引用回复（`MessageBubble.tsx:1038-1062,1278-1298`） | **缺失**（仅能只读展示群消息的 `references` 附件，`SyncProtocol.kt:445-448`） | **缺失**（仅只读展示 `RoomMessageReferencesView`，`RoomsView.swift:1164-1185`） | **P0** | P0 在私聊与群聊协议及原生手势中补齐 `replyToMessageId` / 引用预览，纳入上下文增量编译 |
| | 消息编辑 / 删除 / 撤回 | **缺失**（当前仅支持新建会话与单向追加） | **缺失** | **缺失** | **P0** | 随 Hub 统一消息模型（版本/撤回/墓碑事件）在三端同步落地 |
| | 会话内搜索 & 全局搜索 | 支持会话内搜索（`TranscriptSearchBar.tsx:14-95`）与命令面板全局搜索（`Sidebar.tsx:127`） | **缺失**（无搜索栏与消息检索） | **缺失**（无 `.searchable` 或消息检索） | **P0** | P0 补齐本地缓存快速搜索 + Hub 服务端分页检索 |
| | 未读计数 & 通知 | 桌面通知策略可配置（`NotificationSettingsCard.tsx`、`src/shared/notifications.ts`） | 有本地通知去重与可见界面抑制（`LocalNotificationPlanner.kt:49-346`），但仅在 App 存活连接 WS 时触发、**无推送通道、无每个会话未读红点** | 有本地通知（`BotArkStore.swift:1274,1294,1360`），**无前台可见界面抑制**（对比 Android 更弱）、**无 APNs、无单会话未读计数** | **P0** | P0 补齐基于 Hub 游标的跨端已读/未读计数，并统一前台抑制与后台通知策略 |
| | 离线队列 & 失败重试 | 桌面端具备 `src/shared/outbox.ts` 幂等发件箱 | **无持久化离线队列**（`SecureVault.kt:70` 剥离本地中继消息）；失败气泡无一键重试按钮（`BotArkViewModel.kt:735-739`） | **无持久化离线队列**（`BotArkStore.swift:1456`）；失败气泡无一键重试按钮（`BotArkStore.swift:734-739`） | **P0** | P0 引入持久化离线发件箱（参考 `src/shared/mobileClient/sessionGuard.ts`），复用同一 `idempotencyKey` 断网重连去重重发 |
| | 历史消息分页（突破 60 条上限） | 桌面持有完整本地会话历史 | **受限于 60 条尾截断**（`mobileSnapshotBuilder.ts:28-29`），无法上拉加载更早历史 | 同左（60 条硬截断） | **P0** | 迁移到 Hub 后改用 `cursor` 增量拉取与按需分页 |
| | 提示词模板 `/` 补全 | 完整库管理（增删改）与 `/` 唤起（`PromptLibraryDialog.tsx`、`PromptSlashMenu.tsx`） | 只读拉取与 `/` 补全+变量填充（`PromptTemplateSlashPopup.kt`、`BotArkViewModel.kt:889-904`） | 只读拉取与 `/` 补全+变量填充（`PromptTemplateViews.swift`、`BotArkStore.swift:1049-1059`） | **P1** | 复用现有只读拉取与弹窗；模板增删改保留 P2/桌面或后续扩展 |
| **5. 调度与 LiveRuns** | Live Runs 实时监控与中止 | 完整面板：阶段、卡住检测、中止、重试、跳转、配额卡住提示（`LiveRunsPanel.tsx:327-445`） | 已展示活跃/卡住运行并支持停止与跳转 Bot/群（`LiveRunsSection.kt`、`BotArkViewModel.kt:853-887`）；**无重试与配额原因提示** | 与 Android 对齐（`LiveRunsSection.swift`、`BotArkStore.swift:1022-1041`） | **P1** | 复用现有 `LiveRunsSection`，接入 Hub 事件流后在桌面离线时保留云端任务状态、本地运行标注节点离线 |
| | 定时调度（Schedules / Cron） | 完整定时任务 CRUD、Cron/周期/一次性、漏跑策略、执行历史、Run Now（`src/shared/schedules.ts`、`SchedulesSettingsSection.tsx`） | **完全缺失**（`mobileSyncServer.ts` 未暴露任何 schedule 接口） | **完全缺失** | **P1（列表/开关/手动触发）/ P2（复杂 Cron 编辑）** | P1 在移动管理页支持查看计划列表、启停开关、执行历史与“立即运行”（需写权限/确认）；无 Hub API 时显式显示 `desktop_offline_degraded` 或 `unsupported` |
| **6. 配额与使用量** | 账号配额 / 速率限制 / 切号建议 | 仅 `meta-muse`、`antigravity`、`dot` 有真实配额 API，其余显式 `unknown`；明确注释 *"never guess remaining usage"*（`quotaOverview.ts:57`、`quotaSnapshotStore.ts:96`、`QuotaOverviewStrip.tsx`） | **完全缺失**（快照结构 `MobileWorkspaceSnapshot` 无 quota 字段） | **完全缺失** | **P1（只读真实数据） / P2（无公开 API 显式未知）** | 仅展示 provider 真实返回的配额与重置时间；其余 11 个平台或接口不可达时**严格显示“暂无官方额度接口/未知”**，严禁伪造百分比或估算余额 |
| **7. 审批（Approvals）** | 工具/命令审批 & 统一 Decision Inbox | 聚合 adapter 审批 + Dispatch MCP + Mini App + Credential Vault + DS Bot Secret + Peer Sync（`mobileSyncBridge.ts:90-96,125-140`） | 已支持统一 Decision Inbox、多选项、Mini App 代码预览、DS Bot 掩码密钥提交（`ApprovalsScreen.kt`、`BotArkViewModel.kt:1032-1129`）；桌面离线仅 Hermes 直连审批可用 | 与 Android 完全对齐（`ApprovalsView.swift`、`BotArkStore.swift:1126-1208`） | **P1** | 复用现有审批 UI，迁移到 Hub 后要求服务端校验审批归属、防重放与审批留痕；高风险写操作保持显式确认 |
| **8. 设备配对与同步** | 配对与跨网络同步 | 仅局域网/Tailscale 明文 HTTP/WS 桥接 + `.botark-sync` AirDrop 离线加密包 + Peer Sync（`mobileSyncServer.ts`、`MobileSyncSettingsPanel.tsx`） | 支持扫码/`botark://pair` 深链、局域网多 IP 探测、离线包导入、解绑、清空缓存（`SyncSettingsScreen.kt`、`MainActivity.kt:142-145`） | 与 Android 对齐（`SyncSettingsView.swift`、`BotArkStore.swift:441-598`） | **P0** | 升级为独立 Hub HTTPS/WSS 受信设备注册与短期凭证轮换；保留局域网/离线包作为降级迁移路径（禁止公网暴露旧 HTTP 桥） |
| | 已配对设备列表与远程吊销 | 桌面端可查看所有已配对设备并逐个或全部吊销（`mobileSyncServer.ts:466-483`、`MobileSyncSettingsPanel.tsx:108-112`） | **仅能查看当前配对的 1 台桌面并本地解绑**，无多设备列表、无主动通知服务端吊销（`BotArkViewModel.kt:552-586`） | 同左（`BotArkStore.swift:542-575`） | **P1** | 接入 Hub 后支持查看本账号下所有受信设备/桌面节点状态，并支持经二次确认远程吊销丢失设备 |
| **9. 设置与导出** | 对话记录导出（Markdown / JSON） | 完整白名单导出与分享（`TranscriptExportMenu.tsx`、`ShareConversationDialog.tsx`） | 支持经桌面渲染导出并调用系统分享/复制（`TranscriptExportMenu.kt`、`TranscriptShare.kt`）；桌面离线不可用 | 支持经桌面导出并系统分享（`TranscriptExportSupport.swift`）；桌面离线不可用 | **P1** | 接入 Hub 后支持直接从 Hub 或本地缓存导出已同步消息，不依赖桌面在线 |
| | 密码库（Credential Vault）& MCP/Tunnel & 常规安全设置 | 完整管理面板（`CredentialVaultSettingsPanel.tsx`、`DispatchMcpSettingsPanel.tsx`、`McpSettingsSection.tsx`、`GeneralSettingsSection.tsx`） | 仅能在 Sync 页看到 Hermes Keystore 列表与清空缓存（`SyncSettingsScreen.kt:350-427`），无主题/语言/通知/MCP/Vault 设置 | 同左（`SyncSettingsView.swift:269-340`） | **P2** | 移动端增加轻量基础设置（外观/通知/安全锁/本地存储清理）；Vault 明文密钥与 MCP Tunnel 管理严禁在移动端直接暴露或明文回显 |

---

## 3. 原生客户端可复用资产 vs 必须重构项清单

根据 RHEA-621 原则（**优先利用现有原生客户端，调研后再确定必要重构，不盲目重写**），Android（Kotlin/Compose）与 iOS（SwiftUI）在 v0.27.0 已有相当成熟的原生 UI 与状态底座，应按以下边界精准改造：

### 3.1 Android（`android/BotArk/`，Kotlin + Jetpack Compose）

| 分类 | 模块 / 文件 | 评估与复用/重构策略 |
|---|---|---|
| **高价值可复用** | `service/ReconnectBackoffPolicy.kt` | 纯 Kotlin 指数退避（3s→30s ±20% jitter + 30s 稳定窗口），与传输层解耦，**直接复用于 Hub WSS 重连**。 |
| | `service/LocalNotificationPlanner.kt` & `NotificationNavReducer.kt` | 纯逻辑通知去重、前台可见页抑制与深链导航归约，**直接复用**，仅需补充未读计数与推送事件输入源。 |
| | `service/SyncCrypto.kt` | 标准 AES-256-GCM 加解密（兼容 Node/CryptoKit），**复用于本地加密缓存与离线包/端到端负载**。 |
| | `ui/screens/ApprovalsScreen.kt`、`ui/components/LiveRunsSection.kt`、`PromptTemplateSlashPopup.kt`、`TranscriptExportMenu.kt` | 原生 Compose 组件已完整覆盖决策卡片、掩码密钥输入、Mini App 预览、Live Runs 与模板补全，**复用 UI 层，仅替换数据契约绑定**。 |
| | `ui/screens/BotListScreen.kt`、`ChatScreen.kt`、`RoomsScreen.kt` | 视觉体系（`ArkTheme.kt`）与基础对话交互成熟，**渐进增强**（补充搜索栏、未读红点、引用气泡、失败重试、节点离线提示条），不推倒重写。 |
| **必须重构（阻断项）** | `service/DesktopBridgeClient.kt` | 当前硬编码 `http://` / `ws://` 与 `?token=` Query 认证（`:190-204`）。**必须抽象 `MobileTransportClient` 接口**：新增 `HubApiClient`（强制 HTTPS/WSS + `Authorization` Header / 首帧鉴权 + 短期 Token 刷新 + 幂等键与防重放头），将旧 LAN Bridge 降级为受控本地配对/局域网兼容模式。 |
| | `service/SecureVault.kt` | 存在**致命降级**：Keystore 异常时静默回退明文 `botark_vault_fallback`（`:37-39`），且 `workspace-cache.json` 明文落盘（`:40-41,69-74`）。**必须移除明文回退**（fail-closed）并补齐存量迁移与自救流：1）升级冷启一次性清理存量 `deleteSharedPreferences("botark_vault_fallback")` 与明文 `workspace-cache.json`；2）针对 `androidx.security:security-crypto:1.1.0-alpha06` 已知的 `AEADBadTagException` 损坏场景提供“重置密钥库并重新配对”自救流；3）中长期评估迁移至 Android Keystore + Google Tink / 原生 AES-GCM，并用主密钥加密本地会话缓存与离线发件箱。 |
| | `AndroidManifest.xml` | 移去全局 `android:usesCleartextTraffic="true"`（`:19`），改为 `network_security_config.xml` 默认强制 HTTPS，并在 OkHttp 层显式配置 `ConnectionSpec.Builder(ConnectionSpec.RESTRICTED_TLS).tlsVersions(TlsVersion.TLS_1_3).build()`（仅隔离开发/本机环回按需显式配置）。 |
| | `viewmodel/BotArkViewModel.kt` | 当前把 `isDesktopReachable` 设为除 Hermes 外所有能力的发送前提（`:173-177,735-798`），且无持久化离线队列。**必须解耦为双在线态**：`hubConnectionState`（云端 Bot/群聊/同步）与 `desktopNodeState`（本地执行节点能力），接入持久化 Outbox（含 `in_flight` 防并发双发与 `device_revoked` 即时中断清空）。 |
| | `ui/screens/StandaloneWebScreen.kt` | 移除全局共享 Cookie 风险与 `MIXED_CONTENT_COMPATIBILITY_MODE`（`:283-294`）：引入 `androidx.webkit` `ProfileStore`（兼容 Android WebView 119+）实现按 `botId` 独立 Profile 隔离；**低于 WebView 119 的设备必须显式提示“共享容器 / 仅支持全清”，严禁虚假宣称已按 `botId` 隔离**，并在移除独立 Bot 或整机清理时显式清理 Cookie 与 DOM Storage。 |

### 3.2 iOS（`ios/BotArk/`，SwiftUI + Swift Concurrency）

| 分类 | 模块 / 文件 | 评估与复用/重构策略 |
|---|---|---|
| **高价值可复用** | `Services/SyncCrypto.swift` | 基于 Apple `CryptoKit` 的 AES-256-GCM 与 SHA-256 指纹实现，**直接复用**。 |
| | `Views/StandaloneBotWebView.swift` | 已实现 iOS 17+ 按 `botId` 隔离 `WKWebsiteDataStore(forIdentifier:)` 及删除时清理（`:99,243`），**直接复用**（仅需在 `wipeAllLocalData` 中补齐清理全部独立 Bot 的 data store）。 |
| | `Services/BotArkStore.swift` 内 `ReconnectBackoffPolicy`、`Models/PromptTemplateEngine.swift` | 退避策略与模板引擎逻辑干净且已有单元测试基础，**直接复用**。 |
| | `Views/ApprovalsView.swift`、`LiveRunsSection.swift`、`PromptTemplateViews.swift`、`RoomsView.swift`、`ChatView.swift` | 原生 SwiftUI 交互与动画完整，**复用并渐进增强**（补搜索、未读、引用、失败重试、前台通知抑制）。 |
| **必须重构（阻断项）** | `Services/KeychainStore.swift` | **不可直接复用（必须重构）**：尽管真机使用了 `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`（`:27`），但 `save(...)` 在真机分支 `_ = status` **静默吞掉 `SecItemAdd` 返回的 `OSStatus` 错误且返回 `Void`**（`:28-35`）。在短期凭证 + 单次 Refresh Token 轮换模式下，静默写盘失败会导致客户端丢弃新 Refresh Token 并重试旧 Token，从而误触发服务端防重用吊销。**必须重构为 `throws` 接口并校验 `errSecSuccess`**，确保新 Refresh Token 确认落盘成功后再消费/替换内存态旧 Token。 |
| | `Services/DesktopBridgeClient.swift` | 硬编码 `http://` / `ws://` 与 `?token=`（`:322-785`）。**必须新增基于 `DesktopBridgeServing` 协议的 `HubApiClient`**，配置 `URLSessionConfiguration.tlsMinimumSupportedProtocolVersion = .TLSv13`，强制 HTTPS/WSS、标准 TLS 校验、单飞 Refresh 轮换与 `Idempotency-Key` / 防重放头。 |
| | `Resources/Info.plist` & `project.yml` | 存在 `NSAllowsArbitraryLoads = true`（`Info.plist:33`、`project.yml:47`），彻底关闭了 iOS ATS 保护。**必须删除 `NSAllowsArbitraryLoads`**，仅在确需局域网兼容模式时保留受控 `NSAllowsLocalNetworking`。 |
| | `Services/BotArkStore.swift` | 1）解耦 `connectionState` 为 Hub 连接态 + 桌面节点态，引入持久化离线发件箱；2）补齐类似 Android `LocalNotificationPlanner` 的前台界面抑制；3）`wipeAllLocalData()`（`:544-553`）同步清除 `WKWebsiteDataStore` 中所有独立 Bot Cookie；4）在 `unpairDesktop()`（`:515-542`）/ 设备撤销时支持服务端吊销调用。 |

### 3.3 迁移与架构风险

1. **双轨过渡期数据一致性风险**：在桌面完全接入独立 Hub 前，若旧版局域网同步与新版 Hub 同步同时开启，可能导致同一消息出现两套 ID（`desktop` 本地 ID 与 `hub` 事件 ID）。**缓解措施**：以 Hub 为权威事件序，客户端按 `clientMessageId` / `idempotencyKey` 做去重合并，并禁止同一会话同时双写两个上游。
2. **Android / iOS 能力漂移风险**：两套原生代码库独立维护逻辑（如当前 iOS 缺前台通知抑制、Android 缺 WebView Cookie 隔离）。**缓解措施**：通过 `src/shared/mobileClient/` 冻结声明式能力矩阵与安全状态机契约 + 确定性 JSON/Vitest 测试向量，后续 Android/iOS 原生层严格按同一契约对齐。

---

## 4. 现有移动同步安全审计与 Hub 安全契约对齐清单

### 4.1 现状安全审计（冻结基线 `41c02d01`）

| 审计维度 | 现状源码证据 | 风险等级 | 详细缺口分析 |
|---|---|---|---|
| **1. 传输层 TLS/HTTPS** | `mobileSyncServer.ts:363-366,429`（明文 `node:http` 监听 `0.0.0.0`）；`DesktopBridgeClient.kt:190-204`、`DesktopBridgeClient.swift:322,785`（硬编码 `http://` / `ws://`）；`AndroidManifest.xml:19`（`usesCleartextTraffic="true"`）；`Info.plist:33`（`NSAllowsArbitraryLoads=true`）；`DirectHermesClient.kt:85` / `.swift:64`（无协议头默认补 `http://`） | **严重（Blocker）** | 除 `directCredentialsEnc` 与离线包外，所有实时聊天内容、附件、`deviceToken`、审批与 **DS Bot `secretValue`**（`mobileSyncServer.ts:956-988`）均在局域网/Tailscale 上明文 HTTP/WS 传输。在公共 Wi-Fi 或被 ARP/MITM 劫持的网络中，攻击者可直接窃取永久 `deviceToken` 与用户提交的密钥。桌面 UI 中文标签 `MobileSyncSettingsPanel.tsx:206` 仍写“AES-256-GCM 零云端中转”，易误导用户以为实时流量已加密。 |
| **2. 配对与 QR 机制** | `mobileSyncServer.ts:132,331-351,1625-1713`；`mobileSync.ts:1512-1551` | **中-高** | 优点：24 字节随机 `pairToken`、10 分钟 TTL、常量时间比较（`safeEqualText`）、成功配对后立即轮换（`:1669`）。缺口：`botark://pair` URI 同时明文包含 `token` 与 `key`，通过剪贴板/深链（`MainActivity.kt:142`）暴露风险大；`/pair` 接口**无速率限制与失败锁定**，局域网内可暴力探测或并发抢注；无设备公钥绑定（仅服务端发对称 Bearer Token）。 |
| **3. 加密原语与 KDF** | `mobileSyncCrypto.ts:25-29,48-72`；`SyncCrypto.kt`；`SyncCrypto.swift` | **高** | AES-256-GCM（12B 随机 IV + 16B Tag）跨端实现一致且正确；但 `mobileSyncCrypto.ts:25-29` 中 `deriveKeyFromPassphrase` 注释写着 PBKDF2-SHA256，实际代码却只做了**单次 `SHA-256(salt \|\| passphrase)`**（无拉伸迭代，若被口令派生调用极易离线暴力破解）。当前实时桥未启用端到端加密。 |
| **4. 凭据传递与本地存储** | `mobileSyncServer.ts:381`（WS `?token=`）；`SecureVault.kt:37-39,40-41`；`KeychainStore.swift:27-35`；`mobileSyncServer.ts:349`（`includeDirectCredentials = true`） | **严重（Blocker）** | 1）WebSocket 将永久 `deviceToken` 放在 URL Query（`?token=`），极易进入代理、网关、崩溃转储或系统日志；2）Android `SecureVault` 在 Keystore 异常时**静默降级为明文 `SharedPreferences`**（`botark_vault_fallback`，`:37-39`），违反 fail-closed 原则，且对话缓存 `workspace-cache.json` 未加密；3）iOS `KeychainStore.save` 在真机静默忽略 `OSStatus`（`_ = status`，`:28-35`），写盘失败无异常抛出；4）`includeDirectCredentials` 默认为 `true`（`mobileSyncServer.ts:349`），配对时默认把桌面 Hermes API Key 同步给手机，违背“密钥不默认外传/最小权限”原则。 |
| **5. 会话生命周期与撤销** | `mobileSyncServer.ts:294-309,466-483`；`BotArkViewModel.kt:552`；`BotArkStore.swift:515-553` | **高** | 1）`deviceToken` **永不过期**、设备令牌匹配缺有效期检查，也无刷新/轮换机制；2）服务端仅在桌面本地 `mobile-sync-devices.json` 存哈希，桌面离线时无法远程吊销；3）手机端“解绑”仅删除本地配置，**不通知服务端吊销旧 Token**，若旧 Token 已泄露仍长期有效；4）设备被吊销后，手机端 `reconnectDesktop` 收到 `401` 仅切为 `Offline` 并报错（`BotArkViewModel.kt:489`、`BotArkStore.swift:531`），**不会自动清空敏感缓存与失效凭证**。 |
| **6. 重放保护与幂等性** | `mobileSyncServer.ts:135-140,2260-2416` | **中-高** | 优点：发送消息、建群、决策、发送结论均支持 `clientMessageId` / `clientRequestId` + SHA-256 载荷指纹防冲突（409）。缺口：1）仅存于内存 `Map`（2 分钟 TTL），服务重启即失效；2）**无“±60s 时间窗 + 按设备唯一 Nonce + 按设备滑动位图 `clientSeq`”防重放校验**（攻击者重放过期外或未带 `clientRequestId` 的 `stop`/`newSession`/`decideApproval` 请求可重复生效）；3）全站**无速率限制**（DoS 或刷屏风险）。 |
| **7. 服务端细粒度鉴权与能力协商误区** | `mobileSyncServer.ts:1066-1097,1716-2145` | **严重（公网场景 Blocker）** | 当前是单桌面信任模型：**只要通过 `authenticateRequest`（任一已配对设备 Token），即可读写全部 Bot、全部 Room、全部 Account、全部 Approvals/Decisions、全部 Export 与 LiveRuns**。现有按 `?caps=` / `hello` 能力协商对快照做字段裁剪仅用于向后兼容解码，**绝不能替代服务端访问控制或授予任何资源访问权**；当前缺乏用户/账号/设备/房间/Bot/工具/附件维度的 RBAC/ACL 鉴权，也无持久化安全审计日志。现有 `MobileSyncServer` **绝对不可直接暴露到公网**。 |

> **与独立安全审计 [RHEA-622](mention://issue/01a2b0e5-6433-796f-a43b-04f697534f63)（PR #5）5 项阻断发现的逐项核验承接**：
> 1. **(a) 现状移动同步使用 HTTP/WS 与 URL 令牌** → 已在 `mobileSyncServer.ts:363,381`、`DesktopBridgeClient.kt:190-204`、`DesktopBridgeClient.swift:322,785` 核实；新客户端契约默认强制 TLS 1.3 + 禁用 URL Query Token（`sessionGuard.ts`）。
> 2. **(b) 设备令牌匹配缺有效期检查** → 已在 `mobileSyncServer.ts:294-309` 核实；新会话状态机强制短期 `ShortLivedSessionCredential`（上限 15 分钟 `900_000ms`）TTL 校验、单飞轮换与吊销（`sessionGuard.ts`）。
> 3. **(c) 快照按能力协商裁剪，能力协商绝不能授予访问权** → 已在 `mobileSyncServer.ts:1066-1097` 核实；`capabilityMatrix.ts` 显式实现“客户端声明的 `advertisedClientCapabilities` 永不覆盖或扩大二维服务端授权（Action Scope × Resource ACL）”。
> 4. **(d) Hermes 加密凭据转移默认开启** → 已在 `mobileSyncServer.ts:349`（`includeDirectCredentials = true`）核实；建议先拆独立轻量 Hotfix 改为默认 `false`，并列入第 5 节高风险决策项。
> 5. **(e) Android 加密初始化失败会回退到普通明文 SharedPreferences** → 已在 `SecureVault.kt:37-39`（`botark_vault_fallback`）核实；`sessionGuard.ts` 新增 `validateSecureStorageConfig` fail-closed 校验，严禁任何明文回退并要求原生持久化错误显式抛出。

> **独立现网止血 Hotfix 建议（无需等待独立 Hub 上线即可先行合入）**：
> 以下 3 项现状高危/误导缺陷改动极小、不依赖新 Hub 架构，建议作为独立轻量 Hotfix PR 优先止血：
> 1. `src/main/mobileSync/mobileSyncCrypto.ts:25-29`：将 `deriveKeyFromPassphrase` 从单次 `SHA-256(salt || passphrase)` 修复为标准 `pbkdf2Sync(..., 210_000, 32, 'sha256')` 或 `scryptSync`；
> 2. `src/main/mobileSync/mobileSyncServer.ts:349`：将 `includeDirectCredentials` 默认值改为 `false`（强制用户显式勾选后才下发 Hermes 密钥）；
> 3. `src/renderer/src/components/mobile-sync/MobileSyncSettingsPanel.tsx:206`：修正中文徽标“AES-256-GCM 零云端中转”为“局域网本地同步（实时通道未端到端加密）”，消除与英文文案的语义矛盾。

---

### 4.2 与独立 Hub（RHEA-614 / RHEA-615 PR #6 唯一权威 SSOT）对齐的客户端安全契约清单

#### PR #8（`src/shared/mobileClient/`）↔ PR #6（`RHEA-615` SSOT）完整字段与错误码对齐表

| 维度 | PR #6（RHEA-615 SSOT）权威定义 | PR #8（`src/shared/mobileClient/`）对齐实现 | 说明 |
|---|---|---|---|
| **短期凭证标识与绑定** | `ShortLivedSessionCredential`: `sessionTokenId`, `principalId`, `accountId`, `deviceId`, `publicKeyFingerprint`, `issuedAtMs`, `expiresAtMs`, `rotatedFromTokenId`, `scopes: HubSessionScopes` | `TrustedDeviceRegistration`（`sessionGuard.ts`）使用完全一致的 `sessionTokenId`、`principalId`、`accountId`、`deviceId`、`publicKeyFingerprint`、`resourceScopes: HubSessionScopes` | 废弃早期 `publicKeyThumbprint`，全仓统一为 `publicKeyFingerprint` |
| **短期凭证 TTL 上限** | `DEFAULT_MAX_CREDENTIAL_TTL_MS = 15 * 60 * 1_000`（15 分钟） | 直接 import `DEFAULT_MAX_CREDENTIAL_TTL_MS`（`900_000ms`） | 超过 15 分钟的令牌在注册和轮换入口均直接拒绝（`credential_ttl_exceeded`） |
| **授权二维模型** | `HubSessionScopes`（`tenantId` / `allowedConversationIds` / `allowedAccountIds` / `allowedDeviceIds` / `allowedAgentTools` / `allowedArtifactIds` / `allowedActions`）+ `HubAuthAction` | 直接 import `HubSessionScopes`，执行**二维联合校验**：动作 Scope（`MobileCapabilityScope`）× 资源 ACL（`HubSessionScopes`），缺任一维均 fail-closed 拒绝 | 杜绝仅有动作权限却越权访问他人房间/账号/工具/附件，也杜绝客户端 `?caps=` 伪造权限 |
| **会话与游标映射** | `room` 统一映射为 `conversationId`；移动端采用 `SyncCursorRequest` / `LightweightConversationPreview` / `ConversationReadWatermark` | `MobileOutboundIntent.conversationId` 与 `HubSessionScopes.allowedConversationIds` 统一收口 | 替代 60 条硬截断全量快照 |
| **TLS 传输错误码** | `tls_required_for_non_loopback` | `validateHubEndpoint` 默认 `minTlsVersion = 'TLSv1.3'`，非 loopback 明文返回 `tls_required_for_non_loopback`，低版本返回 `tls_version_too_low`，绕过标记返回 `insecure_tls_forbidden`，Query 令牌返回 `token_in_query_forbidden` | 原生端同步强制 OkHttp `TlsVersion.TLS_1_3` 与 iOS `tlsMinimumSupportedProtocolVersion = .TLSv13` |
| **会话与绑定错误码** | `device_not_registered`、`device_revoked`、`credential_revoked`、`credential_expired`、`credential_ttl_exceeded`、`credential_missing_or_invalid`、`device_credential_mismatch`、`cross_tenant_or_account_denied`、`refresh_token_reused` | `SessionAuthErrorCode` 直接通过 `Extract<HubSyncSecurityDenyCode, ...>` 引用全部权威错误码（Refresh 宽限窗直接 import `DEFAULT_REFRESH_GRACE_WINDOW_MS = 15_000`） | 消除手工副本与同步差，客户端/服务端宽限期与错误码严格一致 |
| **资源 ACL 错误码** | `room_unauthorized`、`account_unauthorized`、`device_unauthorized`、`tool_unauthorized`、`attachment_unauthorized` | `ResourceAclDenyCode` 直接从 `HubSyncSecurityDenyCode` 派生并透传至 `MobileCapabilityReasonCode` 与 `SessionAuthErrorCode` | `evaluateResourceAcl` 统一执行 |
| **防重放错误码与窗口** | `replay_timestamp_skew`（`±60s`）、`replay_nonce_reused`、`replay_seq_duplicate`、`replay_seq_out_of_window` | `ReplayErrorCode` 直接从 `HubSyncSecurityDenyCode` 派生；序列号采用**按 `deviceId` 分桶的 64 位滑动位图窗口**（精确区分窗内重复 `replay_seq_duplicate` 与落后窗口 `replay_seq_out_of_window`） | 兼顾防重放与移动端真实弱网可用性 |

对照项目 Overview（rev6）要求，移动端接入独立 Hub 前必须全部满足以下契约（对应最小逻辑原型已实现于 `src/shared/mobileClient/sessionGuard.ts` 与 `src/shared/mobileClient/capabilityMatrix.ts`）：

#### A. 信任边界与威胁模型

```mermaid
flowchart LR
  Mobile["Mobile Client (iOS/Android)\nTrusted Device Identity + Local Vault"]
  Hub["Independent Hub (HTTPS/WSS)\nAuthN + AuthZ + Event Log + Audit"]
  Desktop["Desktop Execution Node\nLocal Agents / Files / Tools (Opt-in)"]
  Cloud["Cloud Providers / Official APIs"]

  Mobile <-->|"TLS 1.3 + Short-lived Token\n+ Nonce/Timestamp + Idempotency"| Hub
  Hub <-->|"Device Node Auth + Capability ACL"| Desktop
  Hub <-->|"Scoped OAuth / Authorized Connector"| Cloud
```

- **边界 1（Mobile ↔ Hub）**：互不盲信。客户端不信任服务端下发的原始 Markdown/HTML/链接（防 XSS/协议注入）；服务端对每条请求与每条事件执行全维度鉴权（`user_id` + `device_id` + `conversation_id/room_id` + `bot_id` + `tool/attachment_id`）。
- **边界 2（Hub ↔ Desktop Execution Node）**：桌面作为受权本地节点接入 Hub，仅暴露用户显式开启的本地 Agent/文件/工具能力；桌面离线时 Hub 仍可独立调度云端 Bot，对本地节点任务显式返回 `desktop_node_offline` 或进入受控排队。
- **边界 3（本地优先隐私边界）**：各平台账号 Cookie、原始 API Key、个人私聊缓存与本地私有文件默认仅留存在各端安全存储（iOS Keychain / Android Keystore / Desktop safeStorage），**默认不上传 Hub**；仅在用户显式授权且最小范围内共享上下文或附件引用。

#### B. 必须落地的客户端安全契约项

1. **严格 TLS 1.3 / 传输安全**：
   - 生产与跨网环境默认强制 `https://` / `wss://` 与 `TLSv1.3`（省略 `minTlsVersion` 时显式默认校验 `TLSv1.3`），使用系统受信任 CA 证书链校验；**禁止任何 `allowInsecureTls` / `rejectUnauthorized: false` / 证书校验绕过开关**。
   - 原生网络栈强制配置：Android OkHttp 启用 `ConnectionSpec.Builder(ConnectionSpec.RESTRICTED_TLS).tlsVersions(TlsVersion.TLS_1_3).build()`；iOS 配置 `URLSessionConfiguration.tlsMinimumSupportedProtocolVersion = .TLSv13`。
   - 禁止明文 `http://` / `ws://` 连接非本机地址；仅在隔离开发/单测环回（`127.0.0.1` / `::1` / `localhost`）且显式声明 `allowIsolatedLoopback: true` 时允许。
   - **禁止在 URL Query 中传递任何 Token**（移除 `?token=`）；HTTP 使用 `Authorization: Bearer <short_lived_token>`，WS 使用升级头或握手后首帧鉴权。
   - 移除 Android `usesCleartextTraffic="true"` 与 iOS `NSAllowsArbitraryLoads=true`。
2. **受信设备身份、短期凭证绑定与弱网安全轮换（对齐 RHEA-615 `ShortLivedSessionCredential`）**：
   - `ShortLivedSessionCredential` 强制绑定 `sessionTokenId` + `principalId` + `accountId` + `deviceId` + `publicKeyFingerprint`；短期 Access Token 上限统一收口为 **15 分钟（`900_000ms`）**，缺失任一绑定字段或超长 TTL 直接拒绝。
   - 移动端本地安全存储强制 **fail-closed**：Android Keystore / iOS Keychain 初始化失败时**严禁回退到普通明文 SharedPreferences/文件**，且 iOS `KeychainStore` 必须改为 `throws`（先确认新 Refresh Token 落盘成功再消费旧 Token）。
   - Refresh 轮换引入**客户端单飞互斥锁（Single-Flight Refresh Mutex）** + **服务端同设备公钥指纹短宽限窗（统一 SSOT `DEFAULT_REFRESH_GRACE_WINDOW_MS = 15_000ms`）**：弱网丢包或并发 401 重试在宽限窗内携带相同 `publicKeyFingerprint` 时幂等返回含顶层 `refreshTokenId` 与 `sessionExpiresAtMs` 的新凭证，不误触发自毁；超出宽限窗或设备公钥指纹不匹配则立即判定 `refresh_token_reused` 并触发全设备吊销。
   - 服务端吊销设备（HTTP `401`/`403` + `device_revoked` 或 WS `4001`）后，客户端必须立即进入 `revoked` 终态，停止自动重连并立即中断 `MobileOfflineOutbox` 刷新循环且调用 `purgeAll()`。
3. **统一会话模型与移动端增量游标（对齐 RHEA-615 PR #6）**：
   - 桌面 `room` 与私聊在 Hub 侧统一映射为 `conversationId`（消除群聊与私聊割裂链路）。
   - 移动端会话列表、消息拉取与未读同步对接 Hub 契约 `SyncCursorRequest`、`LightweightConversationPreview` 与 `ConversationReadWatermark`，彻底替代 60 条硬截断全量快照。
4. **请求幂等与按设备滑动窗口防重放（对齐 RHEA-615 PR #6）**：
   - 所有写操作携带 `Idempotency-Key` + **按 `deviceId` 分桶的防重放校验**：一次性 `nonce`（`replay_nonce_reused`）+ **±60s 时间窗**（`replay_timestamp_skew`）+ **64 位滑动位图 `clientSeq`**（窗内重复返回 `replay_seq_duplicate`，窗外过期返回 `replay_seq_out_of_window`）。
   - 滑动位图窗口容忍移动弱网 HTTP/2 + WSS 并发乱序（如 `seq=12` 先于 `seq=11` 到达不误杀），同时拦截同序号重放与落后窗口的旧序号；同 `Idempotency-Key` + 同载荷指纹重试时生成新 `nonce` 与新 `clientSeq` 安全合并，同 Key 不同载荷返回 `409 Conflict`。
5. **二维授权模型与能力协商边界（对齐 RHEA-615 & RHEA-622）**：
   - 授权采用「动作 Scope（`MobileCapabilityScope`）× 资源 ACL（`HubSessionScopes`）」二维联合校验，任一维度不满足即拒绝。
   - 客户端上报的 `capabilities`（如 `decisions-v1`、`live-runs-v1`）仅用于渲染/解码裁剪，**永不授予任何读写权限**。
6. **设备丢失 / 退出 / 撤销本地清理与边缘场景防护**：
   - 触发场景：用户点击退出/解绑、收到服务端 `device_revoked`、或用户在另一台设备发起远程吊销。
   - 强制清理清单：
     1. 立即断开所有 WSS/SSE 长连接、取消后台重连定时器并中止进行中的 Outbox 刷新循环；
     2. 清除硬件安全库中的 Access Token、Refresh Token、设备会话元数据与可选直连凭据；
     3. 清除加密的本地消息缓存与离线待发队列（`purgeAll()`）；
     4. 清除所有 Standalone WebView Cookie 与网站存储（iOS 遍历 `WKWebsiteDataStore.remove(forIdentifier:)`；Android WebView 119+ 清理对应 `ProfileStore`，低版本全清 `CookieManager` + `WebStorage`）；
     5. 清除本地通知栏残留并注销推送设备 Token；
     6. 主动退出时向 Hub 发送 `POST /v1/devices/{deviceId}/revoke` 使服务端立即失效旧凭证。
   - **设备丢失边缘条件防护**：
     - **离线/飞行模式拾取防护**：远端吊销指令无法立即触达断网手机，必须叠加**本地生物识别/系统锁屏应用锁**与**本地加密缓存 TTL 自动失效**（超时未连 Hub 自动锁定/要求重新验证）；
     - **历史直连凭据轮换提醒**：若该设备曾开启 `includeDirectCredentials` 接收过 Hermes API Key，吊销设备时 UI 必须显式提醒用户**前往 Hermes 网关轮换对应 API Key**（仅吊销 Hub 会话无法失效独立的 Hermes Key）；
     - **遗留局域网桥协同吊销**：Hub 在吊销某台手机时，同步向该账号下所有在线桌面节点下发撤销事件，联动清理旧 `mobile-sync-devices.json` 中的对应设备记录。
7. **不泄露密钥、不虚构额度**：
   - 管理视图与能力矩阵输出统一经过敏感字段脱敏过滤（剔除 `apiKey`、`token`、`cookie`、`secretValue`、`authorization` 等字段）。
   - 配额接口在无公开 API、网络失败或未授权时必须返回 `status: 'unknown' | 'unsupported'`，UI 显示真实状态提示，绝不编造数字。

#### C. 隔离环境安全验收用例（发布阻断门禁）

> **发布红线**：以下安全测试在隔离环境全部通过前，**严禁将 Hub 或新移动同步能力部署到公网**。

| 用例编号 | 场景 | 预期安全行为 | 对应单测覆盖 |
|---|---|---|---|
| SEC-01 | 未授权设备 / 缺失 Scope 请求读写或审批 | 服务端与客户端守卫返回明确未授权错误（`unauthorized` / `insufficient_scope`），不执行副作用 | `mobileClient.test.ts` |
| SEC-02 | 短期 Access Token 过期访问 & Refresh Token 重用攻击 | 过期 Token 直接拒绝（`token_expired`）；有效 Refresh 可轮换；旧 Refresh 被二次重放立即吊销整个设备会话 | `mobileClient.test.ts` |
| SEC-03 | 设备被远程吊销后继续发消息或尝试刷新 Token | 永久拒绝（`device_revoked`），触发本地凭据/缓存/队列清理指令，停止重连 | `mobileClient.test.ts` |
| SEC-04 | 重放攻击（重复 Nonce、超窗时间戳、Idempotency-Key 篡改载荷） | 重复 Nonce 返回 `replay_detected`；超窗返回 `timestamp_out_of_window`；同 Key 改载荷返回 `idempotency_conflict` | `mobileClient.test.ts` |
| SEC-05 | 不安全 TLS 配置（远端 `http://`/`ws://`、`allowInsecureTls: true`、URL 带 `?token=` 或 `user:pass@`） | 入口直接硬拒绝，不允许降级或静默放行 | `mobileClient.test.ts` |
| SEC-06 | 跨账号 / 跨房间 / 跨附件越权访问（需与 RHEA-614/615 联调） | 账号 B 的合法设备请求账号 A 的会话/房间/附件/Bot 时返回 `403`/`404`，审计日志留痕且不泄漏资源存在性 | Hub 集成阶段必测 |
| SEC-07 | 离线入队、断线重连幂等去重 & 桌面离线双轨路由 | Hub 离线时消息可靠入队不丢失；重连按原 `idempotencyKey` 发送且不重复投递；桌面离线但 Hub 在线时，云端 Bot 正常直发，本地节点 Bot 显式报错/排队可恢复 | `mobileClient.test.ts` |
| SEC-08 | 配额无 API 降级与管理视图防密钥泄露 | 无官方配额 API 平台绝不输出伪造额度；响应中任何 `apiKey`/`cookie`/`token`/`secretValue` 字段被强制剥离 | `mobileClient.test.ts` |

---

## 5. Lthero 已拍板的高风险架构与安全决策记录（`RHEA-621` / `RHEA-629`）

以下 5 项高风险决策已由项目负责人 `Lthero` 在 `RHEA-621` 决策卡片中正式拍板，作为 Stage 2 实现与验收的硬性约束：

1. **旧版局域网明文桥接（`MobileSyncServer` HTTP/WS）**：
   - **已拍板**：独立 Hub 就绪后**默认关闭旧版明文 HTTP/WS 局域网桥**，仅保留为一种可选高风险兼容 Profile（`HubProfile.kind === 'legacy_lan'`，默认禁用、必须显式勾选确认），不再作为唯一或默认入口。
2. **Hermes 脱机直连凭据（`includeDirectCredentials`）与现网止血 Hotfix**：
   - **已拍板（替代方案 A）**：不等待 Hub 落地，由独立 Hotfix（`RHEA-628`）立即将 `includeDirectCredentials` 默认改为 `false`、升级真 `PBKDF2` 并修正桌面误导性安全文案。
3. **单端先行与后台推送（APNs / FCM）诚实边界**：
   - **已拍板**：**Android（Kotlin/Compose）先行**验证独立 Hub 端到端闭环，跑通后再移植 iOS（SwiftUI）；推送采用**选项 C（首版前台 WSS 实时 + 桌面/审批兜底）**，不运维公共 Push Relay，不向用户虚构后台推送。
4. **独立 Hub 网络边界与移动端防丢失/二次确认**：
   - **已拍板**：独立 Hub 优先**内网 / Overlay（Tailscale/WireGuard）+ 反代 TLS 1.3 + 设备私钥认证**，安全门禁通过前严禁公网暴露；移动端强制启用**生物识别/系统锁屏应用锁 + 离线加密缓存 TTL + 高风险写操作（调度运行/远程吊销/敏感审批）二次确认**。
5. **全端多 Hub 自由切换与移动端自动安全更新**：
   - **已拍板**：
     - 全端（PC Windows/macOS/Linux、Android、iOS、Web）共享统一 `HubProfile` 契约与 `(hubId, accountId)` 物理隔离命名空间（见 `src/shared/mobileClient/hubProfileManager.ts`）；切换 Hub 先盘点未同步队列警告且**严禁跨 Hub 自动迁移私聊、凭据、设备身份或发件队列**；Web 端显式标注浏览器安全限制（TLS/CORS/无硬件 Keystore）。
     - 移动端复用现有 GitHub Releases 链路新增 `mobile-release.json`（`MobileReleaseManifest`）与 Hub 握手 `minClientVersion` 兼容检测（见 `src/shared/mobileClient/updateManager.ts`）：Android 强制校验 `applicationId: "com.qybaihe.botark"`、`sha256` 与稳定发布签名证书 SHA-256 指纹（拒绝 `CN=Android Debug` 与签名变更）后交系统确认安装；iOS 引导 TestFlight / App Store（绝不假称静默自更新）；Hub 不兼容时明确提示升级或安全只读降级且**绝不丢失本地用户数据与离线队列**。
