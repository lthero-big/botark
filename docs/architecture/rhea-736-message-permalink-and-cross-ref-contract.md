# RHEA-736: 消息稳定链接（Permalink）、跨会话跳转与权限化引用架构契约

> **Contract ID**: `rhea-736-message-permalink-and-cross-ref/v1`  
> **Stage**: Stage 1（零冲突设计、与 `RHEA-731` 共同安全契约及正负测试向量冻结）  
> **Parent Issue**: `RHEA-736`（子单：`RHEA-737`）  
> **Shared Security Alignment**: `RHEA-731` / `RHEA-733` / `RHEA-735`（零复制加密 Blob 附件引用安全契约）  
> **Baseline Commit**: `main@36464e8`（UI 核对基线 `ef5ec43`）  
> **Companion Test Vectors**: [`docs/architecture/rhea-736-test-vectors.json`](./rhea-736-test-vectors.json)  
> **Architecture Mode**: Rust-First（`rust/botark-hub` 为唯一后端权威，TS Hub `18842` 不扩展新特性）

---

## 1. 目标、范围与非目标（红线声明）

### 1.1 核心目标
为 BotArk（Web / 桌面端 / Android / iOS）建立统一、私有且权限受控的**单消息稳定链接（Canonical Permalink）**、**远距离历史按需定位与返回**以及**结构化跨会话消息与附件引用**协议，作为 Stage 2（`RHEA-738` Rust Hub 后端）与后续前端/原生端实现的单一规范源（SSOT）。

### 1.2 强制非目标与安全红线
1. **禁止冒充 Permalink**：绝不允许把「仅复制消息正文」或「分享/导出纯文本」包装为「复制消息链接」。
2. **禁止公开分享**：不生成免登录公网分享链接、不输出未鉴权 OG/Meta 预览卡片、不暴露匿名附件直链 URL。
3. **禁止存在性枚举泄漏**：未授权、非活跃参与者、跨租户、孤立账号、不存在、受限可见性（`MessageVisibility::Restricted`）不可见在 API 与 SPA 路由层一律不可区分，零标题、零作者、零时间、零状态、零附件名泄漏。
4. **禁止内容/Blob 拷贝**：跨会话引用仅保存结构化只读指针，**绝不复制源消息正文或源附件加密 Blob**；与 `RHEA-731` 共用同一套 Hub 加密附件存储与实时鉴权门禁，确保「源删即失」。
5. **禁止凭据入链**：Permalink 与深链 URL 严禁包含 `accessToken`、`refreshToken`、Cookie、签名密钥、消息正文、摘要或任何用户敏感信息。
6. **禁止离线伪造链接**：尚未提交并经 Hub 持久化确认的离线/乐观消息禁止生成假 permalink。

---

## 2. 已核实现状基线（`main@36464e8` / `ef5ec43`）

| 模块与代码位置 | 已核实现状 | 对 RHEA-736 的复用与改造点 |
| --- | --- | --- |
| `src/renderer/src/components/hub-client/LunaChatPane.tsx:973-1020` | `handleJumpToMessage` 仅在当前会话 `visibleTimeline` 内存数组中查找 `messageId`、扩充 `renderWindowSize`、滚动到 `[data-testid="msg-..."]` / `[data-testid="long-msg-..."]` 并高亮 `1800ms`；未加载的远距离历史直接 `return`，不支持跨会话；已有单层 `returnOriginScrollTop`（`:374`）。 | 复用 DOM 锚点选择、`prefersReducedMotion()` 判定与 `1800ms` 高亮节拍；扩展为按需调用后端 `/context` + `/messages` 分页窗口加载，并将 `returnOriginScrollTop` 升级为跨会话返回堆栈。 |
| `src/renderer/src/components/hub-client/LunaChatPane.tsx:1511-1517, 2758-2779, 3371-3387` 与 `src/renderer/src/components/rich/LongMessageInlineView.tsx:55-82` | `handleCopy` 仅复制纯正文；右键菜单（`message-context-menu`）、hover 更多菜单（`msg-more-btn-*`）、移动端长按与 `LongMessageInlineView` 均无「复制消息链接」入口。 | 保留现有「复制消息」，在四类入口统一增补独立的「复制消息链接」动作，与复制正文严格区分，并受已同步状态门控。 |
| `src/renderer/src/App.tsx:390-420` | 启动仅检查 `?openGrokLogin=1`，无 `/c/<conversationId>/m/<messageId>` 路由接管与登录后安全回跳。 | 增加受白名单保护的 permalink 入口解析与登录后安全回跳（兼容 `RHEA-720`/`RHEA-722` 动态登录及 `RHEA-710` Cookie 刷新）。 |
| `rust/botark-hub/src/server.rs:104-175, 4815-4972` | 仅有 `POST /api/hub/v1/conversations/{id}/messages`、`GET .../messages/search`、`GET .../snapshot`、`GET .../events`；缺少单消息上下文窗口、历史分页与跨会话引用解析端点；`handle_fallback` 仅对 `StdPath::extension().is_none()` 路径回退 `index.html`（若 ID 含 `.` 会误返回 404）。 | 增补 3 个只读/解析端点；加固 `handle_fallback` 对 `/c/*/m/*` 稳定返回 `index.html` 且不查询业务状态、保持全部安全响应头。 |
| `rust/botark-hub/src/hub_state.rs:286-340, 600-690, 3173-3210, 4279-4290, 4796-4865` | `HubConfig` 尚无受控 `public_origin` 字段；`require_active_participant` 对会话不存在返回 `404`、对非成员/跨账号返回 `403`（直接复用会造成存在性枚举泄漏）；`replyToMessageId` 强约束同会话；`delete_message` 已具备物理销毁所有 revision content slot 与加密附件 blob（`storage.delete_attachment_blob`）的能力。 | 新增受控 `BOTARK_HUB_PUBLIC_ORIGIN` 校验与 `/health`+`/handshake` 暴露；新增统一反枚举门禁 `authorize_message_access_opaque`；保留 `replyToMessageId` 语义并扩展向后兼容的 `references`；直接联动 `delete_message` 实现源删即失。 |
| `rust/botark-hub/src/models.rs:593-895` 与 `src/renderer/src/services/hubClient.ts:320-410` | `HubMessageRecord` / `HubMessage` / `HubMessageView` 已有稳定 `tenantId`、`conversationId`、`messageId`、`seq`、`visibility`、`status`、`attachments`，尚未包含结构化 `references`。 | 仅增补可选字段 `references`（`#[serde(default, skip_serializing_if = "Vec::is_empty")]`），保证旧日志与旧客户端零破坏反序列化。 |
| `android/BotArk/app/src/main/AndroidManifest.xml` 与 `ios/BotArk/Resources/Info.plist` | 仅声明 `botark://pair` 深链，无消息 permalink 复制与深链跳原文能力。 | 冻结 HTTPS Canonical Permalink + `botark://c/<conversationId>/m/<messageId>` 映射规则，供移动端阶段接入。 |

