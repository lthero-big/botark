# RHEA-731 Rust-First 多模态好友协作契约（附件引用、权限/能力矩阵与产物安全回传）

- **契约标识**：`rhea-731-multimodal-collab-contract/v1`（向后兼容扩展 `rhea-680-collab-contract/v1`、`rhea-678` 与 `rhea-689`）
- **状态**：Frozen for Stage 2 (`RHEA-735` Rust 后端) & Stage 3 (`RHEA-734` 共享前端预览与活动卡)
- **对应工单**：父单 `RHEA-731` / Stage 1 子单 `RHEA-733`
- **核实代码基线**：`main@36464e8`（实部署 Rust Hub `9d90991`）
- **唯一后端目标**：`rust/botark-hub`（复用既有 `Cargo.lock` 依赖，**严禁新增 crate**；严禁触碰历史只读 TS Hub `src/main/hubPrototype/` / `18842`）
- **并发与零冲突边界**：Stage 1 仅交付文档、测试向量与合成夹具，不改动任何业务代码或构建配置，与 `RHEA-710` / `RHEA-723` / `RHEA-714` 零文件冲突。

---

## 0. 现状根因基线（已对照 `main@36464e8` 核实）

用户实测现象：在会话中向 Bot A 发送「图片 + 文字」要求咨询 Bot B 分析时，Bot A 看到了原图，但后台协作完成后 Bot B 报告「未收到图片」，导致 Bot A 只能代答或转述。逐文件核实 `main@36464e8` 源码确认 7 处明确断链：

| # | 源码位置 | 现状事实 | 导致后果 |
|---|---|---|---|
| 1 | `rust/botark-hub/src/server.rs:3351-3378` | 常规 `POST /api/hub/v1/connector-runs` 通过 `resolve_attachments_for_connector_run` 解析 `explicit_attachment_ids` / `trigger_msg_for_att` 得到 `run_attachments`。 | 仅 Bot A 首轮常规调用拿到了 `run_attachments`。 |
| 2 | `rust/botark-hub/src/server.rs:3694-3715`、`3927-3949`、`4467-4510` | 自然语言预触发、`[[BOTARK_FRIEND_DM]]` 单跳回环及 `/delegations/autonomous-friend-dm` 构造 `AutonomousFriendDmInput` 时，均未透传任何附件引用（`authorized_artifact_ids: None`，且结构体无 `authorized_attachment_ids`）。 | 协作引擎从入口即丢失附件集合。 |
| 3 | `rust/botark-hub/src/server.rs:3999-4008` | Bot A 单跳回环综合回复路径调用了纯文本 `invoke_connector_upstream_full`。 | Bot A 综合回环阶段再次丢失 `run_attachments` 与 Bot B 回传产物。 |
| 4 | `rust/botark-hub/src/delegation.rs:268-301`、`context_governance.rs:1956` | `AutonomousFriendDmInput` 缺少 `authorized_attachment_ids`；已有 `authorized_artifact_ids` 在 `context_governance.rs:1956` 仅作上限截断计数（`saturating_sub(5)`），未执行加密 blob 安全解析。 | 既无附件字段，也无二进制/受控读取通道。 |
| 5 | `rust/botark-hub/src/delegation.rs:2912-2922`、`connectors.rs:3603-3736` | `invoke_connector_upstream_collab` 仅接收文本参数；内部调 `invoke_connector_upstream_multimodal(..., &[], ...)` 硬编码空切片；Hermes 分支（`connectors.rs:3641`）写死纯文本 `content: prompt`；Gemini SSE 解析（`connectors.rs:3250-3280`）仅提取 `text`/`thought`，未提取生成的 `inlineData` 产物。 | 即使上层传入附件，转发给 Bot B 时仍为空，且无法回传上游生成产物。 |
| 6 | `rust/botark-hub/src/availability.rs:543`、`hub_state/relay.rs:58-340` | Local Relay 仅写死 `"Outbound attachments unsupported"`；`HubExecutionNodeStatus` 与 `claim`/`complete` 协议无显式授权的输入/输出媒体能力声明及短期一次性读取授权。 | 本地执行节点无法按最小权限安全读取或回传媒体，缺乏 fail-closed 门禁。 |
| 7 | `src/shared/hub/friendCollab.ts`、`FriendCollabUI.tsx`、`LiveRunsOverviewPanel.tsx`、`hub_state.rs:10929-10966` | `FriendCollabRun`、`CollabRunUpdatedPayload`（WS 白名单）、`CollabContextAudit`、`FriendDmExchangeRecord` 均无携带附件数、回传产物元数据与不支持媒体原因字段。 | 预览条与活动卡无法如实标注附件状态，易造成「已完成但对方没看到图」的假象。 |

---

## 1. 显式授权附件与产物引用模型（零 Blob 复制 + 统一协议）

### 1.1 核心设计原则

1. **零持久 Blob 复制（Zero-Copy Encrypted Blob Reference）**：
   - 严格复用现有 Rust Hub 加密附件存储体系，**不新建存储引擎、不重建凭据体系、不在每次协作复制持久文件**：
     - 上传与校验：`hub_state.rs:5933+`（`upload_attachment` 解码 base64、魔数嗅探、SHA-256、`assert_no_secrets`、24h staged TTL 与配额）；
     - 加密落盘：`hub_state.rs:6144+` 与 `storage/encrypted_files.rs:215-295`（`put_attachment_blob` / `get_attachment_blob` / `delete_attachment_blob` / `list_attachment_blob_ids`，使用独立 HKDF 派生的 `attachment_key` + AES-256-GCM + AAD `format!("{}|{}|{}", tenant_id, conversation_id, attachment_id)`，存储于 `<data_dir>/attachments/<attachment_id>.bin.enc`，目录 `0700` / 文件 `0600`）；
     - 鉴权解析：`hub_state.rs:6244+`（`resolve_attachments_for_connector_run` 与 4 层 `authorize_and_read_attachment`）。
   - 协作运行记录（`FriendCollabRun`、`PersistedCollabRunInternal`、`CollabThreadMemory`）仅持久化**最小权限的 `attachmentId` / `artifactId` 引用与审计元数据**。
   - **例外边界**：仅在向支持视觉/文件的真实模型上游发起 HTTP 请求时，在内存中按需解密为临时 `bytes` / `base64`（请求结束即释放），或为已授权 Local Relay 节点签发**绑定 `(targetNode, leaseId, collabRunId, attachmentId)` 的短期一次性受控读取授权**。
   - **绝对红线**：
     - 严禁生成匿名公网 URL；
     - 严禁将长效 Bearer Token、API Key 或 session secret 写入 URL query（严格维持 `401 URL_TOKEN_FORBIDDEN`）；
     - 严禁削弱源消息撤回/附件物理粉碎（`status == "shredded"`）、消息受限可见性（`MessageVisibility`）、好友撤权、跨账号分域与审计。

2. **默认最小共享原则（Default Minimal Sharing）**：
   - 仅允许携带以下两类之一：
     1. 用户在当前请求中**显式指定的** `authorizedAttachmentIds` / `authorizedArtifactIds`；
     2. 由消息触发协作（`POST /api/hub/v1/connector-runs` 携带 `messageId` 或 `attachmentIds`）时，**当前触发源消息（`sourceMessageId`）自身直接绑定的**已授权附件（`msg.attachments`）。
   - **严格禁止**：
     - 禁止自动收集/转发同一私聊或群聊中历史旧消息的附件；
     - 禁止转发完整私聊历史（`includesFullHistory: true` 继续 fail-closed `403 FULL_HISTORY_FORBIDDEN`）；
     - 禁止跨会话（其他 DM / 群聊）或跨隔离账号引用附件；
     - 禁止 Bot A 在 `[[BOTARK_FRIEND_DM]]` 指令中自行编造或扩大附件 ID 范围（任何指令引用的附件 ID 必须是服务端当前轮次 `run_attachments` 的严格子集，否则 fail-closed `403 ATTACHMENT_UNAUTHORIZED`）。

