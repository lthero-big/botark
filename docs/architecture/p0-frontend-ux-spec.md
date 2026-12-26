# BotArk P0/P1 前端架构与统一交互设计规格

> 冻结基线：`https://github.com/lthero-big/botark` @ `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`  
> 关联任务：`RHEA-620`（父任务 `RHEA-612`，对齐项目 Overview rev 5）  
> 适用端：Desktop（Electron Renderer）、Web（`vite.web.config.mts`）、Mobile（iOS SwiftUI / Android Jetpack Compose 交互与数据契约对齐）

---

## 1. 现状审计与可复用资产清单

在基线 commit `41c02d01faca80a3448e1b9ae9e6bb2bf5992234` 上，BotArk 已具备相当成熟的设计系统与桌面/移动端基础能力，但存在**会话壳层四分（私聊 / 本地群聊 / Peer 私聊 / Peer 群聊）**、**上下文黑盒化**、**缺少跨平台 Bot 好友通讯录与私聊委派追踪卡片**，以及**未覆盖「AI 董事会 → 决策稿 → Multica 权威进展」闭环**等结构性缺口。

### 1.1 现有界面与样式体系审计（源码证据）

| 模块 | 关键源码路径 | 现状事实（已实现能力） | 面向目标架构的缺口 |
| :--- | :--- | :--- | :--- |
| **设计 Token 与主题** | `src/renderer/src/styles/globals.css:1-385` | Tailwind v4 `@theme` 定义完整 Sand Light/Dark 体系（`canvas/main/surface/sunken/line/ink/accent/status-*`）、AA 对比度 `status-*-ink`、物理弹簧曲线（`--ease-spring-shape/tap/pop/glide`）、`press`/`press-icon` 触感反馈与 `prefers-reduced-motion` | 保持完全兼容；无需新增重型 UI 库 |
| **基础 UI 原语** | `src/renderer/src/components/ui/{Button,Controls,Dialog,Status,SegmentedControl,IconButton,Field,Avatar,PlatformGlyph,Menu,Select}.tsx` | 覆盖胶囊按钮、`SwitchPill`、`NumberStepper`、Radix `Dialog`/`Menu`、滑动标签 `SegmentedControl`、状态徽章 `StatusBadge`、角色头像 `BotAvatar`、14 平台图标 `PlatformGlyph` | 可直接复用于 Hub 新组件（已验证无 store 耦合或可轻量注入） |
| **三栏主壳层** | `src/renderer/src/components/layout/AppShell.tsx:104-157`、`src/renderer/src/App.tsx:73-102` | 左侧可拖拽宽度的 Sidebar + 中间主内容区 + 右侧 `300px` 弹簧展开 `aside` 详情面板；但按 `selectedBotId` / `selectedPeerId` / `selectedPeerRoomId` 分叉渲染 `ChatArea`、`RoomView`、`PeerDmView`、`PeerRoomView` | 4 套会话视图重复维护消息流、搜索、导出、输入栏；缺乏统一会话壳层与移动端自适应抽屉 |
| **私聊界面** | `src/renderer/src/components/chat/{ChatArea,ChatHeader,MessageList,MessageBubble,Composer,ApprovalCard,TranscriptSearchBar}.tsx` | 支持流式回复、引用回复（`replyToId`/`replyQuote`）、送达态（`sending/accepted/sent/failed/no-reply/superseded`）、工具调用芯片、富文本卡片、附件草稿、模板斜杠菜单、单会话搜索、Muse/Grok 审批卡片 | 缺少消息编辑/撤回历史、线程/分支视图、消息级可见性范围、Bot 实际输入上下文透视、跨 Bot 委派追踪卡 |
| **群聊与分支/记忆/预算** | `src/renderer/src/rooms/{RoomView,RoomInspectorPanel,RoomBranchControls,RoomMemorySection,RoomPromptBudgetEditor,RoomGoalStrip,model}.tsx` | 已实现：自主接力/手动 `@`、单轮上限、从任意消息派生分支（`RoomBranchBanner` + `SendConclusionDialog` + `BranchSourceBadge`）、房间记忆折叠与固定备注（`RoomMemorySection`）、4 档 Prompt 预算编辑（`RoomPromptBudgetEditor`）、任务进度条（`RoomGoalStrip`） | 1）无法透视每轮发给单个 Bot 的真实 Prompt、Token 与重复率；2）分支仅支持整房复制，缺会话内轻量树状线程；3）无消息级 Bot 可见性 ACL；4）无董事会异议保留/版本化决策稿视图 |
| **统一决策与实时运行** | `src/renderer/src/components/workspace/{DecisionInbox,LiveRunsOverviewPanel,LiveRunsPanel}.tsx` | 已有跨来源统一审批收件箱（Hermes/Muse/DS Bot/Dispatch MCP/Vault/Mini App/Peer Sync）及实时运行总览（阶段徽章、计时、卡死提醒、停止确认） | 可直接承接跨 Bot 委派审批与运行态观测，但缺少嵌入聊天流中的单次/并行委派追踪卡与 Multica 权威任务卡 |
| **Web 与移动端** | `vite.web.config.mts`、`ios/BotArk/README.md`、`android/BotArk/README.md` | Web 模式复用同一 renderer；iOS（SwiftUI）与 Android（Jetpack Compose）通过本地 LAN/Tailscale WS (`snapshot-patch-v1`) 同步 14 平台、Decision Inbox、协作群、分支结论回传、只读房间记忆与 Live Runs | 强依赖桌面常开与快照推送；缺少独立 Hub 增量游标状态指示、移动端 Bottom Sheet 版上下文透视器与好友委派面板 |

### 1.2 现有组件复用矩阵（Stage 1 交付 & Stage 2 接入）

| 目标能力 | 复用现有模块 | 新增 / 演进方式 |
| :--- | :--- | :--- |
| **右侧上下文透视抽屉** | `AppShell` 右侧 `aside` 槽位、`Section` (`components/info/Section.tsx`)、`RoomPromptBudgetEditor`、`RoomMemorySection` | 新增独立组件 `ContextInspectorDrawer`；Stage 2 在消息元信息栏增加“透视上下文”触发按钮，并在抽屉内嵌“调整预算”跳转至 `RoomPromptBudgetEditor` |
| **讨论分支与结论回传** | `RoomBranchBanner`、`SendConclusionDialog`、`BranchSourceBadge` (`rooms/RoomBranchControls.tsx`) | 保留并扩展：支持从任意树状线程升级为独立分支；`SendConclusionDialog` 演进支持引用溯源与决策稿草稿导入 |
| **跨 Bot 好友通讯录** | `BotAvatar`、`PlatformGlyph`、`StatusBadge`、`SwitchPill`、`SegmentedControl`、`TextInput` | 新增独立组件 `BotDirectoryPanel`；Stage 2 挂入左侧导航“好友/目录”入口及 Composer `@委派` 选择器 |
| **跨 Bot 委派追踪卡** | `ApprovalCard` 卡片骨架、`StatusBadge`、`Button`、`DecisionInbox` 审批决策流 | 新增独立组件 `DelegationTraceCard`；复用 `ApprovalCard` 的安全确认语气与展开明细模式，嵌入 DM 与群聊消息流 |
| **统一搜索与置顶** | `TranscriptSearchBar` (`components/chat/TranscriptSearchBar.tsx`) | Stage 2 扩展过滤维度（作者/Bot、仅含附件、仅决策/异议、仅特定线程） |