---

## 3. 成熟方案调研：采用 / 适配 / 不采用对照表

> 所有对照均基于官方资料与真实源码，**严格区分「已实现能力」与「需求提案（Feature Request）」**，不虚构未上线特性。

| 参考对象与官方来源 | 事实属性 | 采用（Adopt） | 适配（Adapt） | 不采用（Reject） |
| --- | --- | --- | --- | --- |
| **Telegram Deep Links**<br>`https://core.telegram.org/api/links` | 已实现官方协议规范 | 采用私密群/频道消息路径结构 `t.me/c/<channel_id>/<msg_id>` 的**强成员门禁语义**：链接仅作定位坐标，非成员点击不返回正文与预览。 | 将 `t.me/c/<numeric_id>/<msg_id>` 适配为受控多 Hub 路径 `https://<publicOrigin>/c/<conversationId>/m/<messageId>`（可选 `?hub=<hubId>` 消歧）；采用不透明高熵 ID 替代递增数字；增加未登录跳转后的安全回跳。 | **不采用**公开频道免登录直链（`t.me/<username>/<msg_id>`）与服务端匿名 OG Meta 摘要抓取（BotArk 所有会话均私有且遵循零存在性泄漏）。 |
| **Discord Message Links**<br>`https://support.discord.com/hc/en-us/articles/206346498-Where-can-I-find-my-User-Server-Message-ID` | 已实现官方产品规范 | 采用**桌面右键菜单 + Hover 更多菜单（`...`）+ 移动端长按动作表**的独立「复制消息链接（Copy Message Link）」交互模型，与「复制正文」严格分离；点击受频道/会话权限门禁约束。 | 不要求普通用户先开启 Developer Mode 即可复制消息链接；将单一固定域名 `discord.com/channels/<guild>/<channel>/<msg>` 适配为服务端受控 `publicOrigin` + 多 Hub 隔离 Profile。 | **不采用**中心化单域名假设；**不采用**Discord 到期公网签名 CDN 附件直链（对齐 `RHEA-731`，附件必须经 Hub 鉴权接口按需读取，禁止匿名公网 URL）。 |
| **Multica Issue / Comment Actions**<br>`https://github.com/multica-ai/multica/blob/main/packages/views/issues/actions/use-issue-actions.ts` | 已实现开源源码 | 采用稳定 UUID/ID 实体链接复制、到达目标后的**自动滚动定位 + 短暂视觉高亮**，以及统一操作菜单入口。 | 将单页 `#fragment` 锚点适配为**路径式 URL**（`/c/<conversationId>/m/<messageId>`），避免 OAuth/登录重定向过程中浏览器丢失 `#hash`；补充后端上下文窗口接口（`/context`）与上下分页，解决长对话未加载历史定位问题。 | **不采用**仅依赖客户端当前已加载 DOM 列表的纯前端定位（长对话超过本地渲染窗口即失败）。 |
| **Multica Cross-Chat Reference Proposal**<br>`https://github.com/multica-ai/multica/issues/7332` | **仅作参考需求（Feature Request / 提案，未冒称已实现）** | 参考其「跨会话结构化消息引用指针 + 行内引用卡片 + 点击跳转原文 + 权限门禁」的核心产品抽象。 | 扩展指针包含 `sourceHubId` 与可选 `sourceAttachmentIds`，与 `RHEA-731` 共享零复制加密附件安全契约；采用**按需批量实时鉴权解析**（`POST /api/hub/v1/messages/references/resolve`）而非在目标消息中缓存源正文快照。 | **不采用**跨会话/跨隔离边界的全局反链计数（backlink count）或反向引用列表，防止通过计数差异探测无权访问的私有会话、跨租户或孤立账号活动。 |

---

## 4. Canonical Permalink 规范、多 Hub 路由与离线策略

