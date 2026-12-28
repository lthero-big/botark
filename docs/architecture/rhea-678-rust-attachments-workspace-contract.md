# RHEA-678 Rust-First 附件多模态、工作区边界与 Provider 能力契约

- **状态**：Frozen for Stage 2 Implementation (`RHEA-678`, aligned with `RHEA-677` merged @ `65d7126` and Captain review `01a2b580`)
- **适用后端**：**唯一新功能后端 = `rust/botark-hub`**（Tokio + Axum，优先适配 `18852`）
- **历史基线保护**：旧 TS Hub（`src/main/hubPrototype/`，`18842`）保持只读历史基线/回滚，**严禁在 TS Hub 重复实现本契约任何新接口**；既有 TS 单元与安全回归测试必须保持全绿。
- **依赖约束**：完全复用 `rust/botark-hub/Cargo.lock` 既有依赖（`axum 0.8 (ws, json, query)`、`tokio 1 (sync, rt-multi-thread, time, fs)`、`base64 0.22`、`aes-gcm 0.10`、`hkdf 0.12`、`sha2 0.10`、`reqwest 0.12`、`rusqlite 0.34`），**严禁引入 `tokio-util` 或其他新 crate，确保 `cargo test --locked` 与 `cargo build --locked --bin botark-hub` 通过**。
- **消费者**：共享前端（`src/renderer/`、`src/shared/`）与 Stage 3 集成验收（`RHEA-679`）。

---

## 1. 附件上传、加密存储、鉴权读取与多模态转发契约

### 1.1 安全硬约束、内存防线与配额边界