---

## 2. 视觉方向与设计锁定（Reference Lock & Decision Ledger）

本项目在既有成熟产品内演进，严格执行**“保留 BotArk Sand Token 体系 + 吸收高信息密度工具界面工艺”**策略，拒绝通用 AI 紫色渐变、发光玻璃态或照搬 Telegram/Reddit 外观。

### 2.1 Reference Lock

- **Primary Visual Foundation**：BotArk 现有 Sand Design System（`src/renderer/src/styles/globals.css`）
- **必须保留的特征（Preserve）**：
  1. 冷静中性画布与纯白卡片层级：`bg-canvas` (`#f5f5f5` / `#0e0e0e`) → `bg-main` (`#ffffff` / `#161616`) → `bg-surface` / `bg-sunken`，用 `1px` `border-line` 区分层次，不堆重阴影。
  2. 克制的单一强调色与 AA 语义色：仅主 CTA、当前激活态与引用焦点使用 `accent-600` (`#1680f3`)；运行/在线/警告/错误文字严格使用 `status-*-ink` 确保浅/深色模式对比度达 WCAG AA。
  3. 数值可读性：所有 Token 数、字符数、重复率百分比、游标索引、延迟毫秒统一使用 `tabular-nums` + 等宽摘要（`font-mono` 用于 `request_id`、`botId`、Prompt 载荷）。
  4. 触感弹簧微动效：交互控件沿用 `press` / `press-icon`，尊重 `prefers-reduced-motion`。
- **定向借鉴的交互工艺（Borrow Only）**：
  1. *Anthropic Console Usage & Linear Side Sheet*：右侧抽屉顶部固定“关键指标对比条 + 游标/模式胶囊”，主体分区折叠（包含项 / 过滤原因 / 原始负载），不挤压主对话阅读宽度。
  2. *Jace AI Integrations Directory & Intercom OAuth Consent*：搜索 + 分组/能力双层过滤芯片，卡片内显式呈现账户句柄与模型防止同名混淆，权限切换和敏感上下文确认采用“默认折叠明细 + 明确范围说明”模式。
  3. *Notion 产品界面克制原则*：嵌入式追踪卡使用中性 `bg-surface` + `border-line-strong` 与轻量左/顶状态条，绝不压过用户和 Bot 的对话正文。
- **明确拒绝（Reject）**：紫粉渐变背景、无语义 emoji 装饰标签、拟物气泡尾翼照搬 Telegram、社区投票/Karma 样式照搬 Reddit、引入新 CSS/组件库。

### 2.2 Decision Ledger

| 设计决策 | 依据来源 | 角色约束 | 理由 |
| :--- | :--- | :--- | :--- |
| 重复率 ≥ 35% 触发琥珀色 `status-attention-ink`，≥ 60% 触发红色 `status-error-ink` | BotArk `globals.css` 语义色 + P0 群聊重复历史痛点 | 状态色仅用于阈值告警条与徽章，不染整卡背景 | 让用户一眼识别无状态轮换或游标归零导致的 Token 浪费 |
| 通讯录卡片强制双行显示 `accountHandle` + `botId` 短码 | 项目 Overview “同名/不同账户必须明确区分” | `font-mono` 仅用于身份标识，与人类可读名称拉开层级 | 避免多账号 Grok/Dot/Muse 委派错对象 |
| 委派卡片中目标 Bot 回复强制带“来源归属栏”且默认折叠长原文 | 项目 Overview “不能伪装目标 Bot 已回复” | 归属栏固定于回复顶部，含 `request_id`、平台、账户与模型 | 明确区分“主 Bot 总结”与“目标 Bot 原始意见”，保持主线程清爽 |
| 董事会决策稿提交 Multica 必须过显式门禁卡片 | 项目 Overview rev 5 “未经授权不得发送完整私聊或未确认决策” | 主按钮仅在用户勾选范围确认后启用 | 防止草稿误发、重复建单或私聊泄露 |

---

## 2.5 MCP 实测调研与 8 条核心操作 Flow 跨端一致性规格

### MCP 工具可用性诚实声明

| 设计调研 MCP | 当前运行环境状态 | 实际调用与证据说明 |
| :--- | :--- | :--- |
| **Refero MCP** | **可用（已实测调用）** | 已调用 `refero_search_styles`、`refero_get_style`、`refero_search_flows`、`refero_get_flow`、`refero_search_screens`，获取真实 Flow ID、步骤拆解与页面 URL |
| **Folio MCP** (`design.lthero.com`) | **可用（已实测调用）** | 已调用 `semantic_search`（组件与设计原子）、`search_components`、`get_component`，检索可复用交互、弹簧动效原子及 Folio 内已归档的 `21st.dev` / `Mobbin` 标本 |
| **Mobbin MCP** | **可用（已实测调用）** | 已调用 `search_flows`（iOS/Web），实测检索 `Grok Bot` iOS 回复消息流程与 `Notion` Web 接入 AI Connector 流程，并结合 Folio 已归档 Mobbin 标本 |
| **21st MCP（独立服务）** | **未挂载（不可用）** | 当前运行时未配置独立 `21st` MCP Server，未编造直接调用；与 21st.dev 相关的可复用组件证据均如实取自 Folio MCP 索引的真实条目与源链接 |

### 8 条核心操作 Flow 参考证据与选择理由