### 4.1 服务端受控 `publicOrigin` 配置与校验
- 新增配置项（`HubConfig.public_origin: Option<String>`，环境变量 `BOTARK_HUB_PUBLIC_ORIGIN`，CLI 参数 `--public-origin`）。
- **强制校验规则（启动期 fail-closed）**：
  1. 必须为合法绝对 Origin：`scheme://host[:port]`，**严禁**包含路径（`/` 后非空）、query（`?`）、fragment（`#`）或 userinfo（`user:pass@`）；
  2. 协议限制：非 loopback 主机**必须使用 `https://`**；仅 `127.0.0.1`、`localhost`、`[::1]` 允许 `http://`（用于本地开发与隔离测试）；
  3. 规范化：scheme 与 host 统一小写、移除尾部 `/`，移除默认端口（`https` 的 `:443`、`http` 的 `:80`）；
  4. **`allowed_origins` 对齐**：若 Hub 配置了非空 `allowed_origins`，规范化后的 `publicOrigin` **必须命中 `allowed_origins`**（否则启动拒绝，fail-closed）；若 `allowed_origins` 为空且显式配置了 `publicOrigin`，仅在受控配置下使用该 `publicOrigin`；
  5. **禁止 Host Header Injection**：服务端**严禁**根据客户端请求的 `Host`、`X-Forwarded-Host` 或 `Origin` 请求头动态拼装 permalink 或回写 `publicOrigin`。
- **握手暴露（向后兼容）**：
  - `GET /api/hub/v1/health` 与 `GET /api/hub/v1/handshake` 在顶层与 `handshake` 对象中新增可选字段：
    - `publicOrigin?: string | null`（未配置时为 `null`）
    - `capabilities` 新增：`"message_permalink_v1"`、`"cross_conversation_references_v1"`

### 4.2 Canonical Permalink 语法与编码规范
- **标准形式（单一/默认 Hub）**：
  ```text
  https://<publicOrigin-host[:port]>/c/<conversationId>/m/<messageId>
  ```
  示例（合成数据）：`https://bots.example.test/c/conv_alpha_01/m/msg_alpha_0042`
- **多 Hub 消歧形式（同 Web 入口挂载多 Hub Profile 或显式跨 Hub 分享）**：
  ```text
  https://<publicOrigin-host[:port]>/c/<conversationId>/m/<messageId>?hub=<hubId>
  ```
  示例（合成数据）：`https://bots.example.test/c/conv_beta_07/m/msg_beta_0108?hub=hub-beta`
- **标识符字符集与长度约束（前后端一致）**：
  - `conversationId` 与 `messageId`：`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`（1–128 ASCII 字符），且**严禁**出现 `..`、`/`、`\`、`%2f`、`%5c`、`\0`、空白或任何 ASCII 控制字符（`0x00..0x1F`, `0x7F`）；
  - `hubId`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`（1–64 ASCII 字符），同样禁止 `..` 与控制字符。
- **URL 禁止携带内容（强拒绝规则）**：
  - 除可选的 `hub` 参数外，Canonical Permalink **不允许携带任何其他 query 参数或 `#fragment`**；
  - 严禁出现以下敏感键名（大小写不敏感）：`token`, `access_token`, `accessToken`, `refresh_token`, `refreshToken`, `bearer`, `auth`, `authorization`, `cookie`, `session`, `session_id`, `sig`, `signature`, `secret`, `key`, `api_key`, `apiKey`, `password`, `passwd`, `text`, `body`, `content`, `preview`, `excerpt`, `summary`, `email`, `phone`；
  - 严禁出现任何凭据形态（如 `Bearer `, `eyJ...` JWT 三段式、`sk-...`、`ghp_...`、`botark_...` 等，复用 Rust `security::assert_no_secrets` 检测逻辑）。

### 4.3 多 Hub 路由与凭据严格隔离策略
1. **生成侧**：优先使用当前会话所属 Hub 握手返回的 `publicOrigin`；若 `publicOrigin` 为 `null`，桌面/Web 客户端仅可使用当前已连接且通过 `normalizeServerUrl` 与 `https://`（或 loopback `http://`）校验的该 Hub `endpointUrl` 的 origin；若当前客户端配置了多个已配对 Hub 且共用同一 origin（或存在冲突风险），自动附带 `?hub=<hubId>`。
2. **解析侧**：
   - 解析目标 `(origin, hubId?, conversationId, messageId)`；
   - 按以下顺序精确匹配本地已配对 `HubServerProfile`：
     1. 若携带 `?hub=<hubId>`：必须同时满足 `profile.hubId === hubId` 且 `origin(profile.publicOrigin ?? profile.endpointUrl) === origin`；
     2. 若未携带 `?hub`：按 `origin(profile.publicOrigin ?? profile.endpointUrl) === origin` 匹配；若命中多个 Profile，弹出中性选择器让用户选择目标 Hub，**绝不自动轮询多个 Hub 探测消息是否存在**；
   - **跨 Hub 凭据零外泄红线**：若目标 `origin` 或 `hubId` 未命中本地已配对 Profile，客户端**严禁**携带其他 Hub 的 `accessToken`、`refreshToken` 或 Cookie 向目标 origin 发任何 API 请求，而是提示「该链接指向未连接的其他 Hub（`<hubId 或 origin>`），请先添加并登录对应 Hub」。

