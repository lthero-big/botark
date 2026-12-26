# BotArk P0/P1 移动端优先（Telegram 级体验）与统一董事会交互审计及设计规格

- **关联任务**：RHEA-616（父任务 RHEA-612，与 RHEA-620 桌面/上下文透视解耦、文件零重叠）
- **基线仓库与冻结提交**：`lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`
- **定位声明**：本文档及配套隔离原型（`src/renderer/src/boardroom/`）聚焦**移动端 Telegram 级成熟聊天体验、群话题与树状分支、Bot 好友通讯录、独立委派/结果卡、版本化决策稿与 Multica 权威进展卡、手机↔桌面衔接**；所有交互均基于**脱敏合成虚拟数据**，不接入真实模型或网络服务，不改动既有 Hub/Adapter/桌面主路由或共享测试配置。

---

## 1. 现状实测审计：为什么当前移动端体验痛点突出（源码证据）

以下结论全部基于冻结提交 `41c02d0` 的桌面（React/Electron）、iOS（SwiftUI）与 Android（Jetpack Compose）源码核查，严格区分**已实现能力（事实）**与**缺失/缺陷（事实）**。

### 1.1 现有已实现能力（保留与对齐基线，不误判为缺失）
| 维度 | 桌面端已实现（源码证据） | 移动端 iOS / Android 已实现（源码证据） |
|---|---|---|
| 视觉令牌体系 | Tailwind v4 轻量中性令牌：`#f5f5f5` 画布、`#ffffff` 表面、`#1c1c1c` 主文字、`#1e86fc` 单一强调蓝及深色主题（`src/renderer/src/styles/globals.css:18-60,348-385`） | iOS/Android 已有浅/深色 `ArkTheme` 及平台色映射（`android/.../ui/theme/ArkTheme.kt:75-145`） |
| 私聊回复引用 | 桌面私聊支持引用回复与 Composer 预览条（`MessageBubble.tsx:931,1042-1062`、`Composer.tsx:252,438-451`） | 仅支持纯文本/图片/视频发送与 Slash 模板（`ChatView.swift:24-33`、`ChatScreen.kt:173-195`） |
| 群聊基础协作 | 支持协作群聊、整体分叉新房间 `RoomBranchBanner` / `SendConclusionDialog`（`RoomBranchControls.tsx:28-115`）、转录搜索 `TranscriptSearchBar`（`RoomView.tsx:26`） | 支持协作群列表、成员 `@` 自动补全、分叉房间横幅跳转与发回结论（`RoomsView.swift:4-31,439-510,669-700`、`RoomsScreen.kt:486,628-640,789`） |
| 审批与跨端连接 | 桌面 `ApprovalCard`、`OutboxPanel`、Mobile Sync 桥接 | 独立 `Approvals` / `Sync` Tab、二维码配对、Live Runs 展示（`RootTabView.swift:4-27`、`MainActivity.kt:88-93`） |

### 1.2 核心体验缺陷清单（源码事实）
1. **P0 · 会话入口割裂（DM 与群聊强制拆 Tab，无全局搜索）**
   - **证据**：iOS `ios/BotArk/Sources/Views/RootTabView.swift:4-27` 与 Android `android/.../MainActivity.kt:88-93` 将 `Chats (对话)` 与 `Rooms (协作群)` 硬拆为两个底栏 Tab（`BotListView` vs `RoomsView`）。列表页仅支持按平台筛选（`BotListView.swift:12`、`BotListScreen.kt:91`），**缺失统一的会话收件箱、全局消息/会话搜索、按类型（私聊/群聊/委派任务）快速筛选**。
2. **P0 · 移动端严重缺失 Telegram 级消息生命周期**
   - **证据**：全量检索 `ChatView.swift`（878 行）、`RoomsView.swift`（1,643 行）、`ChatScreen.kt`（1,280 行）、`RoomsScreen.kt`（1,932 行）：
     - **回复与引用**：`0` 处 `replyTo` / `replyQuote` 实现（桌面私聊已有，移动端完全缺失，且群聊双端均缺单条消息引用跳转）。
     - **消息管理**：`0` 处消息内搜索（桌面 `TranscriptSearchBar` 未同步至移动端）、`0` 处消息编辑/撤回/删除、`0` 处消息级置顶（仅存在房间级 `room.pinned`：`RoomsView.swift:46`、`RoomsScreen.kt:169`）、`0` 处表情回应与标准送达/已读/离线排队勾标。