| 约束项 | 冻结值 / 规则 | 失败 HTTP 状态码与错误码 |
|---|---|---|
| **单文件大小上限（图片/文档/音频）** | `20 * 1024 * 1024` bytes（20 MiB，对齐原版 `attachmentDraft.ts` 与 Gemini `inlineData` 上限；单测支持可配置上限加速） | `413 ATTACHMENT_TOO_LARGE` |
| **单条消息附件数量上限** | 最多 `10` 个附件；离线队列沿用 `OUTBOX_MAX_ATTACHMENTS = 8` | `400 TOO_MANY_ATTACHMENTS` |
| **空文件拦截** | 解码后字节长度 `== 0` 严禁落盘 | `400 EMPTY_ATTACHMENT` |
| **Axum 请求体上限隔离** | 仅 `POST /api/hub/v1/conversations/{conversation_id}/attachments` 路由挂载 `DefaultBodyLimit::max(28 * 1024 * 1024)`（容纳 20 MiB base64 JSON 封装）；其余常规 JSON 路由保持默认紧凑限制（`2 MiB`） | `413 PAYLOAD_TOO_LARGE` |
| **152 `MemoryMax=256M` 并发与配额防线** | 全局附件上传并发信号量（`tokio::sync::Semaphore`，默认 3 路并发，超时/满载返回 `429`）；单账号未绑定 `staged` 附件上限 `20` 个且累计未绑定总大小 `<= 64 MiB`（防止并发大上传或孤立上传触发 OOM） | `429 UPLOAD_CONCURRENCY_LIMIT` / `413 STAGED_QUOTA_EXCEEDED` |
| **允许 MIME 白名单（服务端魔数强制校验）** | **图片**：`image/png`、`image/jpeg`、`image/webp`、`image/gif`（**禁止 `image/svg+xml` 主动内容脚本风险**）；**文档/文本**：`application/pdf`、`text/plain`、`text/markdown`、`text/csv`、`application/json`；**音频**：`audio/wav`、`audio/mpeg`、`audio/mp4`、`audio/ogg`、`audio/aac` | `415 UNSUPPORTED_MEDIA_TYPE` |
| **魔数嗅探（Magic-Bytes Sniffing）** | 服务端解码 `dataBase64` 后必须对真实字节头执行魔数检测：PNG (`89 50 4E 47 0D 0A 1A 0A`)、JPEG (`FF D8 FF`)、GIF (`47 49 46 38`)、WebP (`RIFF....WEBP`)、PDF (`%PDF-`)、WAV (`RIFF....WAVE`)、OGG (`OggS`)、MP3 (`ID3`/帧同步)、MP4/M4A (`....ftyp`)；文本类校验有效 UTF-8 且不含 NUL 字节。**伪装扩展名或声明 MIME 与实际魔数冲突一律拒绝（fail-closed）** | `415 MIME_MISMATCH` |
| **敏感凭据拦截** | 文本类附件（`text/*`、`application/json`）及所有附件文件名/元数据必经 `security::assert_no_secrets` 扫描，命中密钥/Cookie/私钥直接拒绝并写入 `secret.blocked` 审计日志 | `422 SECRET_REJECTED` |
| **路径穿越与文件名清洗** | ① `attachment_id` 严格由服务端生成 `att_<16hex>`，路径参数强制匹配 `^att_[a-f0-9]{16,32}$`，任何含 `/`、`\`、`..`、`%2e`、NUL 的 ID 立即拒绝；② 存储路径仅由校验后的 `attachment_id` 派生，绝不拼接客户端 `name`；③ 展示用 `name` 清洗控制字符、路径分隔符、`..`、Windows 保留名（`CON/PRN/AUX/NUL/COM1-9/LPT1-9`）并截断至 255 UTF-8 字节 | `400 INVALID_ATTACHMENT_ID` |
| **URL 凭据禁止** | 延续 RFC 6750 全局中间件，严禁 `?token=` 访问附件；浏览器渲染缩略图必须走 `Authorization: Bearer` `fetch` 转 `Blob URL` 并在组件卸载时 `URL.revokeObjectURL` | `401 URL_TOKEN_FORBIDDEN` |

### 1.2 附件加密存储、AAD 绑定与备份回滚对齐

- 扩展 `StorageBackend` trait（`rust/botark-hub/src/storage/mod.rs`）新增加密附件二进制块方法：
  - `put_attachment_blob(&self, attachment_id: &str, aad: &str, bytes: &[u8]) -> HubResult<()>`
  - `get_attachment_blob(&self, attachment_id: &str, aad: &str) -> HubResult<Option<Vec<u8>>>`
  - `delete_attachment_blob(&self, attachment_id: &str) -> HubResult<()>`
  - `list_attachment_blob_ids(&self) -> HubResult<Vec<String>>`
- **密文信封与 AAD 防调包**：
  - 独立子密钥通过 HKDF-SHA256 派生（`salt = hub_id`, `info = "botark-hub-attachment-v1"`），使用 AES-256-GCM 封装为 JSON 信封（`format: "botark-hub-att-v1"`, `alg: "aes-256-gcm"`, `iv`, `tag`, `ciphertext`）。
  - **AAD 严格绑定** `format!("{}|{}|{}", tenant_id, conversation_id, attachment_id)`，防止跨会话或跨租户磁盘密文文件调包。
- **三种后端实现**：
  - `EncryptedFileStorageBackend`：写入 `<data_dir>/attachments/<attachment_id>.bin.enc`（`attachments/` 目录 `0700`、文件 `0600` 原子写），读写前校验 `attachment_id` 格式与路径不越界。
  - `SqliteStorageBackend`：加密表 `attachment_blobs (attachment_id TEXT PRIMARY KEY, envelope_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL)`。
  - `InMemoryStorageBackend`：内存 `HashMap<String, Vec<u8>>`（同时校验 `aad` 一致性）。
- **历史基线兼容与备份/恢复对齐（供 `RHEA-679` 18852 回滚演练复验）**：
  - `fetch_attachment` 优先通过 `get_attachment_blob` 解密读取；若 `att.content_slot_id` 指向旧 `content_slots.slots` 且无独立 blob，则保留只读回退，确保 `ts_baseline_vectors_interop.rs` 等历史向量零破坏。
  - `scripts/rust-hub-lab/backup.sh` 与 `scripts/rust-hub-lab/restore.sh` 同步更新：保留 5 个核心密文 JSON 校验，并**严格按白名单正则 `^attachments/att_[a-f0-9]{16,32}\.bin\.enc$` 归档/恢复加密附件文件**，验证每个附件文件的 AES-256-GCM 密文信封格式与 `0700`/`0600` 权限，绝不放宽路径穿越或非白名单条目拦截。
- **`HubAttachmentRecord` 轻量元数据（落盘 `event-log.json`）**：
  - 保留全部既有字段，向后兼容新增可选字段（`#[serde(default, skip_serializing_if = "Option::is_none")]`）：`sha256`、`sniffedMimeType`、`width`、`height`、`status`（`"staged" | "bound" | "shredded"`）、`origin: Option<WorkspaceOriginMetadata>`。