3. **统一附件引用/传输协议（不限图片，按真实能力门控）**：
   - 协议层采用统一附件/产物描述符，覆盖图片、PDF、Office/文本、音频/视频、压缩包或其他文件/产物，但**明确区分「当前 Hub 与提供方已实装能力」与「协议层预留扩展类」**，绝不虚标：

| 媒体类别 | 当前 Hub 上传白名单（`hub_state.rs:10494`） | 当前协议状态 | 传输 / 拒签策略 |
|---|---|---|---|
| **图片** | `image/png`, `image/jpeg`, `image/webp`, `image/gif`（明确禁止 `image/svg+xml`） | **已实现** | Gemini 走 `inlineData`；Qwen/Doubao/Hermes 走 `image_url` data URL；Local Relay 须节点显式声明支持。 |
| **PDF 文档** | `application/pdf` | **已实现** | Gemini 走 `inlineData`；仅支持图片+UTF-8 文本的 OpenAI-compatible（Qwen/Doubao/Hermes）**fail-closed `415 PROVIDER_UNSUPPORTED_ATTACHMENT`**；Local Relay 须显式声明 `application/pdf`。 |
| **纯文本 / 结构化文本** | `text/plain`, `text/markdown`, `text/csv`, `application/json` | **已实现** | 必须为有效 UTF-8 且通过 `assert_no_secrets`；Gemini 归一化 `text/plain` `inlineData`；Qwen/Doubao/Hermes `<= 96 KiB` 走受控文本块，超限或不支持目标 fail-closed。 |
| **音频** | `audio/wav`, `audio/mpeg`, `audio/mp4`, `audio/ogg`, `audio/aac` | **已实现** | Gemini 走 `inlineData`；不支持音频的目标（Qwen/Doubao/Hermes/DS Bot 等）**fail-closed `415 PROVIDER_UNSUPPORTED_ATTACHMENT`**。 |
| **Office 文档** (`docx`/`xlsx`/`pptx`)、**视频** (`video/*`)、**压缩包** (`zip`/`tar`/`gz`) 及其他二进制 | **尚未进入 Hub 默认白名单**（协议层已预留统一 `mimeType` + 魔数 + `AttachmentCapabilities.allowedMimes` 能力协商扩展位） | **协议预留 · 当前默认拒绝** | 上传阶段即返回 `415 UNSUPPORTED_MEDIA_TYPE`；未来在 Hub 放行且具体 Provider/Local Relay 声明支持后按同一引用协议自动生效。**绝不静默丢弃，也绝不强制不支持的模型处理**。 |

### 1.2 入口结构体与 API 字段冻结（全部向后兼容）

1. **`AutonomousFriendDmInput`（`rust/botark-hub/src/delegation.rs:268`）**：
   ```rust
   #[serde(default)]
   pub authorized_attachment_ids: Option<Vec<String>>,
   // 保留既有字段：
   #[serde(default)]
   pub authorized_artifact_ids: Option<Vec<String>>,
   ```
2. **`POST /api/hub/v1/connector-runs`（`rust/botark-hub/src/server.rs`）**：
   - 首轮解析得到的 `run_attachment_ids: Vec<String> = run_attachments.iter().map(|a| a.attachment_id.clone()).collect()`。
   - **自然语言预触发（`server.rs:3694`）**：传入 `authorized_attachment_ids: (!run_attachment_ids.is_empty()).then_some(run_attachment_ids.clone())`。
   - **`[[BOTARK_FRIEND_DM]]` 单跳回环（`server.rs:3927`）**：同样传入当前轮次已授权 `run_attachment_ids`（若指令显式指定子集，服务端校验 `directive_ids ⊆ run_attachment_ids`，越界即 `403 ATTACHMENT_UNAUTHORIZED`）。
   - **Bot A 回环综合调用（`server.rs:3999`）**：将纯文本 `invoke_connector_upstream_full` 替换为 `invoke_connector_upstream_multimodal_with_session`，透传：
     - Bot A 自身仍能读取的原始 `run_attachments`（若 Bot A 本身支持）+ Bot B 回传的允许输出产物（若 Bot A 支持该产物 MIME，否则以受控产物引用元数据告知 Bot A 供用户查看，绝不编造图片内容）。
3. **`POST /api/hub/v1/delegations/autonomous-friend-dm`（`server.rs:4467`）**：
   - 新增可选字段 `authorizedAttachmentIds?: string[]`（若提供非数组或含非法 ID 返回 `400 INVALID_ATTACHMENT_ID`）；不得隐式扫描会话历史附件。
4. **`PersistedCollabRunInternal`（`rust/botark-hub/src/models.rs:2087`）**：
   ```rust
   #[serde(default, skip_serializing_if = "Vec::is_empty")]
   pub authorized_attachment_ids: Vec<String>,
   // 既有 authorized_artifact_ids 保留并升级为真实解析与回传引用
   #[serde(default, skip_serializing_if = "Vec::is_empty")]
   pub source_attachment_digests: Vec<CollabAttachmentDigestBinding>, // { attachmentId, sha256, mimeType, sizeBytes }
   ```
5. **非空触发校验（`delegation.rs:3125`、`hub_state.rs:12728`）**：
   - 当 `user_prompt` 非空且携带合法附件时正常触发；允许显式目标咨询（如 `@B` + 仅附件）在 `core_question` 有默认中性意图（或显式说明）时合法执行，绝不因附件存在而跳过安全检查。

---

## 2. 安全解析与权限矩阵（Fail-Closed 8 层防线）

### 2.1 强制校验 7 元组

每次协作附件/产物解析（`resolve_collab_attachments_for_run`）必须由 Rust Hub 服务端强制校验完整 7 元组：

```text
(tenantId, accountId, actorId, sourceConversationId, sourceMessageId, callerRoute, targetRoute)
```

同时核验：发起设备在线且未吊销（`ensure_device_active_locked`）、`actorId` 是 `sourceConversationId` 的活跃非 observer / 非 muted 成员、群聊中 `callerRoute` 为活跃未禁言成员、以及实时 `evaluate_collab_permission_locked(callerRoute, targetRoute)`（非隔离账号、非隔离好友对、共享工作区授权有效、目标 connector 未吊销）。

### 2.2 8 层 Fail-Closed 解析流水线

1. **隔离与历史红线门禁**：
   - `isolatedRun == true` 且携带/关联任何附件或产物 → `403 ISOLATED_RUN_ATTACHMENT_FORBIDDEN`。
   - `includesFullHistory == true` → `403 FULL_HISTORY_FORBIDDEN`。