### 4.4 原生移动端（Android / iOS）深链映射规则
- **对外复制与分享唯一格式**：Android 与 iOS 点击「复制消息链接」时，**始终写入 HTTPS Canonical Permalink**（`https://<publicOrigin>/c/<conversationId>/m/<messageId>[?hub=<hubId>]`），确保跨平台（Web / 桌面 / 微信 / 飞书 / Discord / 原生 App）通用。
- **自定义 Scheme 映射（兼容既有 `botark://pair`）**：
  - 协议格式：`botark://c/<conversationId>/m/<messageId>[?hub=<hubId>&origin=<percentEncodedOrigin>]`
  - 安全约束：原生端收到 `botark://c/...` 时，仅当 `hub` / `origin` 命中本地已配对且受信任的 Hub Profile 才执行内部跳转；禁止通过 `origin` 参数诱导 App 向任意外部服务器发送凭据或发起未配对连接。
- **App Links / Universal Links 接入基线（后续移动端阶段）**：
  - Android `AndroidManifest.xml`：在保留 `botark://pair` 的前提下新增 `android:scheme="botark" android:host="c"`，并支持绑定受控 `publicOrigin` 的 HTTPS App Links；
  - iOS `Info.plist`：复用已有 `botark` URL Scheme 路由 `c/<conversationId>/m/<messageId>`，并支持 `applinks:<publicOriginHost>` Universal Links。

### 4.5 离线未同步临时消息策略
以下任意状态的消息**严禁生成 permalink**：
- 位于本地 `OfflineOutboxItem` 队列中；
- 处于乐观发送态（`optimistic` / `pending` / `queued` / `failed`）；
- `messageId` 匹配本地临时前缀（`local_`, `tmp_`, `outbox_`, `opt_`, `pending_`）或缺少 Hub 持久化确认的 `seq > 0`。

UI 行为：禁用「复制消息链接」按钮（或点击时给出明确 Toast：「消息尚未同步至 Hub，同步完成后可复制稳定链接」），且**不向系统剪贴板写入任何占位或假链接**。

### 4.6 SPA Fallback 加固与登录后安全回跳（Post-Login Redirect）
1. **SPA Fallback（`rust/botark-hub/src/server.rs`）**：
   - 在 `handle_fallback` / `resolve_safe_static_file` 中，对符合安全路径段的 `GET`/`HEAD /c/<seg1>/m/<seg2>` 请求（即使 `<seg1>` 或 `<seg2>` 包含 `.`，如 `conv.v1` / `msg.2026.01`）：
     - 先执行路径穿越防御（拒绝 `.`、`..`、百分号编码穿越、`\0`、控制字符）；
     - 命中合法 permalink 路由形态时，直接回退挂载目录的 `index.html`（HTTP `200`）；
     - **严禁查询 `hub_state`**，保证「已存在消息」「不存在消息」「无权访问消息」三者返回的 HTTP 状态码、响应头与 HTML 字节流**完全一致**；
     - 强制维持安全响应头：`Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: frame-ancestors 'none'; base-uri 'self'; object-src 'none'`。
2. **登录后回跳（兼容 `RHEA-720`/`RHEA-722` 动态登录与 `RHEA-710` Cookie 刷新）**：
   - 未登录访问 `/c/<convId>/m/<msgId>[?hub=<hubId>]` 时：
     1. 若启用 `RHEA-710` HttpOnly Cookie 刷新，前端先尝试一次静默 `POST /api/hub/v1/sessions/refresh`；成功则直接进入已登录跳原文流程；
     2. 仍未登录时，将当前路径经 `sanitizePostLoginRedirect()` 校验后暂存（`sessionStorage['botark.pendingPermalinkReturn.v1']` 或登录页 `?redirect=<encodedPath>`），进入 `RHEA-722` 登录流；
     3. 登录成功后，读取并**立即清除**暂存回跳路径，再次经 `sanitizePostLoginRedirect()` 复核通过后，调用 `history.replaceState` 恢复目标 permalink 并执行上下文加载与定位高亮。
   - **`sanitizePostLoginRedirect(raw: string): string` 硬白名单算法（Open Redirect 防御）**：
     1. 必须为非空字符串且长度 `<= 384`；
     2. **先检查原始串与一次 URL 解码串**，严禁包含任何控制字符（`0x00..0x1F`, `0x7F`）、反斜杠 `\`、协议前缀（`http:`, `https:`, `javascript:`, `data:`, `vbscript:`）、协议相对前缀 `//`、userinfo `@` 或路径穿越段（`..`、`/.`）；
     3. 必须严格匹配白名单正则：
        ```regex
        ^(\/|\/c\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/m\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(\?hub=[A-Za-z0-9][A-Za-z0-9._-]{0,63})?)$
        ```
     4. 任意不满足上述规则的输入一律返回 `"/"`（绝不跳转第三方域名，不抛出泄露细节的错误）。

---

## 5. 与 RHEA-731 共用的统一引用安全契约

> 本节冻结 `RHEA-736`（消息引用）与 `RHEA-731` / `RHEA-735`（多模态好友协作附件引用）共同遵守的**零复制安全基座**，确保后端只维护一套加密附件存储与一套鉴权门禁。