### 1.3 HTTP 端点契约

#### (1) 预上传附件（支持单条重试与幂等）
- **Endpoint**：`POST /api/hub/v1/conversations/{conversation_id}/attachments`
- **鉴权与防重放**：`Authorization: Bearer <accessToken>`（`sync:write`）+ `X-Hub-Timestamp` + `X-Hub-Nonce` + `Idempotency-Key`（推荐前端按草稿附件 ID 传入，失败重试幂等不重复创建）。
- **权限**：调用方须为 `{conversation_id}` 活跃非 observer/非 muted 成员。
- **Request Body (`application/json`)**：
  ```json
  {
    "name": "screenshot-2026.png",
    "mimeType": "image/png",
    "dataBase64": "iVBORw0KGgo...",
    "width": 1280,
    "height": 720,
    "origin": {
      "sourceKind": "client_upload",
      "accessMode": "read_only"
    }
  }
  ```
- **Response (`201 Created` / 幂等命中 `200 OK`)**：返回 `{ ok: true, deduplicated: bool, attachment: HubAttachmentSummary }`（含 `attachmentId`, `name`, `mimeType`, `sniffedMimeType`, `sizeBytes`, `sha256`, `width`, `height`, `status: "staged"`, `createdAtMs`, `createdBy`）。

#### (2) 发送消息绑定附件与撤回物理粉碎
- **Endpoint**：`POST /api/hub/v1/conversations/{conversation_id}/messages`
- 向后兼容扩展 `attachmentIds?: string[]`（最多 10 个）。
- 允许 `text` 为空且 `attachmentIds.length >= 1`；二者均为空返回 `400 INVALID_INPUT`。
- 严格校验每条 `attachmentId` 归属当前 `(tenant_id, account_id, conversation_id, actor_id)` 且处于 `"staged"`（或同幂等键已绑定）；跨会话/跨账号/跨用户引用返回 `403 ATTACHMENT_UNAUTHORIZED` 并写 `attachment.denied` 审计。
- 绑定后在 `HubMessage` 与 `message.created` WS 载荷透出 `attachments: HubAttachmentSummary[]`（不含 base64）。
- **撤回消息联动销毁**：`DELETE /api/hub/v1/conversations/{conversation_id}/messages/{message_id}` 同步调用 `storage.delete_attachment_blob(&att.attachment_id)`，将 `att.status` 置为 `"shredded"`，同时保留既有 `content_slots` 物理粉碎逻辑。

#### (3) 鉴权读取附件（4 层 Fail-Closed + 下载头防注入）
- **Endpoint**：`GET /api/hub/v1/conversations/{conversation_id}/attachments/{attachment_id}`
- 强制要求 `attachment:read` scope（缺失 → `403 FORBIDDEN` + 审计 `attachment.denied`）。
- 四层 Fail-Closed 校验：
  1. `attachment_id` 正则 `^att_[a-f0-9]{16,32}$` 防路径穿越；
  2. `require_active_participant(tenant_id, conversation_id, actor_id, account_id)` 且核对 `att.account_id == ctx.account_id`（共享协作空间内由会话成员权限覆盖）；
  3. `staged` 仅 `created_by == ctx.actor_id` 可读；`bound` 复核父消息存在、未撤回（`status != "deleted"`）且 `visibility.can_see(&ctx.actor_id)`；`shredded` 返回 `404`；
  4. 拒绝必写 `attachment.denied` 审计。