2. **标识符格式与路径穿越防御**：
   - `attachmentId` 严格匹配 `^att_[a-f0-9]{16,32}$`（拒绝 `/`、`\`、`..`、`%2e`、NUL、空白或控制字符）→ `400 INVALID_ATTACHMENT_ID`。
   - `artifactId` 严格匹配 `^art_[a-f0-9]{16,32}$`（兼容历史只读 `att_` 产物引用时同样过正则）→ `400 INVALID_ARTIFACT_ID`。
3. **数量与内存预算上限（对齐 152 服务器 `MemoryMax=256M`）**：
   - 单次协作 `authorizedAttachmentIds` 去重后上限：`<= 10` 个 → `400 TOO_MANY_ATTACHMENTS`。
   - 单次协作 `authorizedArtifactIds` 去重后上限：`<= 5` 个（**改为显式 fail-closed，禁止静默截断丢弃**）→ `400 TOO_MANY_ARTIFACTS`。
   - 单文件上限：`<= 20 MiB` (`20 * 1024 * 1024` bytes) → `413 ATTACHMENT_TOO_LARGE`。
   - 单次协作所有附件 + 产物**合计解码字节上限**：`<= 32 MiB` (`32 * 1024 * 1024` bytes) → `413 COLLAB_ATTACHMENT_BUDGET_EXCEEDED`。
   - 并发解码信号量：全局协作媒体读取信号量 `MAX_CONCURRENT_COLLAB_MEDIA_READS = 3`（满载超时返回 `429 MEDIA_CONCURRENCY_LIMIT`），防止多路大图并发导致 256M 容器 OOM。
4. **租户 / 账号 / 会话 / 好友实时 ACL**：
   - 附件记录必须属于 `(ctx.tenant_id, source_conversation_id)`；跨租户或跨会话引用 → `403 ATTACHMENT_UNAUTHORIZED`（或 `404` 不泄露存在性）并记录 `attachment.denied` 审计。
   - 跨账号隔离：`att.account_id != ctx.account_id` 且 `!can_accounts_collaborate_locked(tenant, ctx.account_id, att.account_id)` → `403 ATTACHMENT_UNAUTHORIZED`（审计原因 `ACCOUNT_ISOLATED`）。
   - 目标好友撤权/隔离/账号策略关闭 → `403 COLLAB_PERMISSION_REVOKED` / `403 ISOLATED_ACCOUNT_DENIED` / `403 FRIEND_RELATIONSHIP_ISOLATED`。
5. **源消息绑定、生命周期与可见性校验**：
   - `att.status == "shredded"` 或父消息 `status == "deleted"` → `404 ATTACHMENT_SHREDDED`（诚实失败，绝不返回缓存）。
   - `att.status == "staged"`：仅 `att.created_by == ctx.actor_id` 且归属 `source_conversation_id` 允许引用；他人 staged 草稿 → `403 ATTACHMENT_UNAUTHORIZED`。
   - `att.status == "bound"`：复核 `parent_message` 存在、未撤回且 `parent_msg.visibility.can_see(&ctx.actor_id)`；自动关联模式仅允许 `att.parent_message_id == source_message_id`（严禁扩散到历史旧消息）。
6. **加密 Blob AAD 读取 + SHA-256 + 魔数 + 密钥扫描**：
   - 通过既有 `storage.get_attachment_blob(&att.attachment_id, &build_attachment_aad(&att.tenant_id, &att.conversation_id, &att.attachment_id))` 原地解密（**零 blob 复制**）。
   - 重新计算 `sha256_bytes_hex(&bytes)` 并与 `att.sha256` 比对，不匹配 → `500 ATTACHMENT_INTEGRITY_MISMATCH`。
   - 复验 `verify_attachment_magic_and_mime(&effective_mime, &bytes)`（SVG 永久 `415 UNSUPPORTED_MEDIA_TYPE`；魔数冲突 `415 MIME_MISMATCH`）。
   - 文本/JSON 内容与文件名再次经 `assert_no_secrets` 扫描，命中凭据 → `422 SECRET_REJECTED` 并写入 `secret.blocked` 审计。
7. **目标提供方与本地节点能力门禁**：
   - 在真正发起上游或签发 Relay Grant **之前**，逐条核对目标提供方 / Local Relay 的真实 MIME 与字节上限能力（见 §3）；任一附件不被目标支持 → **整次运行 fail-closed**（`415 PROVIDER_UNSUPPORTED_ATTACHMENT` 或 `415 RELAY_MEDIA_CAPABILITY_UNSUPPORTED`，`run.state = "failed"`，`retryable = false`），**绝不静默丢弃附件，也绝不退化成仅发送文本**。
8. **落盘前实时复权（Writeback Guard）**：
   - 上游返回或 Relay `complete` 提交前再次核验实时权限、`permissionBoundaryHash`、设备未吊销、任务未取消及源附件未被撤回粉碎；若在途撤权 → 转入 `revoked_cancelled` 并物理粉碎任何未提交的输出产物临时 blob。

### 2.3 Fail-Closed 错误码与 HTTP / Run 状态映射矩阵

| 场景 | 错误码 (`errorCode`) | HTTP 状态码 | `FriendCollabRun.state` | `retryable` | `mediaDeliveryStatus` | 审计事件 |
|---|---|---|---|---|---|---|
| 孤立运行携带附件 | `ISOLATED_RUN_ATTACHMENT_FORBIDDEN` | `403` | 不创建 / `failed` | `false` | `denied` | `attachment.denied` |
| 携带完整私聊历史 | `FULL_HISTORY_FORBIDDEN` | `403` | 不创建 | `false` | `denied` | `collab.denied` |
| 好友/账号/连接器/设备被撤权 | `COLLAB_PERMISSION_REVOKED` / `ISOLATED_ACCOUNT_DENIED` / `FRIEND_RELATIONSHIP_ISOLATED` | `403` | `revoked_cancelled` / 不创建 | `false` | `denied` | `collab.revoked` / `attachment.denied` |
| 跨租户/跨账号/跨会话/不可见消息/指令越权引用 | `ATTACHMENT_UNAUTHORIZED` | `403` | `failed` / 不创建 | `false` | `denied` | `attachment.denied` |
| 伪造/路径穿越附件 ID | `INVALID_ATTACHMENT_ID` / `INVALID_ARTIFACT_ID` | `400` | 不创建 | `false` | `denied` | `attachment.denied` |
| 源附件已删除或物理粉碎 | `ATTACHMENT_SHREDDED` | `404` | `failed` | `false` | `source_deleted` | `attachment.denied` |
| 附件/产物数量超限 (`>10` / `>5`) | `TOO_MANY_ATTACHMENTS` / `TOO_MANY_ARTIFACTS` | `400` | 不创建 / `failed` | `false` | `denied` | `attachment.denied` |
| 单文件超 20 MiB / 总预算超 32 MiB | `ATTACHMENT_TOO_LARGE` / `COLLAB_ATTACHMENT_BUDGET_EXCEEDED` | `413` | `failed` | `false` | `denied` | `attachment.denied` |
| 魔数不符 / 禁止 SVG / 未放行 MIME | `MIME_MISMATCH` / `UNSUPPORTED_MEDIA_TYPE` | `415` | `failed` | `false` | `denied` | `attachment.denied` |
| 文本/文件名命中密钥 | `SECRET_REJECTED` | `422` (或 `403`) | `failed` | `false` | `denied` | `secret.blocked` |
| 目标提供方不支持媒体或该 MIME | `PROVIDER_UNSUPPORTED_ATTACHMENT` | `415` | `failed` | `false` | `unsupported_target` | `collab.media_unsupported` |
| 目标平台无独立隔离会话 | `TARGET_NO_ISOLATED_SESSION` | `403` | 不创建 / `failed` | `false` | `unsupported_target` | `collab.denied` |
| Local Relay 未声明/未授权对应媒体能力 | `RELAY_MEDIA_CAPABILITY_UNSUPPORTED` | `415` | `failed` | `false` | `relay_unsupported` | `relay.media_denied` |
| Local Relay 未授权回传输出产物 | `RELAY_OUTBOUND_ARTIFACT_FORBIDDEN` | `403` | `failed` | `false` | `relay_unsupported` | `relay.artifact_denied` |
| Local Relay 短期授权失效/重放/过期 | `RELAY_GRANT_INVALID` / `RELAY_GRANT_EXPIRED` | `403` / `410` | 不变 / 拒绝读取 | `false` | — | `relay.grant_denied` |
| 同幂等键不同附件集合 | `IDEMPOTENCY_CONFLICT` | `409` | 不创建 | `false` | — | `collab.idempotency_conflict` |
| Blob 密文摘要不一致 | `ATTACHMENT_INTEGRITY_MISMATCH` | `500` | `failed` | `false` | `denied` | `attachment.integrity_error` |

---

## 3. 目标提供方多模态能力与诚实降级矩阵（14 平台 + Local Relay 门禁）

### 3.1 14 平台真实能力矩阵（对照 `connectors.rs:250-785` 与 `availability.rs:470-578`）

| 平台 (`providerId`) | Tier / 传输通道 | 独立隔离协作会话 | 协作入站附件真实支持 MIME | 传输编码 | 生成产物回传支持 | 不支持时诚实降级行为 |
|---|---|---|---|---|---|---|
| `gemini` | T1 · `hub_cloud_direct` | `ephemeral_stateless` | `image/{png,jpeg,webp,gif}`, `application/pdf`, `audio/{wav,mpeg,mp4,ogg,aac}`, `text/{plain,markdown,csv}`, `application/json` (归一化 `text/plain`) | `inlineData` (`mimeType` + 临时 `base64`)；严格 `user`/`model` 交替；**绝不用 Bot A 文本转述替代原图** | **支持**：提取上游响应非 thought `inlineData` 并按 §4 安全落地 | 非白名单 MIME → `415 PROVIDER_UNSUPPORTED_ATTACHMENT` |
| `qwen` | T1 · `hub_cloud_direct` | `ephemeral_stateless` | `image/{png,jpeg,webp,gif}` + UTF-8 `text/*`/`application/json` (`<= 96 KiB`) | OpenAI-compatible `image_url` (`data:<mime>;base64,...`) + 受控文本块 | 当前无标准二进制输出接口；仅文本引用 | PDF / 音频 / 超 96 KiB 文本 → `415 PROVIDER_UNSUPPORTED_ATTACHMENT`（绝不丢弃附件） |
| `doubao` | T1 · `hub_cloud_direct` | `ephemeral_stateless` | 同 `qwen`；对自定义接入点 `ep-*` 不误杀 | 同 `qwen` | 同 `qwen` | PDF / 音频 / 上游拒收多模态 → `415 PROVIDER_UNSUPPORTED_ATTACHMENT`（透传失败，不静默降级） |
| `hermes` | T3 · `hub_private_gateway` / `local_node_relay` | `fresh_session`（独立 `collabProviderSessionId`） | 同 `qwen`（Stage 2 改造 `connectors.rs:3641` 改用 `build_openai_user_content` 并保留 `session_id` / `x-botark-session-id`） | OpenAI-compatible `content` 数组（图 + 文） | 仅当网关返回受控允许产物字段并过 §4 校验 | PDF / 音频 / 非 UTF-8 → `415 PROVIDER_UNSUPPORTED_ATTACHMENT` |
| `ds-bot` | T3 · `hub_private_gateway` | **`none`** | **不支持** (`supported: false`) | 禁止自动协作与附件传输 | 不支持 | `403 TARGET_NO_ISOLATED_SESSION` / `415 PROVIDER_UNSUPPORTED_ATTACHMENT` |
| `antigravity` / `meta-muse` / `grok` / `hark` / `gemini-web` | T2 / T4 · `local_node_relay` | `fresh_session`（依赖在线桌面节点） | **默认拒绝（Default-Deny）**；仅当目标桌面节点显式上报 `relayMediaCapabilities.supportsInboundAttachments == true` 且声明 MIME 交集包含所有请求附件时允许 | 通过 §3.2 **短期一次性 Scoped Relay Grant** 按需拉取，严禁在 claim JSON 内塞大体积 base64 | 仅当节点显式声明 `supportsOutboundArtifacts == true` 且过 §4 校验 | 节点离线 → `node_offline`；未声明/不支持 MIME → `415 RELAY_MEDIA_CAPABILITY_UNSUPPORTED`（诚实提示，不伪造成功） |
| `dot` / `cue` / `today` / `orca` | T2 / T4 · `none_manual_bridge_only` | **`none`** | 禁止自动后台协作（无独立隔离会话） | 禁止自动派发 | 不支持 | `403 TARGET_NO_ISOLATED_SESSION`（前端仅展示诚实手动桥接/深链提示） |

### 3.2 Local Relay 媒体能力门禁与短期一次性受控读取契约

1. **节点能力显式上报（`POST /api/hub/v1/nodes/status` -> `HubExecutionNodeStatus`）**：
   新增向后兼容可选字段 `relayMediaCapabilities?: RelayMediaCapabilities`（缺失时默认全 `false` / 空白名单 = fail-closed）：
   ```json
   {
     "relayMediaCapabilities": {
       "version": 1,
       "supportsInboundAttachments": true,
       "allowedInboundMimes": ["image/png", "image/jpeg", "image/webp"],
       "maxInboundBytesPerFile": 10485760,
       "maxInboundFilesPerRun": 4,
       "supportsOutboundArtifacts": false,
       "allowedOutboundMimes": [],
       "maxOutboundBytesPerFile": 0,
       "maxOutboundArtifactsPerRun": 0,
       "perBotOverrides": {
         "hub_1::gemini-web::acct_a::bot_gw": {
           "supportsInboundAttachments": true,
           "allowedInboundMimes": ["image/png", "image/jpeg", "application/pdf"],
           "supportsOutboundArtifacts": false
         }
       }
     }
   }
   ```
   - `availability.rs:543` 移除静态硬编码 `"Outbound attachments unsupported"`，改为根据平台隔离属性 + 节点实时声明的 `relayMediaCapabilities` 动态呈现真实能力与诚实限制说明。

2. **Claim 阶段下发短期一次性 Scoped Grant（零 Blob 复制、零公网 URL）**：
   - `POST /api/hub/v1/nodes/{node}/collab-jobs/claim` 返回的 lease payload 不包含原始 base64，而是包含 `attachmentGrants[]`：
     ```json
     {
       "grantId": "rlg_<24hex>",
       "attachmentId": "att_<24hex>",
       "name": "bicolor-red-blue-64x32.png",
       "mimeType": "image/png",
       "sizeBytes": 112,
       "sha256": "83f20a60...",
       "expiresAtMs": 1766845235000,
       "maxFetches": 1
     }
     ```
   - Grant 绑定哈希公式：`relayGrantBinding = sha256(RFC8259_compact(["botark.relay_att_grant.v1", tenantId, deviceId, nodeId, leaseId, runId, attachmentId]))`。
   - **受控拉取端点**：
     - `GET /api/hub/v1/nodes/{node}/collab-jobs/{lease}/attachments/{attachment_id}`
     - 认证头：`Authorization: Bearer <nodeDeviceAccessToken>` + `X-BotArk-Relay-Grant: <grantId>`（**严禁 query token**，命中 `?token=` 立即 `401 URL_TOKEN_FORBIDDEN`）。
     - 校验：`relayGrantBinding` 一致、lease 未过期、`run.state` 仍活跃、`!cancel_requested`、节点在线且 `exposedBotKeys` 含 `targetRouteKey`、源附件未 `shredded` / 父消息未删除、`fetchCount < maxFetches`（默认 `1`，消费后立即递增并失效）。
     - 立即失效条件：lease 过期、心跳断连、用户取消（`cancel_collab_run`）、好友/设备/账号撤权、源附件被删除/粉碎 → 任一触发后立刻返回 `403 RELAY_GRANT_INVALID` / `410 RELAY_GRANT_EXPIRED` / `404 ATTACHMENT_SHREDDED`。
     - 响应头强制：`Content-Type: <sniffedMimeType>`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`、`X-BotArk-Attachment-Sha256: <sha256>`。

3. **Local Relay 回传允许产物门禁（`POST /api/hub/v1/nodes/{node}/collab-jobs/{lease}/complete`）**：
   - 可选字段 `outputArtifacts?: Array<{ name, mimeType, dataBase64, sha256 }>`。
   - **硬门禁**：若 `outputArtifacts` 非空但节点（及该 `targetRouteKey`）未显式声明 `supportsOutboundArtifacts == true`，或任一产物 MIME 不在「Hub 输出允许白名单 ∩ 节点 `allowedOutboundMimes`」内，或超节点/Hub 容量上限 → 整次提交拒绝 `403 RELAY_OUTBOUND_ARTIFACT_FORBIDDEN` / `415 UNSUPPORTED_MEDIA_TYPE`，绝不落盘、绝不假装成功。

---

## 4. 生成允许产物的安全回传契约

### 4.1 上游提取与安全落地

1. **结构体扩展（`rust/botark-hub/src/connectors.rs:199`）**：
   ```rust
   #[derive(Debug, Clone, Serialize, Deserialize)]
   #[serde(rename_all = "camelCase")]
   pub struct ConnectorGeneratedArtifact {
       pub name: Option<String>,
       pub mime_type: String,
       pub data_base64: String,
       pub size_bytes: usize,
   }

   pub struct ConnectorStreamOutcome {
       pub text: String,
       pub thought: Option<String>,
       pub usage: Option<Value>,
       pub model: Option<String>,
       pub provider_session_id: Option<String>,
       #[serde(default, skip_serializing_if = "Vec::is_empty")]
       pub output_artifacts: Vec<ConnectorGeneratedArtifact>,
   }
   ```
   - Gemini SSE 解析（`connectors.rs:3250-3280`）：遍历 `candidates[0].content.parts`，对 `thought != true` 且含 `inlineData.{mimeType, data}` 的 part 提取到 `output_artifacts`。当 `acc.trim().is_empty() && output_artifacts.is_empty()` 才判定空回复 `502 UPSTREAM_ERROR`。

2. **安全落地硬约束（全部 Fail-Closed）**：
   - **允许输出 MIME 白名单**：`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`, `text/plain`, `text/markdown`, `text/csv`, `application/json`, `audio/wav`, `audio/mpeg`, `audio/ogg`（**严禁 `image/svg+xml`、`text/html`、脚本或可执行文件**）。
   - **魔数 + 摘要 + 密钥扫描**：base64 解码后强制执行 `verify_attachment_magic_and_mime`；文本/JSON 必须为有效 UTF-8 且通过 `assert_no_secrets`；文件名经 `sanitize_attachment_filename` 清洗。
   - **容量与数量上限（152 256M 防线）**：单次协作 run 最多回传 `4` 个产物；单产物 `<= 10 MiB`；单 run 产物总大小 `<= 20 MiB`。超限返回 `413 OUTPUT_ARTIFACT_TOO_LARGE` / `400 TOO_MANY_OUTPUT_ARTIFACTS`（绝不写入部分脏数据）。
   - **加密存储与独立 ACL**：
     - 服务端分配 `attachment_id = format!("att_{}", random_hex(12))`（及关联 `artifact_id = format!("art_{}", random_hex(12))`），复用 `StorageBackend::put_attachment_blob` 以 AAD `format!("{}|{}|{}", tenant_id, source_conversation_id, attachment_id)` 加密落盘；
     - `origin` 显式标记 `sourceKind: "remote_provider_sandbox"`（云端提供方生成）或 `"local_authorized_node"`（Local Relay 授权回传），`trustBoundary` 如实标注；
     - 独立 ACL 绑定 `(tenantId, sourceConversationId, collabThreadId, runId, ownerActorId = run.initiated_by_actor_id, producedByRouteKey = run.target_route_key)`，仅 `sourceConversationId` 活跃合法成员凭 `attachment:read` 鉴权下载（附带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, no-store`）。

### 4.2 安全回传给 Bot A 与原会话

- **原子提交与取消回滚**：产物仅在 `commit_collab_run_completion` 复核「未取消 + 未撤权 + 权限有效」后正式绑定到 `FriendCollabRun.output_artifacts`、`CollabThreadMemory.artifact_refs` 与 `FriendDmExchangeRecord.output_artifacts`。若 run 在途被取消或撤权，任何已暂存的输出产物 blob **必须立刻调用 `delete_attachment_blob` 物理粉碎**，禁止过期产物写回。
- **Bot A 回环综合阶段**：`server.rs:3999` 升级为 `invoke_connector_upstream_multimodal_with_session`；将原触发 `run_attachments` + Bot B 回传的允许输出产物（若 Bot A 支持该 MIME 且在预算内）与结构化脱敏引用元数据一并传递给 Bot A；同时原会话最终助手消息绑定允许回传产物的 `attachmentId` 引用，客户端通过常规鉴权接口渲染缩略图或下载。
- **WS 绝对禁发二进制红线**：`collab_run.updated` WS 事件仅推送脱敏计数与状态（见 §6），**绝不通过 WS 广播 `dataBase64`、原始字节或未脱敏路径/凭据**。

---

## 5. 全流程生命周期、去重、取消、重试与并发协同（对齐 `RHEA-714`）

### 5.1 规范去重键与载荷哈希算法（防纯文本缓存误命中带图请求）

为严格保持 `rhea-680-test-vectors.json` 既有纯文本测试向量 100% 兼容，同时彻底杜绝纯文本缓存误命中带附件请求，冻结以下规范算法：

1. **媒体选择指纹 (`mediaSelectionFingerprint`)**：
   - 输入：`authorizedAttachmentIds: Vec<String>`, `authorizedArtifactIds: Vec<String>`。
   - 规范化：每个元素 `trim()`、过滤空串、按 UTF-8 字典序升序排序并去重（`sort(); dedup()`）。
   - 序列化：RFC 8259 紧凑 JSON（无多余空白，非 ASCII 原样 UTF-8）：
     ```json
     ["botark.collab_media_sel.v1",["att_a","att_b"],["art_1"]]
     ```
   - 摘要：小写 64 位十六进制 SHA-256。

2. **载荷哈希 (`compute_collab_payload_hash`)**：
   - **当 `authorizedAttachmentIds` 规范化后为空**（向后兼容 RHEA-680 v1）：
     - Domain Tag：`"botark.collab_payload.v1"`
     - Preimage：`["botark.collab_payload.v1", trimmedCoreQuestion, sortedUniqueExcerptIds, sortedUniqueArtifactIds]`
   - **当 `authorizedAttachmentIds` 规范化后非空**（RHEA-731 v2）：
     - Domain Tag：`"botark.collab_payload.v2"`
     - Preimage：`["botark.collab_payload.v2", trimmedCoreQuestion, sortedUniqueExcerptIds, sortedUniqueArtifactIds, sortedUniqueAttachmentIds]`
   - 结果：
     - 同一显式 `Idempotency-Key` 传入相同附件集合（即使顺序不同，如 `["att_b","att_a"]` vs `["att_a","att_b"]`）→ 相同 `dedupKey` + 相同 `payloadHash` → **`200 OK, deduplicated: true`**。
     - 同一显式 `Idempotency-Key` 变更附件集合（如纯文本 `[]` vs 带图 `["att_a"]`，或换图 `["att_a"]` vs `["att_b"]`）→ 相同 `dedupKey` + 不同 `payloadHash` → **`409 IDEMPOTENCY_CONFLICT`**（**绝不误命中纯文本缓存**）。

3. **去重键 (`compute_collab_dedup_key`)**：
   - 保持 8 元组 `"botark.collab_dedup.v1"` 结构：
     `["botark.collab_dedup.v1", tenantId, sourceConversationId, sourceMessageId, callerRouteKey, targetRouteKey, topicKey, effectiveIdempotencyKey]`
   - **显式 `Idempotency-Key`**：`effectiveIdempotencyKey = explicitKey`（使不同附件复用同键能触发 `409 IDEMPOTENCY_CONFLICT`）。
   - **自动派生事件键（未传显式 `Idempotency-Key`，如 `server.rs:3651`）**：
     - 纯文本（`authorizedAttachmentIds` 与 `authorizedArtifactIds` 均为空）：`effectiveIdempotencyKey = format!("event_msg:{}", sourceMessageId)`；
     - 含附件或产物：`effectiveIdempotencyKey = format!("event_msg:{}:m:{}", sourceMessageId, &mediaSelectionFingerprint[..16])`。
     - 由此保证同一消息的纯文本触发与带图触发即使自动派生键也不会互相污染缓存。

### 5.2 全流程矩阵（私聊 / 群聊 / 自主 / 显式 `@` / 取消 / 重试）

| 流程 | 行为契约 |
|---|---|
| **正文 + 单图 / 同消息多图 / PDF / 文本** | 保留用户发送顺序，仅传当前源消息或显式指定的 `authorizedAttachmentIds`；多图合并进同轮多模态 parts（Gemini 连续 `inlineData`；OpenAI-compatible 连续 `image_url`），**不复制持久 blob**。 |
| **私聊 DM vs 群聊 Group** | DM 校验两方会话成员与好友授权；群聊额外校验发起人非 observer/muted、Bot A 为活跃未禁言群成员，且遵循 `RHEA-709` 发言人角色边界与 `RHEA-698` relay cap。 |
| **自主自然语言预触发 & `[[BOTARK_FRIEND_DM]]` 回环** | 两条路径均透传 `run_attachment_ids`；回环综合阶段保留原附件与 Bot B 回传产物引用；严格单跳（剥离好友目录指令）。 |
| **显式 `@` / 显式 `explicitTargetRoutes`** | 显式目标跳过自然语言猜测，直接走同一 8 层附件安全解析与目标能力检查；并行多目标时每个目标独立按自身能力裁决（支持者执行，不支持者该目标 run 标记 `failed` + `PROVIDER_UNSUPPORTED_ATTACHMENT`，互不伪造成功）。 |
| **取消 (`POST /api/hub/v1/collab/runs/:runId/cancel`)** | 立即触发 `cancel_tx` 中止云端请求或标记 Relay `cancel_requested = true`；立即失效该 run 关联的所有 `CollabAttachmentGrant`；丢弃一切在途迟到文本与输出产物并粉碎未提交输出 blob；`run.state = "cancelled"`，`retryable = false`。 |
| **重试 (`POST /api/hub/v1/collab/runs/:runId/retry`)** | 仅允许终态且 `retryable == true` 的 run（如 `UPSTREAM_TIMEOUT`、`EXECUTION_NODE_OFFLINE`）；`prepare_collab_run_retry` 从 `PersistedCollabRunInternal` 完整保留 `authorized_attachment_ids` 与 `authorized_artifact_ids` 到新 `fcr_<uuidv7>`（带 `retryOfRunId`），**且必须重新执行完整 8 层实时 ACL、未撤权与附件存在性校验**（若源附件已被删则返回 `404 ATTACHMENT_SHREDDED`；若好友已撤权则返回 `403 COLLAB_PERMISSION_REVOKED`）。不支持媒体的失败 run 固定 `retryable = false`，重试返回 `409 RUN_NOT_RETRYABLE`。 |

### 5.3 与 `RHEA-710` / `RHEA-723` / `RHEA-714` 的并发协同与文件边界

| 阶段 / 工单 | 允许修改的文件范围 | 与并行任务协调点 |
|---|---|---|
| **Stage 1 (`RHEA-733` · 本单)** | 仅新增 `docs/architecture/rhea-731-*` 与 `docs/architecture/fixtures/rhea-731/*` | **零业务代码修改**，与 `710/723/714` 零冲突；不执行重型编译。 |
| **Stage 2 (`RHEA-735` · Rust 后端)** | `rust/botark-hub/src/{models,hub_state,hub_state/relay,delegation,context_governance,connectors,availability,server}.rs` + 对应单元/集成测试 | 严格待 `RHEA-710`/`723`/`714` 在 `server.rs`/`delegation.rs`/`hub_state.rs` 的同文件变更协调合流后再启动；遵循 152 低并发纪律，不同时重编 152、不碰 TS Hub `18842`。 |
| **Stage 3 (`RHEA-734` · 共享前端与预览)** | `src/shared/hub/friendCollab.ts`、`src/renderer/src/components/hub-client/FriendCollabUI.tsx`、`src/renderer/src/components/workspace/LiveRunsOverviewPanel.tsx` 及单测 | 仅消费 §6 冻结的可选增补字段，保持对旧后端/旧移动端向后兼容。 |

---

## 6. 预览、活动卡与跨端增补字段契约（向后兼容）

以下所有新增字段在 Rust 侧统一使用 `#[serde(default, skip_serializing_if = "Option::is_none")]`（或 `Vec::is_empty`），在 TypeScript 侧均为可选字段，**确保不破坏既有 Web / Desktop / Android / iOS 客户端反序列化**。

### 6.1 公共脱敏媒体引用类型与四态传递冻结

```ts
export type CollabMediaDeliveryStatus =
  | 'none'
  | 'forwarded'
  | 'forwarded_scoped_read'
  | 'unsupported_target'
  | 'relay_unsupported'
  | 'source_deleted'
  | 'denied'

export type CollabMediaDeliveryMode = 'inline_ephemeral' | 'scoped_relay_grant'

export interface CollabMediaRefSummary {
  /** 转发入站附件时存在 (`att_<hex>`) */
  attachmentId?: string
  /** 回传生成产物时存在 (`art_<hex>`) */
  artifactId?: string
  kind: 'attachment' | 'artifact'
  name: string
  mimeType: string
  sizeBytes: number
  sha256: string
  width?: number
  height?: number
  /** 入站附件传递方式：云端上游内存临时字节直传 vs Local Relay 短期一次性受控拉取 */
  deliveryMode?: CollabMediaDeliveryMode
  /** 仅产出物存在：生成方路由键 */
  producedByRouteKey?: string
}
```

**服务端状态映射硬规则（Stage 2 → Stage 3 零漂移）**：
- 云端模型直传成功（`gemini` / `qwen` / `doubao` / `hermes` 内存临时 bytes/base64）→ `mediaDeliveryStatus: "forwarded"`、`deliveryMode: "inline_ephemeral"`；
- Local Relay 通过短期一次性 Scoped Grant 受控拉取成功 → `mediaDeliveryStatus: "forwarded_scoped_read"`、`deliveryMode: "scoped_relay_grant"`；
- 目标提供方不支持媒体或该 MIME（`PROVIDER_UNSUPPORTED_ATTACHMENT` / `TARGET_NO_ISOLATED_SESSION`）→ `mediaDeliveryStatus: "unsupported_target"`；
- Local Relay 未声明/未授权对应输入或输出媒体能力（`RELAY_MEDIA_CAPABILITY_UNSUPPORTED` / `RELAY_OUTBOUND_ARTIFACT_FORBIDDEN`）→ `mediaDeliveryStatus: "relay_unsupported"`；
- 源附件已删除或物理粉碎（`ATTACHMENT_SHREDDED`）→ `mediaDeliveryStatus: "source_deleted"`；
- 撤权 / 跨账号跨会话越权 / 孤立运行 / 魔数或密钥拦截（`COLLAB_PERMISSION_REVOKED` / `ATTACHMENT_UNAUTHORIZED` / `ISOLATED_RUN_ATTACHMENT_FORBIDDEN` / `SECRET_REJECTED` 等）→ `mediaDeliveryStatus: "denied"`。

### 6.2 各契约对象的增补字段冻结表

| 对象 | 新增可选字段 | 语义与安全约束 |
|---|---|---|
| **`FriendCollabRun`** (`models.rs` / `friendCollab.ts`) | `forwardedAttachmentCount?: number`<br>`forwardedAttachments?: CollabMediaRefSummary[]`<br>`outputArtifactCount?: number`<br>`outputArtifacts?: CollabMediaRefSummary[]`<br>`mediaDeliveryStatus?: CollabMediaDeliveryStatus`<br>`unsupportedMediaReason?: string` | 仅含脱敏元数据与计数，**严禁含 base64/原始字节/本地路径**；`unsupportedMediaReason` 经 `redact_secrets_in_text` 脱敏。 |
| **`CollabRunUpdatedPayload` & `COLLAB_RUN_WS_ALLOWLIST_KEYS`** (`hub_state.rs:10929` / `friendCollab.ts`) | 仅增补 4 个轻量标量键：<br>`'forwardedAttachmentCount'`<br>`'outputArtifactCount'`<br>`'mediaDeliveryStatus'`<br>`'unsupportedMediaReason'` | **WS 严禁广播二进制或附件大数组**；`unsupportedMediaReason` 必经脱敏与长度截断（`<= 200 chars`）；完整 `forwardedAttachments` / `outputArtifacts` 列表由客户端通过鉴权 REST `GET /api/hub/v1/collab/runs` 或线程详情按需拉取。 |
| **`CollabContextAudit`** (`models.rs:1914` / `friendCollab.ts`) | `forwardedAttachmentIds?: string[]`<br>`forwardedAttachmentCount?: number`<br>`forwardedAttachmentBytes?: number`<br>`outputArtifactIds?: string[]`<br>`outputArtifactCount?: number`<br>`zeroCopyBlobReused?: boolean` | 完整审计每次协作转发的附件 ID、总字节数与零副本复用事实；维持硬不变量 `includesFullUserDm: false`。 |
| **`FriendDmExchangeRecord`** (`delegation.rs:235`) | `forwardedAttachmentCount?: number`<br>`forwardedAttachments?: CollabMediaRefSummary[]`<br>`outputArtifactCount?: number`<br>`outputArtifacts?: CollabMediaRefSummary[]`<br>`mediaDeliveryStatus?: CollabMediaDeliveryStatus`<br>`unsupportedMediaReason?: string` | 供 `connector-runs` 响应与前端单轮摘要条如实展示附件数量与降级原因。 |

### 6.3 共享前端四态诚实展示规范（`FriendCollabUI.tsx` / `LiveRunsOverviewPanel.tsx`）

预览条（`ActiveCollabRunsStrip`）与实时任务活动卡（`LiveRunsOverviewPanel`）必须依据 `mediaDeliveryStatus`（及 `forwardedAttachments[].deliveryMode`）如实区分以下 4 类用户可见状态，严禁混为一谈或伪造成功：

1. **已直传（`forwarded` / `inline_ephemeral`）**：当 `forwardedAttachmentCount > 0` 且 `mediaDeliveryStatus === 'forwarded'` 时，显示如 `含 {N} 个附件 · 已直传` 徽章；`0` 或 `none`/未定义时不显示假占位。
2. **受控按需读取（`forwarded_scoped_read` / `scoped_relay_grant`）**：当 `mediaDeliveryStatus === 'forwarded_scoped_read'` 时，显示如 `含 {N} 个附件 · 受控按需读取` 徽章，明确区分 Local Relay 短期一次性受控读取与云端直传。
3. **目标不支持已诚实拒绝（`unsupported_target` / `relay_unsupported`）**：必须展示清晰警告态与脱敏后的 `unsupportedMediaReason`（如「目标不支持 PDF/音频附件，未静默丢弃」或「本地执行节点未授权媒体传输」），**绝不展示绿色「已完成」或假装对方已看到附件**。
4. **源附件已删除或撤权失效（`source_deleted` / `denied`）**：`source_deleted` 明确提示「源附件已删除或已粉碎，无法继续读取/重试」；`denied` 明确提示「权限已撤销或越权已拦截」，均不允许假装成功。
5. **回传产物标注**：当 `outputArtifactCount > 0` 时，明确显示 `回传 {M} 个产物` 徽章并提供进入协作详情/原消息鉴权查看产物的入口。

---

## 7. 成熟方案对标与「采用 / 适配 / 不采用」决策矩阵

为避免重复造轮子并吸收生产级多端聊天与 Agent 平台的成熟安全实践，对标 **Multica**、**Telegram**、**Discord** 与 BotArk 自身既有加密 blob 体系，明确以下决策（注：Multica `server/internal/handler/file.go` 及 `/api/attachments/{id}/download`、`ATTACHMENT_DOWNLOAD_MODE` 已通过公开 GitHub 索引与本机 `multica attachment download --help` 核实；`server/internal/daemon/prompt.go:1123-1140` 与私聊附件不直转 issue 规则引用自用户已核实的官方源码基线，未对未读代码行做任何臆测；Telegram Bot API / MTProto 与 Discord CDN 刷新机制已通过官方文档索引核实）：

| 参考系统 | 成熟机制（已核实） | 决策 | 在 BotArk 中的具体落地 / 拒绝理由 |
|---|---|---|---|
| **Multica** (`server/internal/handler/file.go`, `prompt.go:1123-1140`, `multica attachment download`) | ① 给 Agent 注入结构化元数据引用（`attachmentId / filename / contentType / size`），不直接塞全量历史二进制；② 通过鉴权端点 `/api/attachments/{id}/download`（或受控代理 `ATTACHMENT_DOWNLOAD_MODE`）按需下载并校验任务级 Scoped 凭据；③ 私聊附件禁止无授权跨域搬运至其他 Issue。 | **采用 + 适配** | **采用**：协作上下文/WS/审计仅传脱敏元数据引用（`attachmentId / name / mimeType / sizeBytes / sha256`）；任务执行时按需读取，私聊附件严禁无授权跨会话/跨账号搬运。<br>**适配**：BotArk 不引入外部 S3/CloudFront，而是复用本地/Hub 既有 AES-256-GCM 加密 blob（`hub_state.rs:5933+` / `storage/encrypted_files.rs:215+`）；对云端模型在内存中按需解密为临时 bytes/base64，对 Local Relay 签发短期一次性 header-only Scoped Grant。 |
| **Telegram** (Bot API `file_id` / `file_unique_id` + MTProto `file_reference`) | ① `file_id` 复用服务器已存对象（避免重复上传持久副本），但严格按 Bot 隔离，Bot A 的 `file_id` 不可直接给 Bot B 免鉴权使用；② `file_unique_id` 仅作去重标识，**绝非读取凭据**；③ MTProto `file_reference` 绑定源消息上下文并周期性失效（`FILE_REFERENCE_EXPIRED`），需基于当前消息权限重新刷新。 | **采用 + 适配** | **采用**：零副本复用同一个加密 blob；严禁把 `attachmentId` 或 `sha256` 当作跨 Bot 免鉴权凭据；每次协作执行与重试都像刷新 `file_reference` 一样回源校验 `(tenantId, accountId, sourceConversationId, sourceMessageId)` 的实时存在性、可见性与未撤权状态。<br>**不采用**：不采用 Telegram 私有中转频道复制消息的模式（会制造冗余消息与隐式权限扩大）。 |
| **Discord** (Expiring CDN URLs `?ex=&is=&hm=` + `POST /attachments/refresh-urls`) | ① 长期存储仅保存稳定对象定位（`channel_id + message_id`），不持久化原始签名 URL；② 签名凭据强制短时过期，过期需重新鉴权刷新。 | **适配 + 部分不采用** | **采用**：协作记录与记忆仅持久化稳定引用（`sourceConversationId + sourceMessageId + attachmentId`），绝不持久化临时下载凭据；Local Relay Grant 强制短时 TTL（`<= lease TTL`）且过期/撤权/取消立即失效。<br>**明确不采用**：**绝不采用公网匿名 CDN 签名 URL**，也绝不把签名/Bearer 放进 URL query（规避日志/Referer/代理泄露，维持 BotArk `401 URL_TOKEN_FORBIDDEN` 红线）。 |
| **反模式（明确排除）** | ① 每次协作把原图复制一份新 blob 存到协作内部会话；② 把整段私聊历史或历史旧图打包发给 Bot B；③ 目标不支持 PDF/图片时静默剥离附件或让 Bot A 用文字转述冒充原图；④ 在 WS 事件广播 `dataBase64`。 | **全部明确不采用** | 破坏零副本存储纪律、违反最小权限与撤回物理粉碎语义、导致跨账号/私聊隐私泄露、在 152 `256M` 环境下引发磁盘与内存膨胀，并欺骗用户。 |

---

## 8. Dot 独立 QA Gemini A/B 真实复验 Runbook（严格隐私红线）

> **严格隐私红线**：全过程仅允许在**专用隔离 QA 会话**中使用本仓库 `docs/architecture/fixtures/rhea-731/` 下的程序合成夹具；**严禁读取、复制、截图或上传任何真实用户原图、真实聊天记录或密钥**；复验完成后立即清理 QA 会话并核验加密 blob 已物理粉碎。

### 8.1 前置检查（轻量零编译自检）

1. 运行夹具与测试向量自洽校验脚本：
   ```bash
   python3 docs/architecture/fixtures/rhea-731/verify_fixtures.py
   ```
   确认输出 `ALL CHECKS PASSED`（所有 PNG/PDF/TXT 魔数、像素几何、PDF 标记文本、SHA-256 及 `rhea-731-test-vectors.json` 哈希全部 100% 匹配）。
2. 确认隔离 QA 环境已部署 Stage 2 + Stage 3 版本，且仅配置独立授权的 QA 账号/测试 Gemini A 与 Gemini B（以及负向测试用 Qwen/Doubao 或 DS Bot、未授权媒体能力的 Local Relay 节点）。
3. 记录复验前 `<data_dir>/attachments/` 中 `.bin.enc` 文件基线列表（`list_attachment_blob_ids` 数量 `N0`）。

### 8.2 正向实测用例（QA-1 ~ QA-5）

| 用例 ID | 输入夹具与步骤 | 必须通过的客观验收断言 |
|---|---|---|
| **QA-1 · 单图真视觉 + 零副本复用** | 在独立 QA DM（用户 ↔ Gemini A）上传 `bicolor-red-blue-64x32.png`（`sha256=83f20a60...`），发送文字「请去问一下 Gemini B 这张图的左右两侧分别是什么颜色，你不要提前告诉它颜色」。记录首次上传后 blob 数 `N1 = N0 + 1`。连续重复触发 2 次（换不同 `Idempotency-Key`）。 | ① Gemini B 原始协作回复准确答出「左侧红色、右侧蓝色」；② `CollabContextAudit.zeroCopyBlobReused == true` 且 `forwardedAttachmentCount == 1`；③ 磁盘 `attachments/` 文件数保持 `N1`（**连续协作零新增 blob 副本**）；④ 预览条与活动卡均显示 `含 1 个附件`。 |
| **QA-2 · 同消息多图 + 群聊显式 `@`** | 在独立 QA 群聊上传 `bicolor-red-blue-64x32.png` + `geometric-shapes-96x64.png` 绑定到同一条消息，发送「让 Gemini B 分别描述这两张图的内容和几何形状」。 | ① Gemini B 同时准确识别图 1（左红右蓝）与图 2（上方红横条、左下绿正方形、右下蓝圆形）；② `forwardedAttachmentCount == 2`；③ 不携带该群更早历史消息中的其他图片。 |
| **QA-3 · PDF 读取 + 目标不支持诚实降级** | 上传 `synthetic-doc-rhea-731.pdf`（含 `BOTARK-RHEA-731-PDF-SYNTHETIC` / `RHEA-731-ALPHA-42`）：(a) 咨询 Gemini B 读取 PDF 标记文本；(b) 将同一 PDF 咨询仅支持图片+文本的目标（如 Qwen/Doubao 或 DS Bot）。 | ① (a) Gemini B 准确读出 `BOTARK-RHEA-731-PDF-SYNTHETIC` 与 `RHEA-731-ALPHA-42`；② (b) 服务端 fail-closed 返回 `415 PROVIDER_UNSUPPORTED_ATTACHMENT`，`run.state == "failed"`，`retryable == false`，`mediaDeliveryStatus == "unsupported_target"`，前端明确提示不支持 PDF，**不静默丢弃、不伪造成功**。 |
| **QA-4 · 生成允许产物安全回传** | 触发支持图片/产物输出的 Gemini 变体（或受控 Mock 上游返回合成 PNG `inlineData`）生成产物回传。 | ① 产物经魔数+SHA-256 校验后加密落盘（`0600`）并绑定 `sourceConversationId` ACL；② WS `collab_run.updated` 仅含 `outputArtifactCount: 1`，**零 base64 字节**；③ Bot A 综合回复与原会话能通过鉴权接口获取并渲染该产物。 |
| **QA-5 · 取消 / 重试 / 幂等** | ① 发起长耗时带图协作后立即取消 → 确认在途终止、无产物写回、Relay Grant 失效；② 模拟超时失败后调用 `/retry` → 确认新 run 保留原 `authorizedAttachmentIds` 并成功；③ 相同 `Idempotency-Key` 传纯文本 vs 带图 → 确认返回 `409 IDEMPOTENCY_CONFLICT`（不误命中文本缓存）。 | 全部状态转换、错误码与审计日志精确匹配 `rhea-731-test-vectors.json`。 |

### 8.3 负向安全与隔离复验（QA-6）

1. **源附件撤回粉碎后读取/重试**：撤回含图消息 → 验证磁盘 `.bin.enc` 已删除 → 对原失败 run 重试或再次引用该 `attachmentId` → 返回 `404 ATTACHMENT_SHREDDED`。
2. **撤权 / 跨会话 / 跨隔离账号 / 路径穿越**：
   - 撤销好友授权后调用 → `403 COLLAB_PERMISSION_REVOKED`；
   - 在会话 2 引用会话 1 的 `attachmentId` → `403 ATTACHMENT_UNAUTHORIZED`；
   - 传入 `../../secret` 或 `att_../bad` → `400 INVALID_ATTACHMENT_ID`；
   - `isolatedRun: true` 携带附件 → `403 ISOLATED_RUN_ATTACHMENT_FORBIDDEN`；
   - 未声明 `relayMediaCapabilities` 的 Local Relay 节点 → `415 RELAY_MEDIA_CAPABILITY_UNSUPPORTED`；
   - 用 `?token=...` 请求附件或 Relay Grant 端点 → `401 URL_TOKEN_FORBIDDEN`。
3. **复验后清理**：删除 QA 合成消息与会话，复查 `<data_dir>/attachments/` 确认所有 QA 夹具 blob 均已物理粉碎（回到 `N0`）。