### 5.1 共享零复制指针模型（`MessageReference`）
```json
{
  "sourceHubId": "hub-alpha",
  "sourceConversationId": "conv_alpha_01",
  "sourceMessageId": "msg_alpha_0042",
  "sourceAttachmentIds": ["att_alpha_img_01"]
}
```
- **字段约束**：
  - `sourceHubId`: 必填，符合 `hubId` 字符集；
  - `sourceConversationId`: 必填，符合 `conversationId` 字符集；
  - `sourceMessageId`: 必填，符合 `messageId` 字符集；
  - `sourceAttachmentIds`: 可选字符串数组，上限 `10` 个，去重保序，每个元素符合 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`；省略或为空表示仅引用消息本身（解析时仅返回当前源消息本身绑定的受权附件摘要，不越权扩大范围）。
- **与 `RHEA-731` 的共享不变量**：
  1. **零 Blob 复制**：持久化引用时**仅存储指针**，不复制源消息 `content_slot`，不调用 `put_attachment_blob` 复制加密文件；同一附件被多次跨会话引用或多次好友协作后，`storage.list_attachment_blob_ids()` 集合保持不变；
  2. **共享 AAD 加密存储与鉴权函数**：Stage 2（`RHEA-738`）直接复用 `RHEA-735` 落地的共享附件引用校验逻辑（校验 `tenant_id`、`account_id`、会话活跃参与者资格、账号隔离策略、`MessageVisibility::can_see`、以及附件绑定关系 `att.tenant_id == tenant_id && att.conversation_id == source_conversation_id && att.parent_message_id == source_message_id && att.status == Some("bound")`）；
  3. **统一覆盖全部受支持附件类型**：不限图片，覆盖图片、PDF、Office/文本、音频/视频、压缩包及其他受支持文件/产物；
  4. **禁止匿名公网直链与 URL 凭据**：解析返回的附件摘要仅提供相对鉴权路径 `fetchPath: "/api/hub/v1/conversations/{sourceConversationId}/attachments/{attachmentId}"`，客户端必须通过既有鉴权端点（`handle_fetch_attachment`）携带设备短效授权头按需拉取，严禁生成匿名公网 URL，严禁将 Bearer Token 拼入 URL；
  5. **最小权限与实时再鉴权（Authorize-before-Project）**：
     - **写入时（`POST /api/hub/v1/conversations/{id}/messages`）**：
       - 强制校验 `references.len() <= 5`、`sourceAttachmentIds.len() <= 10`、全部 ID 格式合法且无密钥；
       - 若 `sourceHubId == current_hub_id`：服务端即时调用统一反枚举门禁验证写入者对 `(sourceConversationId, sourceMessageId)` 具备当前读权限、且所有指定的 `sourceAttachmentIds` 确实绑定于该源消息且未销毁；不满足时一律返回统一 `404 MESSAGE_UNAVAILABLE`（防写入期存在性探测与伪造附件 ID 注入）；
       - 若 `sourceHubId != current_hub_id`：服务端仅校验语法/上限/无密钥并原样存储只读指针，**绝不发起跨 Hub 网络请求或转发本地凭据**；
     - **读取/解析时（`POST /api/hub/v1/messages/references/resolve`）**：
       - **严禁信任写入者的历史权限**！对每一次解析请求，必须按**当前查看者**的实时 `(tenantId, accountId, actorId, deviceId)` 重新执行完整鉴权；例如 Alice 在 Group G 引用了自己的私有 DM D，Alice 解析为 `resolved`，而同群非 DM D 成员 Bob 解析必须为 `unavailable / MESSAGE_UNAVAILABLE`。

### 5.2 统一反枚举规范（Anti-Enumeration Contract）

#### 5.2.1 认证层 vs 授权/存在性层分离
- **未认证请求**（缺少/无效/过期 Bearer Token、已撤销设备、签名或重放校验失败）：保持现有统一 `401 UNAUTHORIZED`（`rust/botark-hub/src/error.rs:64-83`）。
- **已认证请求的统一反枚举门禁（`authorize_message_access_opaque`）**：以下 **8 种场景** 必须折叠为**完全一致**的错误码、HTTP 状态码与响应结构，禁止通过状态码（如 403 vs 404）、错误文案或 `details` 字段暴露差异：

| 编号 | 拒绝/失效场景 | 单端点 HTTP 响应 | 批量 `resolve` 单项响应 | 允许暴露的源元数据 |
| --- | --- | --- | --- | --- |
| E1 | 会话不存在 | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |
| E2 | 跨租户（`conv.tenant_id != ctx.tenant_id`） | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |
| E3 | 非活跃参与者（从未加入或 `left_at_ms.is_some()` 移出群失权） | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |
| E4 | 孤立账号跨账号 DM 访问 | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |
| E5 | 孤立账号跨账号 Group 访问（无 `shared_workspace` 授权） | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |
| E6 | 目标消息不存在（或不在该会话） | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |
| E7 | `MessageVisibility::Restricted` 对当前调用者不可见 | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |
| E8 | 指定了伪造、跨会话、跨消息或未绑定的 `sourceAttachmentIds` | `404 MESSAGE_UNAVAILABLE` | `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"` | **零** |

#### 5.2.2 规范化错误信封（字节级一致模板）
```json
{
  "ok": false,
  "code": "MESSAGE_UNAVAILABLE",
  "message": "Message is unavailable or you do not have permission to view it",
  "error": {
    "code": "MESSAGE_UNAVAILABLE",
    "message": "Message is unavailable or you do not have permission to view it"
  }
}
```
> **硬约束**：上述响应禁止携带 `details`、`conversationId`、`messageId`、`attachmentId`、`reason` 或内部路径。