| # | 核心操作 Flow | 实测 MCP 参考来源（真实 ID 与链接） | 选择理由与借鉴要点（贴合 BotArk Sand，不照搬） | 桌面端 ↔ 移动端一致性规则 |
| :--- | :--- | :--- | :--- | :--- |
| **F1** | **初次接入 / 账号绑定** | Refero Flow `#7723` Factory Onboarding (`https://refero.design/flows/7723`)；Flow `#9917` Integrations Review & Connect (`https://refero.design/flows/9917`)；Mobbin Web Flow Notion *Connecting an AI connector* (`https://mobbin.com/flows/7ebf1f4f-6b89-4d52-805f-7d201d4a8e8e?tab=screens`) | Factory 与 Notion 将“账号身份 → 作用域分离 → 连接器授权确认 → 本地 Bridge 激活”分步隔离且每步给出明确状态反馈；`#9917` 在连接第三方后原位切换为 `Connected + Manage`，不打断当前列表上下文 | 桌面端分步向导弹窗与移动端单页栈步骤一一对应；均显式区分个人/工作账户句柄，不自动上传 Cookie/密钥 |
| **F2** | **设备配对与跨端同步** | Refero iOS Flow `#12607` WhatsApp QR Scanner (`https://refero.design/flows/12607`)；Flow `#4150` Mozi Scan-to-Connect (`https://refero.design/flows/4150`) | 四步闭环极简：`扫码识别 → 底部加载握手 → 明确成功确认卡（含设备/连接信息） → 直达可用列表`；未确认前不静默跳转 | 桌面端展示一次性 QR + 设备撤销列表；移动端复用 4 步闭环并在配对后立即显示 Hub 增量游标同步状态 |
| **F3** | **会话列表 / 私聊 / 群聊** | Refero iOS Flow `#11665` XChat Create & Start Conversation (`https://refero.design/flows/11665`)；Folio `ui-mobbin-gumloop-agents` (`https://design.lthero.com/item/ui-mobbin-gumloop-agents`, 源 `https://mobbin.com/screens/7da1e89d-5538-412a-98f7-cb2b50e52fe9`) | XChat 将“新建单聊”与“多选成员建群”收敛在同一入口路径，创建后直接进入会话并回写主列表；Gumloop 用清晰分区分开常用智能体与近期活动 | 桌面 Sidebar 与移动端会话 Tab 共用同一分组结构（置顶 / 私聊 / 群聊与董事会），新建 DM 与群聊共用统一选人壳层 |
| **F4** | **消息收发、引用、线程与搜索** | Mobbin iOS Flow Grok Bot *Replying to a message* (`https://mobbin.com/flows/b9eebd78-52fd-4e95-95b5-b0e9590448d1?tab=screens`) & BFF *Replying to a thread* (`https://mobbin.com/flows/7ae29136-ab85-4910-8497-beabd901a713?tab=screens`)；Refero iOS Flow `#12625` / `#12666` / `#11212`；Folio `news-x-agent-citations` & `ui-21st-chip-reorder` | Grok Bot iOS 展示清晰的单消息引用回复反馈；`#12625` 明确区分快速反应条与次级消息操作（回复/转发/复制/删除）；`#12666` 强调会话内原位高亮与无结果反馈；`news-x-agent-citations` 用轻量灰底胶囊+展开来源列表实现可追溯引用；`ui-21st-chip-reorder` 给出上下文胶囊键盘可访问排序范式 | 桌面悬停操作条 / 快捷键 `R` 与移动端长按动作菜单暴露完全一致的语义动作集（引用、线程、上下文透视、编辑、撤回） |
| **F5** | **Bot 好友通讯录 / 委派 / 结果** | Refero Screen `#097157ee` Jace AI Integrations (`https://refero.design/pages/097157ee-9360-41e8-8697-5aed6ca347ff`)；Folio `ui-21st-tool-call-indicator` (`https://design.lthero.com/item/ui-21st-tool-call-indicator`, 源 `https://21st.dev/@mmrahmanbappi/components/tool-call-indicator`) & `ui-21st-kuratlielia-chip-group` (`https://design.lthero.com/item/ui-21st-kuratlielia-chip-group`) | Jace AI 提供“搜索 + 分类芯片 + 卡片网格”清晰信息架构；`tool-call-indicator` 的“运行态状态胶囊 → 完成勾 + 摘要 → 点击展开原始过程/耗时 + 重试”状态机与 BotArk `DelegationTraceCard` 高度契合；`chip-group` 给出键盘可访问多维筛选与已选保持可见范式 | 桌面双列卡片/并行双栏对比，移动端退化为单列卡片 + 顶部目标分段切换，保留完整来源归属与原始回复折叠态 |
| **F6** | **调度 / 配额 / 实例管理** | Refero Flow `#8713` ElevenLabs Usage Analytics (`https://refero.design/flows/8713`)；Flow `#3851` Cohere Billing Usage (`https://refero.design/flows/3851`)；Flow `#12535` Cushion Workspace Members (`https://refero.design/flows/12535`)；Screen `#865a7bf8` Anthropic Usage (`https://refero.design/pages/865a7bf8-9a2a-4a62-8709-2fa28f9f0dbb`) | Anthropic/ElevenLabs/Cohere 以单屏可读的数值汇总 + 维度筛选 + 明细表呈现用量；Cushion 对移除/停用成员提供二次确认与列表即时计数刷新 | 桌面 `ContextInspectorDrawer` + `LiveRunsOverviewPanel` 与移动端卡片共享同一指标语义（Token、重复率、游标、耗时、卡死态与停止确认） |
| **F7** | **安全与委派审批** | Refero Flow `#683` Intercom Install & Permissions (`https://refero.design/flows/683`)；Flow `#1316` Stripe Permissions Modal (`https://refero.design/flows/1316`)；Folio `ui-solid-glass-ask-card` (`https://design.lthero.com/item/ui-solid-glass-ask-card`) | Intercom/Stripe 采用“默认摘要 + 可展开权限范围明细 + 明确授权/拒绝按钮 + 授权后状态回显”；`ask-card` 的核心原则“琥珀眉题待决态 → 决策后原地置灰留档”直接适用于聊天流内委派审批与董事会交接确认 | 审批卡在桌面端与移动端展示相同字段（原因、新接收方/敏感标记、发送字符数、已隔离私密条数、批准/拒绝），绝不自动决策 |
| **F8** | **离线 / 异常恢复** | Refero iOS Screen `#37712fff` Claude Network Error (`https://refero.design/screens/37712fff-e394-4d72-8283-b58699b17a72`)；Screen `#68d9c8c4` Roi Offline Chat (`https://refero.design/screens/68d9c8c4-e84b-44b4-afa8-1eabbcde8507`)；Screen `#f0b59c3b` Medium Offline Retry (`https://refero.design/screens/f0b59c3b-927f-480d-8984-b0344ed6abdc`) | Claude iOS 在断网时保留底部输入框并给出就地红框错误与 `Retry` 按钮，不清空草稿；Roi 在离线态允许查看离线提示并继续编辑排队 | 桌面与移动端共用 `queued_offline` / `failed` 乐观队列状态与幂等重试键；桌面节点离线时明确区分“云端 Hub 在线”与“本机工具不可用” |

> **Folio 动效原子采纳说明**：在遵循 `globals.css` 物理弹簧曲线与 `prefers-reduced-motion` 前提下，借鉴 Folio 设计原子 `motion-interior-accordion/stiff-chevron-spring`（箭头转向快于内容展开，提前建立“点到了”的确认感）与 `ui-getdesign-wise/fee-spring-panel`（收起至终态干净隐藏，不残留半行文字截断）。

### 8 条核心 Flow 统一端到端状态流转图

