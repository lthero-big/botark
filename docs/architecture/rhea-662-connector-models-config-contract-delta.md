# RHEA-662 / RHEA-665 Connector Models & Config Contract Delta

- **Status**: Incremental backward-compatible extension on top of frozen `RHEA-630` / `RHEA-649` / `RHEA-653` contracts
- **Baseline Commit**: `0eaacb8f96750adb711d2368f5e8b474ab8b97e6`
- **Target Consumers**: TypeScript Hub (`cloudConnectorVault.ts`, `cloudConnectorRuntime.ts`) and `RHEA-630` Stage 2 Rust Hub (`rust/**`, aligned separately without modifying `RHEA-663` / `RHEA-664` files)

## 1. Backward Compatibility Guarantees

1. All existing `RHEA-630` / `RHEA-653` routes (`GET/POST /api/hub/v1/connectors`, `GET/DELETE /api/hub/v1/connectors/:id`, `POST /api/hub/v1/connectors/:id/test`, `POST /api/hub/v1/connector-runs`, `GET /api/hub/v1/connectors/catalog`) retain identical request/response shapes and status codes.
2. All newly added fields in `CloudConnectorPublicView.config` (`models`) and `ExecuteConnectorRunResult` (`thought`, `usage`, `model`) are strictly optional.
3. No plaintext secret (`apiKey`, `token`) may ever appear in any HTTP response body, error message, error `details`, WS frame, or audit log.

## 2. New HTTP Endpoints

### 2.1 `POST /api/hub/v1/connectors/:provider/models` (`gemini` | `qwen` | `doubao`)

Fetches available models or verifies credentials for T1 API Key providers:
- `gemini`: dynamically fetches `generateContent`-capable models from `${baseUrl}/v1beta/models` via `x-goog-api-key` header (`modelListMode: "dynamic"`).
- `qwen`: attempts DashScope OpenAI-compatible `GET /compatible-mode/v1/models` (`modelListMode: "dynamic"`), falling back to key verification + official presets (`modelListMode: "manual_or_preset"`).
- `doubao`: Volcengine Ark requires activating model/endpoint IDs in the Ark console; verifies key via `doubaoVerifyConnection` and returns presets with `modelListMode: "manual_required"` and explicit manual-entry `notice`.

(Legacy path `POST /api/hub/v1/connectors/gemini/models` is matched directly by `:provider = gemini`.)

- **Auth**: `Bearer <accessToken>` with scope `sync:write` (+ replay protection headers when enabled).
- **Request Body**:
  ```json
  {
    "connectorId": "conn_gemini_optional",
    "secret": {
      "apiKey": "optional-draft-api-key"
    },
    "config": {
      "baseUrl": "https://generativelanguage.googleapis.com"
    }
  }
  ```
  - Flat top-level `apiKey` / `baseUrl` are accepted for ergonomics, **except** placing `apiKey` or `token` inside `config` MUST be rejected with `400 INVALID_INPUT`.
  - If `connectorId` is supplied, caller `(tenantId, ownerId, accountId)` MUST own the active (non-revoked) connector; otherwise fail closed with `404 NOT_FOUND` / `403 FORBIDDEN` / `403 REVOKED`.
  - **Base URL Exfiltration Guard**: when reusing a saved `connectorId`'s sealed key without supplying a new `secret.apiKey`, changing `baseUrl` away from the connector's stored `baseUrl` MUST be rejected with `400 INVALID_INPUT`.
  - **SSRF / DNS Rebinding Guard**: `baseUrl` MUST pass `validateConnectorEndpointUrl` + pre-request DNS resolution check (`assertSafeOutboundEndpointDns`); non-loopback HTTP, credentials/query/hash in URL, RFC1918/CGNAT/link-local/ULA/metadata IPs MUST fail with `400 UNSAFE_ENDPOINT`.
  - **Upstream Transport**: Hub server calls `GET ${baseUrl}/v1beta/models?pageSize=1000` (paginated) passing `x-goog-api-key` in request headers ONLY. Passing API keys in URL query parameters is strictly forbidden.
