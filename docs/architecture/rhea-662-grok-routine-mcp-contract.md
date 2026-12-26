# Grok 官方 Routine Triggers Webhook POST 与官方 MCP 回传契约（RHEA-669 · Rust Hub 对齐基线）

> **适用任务**：`RHEA-669`（`RHEA-662` Batch D）及 `RHEA-630` Rust Hub 契约复用  
> **冻结基线**：`lthero-big/botark` `origin/main` @ `0eaacb8f96750adb711d2368f5e8b474ab8b97e6`  
> **参考实现**：`src/main/hubPrototype/grokRoutineBridge.ts`（纯 Node.js/TypeScript，零 Electron 依赖、零数据库产品绑定）  
> **回环验证**：`src/main/hubPrototype/grokRoutineBridge.test.ts`（`127.0.0.1:0` 合成 Webhook 接收桩 + Streamable HTTP MCP 回传端）  
> **官方协议依据**：
> - Routine Triggers：`https://docs.grok.com/grok-bot/routine-triggers`
> - MCP Support：`https://docs.grok.com/grok-bot/mcp-support`
> - Standard Webhooks 签名规范：`webhook-id` / `webhook-timestamp` / `webhook-signature: v1,<base64>`（支持 `whsec_` 密钥派生）

---

## 1. 诚实能力边界与安全红线声明

| 维度 | 事实与边界 |
| :--- | :--- |
| **HTTP `200` / `202` 语义** | Routine Trigger Webhook `POST` 返回 HTTP `200` 或 `202` **仅表示触发请求已被接受（`accepted`）**，**绝不代表 Routine 已执行完成或已产出结果**。最终结果只能由异步 MCP 工具回传按 `requestId` 精准关联写入。 |
| **无真实 Grok 授权禁调线上** | 默认 `allowLiveExternalRequests = false`。未获得用户真实 Grok 授权前，**严禁向任何真实 Grok 线上域名发起外联请求**，也不伪造真实 Grok 授权或线上返回结果。 |
| **零公网端口** | 所有合成回环测试服务（Webhook 接收桩与 MCP Streamable HTTP 服务端）**强制仅绑定 `127.0.0.1:0`（或显式测试态 `[::1]`）**，调用 `startLoopbackGrokMcpCallbackServer(..., { host: '0.0.0.0' })` 会被 `403 TLS_REQUIRED` 硬拒绝。 |
| **取消语义诚实声明** | Grok Routine Triggers Webhook 无官方远端强停 API，因此 `cancelRun` 诚实标注 `cancellationMode = "local_wait_aborted"`：仅中止本地等待态并将迟到回传拒收（`409 RUN_CANCELLED`），不伪称远端 Routine 已被强停。 |
| **存储解耦** | 本契约零 SQL/数据库产品绑定，状态与防重放/限流状态可在 TS 原型与 Rust Hub 中对接各自轻量存储抽象。 |

---

## 2. 异步任务状态机

```mermaid
stateDiagram-v2
    [*] --> accepted: Webhook POST 返回 HTTP 200 / 202
    accepted --> completed: 官方 MCP 回传 outcome="completed" (主体与 correlationId 精准匹配)
    accepted --> failed: 官方 MCP 回传 outcome="failed" (结构化 error)
    accepted --> timed_out: nowMs >= expiresAtMs (主动扫描或惰性判定)
    accepted --> cancelled: 调用方取消 (cancellationMode="local_wait_aborted")
    completed --> completed: 同载荷重复回传 => deduplicated=true (不重复入账)
    failed --> failed: 同载荷重复回传 => deduplicated=true (不重复入账)
    timed_out --> timed_out: 迟到回传 => 409 RUN_TIMED_OUT (绝不伪造 completed)
    cancelled --> cancelled: 迟到回传 => 409 RUN_CANCELLED (绝不伪造 completed)
```

### 状态转移不变式

1. **初始态唯一**：仅当 Webhook `POST` 返回 `200` 或 `202` 时创建运行记录，初始态固定为 `accepted`（`awaitingMcpCallback = true`、`result = undefined`、`completedAtMs = undefined`）。非 `200/202` 响应不产生 `accepted` 记录。
2. **终态单调不可逆**：`completed`、`failed`、`timed_out`、`cancelled` 均为终态，禁止任何跨终态覆写。
3. **重复回传幂等与冲突保护**：
   - 若记录已处于 `completed` 或 `failed`，且新回传规范化载荷摘要（`SHA-256({ outcome, result, error })`）完全一致，返回 `200` + `{ deduplicated: true, run }`，且 `callbackAppliedCount` 保持为 `1`（不重复入账）。
   - 若载荷摘要不同（如篡改结果文本或试图把 `failed` 改写为 `completed`），硬拒绝 `409 IDEMPOTENCY_CONFLICT`（`bridgeCode: CALLBACK_PAYLOAD_CONFLICT`）。