3. **P0 · 群聊缺乏话题分区（Telegram Topics）与树状分支（Reddit Thread）**
   - **证据**：移动端群聊（`RoomsView.swift:439`、`RoomsScreen.kt:628`）仅承接桌面“整房分叉”横幅。小屏（390px）面对 3 Bot × 10 轮讨论时，所有议题、争论和异议混在同一条线性流中，既无法按 `#话题` 切换聚焦，也无法折叠次级讨论或保留异议脉络。
4. **P0 · 强依赖桌面在线，断连体验割裂且无手机↔桌面接力闭环**
   - **证据**：`ChatView.swift:145`、`ChatScreen.kt:168-171` 中附件上传（`canAttach = isDesktopReachable`）、导出（`canExport`）与非独立 Bot 发送直接随桌面离线而静默禁用；缺少“Hub 在线但桌面休眠 → 自动进离线队列 + 明确状态说明 + 一键转桌面继续”的连续体验。
5. **P1 · 缺失 Bot 好友通讯录、跨 Bot 委派卡、决策稿与 Multica 权威进展卡**
   - **证据**：当前 `BotListView` 仅平铺账号/Bot，无法区分同名不同账户、无能力标签与委派授权开关；不存在私聊内联跨 Bot 委派结果卡（含来源归属、并行对比、审批门禁、取消/重试/追问）；也不存在从群聊/董事会收敛到版本化决策稿并展示 Multica 权威进度的闭环界面。
6. **P1 · 桌面与移动端视觉语言漂移**
   - **证据**：桌面端 `globals.css` 采用克制中性灰白 `#f5f5f5`/`#ffffff` + 单一强调蓝 `#1e86fc`；移动端 `ArkTheme.kt:75-96` 偏移为暖米色 `#FAF8F5` + 靛蓝 `#3B5BFF` + 顶部紫蓝渐变光晕（`BotListView.swift:32-44`），且悬浮黑曜石胶囊底栏（`RootTabView.swift:203-263`）在 390px 屏幕占据过多底部有效阅读区。

---

## 2. MCP 多源参考研究、8 条核心 Flow 证据矩阵与设计锁定

### 2.0 工具可用性如实说明
- **已实际调用的 MCP 服务器**：
  1. **Mobbin MCP**（`search_flows`、`search_screens`）—— 真实返回 iOS 完整多步流程、屏幕预览图与规范 `mobbin_url`。
  2. **Refero MCP**（`refero_search_flows`、`refero_get_flow`、`refero_search_screens`、`refero_get_screen`、`refero_search_styles`、`refero_get_style`）—— 真实返回步骤级 `goal/action/system_response`、界面结构与设计风格令牌。
  3. **Folio MCP**（`semantic_search`、`search_components`、`get_component`，`design.lthero.com`）—— 真实检索自建交互组件/动效库，并经 `source: "21st"` 命中 **197 条**收录的 21st.dev MIT 组件（如 `ui-21st-agent-pipeline`、`motion-21st-meniscus-tab-bar` 等）。
- **未挂载工具如实声明**：当前 Antigravity 运行环境 `<mcp_servers>` 中**未配置独立的 `21st` MCP 服务器**（仅挂载 `folio`、`mobbin`、`multica_apps`、`refero`）。本文所有 21st.dev 组件引用均来自实际调用 `folio` MCP 返回的真实记录，未编造任何未调通的接口或凭据。

### 2.1 8 条核心操作 Flow 的 MCP 调研证据与选择理由