### 5.3 源删即失与已授权查看者的诚实失效说明
- 现有 `delete_message`（`hub_state.rs:4796-4865`）已物理移除消息所有 `revisions` 的 `content_slot_id`、当前 `content_slot_id`、关联附件的 `content_slot_id` 及磁盘加密附件 blob（`storage.delete_attachment_blob`），并将 `rec.status = "deleted"`、`att.status = Some("shredded")`。
- 删除后的权限分层表现：
  1. **跨边界/未授权调用者（满足 E1–E8 任意一项）**：仍返回统一 `MESSAGE_UNAVAILABLE`，**绝不暴露**「该消息曾经存在但已删除」；
  2. **已授权活跃参与者（且 `msg.visibility.can_see(&ctx.actor_id)` 为真）**：
     - 访问 `GET .../messages/{message_id}/context`：返回 `200 OK`，`targetDeleted: true`，目标消息以脱敏占位形式返回（`status: "deleted"`, `text: ""`, `revisions: []`, `attachments: []`），周围可见消息照常返回；
     - 访问 `POST .../messages/references/resolve`：返回 `status: "deleted"`, `reasonCode: "SOURCE_MESSAGE_DELETED"`, `deletedAtMs`, `textPreview: null`, `attachments: []`；前端渲染诚实失效说明「原消息已删除，正文与附件已不可访问」；
     - 再次请求原附件端点 `GET .../attachments/{attachment_id}`：因 blob 已物理销毁且 `status == "shredded"`，返回失败（不可读）。

---

## 6. Rust API 与前端共享类型契约（零破坏向后兼容）

### 6.1 端点 1：`GET /api/hub/v1/conversations/{conversation_id}/messages/{message_id}/context`
- **认证**：`auth_device(..., "sync:read")`（未认证 → `401 UNAUTHORIZED`）
- **路径校验**：`conversation_id`、`message_id` 不满足第 4.2 节字符集规则 → `400 INVALID_INPUT`
- **查询参数**：
  - `before`: 可选无符号整数，默认 `25`，合法范围 `0..=100`
  - `after`: 可选无符号整数，默认 `25`，合法范围 `0..=100`
  - 非整数或越界 → `400 INVALID_INPUT`
- **授权与投影顺序（Authorize-before-Project）**：
  1. 执行 `authorize_message_access_opaque` 校验会话、租户、活跃成员、账号隔离、消息存在与 `visibility.can_see`；失败返回 `404 MESSAGE_UNAVAILABLE`；
  2. 在该会话所有对当前 `actor_id` **可见**的消息序列中（自动过滤对调用者不可见的 `Restricted` 消息），定位 `target` 的索引，截取前最多 `before` 条与后最多 `after` 条（含 `target` 本身），按 `seq` 升序返回；
  3. 计算 `hasBefore` / `hasAfter` 与游标 `beforeCursor = firstSeq.to_string()`、`afterCursor = lastSeq.to_string()`。
- **成功响应（`200 OK`）**：
```json
{
  "ok": true,
  "hubId": "hub-alpha",
  "conversationId": "conv_alpha_01",
  "conversationTitle": "Architecture Board",
  "conversationKind": "group",
  "targetMessageId": "msg_alpha_0120",
  "targetSeq": 120,
  "targetDeleted": false,
  "messages": [],
  "window": {
    "beforeRequested": 25,
    "afterRequested": 25,
    "firstSeq": 95,
    "lastSeq": 145,
    "hasBefore": true,
    "hasAfter": true,
    "beforeCursor": "95",
    "afterCursor": "145",
    "latestVisibleSeq": 240
  }
}
```

### 6.2 端点 2：`GET /api/hub/v1/conversations/{conversation_id}/messages`
- **用途**：支持远距离跳转后继续向上/向下无缝分页加载历史，或移动端按页拉取会话历史。
- **认证**：`auth_device(..., "sync:read")`（未认证 → `401 UNAUTHORIZED`）
- **路径校验**：`conversation_id` 非法 → `400 INVALID_INPUT`
- **查询参数**：
  - `beforeSeq`: 可选 `u64`（严格小于：`seq < beforeSeq`，取最靠近 `beforeSeq` 的最多 `limit` 条）
  - `afterSeq`: 可选 `u64`（严格大于：`seq > afterSeq`，取最靠近 `afterSeq` 的最多 `limit` 条）
  - `beforeSeq` 与 `afterSeq` 不可同时提供（否则 `400 INVALID_INPUT`）；均不提供时返回最新 `limit` 条可见消息
  - `limit`: 可选 `usize`，默认 `50`，合法范围 `1..=100`（越界或非整数 → `400 INVALID_INPUT`）
- **授权与反枚举**：会话不存在 / 跨租户 / 非活跃成员 / 孤立账号隔离一律返回 `404 MESSAGE_UNAVAILABLE`；仅返回对当前 `actor_id` 可见的消息，且 `messages` 始终按 `seq` 升序排列。
- **成功响应（`200 OK`）**：
```json
{
  "ok": true,
  "hubId": "hub-alpha",
  "conversationId": "conv_alpha_01",
  "messages": [],
  "pagination": {
    "limit": 50,
    "firstSeq": 45,
    "lastSeq": 94,
    "hasBefore": true,
    "hasAfter": true,
    "beforeCursor": "45",
    "afterCursor": "94",
    "latestVisibleSeq": 240
  }
}
```