- **Success Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "providerId": "gemini",
    "connectorId": "conn_gemini_optional",
    "baseUrl": "https://generativelanguage.googleapis.com",
    "modelListMode": "dynamic",
    "models": [
      {
        "id": "gemini-2.5-flash",
        "label": "Gemini 2.5 Flash",
        "thinking": true
      }
    ],
    "notice": "optional hint when manual model entry is supported/required",
    "fetchedAtMs": 1766760000000
  }
  ```
  - When `connectorId` is authorized and the fetched key belongs to that connector (or no conflicting draft key override was used), Hub persists `models` into the connector's encrypted `0600` vault record.
- **Structured Error Responses (Zero Secret Echo)**:
  | Condition | HTTP Status | `code` | Notes |
  | --- | --- | --- | --- |
  | Missing key / invalid format / baseUrl changed without key | `400` | `INVALID_INPUT` | Never echoes key |
  | SSRF / unsafe URL / DNS rebinding | `400` | `UNSAFE_ENDPOINT` | Never echoes key |
  | Cross-account / revoked connector | `403` | `FORBIDDEN` / `REVOKED` | Fail-closed |
  | Upstream 401 Unauthorized | `401` | `UPSTREAM_HTTP_401` | Invalid/revoked Gemini API key |
  | Upstream 403 Forbidden | `403` | `UPSTREAM_HTTP_403` | Permission / region / billing restriction |
  | Upstream 429 Too Many Requests | `429` | `UPSTREAM_HTTP_429` | Rate limit / quota exceeded |
  | Upstream timeout | `504` | `UPSTREAM_TIMEOUT` | Connect/read timeout |
  | Upstream 5xx / network failure | `502` | `UPSTREAM_HTTP_5XX` / `UPSTREAM_UNAVAILABLE` | Never relays raw upstream body |

### 2.2 `POST /api/hub/v1/connectors/:connectorId/models`

Connector-bound alias of `2.1` for refreshing real models using the saved sealed key (or testing a replacement draft key for that connector).

- **Auth**: `Bearer <accessToken>` with scope `sync:write` (+ replay protection headers).
- **ACL**: Requires `(tenantId, ownerId, accountId)` ownership of `:connectorId` and `revoked === false`; non-`gemini` connectors return `400 INVALID_INPUT` (or provider-specific model list when supported in future).
- **Request Body** (all fields optional):
  ```json
  {
    "secret": { "apiKey": "optional-replacement-draft-key" },
    "config": { "baseUrl": "https://generativelanguage.googleapis.com" }
  }
  ```
- **Success Response (`200 OK`)**: Identical schema to `2.1`, with `connectorId` always present and `models` persisted to `0600` encrypted vault storage.

### 2.3 `PATCH /api/hub/v1/connectors/:connectorId/config`

Updates non-secret per-connector configuration while preserving the sealed API key in Trust Zone 2B (`0600` AES-256-GCM). Optionally supports explicit key rotation via `secret`.

- **Auth**: `Bearer <accessToken>` with scope `sync:write` (+ replay protection headers).
- **ACL**: Requires `(tenantId, ownerId, accountId)` ownership and `revoked === false`.
- **Request Body**:
  ```json
  {
    "displayName": "Gemini Architect",
    "alias": "Gemini Architect",
    "config": {
      "model": "gemini-2.5-pro",
      "baseUrl": "https://generativelanguage.googleapis.com",
      "systemInstruction": "Always reply with concise bullet points.",
      "enableSearchGrounding": true,
      "showThinking": true,
      "temperature": 0.6,
      "models": [
        { "id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro", "thinking": true }
      ]
    },
    "secret": {
      "apiKey": "optional-new-key-if-rotating"
    }
  }
  ```
  - Flat top-level config fields (`model`, `baseUrl`, `systemInstruction`, `enableSearchGrounding`, `showThinking`, `temperature`, `models`, `displayName`, `alias`) are also accepted.
  - Placing `apiKey` or `token` inside `config` MUST return `400 INVALID_INPUT`.
  - Clearing `systemInstruction` via `""` MUST remove/clear the stored instruction.
  - Changing `baseUrl` (or `gatewayUrl`) to a different URL without providing `secret.apiKey` (or `secret.token`) MUST return `400 INVALID_INPUT`.
  - When `secret` is omitted, the existing sealed secret blob, `keyVersion`, and `keyFingerprint` remain unchanged.
  - When `displayName` / `alias` is updated, the Hub bot directory entry for `(hubId, providerId, accountId, botId)` is updated accordingly.
- **Success Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "connector": {
      "id": "conn_gemini_xxx",
      "connectorId": "conn_gemini_xxx",
      "providerId": "gemini",
      "accountId": "acct_lab_main",
      "botId": "bot_gemini_xxx",
      "alias": "Gemini Architect",
      "hasCredential": true,
      "keyFingerprint": "a1b2c3d4e5f60718",
      "config": {
        "baseUrl": "https://generativelanguage.googleapis.com",
        "model": "gemini-2.5-pro",
        "systemInstruction": "Always reply with concise bullet points.",
        "enableSearchGrounding": true,
        "showThinking": true,
        "models": [
          { "id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro", "thinking": true }
        ]
      }
    }
  }
  ```