```mermaid
flowchart TD
  F1["F1 初次接入 / 账号绑定<br/>多平台账户句柄与本地密钥隔离"] --> F2["F2 设备配对<br/>QR 握手 → 确认卡 → Hub 游标同步"]
  F2 --> F3["F3 统一会话列表<br/>私聊(2方) / 群聊与董事会(N方)"]
  F3 --> F4["F4 消息收发与治理<br/>引用 / 线程 / 可见性ACL / 搜索 / 附件按需"]
  F4 --> F5["F5 Bot 好友通讯录 & 跨 Bot 委派<br/>单目标或并行比较 · 来源归属不伪装"]
  F5 -->|"新接收方 / 敏感上下文 / 高风险写操作"| F7["F7 审批门禁<br/>裁剪预览 → 批准/拒绝 → 原地留档"]
  F7 -->|"批准"| F5
  F4 --> F6["F6 调度 / 上下文透视 / 配额与实例<br/>Token与重复率条 · Cursor · Live Runs"]
  F5 --> F6
  F3 -.->|"断网 / 桌面节点离线 / 超时"| F8["F8 离线队列与异常恢复<br/>保留草稿 · 幂等重试 · 切换可用节点"]
  F8 -.->|"重连 / 游标追平"| F4
```

### 真实移动小屏一致性验收基线（375px / 390×844 视口）

> **诚实范围声明**：本基线用于校验通用组件响应式规则与桌面↔移动语义一致性；**本 PR 交付的 3 个桌面/通用 React 组件及 Node 单测不替代 `RHEA-616` 独占负责的独立移动端可点击原型与真机/小屏实测验收**。

1. **无横向溢出**：在 `375px` 宽度下，`ContextInspectorDrawer`、`BotDirectoryPanel`、`DelegationTraceCard` 所有卡片、等宽 `request_id`/`botId` 与筛选栏均可自动换行或横向滚动，页面根容器 `scrollWidth <= clientWidth`。
2. **触控与可读性**：移动端关键操作按钮（审批、重试、取消、开关、折叠原始回复）可点击热区通过间距/最小尺寸满足移动端拇指操作；状态文案保持 `status-*-ink` AA 对比度。
3. **并行比较小屏降级**：`DelegationTraceCard` 在 `< 768px`（`grid-cols-1 md:grid-cols-2`）自动从双列并排降级为单列堆叠，并可点击顶部目标 Tab 聚焦单个 Bot，避免窄屏文本挤压。
4. **流程状态零分叉**：上述 F1–F8 的状态枚举（`DelegationStatus` 9 态：`queued / pending_approval / running / partial / completed / failed / timed_out / blocked / cancelled`；`HubPresenceStatus` 5 态；`ContextExclusionReasonCode` 8 项权威后端排除原因 + 2 项 UI 展示扩展；`ExternalTaskAuthorityStatus` 7 态）在桌面、Web、iOS、Android 间保持 1:1 映射。

---

## 3. 私聊 / 群聊统一信息架构

### 3.1 统一会话壳层（DM 即两方会话）

将现有割裂的 `ChatArea`（DM）与 `RoomView`（本地群聊）收敛为统一的 `ConversationShell` 抽象（Stage 2 渐进落地，不破坏既有本地存储）：

```mermaid
flowchart LR
  Sidebar["统一会话列表 Sidebar<br/>置顶 / 私聊 / 群聊与董事会 / Bot通讯录"] --> Shell["Unified ConversationShell"]
  Shell --> Header["ConversationHeader<br/>会话身份 · 成员/在线态 · 同步游标 · 搜索 · 置顶条"]
  Shell --> Stream["Unified MessageStream<br/>消息卡片 · 引用链 · 线程入口 · 委派追踪卡 · Multica权威卡"]
  Shell --> Composer["Unified Composer<br/>@收件人/委派 · 引用预览 · 可见性范围 · 附件按需 · 斜杠模板"]
  Shell --> Drawer["Adaptive Right Drawer (300–420px / Mobile Sheet)<br/>上下文透视 | 线程树 | 董事会决策稿 | 成员与权限"]
```

- **私聊（DM）**：本质为 `participants = [user, primaryBot]` 的两方会话；支持所有统一消息原语（引用、编辑、撤回、搜索、置顶、附件按需加载、跨 Bot 委派、上下文透视），仅默认隐藏“多成员接力模式切换”与“群体发言轮次上限”。
- **群聊 / AI 董事会**：`participants = [user, bot_1, ..., bot_n]` 的多方会话；在同一壳层上开启成员可见性控制、串行/并行接力、树状线程与决策收敛抽屉。
- **独立 Hub 同步状态指示**：Header 右侧呈现紧凑连接状态胶囊（`Hub 已同步 · cursor #1842` / `离线队列 2 条待发送` / `仅本地桌面在线`），取代原有强绑定局域网配对的状态假设。

### 3.2 消息生命周期（对标 Telegram 交互语义，贴合 BotArk 视觉）

| 能力 | 交互与视觉规格 | 关键边界与审计要求 |
| :--- | :--- | :--- |
| **稳定 ID 与送达/已读态** | 每条消息右下元信息区展示状态图标：`sending`（时钟）→ `queued_offline`（离线云+队列序）→ `delivered_hub`（单勾）→ `delivered_provider`（双勾浅色）→ `read/consumed`（双勾强调色，悬停显示哪些 Bot 的 `cursor` 已消费此消息）→ `failed`（红叹号+原地重试按钮） | 失败重发严格携带原 `clientMessageId` 幂等键，UI 禁止产生重复气泡 |
| **引用 / 回复（Quote & Reply）** | 悬停/长按或按 `R` 触发回复；Composer 顶部展示紧凑引用条（作者 + 单行截断 + 清除 `×`）；消息流中引用块可点击平滑滚动并高亮锚定原消息（复用 `revealTranscriptRow`） | 显式引用默认进入目标 Bot 本轮上下文编译器高优先级列表，即使原消息早于最近窗口 |
| **编辑与撤回 / 删除** | 人类消息支持就地编辑（展示 `已编辑 v2` 可点击查看修订对比）；删除分为“仅对后续模型隐藏”与“撤回删除内容”。撤回后原位保留极简占位行（`消息已撤回 · 保留审计编号`），不伪造未发生过 | 严格分离可删除正文与必要审计元数据（时间、作者、操作者、事件序号） |
| **转发（Forward）** | 支持转发至其他 DM/群聊，弹窗显式选择“保留原始来源归属”或“脱敏摘要转发”，转发卡带来源会话标识 | 跨工作区或含私聊敏感标记的消息转发前需二次确认，禁止一键批量导出全量私聊 |
| **置顶（Pin）** | Header 下方固定 36px 单行置顶条（多条时显示 `1/3` 切换与展开列表），常用于固定会议目标、约束清单、当前决策稿 vN | 置顶消息可一键标记为“核心约束”，提示上下文编译器禁止静默裁剪 |
| **表情回应（Reactions）** | 轻量胶囊（`👍` / `⚠️ 异议` / `📌 纳入决策` 等结构化反应），兼具快速表态与董事会筛选标记 | 键盘可通过消息操作栏访问，不依赖仅悬停可见 |
| **搜索与分页** | 复用并扩展 `TranscriptSearchBar`（`⌘/Ctrl+F`）：支持全文检索、按作者/Bot、按线程、按类型（含附件 / 含委派 / 含决策）过滤，上下翻页定位并高亮命中词 | 支持服务端/Hub 历史增量分页拉取，不一次性把万条历史塞进 DOM |
| **附件按需加载** | 消息流中大文件/代码片段/日志以轻量引用卡呈现（文件名、大小、SHA 摘要、授权状态：`未发送给模型` / `已授权给 @Grok`）；点击预览按需拉取内容 | 附件默认**不**内联注入所有 Bot Prompt，仅在被显式引用且目标 Bot 具备读取权限时按需取回 |