### 6.3 端点 3：`POST /api/hub/v1/messages/references/resolve`
- **认证**：`auth_device(..., "sync:read")`（未认证 → `401 UNAUTHORIZED`）
- **请求体 Schema**：
```json
{
  "references": [
    {
      "sourceHubId": "hub-alpha",
      "sourceConversationId": "conv_alpha_01",
      "sourceMessageId": "msg_alpha_0042",
      "sourceAttachmentIds": ["att_alpha_img_01"]
    }
  ],
  "maxPreviewChars": 240
}
```
- **硬上限与限流**：
  - `MAX_RESOLVE_BATCH_SIZE = 20`：超过 20 条返回 `400 REFERENCE_BATCH_LIMIT_EXCEEDED`；
  - `MAX_ATTACHMENTS_PER_REFERENCE = 10`：单条 `sourceAttachmentIds` 超过 10 个或包含非法 ID 返回 `400 INVALID_INPUT`；
  - `maxPreviewChars`：默认 `240`，合法钳制范围 `32..=300`；
  - 速率限制：按 `(tenantId, accountId, deviceId)` 滑动窗口限制 **`60 req / 60s`**（且累计解析引用数 **`<= 600 refs / 60s`**），超限返回 `429 RATE_LIMITED` 与 `Retry-After` 响应头；
  - 脱敏审计：每次调用记录脱敏审计事件（`eventType: "message_reference_resolve"`，`actorId`、`deviceId`、`requestedCount`、`resolvedCount`、`deletedCount`、`unavailableCount`、`crossHubCount`），**严禁记录未授权目标的标题、正文或附件名**。
- **单项返回状态枚举（`results[i]`）**：
  1. `status: "resolved"`, `reasonCode: "OK"`：返回脱敏 `preview`（`hubId`, `conversationId`, `conversationTitle`, `conversationKind`, `messageId`, `seq`, `authorId`, `authorKind`, `authorDisplayName`, `createdAtMs`, `textPreview`, `hasMoreText`, `permalink?`, `attachments`）；其中 `attachments` 每项仅包含 `{ attachmentId, name, mimeType, sniffedMimeType?, sizeBytes, sha256?, width?, height?, status: "bound", fetchPath }`，绝不包含匿名公网 URL 或二进制内容；
  2. `status: "deleted"`, `reasonCode: "SOURCE_MESSAGE_DELETED"`（**仅对已授权且可见的参与者**）：`deletedAtMs?: number`, `textPreview: null`, `attachments: []`；
  3. `status: "unavailable"`, `reasonCode: "MESSAGE_UNAVAILABLE"`（全部 E1–E8 情形）：仅回显输入 `ref` 与 `status`/`reasonCode`，**零源元数据字段**；
  4. `status: "cross_hub"`, `reasonCode: "CROSS_HUB_UNRESOLVED"`（`ref.sourceHubId != currentHubId`）：仅回显输入 `ref` 与 `status`/`reasonCode`，服务端不代理远程请求、不外发本地凭据。

### 6.4 向后兼容的数据模型扩展（Rust & TypeScript）

#### Rust (`rust/botark-hub/src/models.rs`)
```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageReference {
    pub source_hub_id: String,
    pub source_conversation_id: String,
    pub source_message_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_attachment_ids: Vec<String>,
}
```
- `HubMessageRecord` 与 `HubMessage` 新增：
  ```rust
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub references: Vec<MessageReference>,
  ```
- `POST /api/hub/v1/conversations/{conversation_id}/messages` 请求体新增可选 `references?: Vec<MessageReference>`（单条消息上限 `MAX_REFERENCES_PER_MESSAGE = 5`），**完全保留既有 `replyToMessageId` 与 `parentMessageId` 语义**。

#### TypeScript (`src/shared/hub/types.ts` & `src/renderer/src/services/hubClient.ts`)
```ts
export interface MessageReference {
  readonly sourceHubId: string
  readonly sourceConversationId: string
  readonly sourceMessageId: string
  readonly sourceAttachmentIds?: readonly string[]
}

export interface ResolvedReferenceAttachment {
  readonly attachmentId: string
  readonly name: string
  readonly mimeType: string
  readonly sniffedMimeType?: string
  readonly sizeBytes: number
  readonly sha256?: string
  readonly width?: number
  readonly height?: number
  readonly status: 'bound'
  readonly fetchPath: string
}

export interface ResolvedMessageReferencePreview {
  readonly hubId: string
  readonly conversationId: string
  readonly conversationTitle: string
  readonly conversationKind: ConversationKind
  readonly messageId: string
  readonly seq: number
  readonly authorId: string
  readonly authorKind: 'human' | 'bot'
  readonly authorDisplayName?: string
  readonly createdAtMs: number
  readonly textPreview: string
  readonly hasMoreText: boolean
  readonly permalink?: string | null
  readonly attachments: readonly ResolvedReferenceAttachment[]
}

export type ResolvedMessageReferenceItem =
  | {
      readonly ref: MessageReference
      readonly status: 'resolved'
      readonly reasonCode: 'OK'
      readonly preview: ResolvedMessageReferencePreview
    }
  | {
      readonly ref: MessageReference
      readonly status: 'deleted'
      readonly reasonCode: 'SOURCE_MESSAGE_DELETED'
      readonly deletedAtMs?: number | null
      readonly textPreview: null
      readonly attachments: readonly []
    }
  | {
      readonly ref: MessageReference
      readonly status: 'unavailable'
      readonly reasonCode: 'MESSAGE_UNAVAILABLE'
    }
  | {
      readonly ref: MessageReference
      readonly status: 'cross_hub'
      readonly reasonCode: 'CROSS_HUB_UNRESOLVED'
    }
```
- `HubHandshakeInfo` 新增可选字段 `readonly publicOrigin?: string | null`；
- `HubMessageView` 新增可选字段 `readonly references?: readonly MessageReference[]`。

---