4. **超时与取消防伪造**：到达 `expiresAtMs` 后（由 `checkTimeouts()` 或 `handleMcpCallback` / `getRun` / `cancelRun` 惰性触发）转为 `timed_out`；此后任何迟到回传均拒绝 `409 RUN_TIMED_OUT` 且仅递增 `lateCallbackCount`，绝不写入 `result`。

---

## 3. 阶段一：Webhook POST 触发规范（`routine-triggers`）

### 3.1 HTTP 请求约定

- **方法与类型**：`POST`，`Content-Type: application/json`，`redirect: 'manual'`（任何 `3xx` 重定向均按 SSRF 防护拦截为 `403 REDIRECT_BLOCKED`）。
- **请求体上限**：UTF-8 字节数严格 `<= 1,048,576`（1 MiB），超限返回 `413 PAYLOAD_TOO_LARGE`。
- **请求头**：
  - `Content-Type: application/json`
  - `Idempotency-Key: <idempotencyKey>`
  - `X-BotArk-Request-Id: <requestId>`（UUIDv7 前缀 `grq_`）
  - `X-BotArk-Correlation-Id: <correlationId>`（UUIDv7 前缀 `corr_`）
  - `Authorization: Bearer <triggerBearerToken>`（可选但推荐）
  - Standard Webhooks 签名头（配置 `signingSecret` 时必发）：
    - `webhook-id`: `msg_<uuidv7>`
    - `webhook-timestamp`: Unix 秒级整数字符串（如 `1798308000`）
    - `webhook-signature`: `v1,<base64(HMAC-SHA256(key, "{webhook-id}.{webhook-timestamp}.{rawBody}"))>`

### 3.2 Standard Webhooks 密钥派生与验证算法

- 若密钥以 `whsec_` 开头：剥离 `whsec_` 前缀后对剩余部分执行 Base64 解码，要求解码长度 `>= 16` 字节。
- 否则按 UTF-8 原始字节读取，要求长度 `>= 16` 字节。
- 签名字串严格为：`{webhook-id}.{webhook-timestamp}.{rawBody}`（点号拼接，使用原始未改动字节流）。
- 支持 `webhook-signature` 空格分隔多签名（便于密钥轮换，如 `v1,<old> v1,<new>`）；全部摘要比对必须使用常量时间比较（`timingSafeEqual`）。
- 重放保护：校验 `|nowSec - webhookTimestamp| <= 300`（±5 分钟），且仅在签名通过后再消耗 `webhook-id`（防未认证流量污染 nonce 缓存）。

### 3.3 Wire Payload Schema（`grok-routine-trigger/v1`）

```json
{
  "schemaVersion": "grok-routine-trigger/v1",
  "requestId": "grq_019...",
  "correlationId": "corr_019...",
  "idempotencyKey": "idem-happy-001",
  "routineId": "rt-research-01",
  "accountId": "acct-grok-1",
  "correlationChain": ["dot-main", "acct-grok-1:rt-research-01"],
  "depth": 2,
  "maxDepth": 3,
  "callbackTool": "botark_grok_routine_callback",
  "prompt": "Summarize today synthetic release notes in 3 bullets.",
  "contextSummary": "Authorized release tag v0.27.0-synth",
  "metadata": {},
  "sentAt": "2026-12-26T18:00:00.000Z"
}
```

### 3.4 触发幂等键规则

- 作用域：`(tenantId, accountId, idempotencyKey)`。
- 指纹：`SHA-256(canonicalJson({ targetRoutineId, targetAccountId, webhookUrl, prompt, contextSummary, metadata, explicitCorrelationId, correlationChain }))`。
- 同键同指纹：直接返回已有运行视图且 `deduplicated = true`，**不重发 Webhook POST**。
- 同键异指纹：拒绝 `409 IDEMPOTENCY_CONFLICT`（`bridgeCode: TRIGGER_IDEMPOTENCY_CONFLICT`）。

---

## 4. 阶段二：官方 MCP 工具回传契约（`mcp-support`）

### 4.1 Streamable HTTP 端点（合成回环与 Hub 暴露面）