### 3.3 树状线程、讨论分支与可见性范围（对标 Reddit 讨论治理）

1. **两级分支模型（轻量线程 + 独立分支）**：
   - **L1 会话内树状线程（Inline Thread）**：在任意消息点击“开启讨论线程”可在右侧抽屉展开父子缩进树（最多视觉缩进 3 层，超过 3 层用“继续展开子分支”折叠，避免移动端窄屏挤压），主消息流仅显示紧凑汇总胶囊（`3 条子讨论 · 1 项异议 · 最近由 @Muse 回复`）。
   - **L2 独立派生分支（Branched Conversation）**：直接复用现有 `RoomBranchControls.tsx` 的 `RoomBranchBanner`、`SendConclusionDialog` 与 `BranchSourceBadge`。当某个线程需要长期探索或更换成员组合时，用户可点击“升级为独立分支”，保留 `branchOrigin` 双向溯源，结束后经用户明确确认把结论回传父会话。
2. **消息/线程级可见性范围（Visibility ACL）**：
   - 彻底告别“群聊默认全集转发”。Composer 左侧提供紧凑“可见范围”选择器：
     - `全部当前成员`（群聊默认，仍受单 Bot 角色与禁言约束）
     - `仅指定 Bot`（勾选目标 Bot，其他 Bot 的可见历史与编译器输入均不含此消息）
     - `仅人类备注（私有）`（任何 Bot 均不可见，用于人工批注与记录思路）
   - 消息气泡角落以低调锁形/眼形徽章标示受限范围（如 `仅 @Dot、@Grok 可见`），确保人类随时核对隔离边界。
3. **群聊治理控制**：
   - 成员角色（主控/评审/检索/观察者）、临时禁言/暂停参与（不删除历史）、单轮最大发言数（复用 `NumberStepper`）、人工一键停止/恢复、失败重试与明确错误码、以及外部输入/网页内容触发的**潜在提示注入隔离警告条**（以 `status-attention` 标注并禁止自动触发跨 Bot 委派或写操作）。

---

## 4. Bot 实际上下文透视交互（`ContextInspectorDrawer`）

围绕核心痛点“用户看不清到底发了什么给每个 Bot、为何重复传历史、为什么某条约束被漏掉”，设计完全透明的上下文透视器：

### 4.1 入口与触发

- **每条 Bot 回复底部元信息栏**增加紧凑按钮：`上下文 · 1.4k tok`（若该轮存在高重复率或敏感过滤，附加小圆点提示）。
- **键盘快捷键**：聚焦消息按 `I` 或 `⌘/Ctrl+Shift+I` 打开右侧 `ContextInspectorDrawer`；按 `Esc` 关闭并将焦点归还触发按钮。
- **对比切换**：抽屉头部支持切换同一轮次中不同 Bot（如 `@Dot` / `@Grok` / `@Muse`），直观对比各模型实际收到的差异化上下文。

### 4.2 信息架构与四层隔离呈现

1. **顶部指标卡（量化透明）**：
   - 估算 Input Tokens（若配置了预算，展示 `已用 / 预算` 进度条）与总字符数。
   - **重复字节与重复率对比条**：展示 `duplicateBytes` 与 `duplicateRate`，并对比“旧版全量重放估算字节”，清晰量化增量编译器的真实省流效果（不虚报、无数据时显示 `—`）。
2. **会话游标与运行模式徽章**：
   - `有状态续接（Stateful）`：展示 `providerSessionId` 截断值、当前 `cursor` 位置（如 `第 18 / 24 条`）及是否发生 `sessionRotated` 轮换告警。
   - `无状态编译（Stateless）`：展示上下文编译器按预算重建标记及稳定前缀缓存命中率（`prefixCacheHitRate`）。
3. **敏感内容与安全隔离提示区**：
   - 列出本轮检测并脱敏或拦截的敏感字段（如疑似密钥、私聊引用拦截），明确标注 `已脱敏` 或 `已阻断`。
4. **三标签细粒度审计（复用 `SegmentedControl`）**：
   - **包含项（Included）**：按类别分组（核心约束/决策、结构化摘要、增量原文、显式引用、附件引用）。每项显示字符/Token 占用、来源消息 ID 锚点（点击跳转到主聊天流对应消息）；标注 `📌 不可静默丢弃` 锁标；每条摘要支持点击**“人工纠偏”**触发回调修改摘要或锁定为固定约束（Stage 2 联动 `RoomMemorySection` 与 `RoomPromptBudgetEditor`）。
   - **已排除 / 过滤原因（Excluded）**：明确列举未发送给该 Bot 的消息/附件及其原因标签（`权限不可见` / `游标已消费` / `预算裁剪` / `敏感拦截` / `分支隔离` / `附件按需未加载`）与节省字符数，杜绝“静默丢失”。
   - **完整发送负载（Raw Payload）**：只读等宽代码块展示发给该 Bot 的最终编译文本，提供“一键复制（脱敏版）”按钮。

---

## 5. Bot 好友通讯录与跨 Bot 私聊委派交互

### 5.1 Bot 好友通讯录（`BotDirectoryPanel`）

将跨平台 14 类 Bot 抽象为用户可自主管理的**个人智能体通讯录**，不强制固定中心 Bot：

- **精确身份防混淆**：每个 Bot 卡片必须同时呈现：
  - 头像 + 名称 + 在线状态（`StatusBadge`）
  - 平台徽章（`PlatformGlyph` / 平台名）
  - **账户标签与句柄**（如 `工作账号 · @lthero-work`）+ **模型版本**（如 `grok-4` / `gemini-2.5-pro`）+ 稳定 `botId` 短码
  - 当列表中存在同名 Bot 时，高亮“同名多账号提示”胶囊，强制通过账户句柄区分。
- **能力标签与筛选**：
  - 标准化 8 类能力标签（与后端 `src/shared/hub/types.ts` `BotCapabilityTag` 1:1 对齐）：`检索 (search)`、`设计 (design)`、`编码 (coding)`、`分析 (analysis)`、`执行 (execution)`、`推理 (reasoning)`、`多模态 (multimodal)`、`原生 MCP (mcp_native)`。
  - 顶部支持关键词搜索（匹配名称、平台、账户、模型、所属设备、Bot ID）、分组芯片（`全部` + 自定义分组）与能力过滤。