### 2.4 Idempotent `POST /api/hub/v1/connectors` & Automatic DM Binding

- `POST /api/hub/v1/connectors` honors `Idempotency-Key` (header or body `idempotencyKey`) scoped to `(tenantId, ownerId, accountId, providerId)` so double-submit retries return the existing connector without creating duplicates.
- On enrollment, Hub idempotently ensures a DM conversation (`idempotencyKey: "connector_dm_" + connectorId`) exists for `(owner, bot)` and returns optional `conversationId` alongside `connector` so clients immediately display, open, and persist the Bot across page reloads.
- Multiple independent Bots MAY be created using the same API key (each with distinct `connectorId`, `botId`, `displayName`, `model`, `systemInstruction`, `thinkingLevel`, and independent DM conversation/context).

## 3. Chat Execution Injection Contract (`POST /api/hub/v1/connector-runs`)

When executing a T1 (`gemini` / `qwen` / `doubao`) cloud connector run (`isolatedRun !== true`):

1. Gemini upstream URL is `${config.baseUrl}/v1beta/models/${config.model}:streamGenerateContent?alt=sse` with `x-goog-api-key` header only.
2. `systemInstruction` from connector config is injected as `{ systemInstruction: { parts: [{ text }] } }` (Gemini) or leading `role: "system"` turn (Qwen / Doubao) when non-empty.
3. `enableSearchGrounding === true` injects `{ tools: [{ google_search: {} }] }` (Gemini).
4. `showThinking === true` and/or `thinkingLevel` (`"low" | "medium" | "high"`) on thinking-capable models injects `{ generationConfig: { thinkingConfig: { includeThoughts?: true, thinkingLevel?: "LOW"|"MEDIUM"|"HIGH" } } }`.
5. For non-isolated DM/group runs with `conversationId`, prior conversation turns are compiled into bounded alternating `user`/`model` (or `user`/`assistant`) history entries before the current user turn so multi-turn context is preserved independently per Bot/conversation.
6. Run response & persisted Hub message metadata MAY include optional `model`, `thought`, and `usage` fields (redacted of any secret values).

## 4. Mandatory Security Negative Cases for Rust Hub Parity

1. **Zero Secret Leakage**: Responses and logs for `200`, `400`, `401`, `403`, `429`, `502`, `504` on `/models`, `/config`, `/test`, `/connector-runs` MUST NEVER contain the plaintext API key or token, even when an upstream error body echoes request headers.
2. **Base URL Swap Guard**: `POST /connectors/:id/models` and `PATCH /connectors/:id/config` with a different `baseUrl` and no new `secret.apiKey` MUST fail with `400 INVALID_INPUT` and MUST NOT issue any outbound HTTP request.
3. **Cross-Account / Cross-Tenant ACL**: Calling `POST /connectors/:id/models` or `PATCH /connectors/:id/config` with another account's bearer token MUST fail with `403 FORBIDDEN` (or `404 NOT_FOUND` across tenants).
4. **Revoked Connector Guard**: Calling `/models` or `/config` on a revoked connector MUST fail with `403 REVOKED`.
5. **Secret-in-Config Guard**: Supplying `config.apiKey` or `config.token` MUST fail with `400 INVALID_INPUT`.
6. **SSRF & DNS Rebinding Guard**: Non-loopback HTTP, `169.254.169.254`, RFC1918, ULA, or domains resolving to private IPs MUST fail with `400 UNSAFE_ENDPOINT`.
7. **No Query-String Key**: Outbound requests to Gemini MUST NEVER include `?key=` in the URL; only `x-goog-api-key` header is permitted.