- 响应格式：
  - 默认 JSON：`{ ok: true, attachment: HubAttachmentView }`（兼容既有 `data` base64，新增 `sniffedMimeType`, `sha256`, `width`, `height`）。
  - `?download=1` 或 `Accept: application/octet-stream`：原始二进制流，强制附带安全响应头：
    - `Content-Type: <sniffedMimeType>`
    - `Content-Disposition: attachment; filename="<ascii_safe>"; filename*=UTF-8''<rfc5987_encoded>`（剥离 `\r`、`\n`、`"`、`;` 及控制字符防头注入）
    - `X-Content-Type-Options: nosniff`
    - `Cache-Control: private, no-store`
    - `Content-Security-Policy: default-src 'none'; sandbox`

### 1.4 多模态转发与真取消契约（`POST /api/hub/v1/connector-runs`）

- 支持可选 `attachmentIds?: string[]`；若未显式传入但提供 `messageId`（`triggerMessageId`），自动解析该消息绑定的 `attachments`。允许 `prompt` 为空当且仅当解析出 ≥1 条合法附件。
- **隔离运行红线**：`isolatedRun == true` 时若携带或关联任何附件，直接拒绝 `403 ISOLATED_RUN_ATTACHMENT_FORBIDDEN`。
- **Gemini 严格角色交替与 `inlineData` 组装**：
  - 延续 `x-goog-api-key` 请求头鉴权（严禁 `?key=`）。
  - 仅在 `effective_prompt` 非空时追加 `{ "text": effective_prompt }`，随后为每条附件追加 `{ "inlineData": { "mimeType": normalized_mime, "data": raw_base64 } }`（纯图片无文本时省略空 text part）。
  - 若历史轮次末尾 `contents.last()` 已是 `role == "user"`，将本轮 `parts` **合并进最后一个 `user` content**，严格保持 Gemini `user`/`model` 交替约束。
  - 支持 `image/{png,jpeg,webp,gif}`、`application/pdf`、`audio/*`、`text/*`（文本归一化为 `text/plain`）；不支持类型返回 `415 PROVIDER_UNSUPPORTED_ATTACHMENT`。
- **Qwen / Doubao / Hermes OpenAI-compatible 多模态组装（防误杀自定义接入点）**：
  - 对图片附件构造 `content: [{ "type": "image_url", "image_url": { "url": "data:<mime>;base64,<raw_base64>" } }, ...]`（有文本时包含 `{ "type": "text", "text": effective_prompt }`；纯图无文本时按需附带最小中性指令或仅发 `image_url`）。
  - **自定义模型/接入点防误杀**：仅对明确已知不支持附件的平台/模型（如 `orca` 或显式 `vision: false` 预设）拦截；对 Doubao `ep-*` 等自定义接入点 ID 或自定义模型允许按图像白名单提交，若上游返回不支持多模态则明确透传错误、**绝不静默丢弃附件**。
  - 非图片不支持的二进制类型（如 PDF/音频发往仅支持视觉图片的 OpenAI 兼容接口）fail-closed 返回 `415 PROVIDER_UNSUPPORTED_ATTACHMENT`。
- **真取消运行（零新增依赖）**：
  - 使用 `tokio::sync::watch` / `tokio::sync::oneshot` + `tokio::task::AbortHandle` 在 `HubEngine` 中维护 `active_runs: RwLock<HashMap<String, ActiveRunEntry>>`（记录 `tenant_id`, `account_id`, `actor_id`, `conversation_id`, `abort_handle`）。
  - `POST /api/hub/v1/connector-runs` 携带 `{ action: "cancel", requestId }` 校验租户/账号/发起人或管理员权限后中止对应句柄，返回 `{ ok: true, accepted: true, requestId, cancelled: true, alreadyFinished: false }`；若已结束则返回 `alreadyFinished: true`。

---

## 2. 本地工作区与远端工作区边界治理契约

### 2.1 信任边界原则（Fail-Closed）

1. **Rust Hub 进程绝不直接读写宿主或用户本机文件系统作为工作区**：本地文件操作严格归属已授权且在线的桌面执行节点（Zone 3，沿用 `src/main/mcp/workspaceFiles.ts` 的 `realpath` + `within(root, canonical)` + `O_NOFOLLOW` + 96 KiB 上限 + 审批）。
2. **显式授权白名单**：本地节点仅上报用户显式绑定授权的目录（`authorizedWorkspaces`），绝不自动扫描 `$HOME` 或未授权目录。
3. **来源严格区分**：会话、消息与产物携带权威 `WorkspaceOriginMetadata`，清晰区分本地授权节点、远端 Hub 产物与远端 Provider 沙箱。