- **节点归属与桌面离线降级**：
  - 每个条目携带 `targetLocality`（`cloud` / `desktop_local`）、`ownerDeviceId`（桌面桥接设备 ID）与 `desktopNodeStatus`（`online` / `offline`）；当 `desktop_local` Bot 所属桌面离线时，顶部与卡片内显式展示 `桌面离线 · 本地能力暂不可用` 并禁用即时委派，同时 `cloud` Bot 保持完全可用。
- **授权与可见性控制（零未授权枚举）**：
  - 启停开关（`SwitchPill`）：控制该 Bot 是否参与 Hub 活跃调度。
  - **接收跨 Bot 委派范围**（`callableScope`）：
    - `关闭 (none)`：仅人类直接私聊，对其他 Bot 不可见、不可枚举。
    - `每次询问 (ask)`：允许被受权主 Bot 建议或点名，但每次委派前必须经人类点击审批。
    - `仅白名单 (allowlist)`：仅允许用户指定的好友 Bot 发起咨询（显示白名单数量）。
    - `所有受权好友 (authorized)`：允许通信录内已授权好友直接发起只读咨询（高风险/敏感上下文仍需确认）。
  - 平台协议诚实标识：标注是否原生支持 MCP/工具直连，不支持的平台标明“经 BotArk Hub 合规显式桥接”。

### 5.2 跨 Bot 私聊委派流程与追踪卡（`DelegationTraceCard`）

支持用户任选主对话 Bot（如 Dot），在私聊或群聊中以自然语言（“去问一下 Grok 和 Muse 对这个方案的看法，再给我总结”）或快捷委派入口发起咨询：

```mermaid
sequenceDiagram
  actor User as 用户
  participant Primary as 主对话 Bot (如 Dot)
  participant Hub as BotArk Hub 委派护栏
  participant Targets as 目标 Bot (Grok / Muse / Gemini)

  User->>Primary: 发起咨询 / 并行比较指令
  Primary->>Hub: delegation.request(request_id, targets, minimalContext)
  Hub->>Hub: 校验授权通讯录 / 防循环深度 / 敏感信息检测
  alt 新接收方 或 含敏感上下文
    Hub-->>User: 聊天流内渲染 DelegationTraceCard (需审批态)
    User->>Hub: 查看裁剪上下文预览 → 点击「批准发送」或「拒绝」
  end
  Hub->>Targets: 在独立可追踪会话并发投递（不建公开群、不污染旧私聊）
  Targets-->>Hub: 流式进度 / 原始回复 / 部分失败
  Hub-->>User: 原线程实时更新 DelegationTraceCard（来源归属 + 可折叠原始回复）
  Primary-->>User: 基于已回传结果生成综合总结（附引用原 request_id）
```

- **卡片视觉与状态机**（`DelegationTraceCard`）：
  - **头部归属区**：明确标识 `主 Bot (@Dot) 委派咨询`、`模式徽章`（同步 / 异步 / 并行比较）、`request_id` 等宽标识、调用链深度（如 `深度 1/3`，防自发循环互问）以及完整 9 态聚合状态徽章（与后端 `DelegationStatus` 1:1 对齐：`queued 排队中` / `pending_approval 待审批` / `running 运行中` / `partial 部分成功` / `completed 已完成` / `failed 失败` / `timed_out 已超时` / `blocked 已阻断` / `cancelled 已取消`）。
  - **单目标 vs 多 Bot 并行比较态**：
    - 单目标：紧凑单栏，顶部呈现目标 Bot 身份（名称、平台、账户句柄、模型）+ 状态 + 耗时，主体为摘要与可折叠“查看原始回复”。
    - 多 Bot 并行比较（≥ 2 目标）：支持**并排/卡片网格对比**与**单目标聚焦切换**，清晰标出每个目标的独立状态（如 Grok 已完成、Muse 运行中、Gemini 失败），支持对单个失败/超时目标重试而不重发已成功目标。
  - **绝不伪装目标 Bot 发言**：原始回复区域始终包裹在独立 `bg-sunken` 来源面板中，顶部固定显示“来自 `{targetBotName}` · `{platformName}` · `{accountHandle}` 的原始回复（独立会话 `{traceConversationId}`）”。
  - **审批门禁内嵌态（`pending_approval`）**：展示触发原因（首次向新接收方发送 / 检测到敏感上下文）、将发送的最小上下文摘要与字符数、已自动剔除的私密历史条数，提供明确按钮：`批准本次发送` / `拒绝`。
  - **生命周期回调**：`queued`/`pending_approval`/`running` 支持`取消`；`failed`/`timed_out`/`partial`/`cancelled` 支持`重试`（`blocked` 显式展示阻断原因且不允许静默重试）；`completed`/`partial` 支持`追问`（携带关联 `request_id` 续问目标 Bot）。

---

## 6. 终局闭环 UX：AI 董事会 → 决策文档 → Multica 执行 → 结果回到统一入口

依据项目 Overview revision 5，本节完整定义不取代 Multica、却在 BotArk 统一入口完成“讨论 → 收敛 → 审批交接 → 追踪闭环”的端到端前端交互规格。

### 6.1 董事会讨论收敛视图（Boardroom Convergence View）

当群聊切换为“董事会模式”或用户点击“收敛为决策稿”时，右侧抽屉（桌面宽屏可扩展为 `440px` 分屏，移动端为全屏 Sheet）展示三段式收敛工作台：

1. **多方立场与异议保留区（Position & Dissent Ledger）**：
   - 自动/手动将各 Bot 意见归类为：`共识提案`、`核心异议 / 反对意见`、`关键证据与约束`、`待决问题`。
   - **异议保留铁律**：凡标记为 `⚠️ 异议` 的条目不得在生成决策稿时被静默折叠或删除；必须以独立折叠区块保留提出 Bot 的原始身份、理由与原文消息链接（`sourceMessageIds`），由人类明确选择“采纳修订”或“记录为已知风险/暂不采纳”。
2. **可编辑、版本化决策稿（Versioned Decision Brief）**：
   - 标准结构化 Markdown 模板（支持区块级编辑与原始 Markdown 切换）：
     - `背景与问题`、`目标`、`核心决定`、`范围与非目标（Non-goals）`、`具体需求`、`设计/技术约束`、`验收标准`、`风险与保留异议`、`依赖项`、`待决事项`
   - 每条核心需求/决定右侧附带引用气泡（如 `[#12 @Dot] [#19 @Muse]`），点击可反跳至主聊天流对应消息核验依据。
   - 版本控制条：显示 `v1 草稿` → `v2 修订中` → `v3 已定稿`，支持查看与上一版本的 diff、一键让指定 Bot 审校当前版本（仅传递决策稿与选中异议，不泄露无关闲聊）。