| # | 核心 Flow | 实调 MCP 参考链接与返回证据 | 选择与改造理由（结合 BotArk 现有设计语言） |
|---|---|---|---|
| 1 | **初次接入 / 账号绑定** | • Mobbin iOS: [WhatsApp Onboarding (19 screens)](https://mobbin.com/flows/550ae0b8-7e2c-46d7-a85e-ecf39674c399?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Refero iOS Flow: [Denim · Connect Provider #5907 (9 steps)](https://refero.design/flows/5907) & [Onboarding & Consent #8281](https://refero.design/flows/8281) | 借鉴 Denim #5907「选平台 → 外部授权确认 → 实时连接态 → 已就绪 CTA」闭环与 #8281 显式隐私同意门禁；避免 BotArk 当前首次启动堆叠大面积渐变光晕，改为清晰的分步绑定卡 + 明确标注 Cookie/密钥本地优先。 |
| 2 | **设备配对（手机↔桌面）** | • Mobbin iOS: [Telegram · Linking to a desktop device (3 screens)](https://mobbin.com/flows/16b7a729-ac06-451f-914e-0e6a76fda5f9?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) & [5 screens](https://mobbin.com/flows/75beb711-228d-4f8e-8605-c9d9ea100f4e?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) | Telegram 3 步扫码链路极度克制（顶栏返回 + 明确桌面入口 URL + 取景框 + 手电筒）。改造为 BotArk「Hub 云端独立运行 + 可选扫码配对桌面节点」双层架构，配对成功后顶部衔接条实时展示节点名与游标 `seq`。 |
| 3 | **会话列表 / 私聊 / 群聊与话题** | • Mobbin iOS: [Telegram · Switching to list view](https://mobbin.com/flows/f59b5e37-b43b-44a2-8954-72a8ad0dfd11?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) & [Starting a new group (8 screens)](https://mobbin.com/flows/0e9e6df7-9a42-411b-9bdf-32d4a1c6d127?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Refero Web Screen: [Twist 三栏工作区](https://refero.design/pages/0ca4f6f6-ee99-464d-835a-42a8d2b7ec48) | 合并当前割裂的 Chats/Rooms Tab 为统一收件箱，顶部内置 Telegram 式即时搜索与筛选胶囊（全部 / 私聊 / 群聊与话题 / 委派与任务）；群内引入 `#话题` 横向条与 Reddit 树状可折叠分支抽屉；桌面宽屏自动展开为 Twist 式 3 栏。 |
| 4 | **消息收发与引用 / 操作单** | • Mobbin iOS: [Grok Bot · Replying to a message (5 screens)](https://mobbin.com/flows/b9eebd78-52fd-4e95-95b5-b0e9590448d1?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) & [Discord · Message options](https://mobbin.com/flows/fe95f0d0-8fcf-4de7-a910-7eb34a12b91e?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Refero iOS Flow: [Sora · Inline Message Reply #7838 (5 steps)](https://refero.design/flows/7838) & [WhatsApp Announcement Replies #12679](https://refero.design/flows/12679)<br>• Folio: [`motion-mp-bottom-sheet-051`](https://design.lthero.com/item/motion-mp-bottom-sheet-051)（18px 顶部圆角 + 52×6 把手 + `rgba(18,20,28,0.36)` 遮罩）& [`motion-eased-composer`](https://design.lthero.com/item/motion-eased-composer) | 完整落实 Sora #7838 5 步闭环：轻触/长按气泡 → 底部操作单（快捷表情 + 回复/编辑/置顶/复制/撤回/进分支）→ Composer 上方带可取消引用条 → 发送后气泡内联引用块支持点击跳回并高亮原消息。 |
| 5 | **Bot 好友 / 委派 / 结果卡** | • Mobbin iOS: [WhatsApp · Discover AIs (7 screens)](https://mobbin.com/flows/ec7c9026-f672-4c16-b7fe-7b8307e1cea1?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Folio (21st.dev 收录): [`ui-21st-agent-pipeline`](https://design.lthero.com/item/ui-21st-agent-pipeline)（多路并发扇出与 `tabular-nums` 耗时）& [`motion-cult-agent-suggest-card-stack`](https://design.lthero.com/item/motion-cult-agent-suggest-card-stack) | 通讯录参考 WhatsApp Discover AIs 分组与能力标签，增加 BotArk 特有的**同名不同账户显式区分（`@handle` + 模型）**与最小权限授权开关；委派结果卡借用 `ui-21st-agent-pipeline` 并行多目标 Tab 与等宽毫秒耗时，严格标注来源归属且支持取消/重试/追问。 |
| 6 | **调度 / 配额 / 实例管理** | • Mobbin iOS: [Google Gemini · Usage limits (3 screens)](https://mobbin.com/flows/1156affe-df9e-4c39-9905-09f5f9ec42a7?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) & [Notion · Setting a credit usage limit (7 screens)](https://mobbin.com/flows/ee3db368-e1ba-4e72-b26d-62872d643ccd?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Mobbin iOS: [ChatGPT · Changing permissions / Local Node Picker](https://mobbin.com/flows/01dd4460-77db-4905-8d2e-dc86d0dcf1aa?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)（实图可见 `MacBook-Pro.local` 实例选择器 + 权限盾牌 + 算力仪表） | 在「手机↔桌面衔接与实例配额」抽屉中复现 ChatGPT 式本机节点选择器（`MacBook Pro · 桌面主节点` / Hub 云端实例）与 Notion/Gemini 式清晰配额进度条、单轮上限步进器及并发深度熔断（`depth 1/2`）。 |
| 7 | **审批（敏感委派 & 决策稿提交）** | • Mobbin iOS: [ChatGPT · Changing permissions](https://mobbin.com/flows/01dd4460-77db-4905-8d2e-dc86d0dcf1aa?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Folio: [`motion-arc-ui-confirm-morph`](https://design.lthero.com/item/motion-arc-ui-confirm-morph)（原地状态机确认/取消/撤销防误触） | 高风险操作（新接收方委派附带摘要、决策稿提交至 Multica）全部采用显式门禁：展示传递范围摘要 + 隐私勾选确认 + 幂等键保护，防止误点或重复建单。 |
| 8 | **离线 / 异常恢复** | • Mobbin iOS Screens: [Muse](https://mobbin.com/screens/3f868316-ed8b-410f-b4ad-b70500229f22?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) & [WhatsApp Offline](https://mobbin.com/screens/1fdae439-54a4-4f89-bbe1-3e758775514e?utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Refero iOS Screens: [Claude · Network Lost + Retry](https://refero.design/screens/37712fff-e394-4d72-8283-b58699b17a72) & [Medium Offline](https://refero.design/screens/f0b59c3b-927f-480d-8984-b0344ed6abdc) | 不再像现网移动端那样在桌面断连时静默禁用输入框。参考 Claude 清晰错误反馈与 Telegram Outbox 队列：桌面休眠时顶部条显示 `桌面休眠 · 待发 N`，云端 Hub 会话照常收发，本地节点消息带 `离线待发` 图标并在恢复后自动按序补发。 |
| 9 | **多 Hub 配置与自由切换（Stage 2 新增）** | • Mobbin iOS: [Notion · Switching to a workspace (4 screens)](https://mobbin.com/flows/4dc02d6b-4c78-4bf4-b168-92b1fa43b10e?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) & [Linear Mobile · Adding a new account (5 screens)](https://mobbin.com/flows/a9314f9b-4289-41c1-8f62-ab8faa38e73a?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) | 去硬编码默认主机、支持多 Hub 增删改与连接测试（域名/协议版本/延迟/TLS 校验）；旧 LAN 配对仅保留为明确标注高风险的可选模式；切换前强制展示旧 Hub 未同步/待发条目确认门禁，严格按 `(hubId, accountId)` 分区隔离，绝不自动迁移私聊、凭据或队列。 |
| 10 | **自动版本检测、安全更新、Hub 兼容与安全锁（Stage 2 新增）** | • Mobbin iOS: [Octopus Energy · Security Face ID](https://mobbin.com/flows/afe72bff-e4bf-427b-9bcf-352823590b68?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp) & [Dave · Security settings + App version](https://mobbin.com/flows/725cb000-e7fa-4339-ac74-68b39f703cfb?tab=screens&utm_source=antigravity&utm_medium=ai-assistant&utm_source_platform=mcp)<br>• Refero iOS Screens: [Clearful · Security Lock & Auto-Lock](https://refero.design/screens/e721bd0d-c284-4ceb-969c-d7cc99344c0a) & [1Password · What's New Changelog](https://refero.design/screens/ec038cb3-e439-492f-af73-00278d6bb235) | 区分平台诚实更新路径：Android 下载后校验 SHA-256 与签名再唤起系统安装器确认，iOS 引导跳转 TestFlight/App Store（绝不假称静默自更新）；支持下载中断重试、稍后提醒及 Hub 最低版本不匹配只读降级保护（不丢用户数据）；同步落地选项 C 推送诚实边界（前台 WSS + 桌面/审批兜底）、生物识别锁与离线缓存 TTL。 |

### 2.2 端到端核心交互流程图（Mermaid）

```mermaid
flowchart TD
    A["首次打开 / 顶部衔接条"] --> B{"是否已绑定 Hub 与桌面节点?"}
    B -- "未绑定" --> C["接入与配对抽屉: 选平台 OAuth/API 或 Telegram 式扫码配对"]
    C --> D["统一收件箱 (消息 Tab): 私聊 / 群聊与话题 / 委派筛选"]
    B -- "已就绪" --> D

    D --> E["进入私聊 (如 Dot) 或董事会群聊"]
    E --> F["消息生命周期: 轻触唤起底部操作单 → 引用回复 / 编辑 / 置顶 / 撤回审计 / 表情"]
    E --> G["群内 #话题 横向切换 → 点开 Reddit 树状分支抽屉 (折叠异议 / 回传结论)"]
    E --> H["跨 Bot 委派: 通讯录选受权好友或对话发起"]
    H --> I{"新接收方或含额外摘要?"}
    I -- "是" --> J["显式审批门禁卡 (批准 / 拒绝取消)"]
    I -- "否" --> K["并行委派结果卡 (来源归属 / 原始回复 / 取消 / 重试 / 追问)"]
    J -- "批准" --> K

    G --> L["可编辑版本化决策稿 v1→v2→v3 (保留异议与原消息引用)"]
    L --> M["勾选隐私边界确认 → 人类审批幂等提交 Multica"]
    M --> N["原聊天流回传 Multica 权威进展卡 (状态 / 里程碑 / 阻塞确认 / 深链接)"]

    E --> O{"桌面节点离线?"}
    O -- "在线" --> P["一键携带话题与游标 seq 转桌面端继续"]
    O -- "休眠" --> Q["Hub 对话继续 · 本地工具消息自动入 Outbox 队列 · 恢复后按序补发"]
```

### 2.3 参考锁定与设计决策台账（Reference Lock & Decision Ledger）

以 **BotArk 桌面现有视觉令牌（`globals.css`）**为主源，结合 Refero Style `shadcn`（`200b455f-0b23-459c-99dc-421439de886b`）克制单色结构、Sora `#7838` 移动回复流、Telegram 移动配对/列表流及 Folio `motion-mp-bottom-sheet-051` 抽屉参数：

| 决策项 | 来源依据 | 规则与角色 | 落地原因 |
|---|---|---|---|
| 统一中性灰白/深黑双主题令牌 | BotArk `globals.css` | `--color-canvas`/`--color-main`/`--color-accent-500` 保持语义角色，移除移动端紫蓝渐变光晕 | 消除桌面与手机割裂感，确保高对比度（AA）与长时间阅读舒适度 |
| 移动端单手底栏（3 Tab：消息 / 通讯录 / 进展） | Telegram iOS + 用户痛点 | 会话列表统一承载 DM + 群聊 + 董事会；进入会话自动沉浸隐藏底栏 | 终结 Chats/Rooms 割裂；省出纵向阅读空间；核心路径 1 步直达 |
| 气泡内联引用条 + 底部编辑/撤回/置顶操作单 | Telegram + Refero Sora `92f93d4c` | 引用条可点击跳转并高亮原消息；编辑带 `已编辑` 标记；撤回保留可审计占位 | 补齐移动端最急迫的日常聊天操控感，避免长对话上下文指代不清 |
| 群内 `#话题` 横向切换 + Reddit 树状分支抽屉 | Telegram Topics + Reddit | 话题筛选主消息流；异议/深挖进入可折叠分支抽屉，并可提炼结论回传主话题 | 390px 小屏可读 3 Bot × 10 轮复杂讨论，保留异议而不刷屏主线 |
| Bot 通讯录显式区分账号/模型 + 授权范围开关 | Project Overview rev 5 | 展示稳定 `botId`、`accountHandle`、`model`、能力标签与最小权限开关 | 防止同名不同账户混淆与未授权枚举/越权转发 |
| 委派卡严格来源归属 + 审批门禁 | Project Overview rev 5 | 明确标注「由主 Bot 发起 · 目标 Bot 原始回复」，支持并行对比/取消/重试/追问 | 绝不伪装目标 Bot 直接发言；新接收方或敏感附件必须显式确认 |
| 决策稿版本化 + 人类审批提交 → Multica 权威进展卡 | Project Overview rev 5 + RHEA-612 | 决策稿可编辑升版，勾选“仅提交决策稿、不附带完整私聊”后幂等提交；卡片只同步权威状态与深链接 | 实现 AI 董事会闭环，同时严守 BotArk 不复刻 Multica 调度器的边界 |
| 手机↔桌面衔接条（Hub 状态 + 离线队列 + 桌面接力） | 跨端同步审计 | 区分“Hub 在线”与“桌面本地节点在线/休眠”；桌面离线时自动入队而非直接禁用输入框 | 解决当前移动端桌面离线即半残的痛点，提供可预期的跨端接力体验 |

---

## 3. 隔离原型模块架构与复用边界

本 PR 所有代码严格隔离于新建目录与入口，**不修改**任何现有生产路由、Hub 后端、Adapter 或公共配置：

- **隔离入口**：`src/renderer/boardroom-demo.html` + `src/renderer/src/boardroom/main.tsx`（直接通过既有 `npx vite --config vite.web.config.mts` 访问 `/boardroom-demo.html` 即可运行，无需改动 `vite.web.config.mts` 或 `package.json`）。
- **可复用纯状态机与类型**：
  - `src/renderer/src/boardroom/types.ts`：纯前端视图模型，与 Stage 2 `src/shared/hub/types.ts` 协议字段一一映射，后续可直接绑定真实 Hub Store。
  - `src/renderer/src/boardroom/boardroomStore.ts`：无副作用纯 reducer（支持消息发送/引用/编辑/撤回/置顶/表情、话题切换、树状分支折叠/回复/回传结论、Bot 通讯录授权与发起委派、委派审批/取消/重试/追问、决策稿升版与幂等提交、桌面离线队列与接力）。
  - `src/renderer/src/boardroom/mockData.ts`：100% 合成脱敏虚拟数据（含 5 个统一会话、6 个含同名异号 Bot、3 个群话题、Reddit 树状异议分支、并行委派卡、版本化决策稿与 Multica `RHEA-612` 进展卡）。
- **可复用 UI 组件**（`src/renderer/src/boardroom/components/`）：
  - `UnifiedSessionList.tsx`
  - `TelegramChatView.tsx`
  - `ThreadBranchDrawer.tsx`
  - `BotDirectorySheet.tsx`
  - `DelegationCard.tsx`
  - `DecisionBriefSheet.tsx`
  - `MulticaProgressCard.tsx`
  - `ContinuityBar.tsx`
- **边界与非目标声明**：
  1. 原型顶部常驻「原型演示 · 虚拟数据 · 未接入真实模型/网络」标识，不伪造任何真实 API 响应或联网状态。
  2. 不修改 `App.tsx`、`ChatArea.tsx`、`RoomView.tsx`、`src/renderer/src/components/hub/`（保留给 RHEA-620）、`src/shared/hub/`（保留给 RHEA-615）、`src/adapters/`（保留给 RHEA-618）及公共 Vite/Vitest 配置。
  3. 桌面端自适应 3 栏布局，并内置「桌面视图 / 手机视图 (390×844)」与浅/深色切换，便于评审者一键核验双端效果。