## 7. 三端交互与无障碍规范（Web / Desktop / Mobile）

### 7.1 「复制消息链接」入口矩阵（与复制正文严格区分）
| 终端 / 组件 | 触发入口 | 菜单项文案与测试 ID | 禁用条件与反馈 |
| --- | --- | --- | --- |
| Web / 桌面普通消息 | 右键气泡（`message-context-menu`） | `复制消息`（`msg-ctx-copy`）<br>`复制消息链接`（`msg-ctx-copy-link`，`Link2` 图标） | 未同步/离线临时消息禁用并提示「同步至 Hub 后可复制链接」；成功后 Toast「已复制消息链接」。 |
| Web / 桌面 Hover 工具栏 | 点击 `...` 更多按钮（`msg-more-btn-{id}`） | 复用 `message-context-menu`，直接展示 `复制消息链接` | 同上。 |
| Web / 桌面长文卡 | `LongMessageInlineView` 顶部操作区 / 更多菜单 | 独立 `复制链接`（`onCopyLink`），与 `复制`（`onCopy`）和导出/分享严格区分 | 绝不把导出正文/Markdown 冒充为 permalink。 |
| 移动端（Web 390px + Android / iOS 原生） | 长按消息气泡弹出 Action Sheet | `复制消息` 与独立 `复制消息链接`（热区 `>= 44px`） | 同上；原生端剪贴板写入 HTTPS Canonical Permalink。 |

### 7.2 跳转定位、远距离分页、高亮与 `prefers-reduced-motion`
1. **本地命中优先**：若目标属于当前会话且已存在于本地 `visibleTimeline`，直接复用 `handleJumpToMessage` 扩充 `renderWindowSize` 并定位。
2. **远距离/跨会话加载**：
   - 跳转前将当前阅读坐标压入 `NavigationReturnStack`（`{ hubId, conversationId, conversationTitle, anchorMessageId?, scrollTop, pushedAtMs }`，最多保留 10 层，防内存膨胀）；
   - 若跨会话则先切换激活会话；
   - 请求 `GET .../messages/{messageId}/context?before=25&after=25`，将当前会话时间线切换至「窗口化定位模式」，并在目标锚点挂载后调用 `scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })`；
   - 向上滚触顶调用 `GET .../messages?beforeSeq=<firstSeq>&limit=50`，向下滚触底调用 `GET .../messages?afterSeq=<lastSeq>&limit=50`；当 `hasAfter === false` 时无缝合并回实时流。
3. **短暂高亮与减少动效适配**：
   - 高亮持续 **`1800ms`**（沿用既有 `LunaChatPane.tsx:1000`）；
   - 开启 `prefers-reduced-motion: reduce` 时：禁用平滑滚动动画（改用 `'auto'`），高亮采用静态高对比轮廓/底色提示（无脉动、闪烁或位移过渡动画）。
4. **跨会话「返回原阅读位置」**：
   - 将现有单层 `returnOriginScrollTop` 升级为堆栈胶囊：同会话显示「返回原阅读位置」，跨会话显示「返回 · `<原会话标题>`」；点击出栈并恢复会话与原滚动位置/锚点消息；390px 窄屏保持单行截断且不遮挡输入区。

### 7.3 跨会话引用卡片呈现状态
| 解析状态 | 渲染行为 | 安全断言 |
| --- | --- | --- |
| `resolved` | 展示来源会话名、作者展示名、时间、脱敏正文摘要、受权附件徽章/缩略图（经鉴权端点加载），点击整卡跳转至原消息 | 仅展示受权数据；附件走 Hub 鉴权接口，无匿名公网 URL。 |
| `deleted` | 灰态卡片：「原消息已删除，正文与附件已不可访问」 | 仅对已授权可见参与者呈现；正文为空、附件不可读。 |
| `unavailable` | 中性卡片：「引用消息不可用或无访问权限」 | 与不存在/跨租户/失权/受限可见完全同款，零元数据泄漏。 |
| `cross_hub` | 提示卡片：「来自其他 Hub（`<hubId>`）的引用」，提供手动切换至本地已配对 Hub 入口 | 绝不自动外发当前 Hub 凭据。 |

---

## 8. 阶段衔接与验收门禁映射

| 阶段 | 负责工单 / 范围 | 依赖本契约的核心交付 | 必过门禁 |
| --- | --- | --- | --- |
| **Stage 1（本单）** | `RHEA-737`（仅 `docs/architecture/`） | 冻结本契约文档与 `rhea-736-test-vectors.json`（8 正 + 18 负向量） | 轻量 JSON/Schema/安全自洽校验通过 + 文档 PR GitHub CI 全绿。 |
| **Stage 2** | `RHEA-738`（Rust 唯一后端，待 Stage 1 与 `RHEA-735` 合流） | `BOTARK_HUB_PUBLIC_ORIGIN`、`/health`+`/handshake`、SPA fallback 加固、3 个新端点、`MessageReference` 存储与 `authorize_message_access_opaque` 复用 `731` 鉴权 | `cargo test` 逐条覆盖 `rhea-736-test-vectors.json` 全量正负向量 + GitHub CI 全绿。 |
| **Stage 3 / 4** | 前端共享（Web/桌面）与原生端（Android/iOS） | 复制链接四入口、路由接管与安全回跳、远距离分页与跨会话返回堆栈、结构化跨会话引用卡、原生深链映射 | 组件单测 + 390px 窄屏验证 + 隔离部署真实跨会话点击与移动端复验。 |