### 6.2 审批交接门禁（Multica Handoff Gate）

用户点击“提交至 Multica 执行”时，弹出强制确认对话框（复用 `Dialog` + `ApprovalCard` 信息结构），**严禁任何 Bot 绕过人类自动创建 Multica Issue**：

- **目标定位**：选择已通过 OAuth/MCP 授权的 Multica 项目、父 Issue（可选）与默认负责小队/成员（实时来源于 Multica MCP，不本地伪造列表）。
- **提交边界确认清单（必须显式核对）**：
  - 仅提交：`决策稿 v3`（Markdown 正文或 Workspace Doc 链接）+ 明确勾选的脱敏附件引用；
  - **绝不发送**：完整原始私聊/群聊记录、个人记忆、账号 Cookie/密钥、未确认草稿。
  - **幂等防重保护**：展示由 `(conversationId, decisionDocId, version)` 生成的幂等提交键；若该版本已关联外部 `RHEA-xxx`，按钮变为“以受控变更说明更新已关联任务”，严禁重复建单。
- 提交成功后，在原私聊/群聊消息流插入**权威任务进度卡**，记录外部 `issueId`、`identifier`、关联决策稿版本与提交人。

### 6.3 聊天流中的权威任务进度卡（Authoritative Task Progress Card）

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ [Multica 权威同步]  RHEA-620 · 执行中 (in_progress)     同步于 2 分钟前 │
│ 统一会话交互设计、Bot 上下文透视器与跨 Bot 委派组件                      │
├─────────────────────────────────────────────────────────────────────────┤
│ 依据决策稿：v3 (已确认) · 负责：DE 前端工程师-neon                       │
│                                                                         │
│ 里程碑进展                                                              │
│  ✓ 现有 UI/样式审计完成   ● 独立组件实现与单测   ○ 提交 PR 待验收        │
│                                                                         │
│ 关键产物 / PR                                                           │
│  • PR #48: [RHEA-620] feat(hub): add context inspector & delegation UI  │
│  • 验证证据: typecheck:web ✓ · vitest 26/26 ✓                           │
│                                                                         │
│ [!] 需你决定的阻塞（若有则高亮置顶；无则不显示）                          │
│  • 请确认移动端抽屉默认折叠高度与审批快捷入口位置     [前往 Multica 处理] │
├─────────────────────────────────────────────────────────────────────────┤
│ [在 Multica 查看详情 ↗]   [引用进展继续讨论]   [刷新权威状态]             │
└─────────────────────────────────────────────────────────────────────────┘
```

- **高价值克制原则**：卡片仅同步 Multica 的权威状态变更、关键里程碑、PR/产物链接、验收证据与**需要人类介入的阻塞**；绝不将细碎终端 stdout 日志流式刷进聊天窗。
- **不伪造完成态**：所有状态标签严格映射 Multica 原始状态字段；当 MCP 断连或鉴权失效时，显式降级为“上次权威快照（已过时）+ 重新连接 Multica”，禁止前端乐观推断为 `done`。
- **结果回流**：任务进入 `in_review` 或 `done` 后，自动在原聊天流推送一条简洁结果摘要卡（附 PR 链接、验收结果摘要、下一步建议与深链接），用户想看细节可一键跳转 Multica，不想看细节可在 BotArk 直接收口。

---

## 7. 多端适配（Desktop / Web / iOS / Android）与无障碍规范

> **并行边界说明**：本节仅定义桌面端与移动端共享的交互语义契约、断点规则及桌面↔手机同步衔接点；移动端（趋近 Telegram 成熟聊天体验的独立移动端界面流与可点击原型）由 `RHEA-616` 独占负责，本任务不重复构建移动端专属页面原型。

### 7.1 响应式布局与跨端映射

| 视口 / 端 | 导航与主壳层 | 上下文透视器 (`ContextInspectorDrawer`) | Bot 好友通讯录 (`BotDirectoryPanel`) | 委派追踪卡 (`DelegationTraceCard`) |
| :--- | :--- | :--- | :--- | :--- |
| **Desktop (`≥ 1024px`)** | 三栏 `AppShell`（Sidebar + Main + 右侧 `320–400px` 抽屉） | 右侧滑出抽屉（不遮挡当前阅读消息，支持点击溯源定位） | 主视图面板或宽模态框（2 列卡片网格） | 消息流居中容器（`max-w-[720px]`），并行比较 2 列网格 |
| **Web Tablet (`640–1023px`)** | 可折叠左侧抽屉 + 主会话区 | 右侧浮层抽屉（带半透明遮罩 `bg-black/25`） | 单列/自适应 2 列列表，顶部吸顶搜索与分组滚动条 | 单列堆叠 + 目标切换标签 |
| **Mobile Web & Native iOS/Android (`< 640px`)** | 底部 Tab（会话 / 群聊 / 通讯录 / 决策收件箱）+ 原生导航栈 | 底部上拉 Sheet（默认 65% 高度，可拖至 92% 全屏查看原始 Prompt） | 原生搜索栏 + 横向滚动能力芯片 + 全宽卡片（每行触控区 ≥ 44px） | 全宽紧凑卡片；多 Bot 比较使用横向分段切换器，避免窄屏多列挤压 |

### 7.2 与原生移动端（iOS SwiftUI / Android Compose）的契约对齐

1. **增量事件同步与断线反馈**：配合 P2 独立 Hub 的增量游标 API（替代当前桌面强依赖的 `snapshot-patch-v1`），Web/iOS/Android 共用同一组只读状态枚举（`HubPresenceStatus`、`DelegationStatus`、`ContextExclusionReasonCode` / `ContextExcludedReason`、`ExternalTaskAuthorityStatus`）。
2. **离线与桌面节点降级提示**：当手机端连接云端 Hub 但桌面端离线时，需要桌面本地文件/本地 CLI 工具的 Bot 在通讯录与委派选择器中明确标注 `桌面离线 · 本地能力暂不可用`（可选“排队待桌面恢复”或“改选云端受权 Bot”），绝不静默超时。
3. **本地隐私边界**：移动端与 Web 端绝不展示、也不通过网络拉取明文 Cookie/API Key；上下文透视器中敏感脱敏发生在 Hub/发送前，客户端仅展示脱敏后结果。

### 7.3 无障碍（WCAG 2.1 AA）与键盘操作规范

- **语义角色与焦点管理**：
  - `ContextInspectorDrawer`：`role="dialog"`（或嵌入式 `role="complementary"`）+ `aria-label`、`Esc` 关闭、Tab 顺序清晰。
  - 筛选与标签切换：复用 `SegmentedControl`（`role="tablist"` / `role="tab"` + `ArrowLeft/ArrowRight` 键盘切换）或 `aria-pressed` 过滤按钮。
  - 启停开关：使用 `SwitchPill`（`role="switch"` + `aria-checked` + 完整 `aria-label`，如“启用或停用 Dot（工作账号）”）。
  - 委派审批区：`role="region"` + `aria-live="polite"` 播报状态变更（如“委派已完成”、“等待审批”）；展开/折叠按钮严格维护 `aria-expanded` 与 `aria-controls`。
- **对比度与动效**：
  - 所有浅色/深色状态文案统一使用 `status-*-ink` token，正文使用 `text-ink` / `text-ink-secondary`（避免把 `text-ink-faint` 用于关键信息）。
  - 遵循 `globals.css` 内置的 `@media (prefers-reduced-motion: reduce)` 规则。

---

## 8. Stage 1 独立组件边界与 Stage 2 接入契约

### 8.1 本阶段独立交付目录（`src/renderer/src/components/hub/`）

本 PR 在零修改 `App.tsx` / `ChatArea.tsx` / `RoomView.tsx` / `botStore.ts` / `roomStore.ts` 的前提下，交付可直接预览与单测的核心组件包：

1. `types.ts`：纯前端 ViewModel 类型（与后端协议解耦，支持无 store 独立渲染）。
2. `ContextInspectorDrawer.tsx`：Bot 实际上下文透视抽屉（指标/重复率条、Stateful vs Stateless 游标态、包含项/排除原因/原始负载切换、敏感提示、溯源与人工纠偏回调、空态与错误态）。
3. `BotDirectoryPanel.tsx`：Bot 好友通讯录（搜索、分组、能力标签多维筛选、同名多账号显式区分、启停开关、可调用范围授权切换、空态与一键重置筛选）。
4. `DelegationTraceCard.tsx`：会话嵌入式跨 Bot 委派追踪卡（单目标与多 Bot 并行比较、来源归属铁律、`request_id` 与调用深度、全状态机渲染、审批门禁交互、可折叠原始回复、取消/重试/追问回调）。

### 8.2 Stage 2 与后端权威契约（PR #6 `src/shared/hub/types.ts`）的映射计划

> **交付范围诚实声明**：本 PR 交付的 `ContextInspectorDrawer`、`BotDirectoryPanel`、`DelegationTraceCard` 3 个通用组件及 Node 单测仅覆盖桌面端与通用视图模型/状态契约，**不替代 `RHEA-616` 独占负责的独立移动端可点击原型与真机/小屏实测验收**。

Stage 2 接入主界面时，在 `src/renderer/src/services/hubViewAdapters.ts` 中编写无损纯映射函数，严格绑定 PR #6 `src/shared/hub/types.ts`（`d4bee77`）实际导出的权威类型：

| 前端视图模型（`src/renderer/src/components/hub/types.ts`） | 后端权威导出符号（`src/shared/hub/types.ts`） | 辅助来源 / 映射说明 |
| :--- | :--- | :--- |
| `BotContextInspection` / `ContextIncludedItem` / `ContextExcludedItem` | `CompiledContextReport`、`ContextInclusionEntry`、`ContextExclusionEntry`、`ContextExclusionReasonCode`、`BotConversationCursor`、`TraceableSummaryEntry` | `ContextExcludedReason` 直接包含全部 8 个后端 `ContextExclusionReasonCode`，外加 `sensitive_redacted` / `attachment_on_demand` 两个 UI 展示扩展，零重命名冲突 |
| `BotDirectoryEntry`（含 `ownerDeviceId` / `targetLocality` / `desktopNodeStatus`） | `BotDirectoryEntry`、`BotFriendVisibilityPolicy`、`BotCapabilityTag`、`BotOnlineStatus`、`RegisteredDevice` | 叠加 `AdapterCapabilities`（`src/adapters/capabilities.ts`，RHEA-618）提供 `supportsMcpNative`；通过 `RegisteredDevice.online` 派生 `desktopNodeStatus` |
| `DelegationTrace` / `DelegationTargetResult` | `DelegationRequest`、`DelegationResponse`、`DelegationStatus`、`DelegationMode`、`DelegationProvenance`、`DelegationAuditRecord` | `DelegationStatus` 9 态 1:1 透传，通过 `DELEGATION_STATUS_META` / `describeDelegationStatus()` 显式无损渲染，绝不丢失 `queued` / `timed_out` / `blocked` 语义 |
| 董事会收敛视图与权威任务进度卡（Stage 2 组件） | `DecisionDocument`、`DecisionRevision`、`DecisionDissentRecord`、`DecisionApprovalRecord`、`ExternalTaskRef`、`ExternalTaskAuthorityStatus` | `ExternalTaskRef.authorityStatus` 严格只读映射 Multica MCP 权威态，前端绝不本地伪造 `done` |

#### 核心枚举 1:1 对齐校验表

- **`DelegationStatus`（9/9 零漂移）**：`queued`（排队中）、`pending_approval`（待审批）、`running`（运行中）、`partial`（部分成功）、`completed`（已完成）、`failed`（失败）、`timed_out`（已超时）、`blocked`（已阻断）、`cancelled`（已取消）。
- **`ContextExclusionReasonCode`（8/8 权威码 + 2 项 UI 展示扩展）**：`visibility_acl_denied`（权限不可见）、`before_cursor_already_seen`（游标已消费）、`retracted_message`（消息已撤回）、`thread_out_of_scope`（线程/分支隔离）、`budget_evicted_to_summary`（预算裁剪入摘要）、`system_or_internal_excluded`（系统/内部消息）、`before_participant_join`（入群前历史隔离）、`cross_room_memory_blocked`（跨房间记忆隔离）；UI 展示扩展：`sensitive_redacted`（敏感内容拦截）、`attachment_on_demand`（附件按需未加载）。
- **`BotCapabilityTag`（8/8 零漂移）**：`search`、`design`、`coding`、`analysis`、`execution`、`reasoning`、`multimodal`、`mcp_native`。

### 8.3 待用户（Lthero）确认的关键 UX 决策点

1. **统一壳层迁移节奏**：Stage 2 是采用“先在现有 `ChatArea` 与 `RoomView` 中渐进嵌入 `ContextInspectorDrawer` + `DelegationTraceCard` + 侧栏通讯录入口”，还是直接用统一 `ConversationShell` 替换两者？（建议：先渐进嵌入验证核心体验，再合并壳层，风险最低。）
2. **默认委派审批策略**：首次向未合作过的新好友 Bot 委派时，默认范围设为 `ask（每次询问）` 还是“首次确认后自动加入该主 Bot 白名单”？（建议：默认 `ask`，并提供“后续仅对该好友的只读咨询免询问”选项。）
3. **董事会异议保留的默认呈现**：在决策稿提交前，存在未处理异议时是“警告提醒但允许带风险提交”，还是“强制人类逐条标记（采纳/记录风险）后才解锁提交”？（建议：强制逐条标记，确保关键异议不被漏看。）