### 2.2 数据模型与裁决规则

- **`HubExecutionNodeStatus.authorized_workspaces: Vec<AuthorizedNodeWorkspace>`**：
  - 字段：`workspaceId`（`^ws_[a-zA-Z0-9_-]{6,64}$`）、`label`、`rootDisplayHint`（仅脱敏展示，严禁作路径执行）、`accessMode`（`"read_only" | "read_write"`）、`allowedTools`（`read_only` 时严禁含 `write`/`patch`）、`boundConversationIds`（空数组不默认对全会话开放）、`authorizedAtMs`、`expiresAtMs`。
- **`WorkspaceOriginMetadata`**：
  - `sourceKind`：`"local_authorized_node"` (`trustBoundary: "desktop_local_node"`) | `"remote_hub_artifact"` (`trustBoundary: "hub_server"`) | `"remote_provider_sandbox"` (`trustBoundary: "provider_remote"`) | `"client_upload"` (`trustBoundary: "client_ephemeral"`)。
  - 字段：`hubId`、`nodeId?`、`nodeDisplayName?`、`workspaceId?`、`workspaceLabel?`、`conversationId?`、`accessMode`、`relativePath?`、`trustBoundary`。
- **集中授权裁决（Fail-Closed）**：
  - 节点不存在 / 离线 / 心跳超 90s → `503 EXECUTION_NODE_OFFLINE`
  - 工作区未授权 / 过期 / 未绑定当前会话 / 跨账号跨租户 → `403 WORKSPACE_ROOT_UNAUTHORIZED`
  - `relativePath` 含绝对路径前缀（`/`、`\`、`C:`）、`..` 路径段或 NUL 字节 → `403 WORKSPACE_PATH_OUT_OF_BOUNDS`
  - `read_only` 工作区请求 `write` / `patch` → `403 WORKSPACE_READ_ONLY`
  - 远端来源伪造携带 `nodeId` 或声称本地权限 → `400 INVALID_WORKSPACE_ORIGIN`

### 2.3 工作区 HTTP 端点

| 端点 | 方法 | Scope | 职责 |
|---|---|---|---|
| `/api/hub/v1/nodes/status` | `POST` | `sync:write` | 扩展接收 `authorizedWorkspaces[]`，校核 `accessMode`/`allowedTools` 与 `assert_no_secrets` |
| `/api/hub/v1/conversations/{conversation_id}/workspaces` | `GET` | `sync:read` | 返回 `{ localWorkspaces, remoteWorkspaces }` 分类视图（含实时节点在线态、来源标签与权限边界） |
| `/api/hub/v1/conversations/{conversation_id}/workspaces/{workspace_id}/authorize-op` | `POST` | `tool:invoke` | 执行本地/远端工作区集中授权裁决并写入 `workspace.op_authorized` / `workspace.op_denied` 审计 |

---

## 3. Provider 能力声明扩展与零重复分工边界

- `GET /api/hub/v1/connectors/catalog` 中 `PlatformConnectorCatalogEntry` 扩展 `attachmentCapabilities`、`parameterCapabilities`、`workspaceCapabilities`（向后兼容），驱动 Web / Desktop / Mobile 按真实能力动态显隐控件（无假占位）。
- **与 `RHEA-679` 零冲突分工**：
  - `RHEA-678`（本单）负责：附件上传/加密块存储/`attachment:read` 4 层 ACL/多模态转发/真取消运行、本地与远端工作区元数据与授权裁决、Provider 能力声明与共享前端 Composer/MediaPreview/斜杠菜单/搜索/导出/工作区恢复、备份恢复脚本附件白名单更新。
  - `RHEA-679`（Stage 3）负责：`RHEA-681` 全局 `configVersion` 配置同步与 WS 实时广播、`appliedConfig`、`PATCH /conversations/{id}` 与 `titleCustomized`、18852 隔离实例安全更新与回滚演练复验（含本契约附件目录回滚复验）及 Dot 真实 Gemini 多模态复验交接清单。