| 路径 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/healthz` | `GET` | 零敏感信息健康探针，仅返回 `{ ok, service, mode }` |
| `/mcp` | `POST` | Streamable HTTP JSON-RPC 2.0（支持 `initialize`、`tools/list`、`tools/call`）；禁止 URL Query 凭据（`401 URL_TOKEN_FORBIDDEN`）；限制请求体 `<= 1 MiB`（`413`） |

### 4.2 工具名称与 JSON Schema：`botark_grok_routine_callback`

```json
{
  "name": "botark_grok_routine_callback",
  "description": "Deliver the asynchronous completion result or structured failure for a previously accepted Grok Routine Trigger webhook request.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "requestId",
      "correlationId",
      "accountId",
      "targetRoutineId",
      "callbackIdempotencyKey",
      "outcome"
    ],
    "properties": {
      "requestId": { "type": "string", "minLength": 1, "maxLength": 160 },
      "correlationId": { "type": "string", "minLength": 1, "maxLength": 160 },
      "accountId": { "type": "string", "minLength": 1, "maxLength": 160 },
      "targetRoutineId": { "type": "string", "minLength": 1, "maxLength": 160 },
      "callbackIdempotencyKey": { "type": "string", "minLength": 1, "maxLength": 160 },
      "outcome": { "type": "string", "enum": ["completed", "failed"] },
      "result": {
        "type": "object",
        "additionalProperties": false,
        "required": ["text"],
        "properties": {
          "text": { "type": "string", "minLength": 1 },
          "structured": { "type": "object" },
          "citations": { "type": "array", "items": { "type": "string" } },
          "providerRunId": { "type": "string", "maxLength": 160 }
        }
      },
      "error": {
        "type": "object",
        "additionalProperties": false,
        "required": ["code", "message"],
        "properties": {
          "code": { "type": "string", "minLength": 1, "maxLength": 80 },
          "message": { "type": "string", "minLength": 1, "maxLength": 1024 },
          "retryable": { "type": "boolean" }
        }
      },
      "completedAtMs": { "type": "number" }
    }
  }
}
```

### 4.3 回传鉴权与五维精准关联校验顺序

1. **Query 凭据禁令**：检测到 `?token=` / `?api_key=` / `?secret=` / `?whsec=` 等参数 → `401 URL_TOKEN_FORBIDDEN`。
2. **Bearer Token 鉴权**：服务端仅存 Token 的 `SHA-256` 摘要，常量时间比对；缺失、错误或已吊销 → `401 UNAUTHORIZED`。
3. **Standard Webhooks HMAC 签名与重放防护**（`requireCallbackSignature = true` 或携带签名头时）：验证 `webhook-timestamp`（±5 分钟）+ 常量时间 HMAC-SHA256（失败 `401 SIGNATURE_INVALID`）+ `webhook-id` 去重（重复/过期 `401 REPLAY_DETECTED`）。
4. **回传限流**：按 `(tenantId, tokenId)` 滑动窗口限流，超限 `429 RATE_LIMITED`。
5. **敏感凭据扫描**：扫描 `result.text` / `result.structured` / `error.message`，检出私钥、API Key、`whsec_`、`Bearer` 或已注册凭据 → `422 SECRET_REJECTED`。
6. **主记录查找与五维主体绑定**：
   - `requestId` 不存在 → `404 NOT_FOUND`（`REQUEST_NOT_FOUND`）
   - `cred.tenantId !== run.tenantId` → `403 FORBIDDEN`（`CROSS_TENANT_FORBIDDEN`）
   - `cred.allowedAccountIds` 不包含 `run.targetAccountId` → `403 FORBIDDEN`（`ACCOUNT_SCOPE_FORBIDDEN`）
   - `input.accountId !== run.targetAccountId` → `403 FORBIDDEN`（`ACCOUNT_MISMATCH`）
   - `input.targetRoutineId !== run.targetRoutineId` → `403 FORBIDDEN`（`ROUTINE_MISMATCH`）
   - `input.correlationId !== run.correlationId` → `403 FORBIDDEN`（`CORRELATION_MISMATCH`）

---

## 5. 错误码矩阵

| HTTP | `HubError.code` | `details.bridgeCode` | 触发场景 |
| :---: | :--- | :--- | :--- |
| `400` | `INVALID_INPUT` | `INVALID_INPUT` / `INVALID_WEBHOOK_URL` / `URL_USERINFO_FORBIDDEN` | 缺少必填字段、非法 `idempotencyKey`、畸形 URL、URL 含 `user:pass@` |
| `401` | `URL_TOKEN_FORBIDDEN` | `URL_TOKEN_FORBIDDEN` | Webhook URL 或 MCP URL 的 query 参数携带凭据 |
| `401` | `UNAUTHORIZED` | `UNAUTHORIZED` / `WEBHOOK_AUTH_REJECTED` | 缺失/错误/已吊销 Bearer Token，或上游 Webhook 拒绝鉴权 |
| `401` | `SIGNATURE_INVALID` | `SIGNATURE_INVALID` | Standard Webhooks HMAC-SHA256 签名缺失或校验失败 |
| `401` | `REPLAY_DETECTED` | `REPLAY_DETECTED` | 时间戳超出 ±5 分钟窗口，或 `webhook-id` 重放 |
| `403` | `FORBIDDEN` | `HTTPS_REQUIRED` / `SSRF_BLOCKED` / `UNOFFICIAL_WEBHOOK_HOST` / `REDIRECT_BLOCKED` | 非 HTTPS、私网/回环/云元数据 `169.254.169.254`/IPv6 内网、非官方域名或 3xx 重定向 |
| `403` | `FORBIDDEN` | `LIVE_EXTERNAL_CALL_DISABLED` | 未显式开启真实授权却尝试直连外部官方 Grok 域名 |
| `403` | `FORBIDDEN` | `LOOP_DETECTED` / `MAX_DEPTH_EXCEEDED` | 自触发、环路 `correlationChain` 或超过 `maxDepth` |
| `403` | `FORBIDDEN` | `CROSS_TENANT_FORBIDDEN` / `ACCOUNT_SCOPE_FORBIDDEN` / `ACCOUNT_MISMATCH` / `ROUTINE_MISMATCH` / `CORRELATION_MISMATCH` | 回传主体越权或关联字段错配 |
| `403` | `TLS_REQUIRED` | `SSRF_BLOCKED` | 试图将合成回环 MCP 服务绑定到非回环地址（如 `0.0.0.0`） |
| `404` | `NOT_FOUND` | `REQUEST_NOT_FOUND` | 未知 `requestId` 或未知 MCP 工具名 |
| `409` | `IDEMPOTENCY_CONFLICT` | `TRIGGER_IDEMPOTENCY_CONFLICT` / `CALLBACK_PAYLOAD_CONFLICT` | 同触发幂等键不同参数，或终态回传载荷冲突 |
| `409` | `CONFLICT` | `RUN_TIMED_OUT` / `RUN_CANCELLED` / `RUN_ALREADY_TERMINAL` | 超时/已取消后迟到回传，或对终态任务重复取消 |
| `413` | `INVALID_INPUT` | `PAYLOAD_TOO_LARGE` | Webhook POST 或 MCP 回传请求体超过 1 MiB |
| `422` | `SECRET_REJECTED` | `SECRET_REJECTED` | prompt / metadata / callback 中夹带明文密钥或 Token |
| `429` | `RATE_LIMITED` | `RATE_LIMITED` / `UPSTREAM_RATE_LIMITED` | 账号限流、目标 Routine 限流、回传 Token 限流或上游 429 |
| `502` | `CONFLICT` | `WEBHOOK_REJECTED` | 上游 Webhook 返回 5xx（错误信息经脱敏后返回） |

---

## 6. 安全与治理护栏默认参数

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `allowedOfficialHosts` | `["api.grok.com", "grok.com", "hooks.grok.com"]` | 默认仅允许官方 HTTPS 域名；非白名单域名一律 `403` |
| `allowLoopbackStub` | `false` | 仅显式开启测试模式时放行 `127.0.0.1` / `[::1]`，其余私网/元数据/`localhost`/`127.0.0.2`/`::ffff:*` 仍硬拒 |
| `allowLiveExternalRequests` | `false` | 防止无真实 Grok 授权时误触发真实线上网络调用 |
| `maxWebhookBodyBytes` | `1_048_576`（1 MiB） | 触发与回传请求体硬上限 |
| `maxDepth` | `3` | `correlationChain` 最大跳数上限，配合环路检测防无限互调 |
| `defaultTimeoutMs` | `60_000`（60s） | 等待异步 MCP 回传超时阈值 |
| `replayWindowSec` | `300`（±5 min） | Standard Webhooks 时间戳允许偏移与 nonce 存活基线 |
| `accountRateLimit` | `20 req / 60s` | 按 `(tenantId, accountId)` 滑动窗口限流 |
| `targetRateLimit` | `10 req / 60s` | 按 `(tenantId, targetAccountId, targetRoutineId)` 滑动窗口限流（优先检查较窄目标桶，避免被拒调用消耗账号总配额） |
| `callbackRateLimit` | `60 req / 60s` | 按 `(tenantId, tokenId)` 滑动窗口限流 |
| **零明文审计日志** | 严格白名单字段 | `GrokRoutineAuditEntry` 仅记录 `auditId`、`atMs`、`action`、`outcome`、`reasonCode`、`httpStatus` 及 ID 元数据，**禁止记录正文、Bearer Token、`whsec_`、签名或上游原始错误体** |

---

## 7. `RHEA-630` Rust Hub 结构体与接口映射表

为保证 `RHEA-630` Rust Hub 与本 TypeScript 契约严格线协议兼容（camelCase JSON 字段、相同状态枚举、相同错误码与安全不变式），Rust 侧可直接复用以下类型映射：

| TypeScript 契约（`grokRoutineBridge.ts`） | Rust Hub 对应类型（建议模块：`hub_grok_routine`） | 关键约束 |
| :--- | :--- | :--- |
| `GrokRoutineRunStatus` | `#[serde(rename_all = "snake_case")] pub enum GrokRoutineRunStatus { Accepted, Completed, Failed, TimedOut, Cancelled }` | HTTP 200/202 仅映射 `Accepted` |
| `GrokRoutineCancellationMode` | `#[serde(rename_all = "snake_case")] pub enum GrokRoutineCancellationMode { LocalWaitAborted }` | 诚实取消语义 |
| `GrokRoutineWebhookWirePayload` | `#[serde(rename_all = "camelCase")] pub struct GrokRoutineWebhookWirePayload` | `schemaVersion = "grok-routine-trigger/v1"`，序列化后 `<= 1 MiB` |
| `GrokRoutineMcpCallbackInput` | `#[serde(rename_all = "camelCase")] pub struct GrokRoutineMcpCallbackInput` | `#[serde(deny_unknown_fields)]` 对齐 `additionalProperties: false` |
| `GrokRoutineRunView` | `#[serde(rename_all = "camelCase")] pub struct GrokRoutineRunView` | 不含任何凭据字段 |
| `GrokRoutineAuditEntry` | `#[serde(rename_all = "camelCase")] pub struct GrokRoutineAuditEntry` | 严格白名单字段，零自由文本与密钥 |
| `GrokRoutineBridgeReasonCode` | `#[serde(rename_all = "SCREAMING_SNAKE_CASE")] pub enum GrokRoutineBridgeReasonCode` | 1:1 映射第 5 节错误码矩阵 |
| `validateGrokWebhookUrl` | `pub fn validate_grok_webhook_url(raw: &str, cfg: &WebhookUrlPolicy) -> Result<ValidatedWebhookUrl, HubError>` | `reqwest::redirect::Policy::none()` 禁重定向 |
| `signStandardWebhook` / `verifyStandardWebhookSignature` | `pub fn sign_standard_webhook(...)` / `pub fn verify_standard_webhook_signature(...)` | `hmac` + `sha2` + `subtle::ConstantTimeEq` + `whsec_` base64 派生 |

### Rust 对齐骨架参考（供 `RHEA-630` 复用，不修改 `rust/**`）

```rust
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrokRoutineRunStatus {
    Accepted,
    Completed,
    Failed,
    TimedOut,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrokRoutineCallbackOutcome {
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrokRoutineResultPayload {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structured: Option<BTreeMap<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citations: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrokRoutineErrorPayload {
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub retryable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrokRoutineMcpCallbackInput {
    pub request_id: String,
    pub correlation_id: String,
    pub account_id: String,
    pub target_routine_id: String,
    pub callback_idempotency_key: String,
    pub outcome: GrokRoutineCallbackOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<GrokRoutineResultPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<GrokRoutineErrorPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokRoutineWebhookWirePayload {
    pub schema_version: String, // "grok-routine-trigger/v1"
    pub request_id: String,
    pub correlation_id: String,
    pub idempotency_key: String,
    pub routine_id: String,
    pub account_id: String,
    pub correlation_chain: Vec<String>,
    pub depth: u32,
    pub max_depth: u32,
    pub callback_tool: String, // "botark_grok_routine_callback"
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<BTreeMap<String, serde_json::Value>>,
    pub sent_at: String, // RFC 3339
}
```

---

## 8. 可复现验证命令

```bash
npm run typecheck
npx vitest run src/main/hubPrototype/grokRoutineBridge.test.ts
```
