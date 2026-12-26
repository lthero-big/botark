# RHEA-662 / RHEA-668 Autonomous Friend-DM, Incremental Context/RoomMemory & Official Bidirectional Adapter Contract Delta

- **Status**: Backward-compatible incremental contract delta on top of frozen `RHEA-630` / `RHEA-649` / `RHEA-653` / `RHEA-656` / `RHEA-665` contracts
- **Baseline Commit**: `99c68bc7af126f36be10c0b4d1e125f23941040c` (`origin/fix/rhea-662-gemini-config-and-connector-auth`)
- **Target Consumers**: TypeScript Hub (`src/main/hubPrototype/*`, `src/shared/hub/contextCompiler.ts`) and `RHEA-630` Rust Hub (`rust/**`, aligned independently — zero `rust/**` files touched by this batch)

---

## 1. Backward Compatibility Guarantees

1. All existing `RHEA-630`, `RHEA-653`, `RHEA-656`, and `RHEA-665` HTTP/WS routes and status codes remain 100% unchanged.
2. All newly added fields on `POST /api/hub/v1/connector-runs` (`contextMetrics`, `autonomousFriendCollaboration`), `PostMessageInput` (`messageId`), and `EventLogSnapshot` (`botCursors`, `roomMemories`) are strictly optional.
3. No plaintext API key, Bearer token, browser cookie, Electron partition (`persist:*`), OSID, or local CLI credential may ever appear in any HTTP response, error payload, WS frame, `RoomMemory` entry, or audit log.

---

## 2. Relationship-Driven Autonomous Friend-DM Collaboration (Item #2 Backend)

### 2.1 Default Friend Recognition & Single-Entry Isolation Policy

- Enabled bots within the same account or the same authorized `shared_workspace` mutually recognize each other as friends by default (`same_account` / `shared_workspace_friend` / `explicit_contact_grant`).
- Two isolation levels are enforced fail-closed:
  1. **Whole-account isolation**: `collaborationMode === 'isolated_account'` (or `denied` includes `DIRECTORY`/`DELEGATE`) → strictly invisible to other accounts (`0` enumeration) and hard-denied `403 ISOLATED_ACCOUNT_DENIED`.
  2. **Per-relationship isolation**: undirected pair key `(tenantId, min(callerRouteKey, targetRouteKey), max(callerRouteKey, targetRouteKey))` → hidden from `discoverFriends` & natural-language/`@` matching, and hard-denied `403 FRIEND_RELATIONSHIP_ISOLATED` if targeted directly.

#### `GET /api/hub/v1/friends/relationships`
- **Auth**: `Bearer <accessToken>` (`sync:read`).
- **Query**: `callerProviderId` (valid `HubPlatformId`), `callerBotId`.
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "callerRoute": { "hubId": "hub-152-lab", "providerId": "gemini", "accountId": "acct-owner", "botId": "gemini-main-a" },
    "relationships": [
      {
        "callerRouteKey": "hub-152-lab::gemini::acct-owner::gemini-main-a",
        "targetRoute": { "hubId": "hub-152-lab", "providerId": "qwen", "accountId": "acct-partner", "botId": "qwen-friend-b" },
        "targetRouteKey": "hub-152-lab::qwen::acct-partner::qwen-friend-b",
        "displayName": "QwenFriend",
        "accountAlias": "Partner",
        "providerId": "qwen",
        "relationship": "shared_workspace_friend",
        "isolated": false,
        "collaborationMode": "shared_workspace",
        "onlineStatus": "online",
        "locality": "cloud_bot",
        "acceptsDelegation": true
      }
    ]
  }
  ```

#### `PATCH /api/hub/v1/friends/relationships`
- **Auth**: `Bearer <accessToken>` (`sync:write` + replay protection).
- **ACL**: Caller MUST own `callerRoute.accountId` or `targetRoute.accountId`; otherwise `403 FORBIDDEN`.
- **Request Body**:
  ```json
  {
    "callerRoute": { "hubId": "...", "providerId": "gemini", "accountId": "acct-owner", "botId": "gemini-main-a" },
    "targetRoute": { "hubId": "...", "providerId": "qwen", "accountId": "acct-partner", "botId": "qwen-friend-b" },
    "isolated": true
  }
  ```
- **Response (`200 OK`)**: `{ "ok": true, "callerRouteKey": "...", "targetRouteKey": "...", "isolated": true }`.

### 2.2 Natural-Language & `@B`/`@C` Autonomous Parallel Friend-DM Execution

#### `POST /api/hub/v1/friends/autonomous-dm` (and automatic DM hook inside `POST /api/hub/v1/connector-runs`)
- **Auth**: `Bearer <accessToken>` (`sync:write` + replay protection).
- **Behavior**:
  1. Matches `@Friend` mentions and natural-language consultation phrases strictly against `discoverFriends(ctx, callerRoute, { onlyDelegatable: true })`. Duplicate display names across accounts are NEVER silently guessed; they are reported in `ambiguousNames` unless disambiguated by `accountAlias`, `botId`, or `disambiguationLabel`.
  2. Opens/records a real isolated friend-DM conversation (`kind: "delegation"`) per target containing both the minimal outbound instruction and the attributed friend reply — NEVER creating a public group and NEVER polluting the target bot's main DM.
  3. Runs all matched targets concurrently (`HARD_MAX_PARALLEL_CONCURRENCY = 4`, exceeding cap returns `429 CONCURRENCY_LIMIT_EXCEEDED`).
  4. Silently enforces every security guardrail: `maxDepth`, `maxTotalHops`, cycle & self-loop blocking (`DELEGATION_GUARD_BLOCKED`), `isolated_account` (`403 ISOLATED_ACCOUNT_DENIED`), per-pair isolation (`403 FRIEND_RELATIONSHIP_ISOLATED`), idempotency dedup, `includesFullHistory` block (`403`), secret-in-payload & secret-leak-in-reply block (`403`/`500`), honest offline T4/T2 desktop node (`503 EXECUTION_NODE_OFFLINE` + `nativeWebUrl`), and untrusted-data framing (`frameUntrustedBotReply`) before Bot A synthesizes the final reply into the original DM.
- **Response (`201 Created` when triggered, `200 OK` when no friend intent matched)**:
  ```json
  {
    "ok": true,
    "triggered": true,
    "triggerMode": "explicit_mention",
    "ambiguousNames": [],
    "compactSummaryLine": "已私信 QwenFriend（1/1 已回传）",
    "batch": { "...ParallelDelegationBatchSnapshot" },
    "friendDmExchanges": [
      {
        "taskId": "fdm_qwen_qwen-friend-b",
        "targetRoute": { "hubId": "...", "providerId": "qwen", "accountId": "acct-partner", "botId": "qwen-friend-b" },
        "targetRouteKey": "...",
        "targetDisplayName": "QwenFriend",
        "targetAccountAlias": "Partner",
        "friendDmConversationId": "conv_...",
        "outboundMessageId": "msg_...",
        "inboundMessageId": "msg_...",
        "status": "completed",
        "rawResponse": "..."
      }
    ]
  }
  ```

---

## 3. Incremental Context Governance, Per-Bot Cursor, Traceable `RoomMemory` & Offline Replay (Item #3A)

### 3.1 Zero-Accumulation Mutual Quote/Reply Invariant

- Context compilation MUST apply `stripAccumulatedQuotedText(text, hasStructuredRef)`:
  - Multi-level nested blockquotes (`> > ...`) are always stripped.
  - Leading single-level quote blocks (`> ...`, `[Quoted ...]`, `「引用...」`) on messages carrying a structured `replyToMessageId` / `parentMessageId` / `references` link are stripped so mutual quote-replies across N rounds never grow quadratically.
- In `stateful_delta` mode, referenced messages already delivered at the exact same `version` (`deliveredVersions[ref.id] === ref.version`) MUST NOT have their full bodies re-embedded in `quotedRefs`; the structured `(reply->id)` pointer suffices (`duplicateBytes = 0`).

### 3.2 Per-Bot Incremental Cursor & Recovery Invariant

- Storage key: `${tenantId}::${conversationId}::${botRouteKey}` persisted in `EventLogSnapshot.botCursors`.
- Cursor (`lastProcessedSeq`, `deliveredVersions`, `threadCursors`, `providerSessionId`) MUST advance **ONLY** upon verified delivery success.
- On upstream failure (`UPSTREAM_TIMEOUT`, `UPSTREAM_HTTP_429`, `UPSTREAM_HTTP_5XX`, `EXECUTION_NODE_OFFLINE`, etc.), cursor MUST remain unchanged and Hub records structured recovery metadata:
  ```json
  {
    "conversationId": "conv_...",
    "botRouteKey": "...",
    "pendingFromSeq": 3,
    "errorCode": "UPSTREAM_TIMEOUT",
    "errorMessage": "...",
    "retryable": true,
    "recoveryAction": "retry_turn",
    "resumeCursor": "<opaque-hmac-cursor>",
    "failedAtMs": 1766760000000
  }
  ```

### 3.3 Message-ID Idempotent Deduplication

- `POST /api/hub/v1/conversations/:id/messages` (and `HubStore.postMessage`) accepts optional client-generated `messageId` (validated by `isValidEntityId`).
- Retrying the same `(tenantId, conversationId, actorId, messageId)` with matching payload (current OR initial v1 revision content hash if the message was later edited) MUST return `{ deduplicated: true }` with the exact original `seq`.
- Reusing an existing `messageId` with a different author or conflicting text/reply MUST fail with **`409 IDEMPOTENCY_CONFLICT`**.

### 3.4 New HTTP Endpoints

#### `GET /api/hub/v1/conversations/:id/context-preview?botKey=<routeKey>&providerId=<id>`
- **Auth**: `Bearer <accessToken>` (`sync:read`, active participant in `:id`).
- **Response (`200 OK`)**: Returns `{ ok: true, conversationId, botRouteKey, providerId, report: CompiledContextReport, roomMemory: PersistedHubRoomMemory, pendingRecovery? }`.

#### `GET /api/hub/v1/conversations/:id/memory`
- **Auth**: `Bearer <accessToken>` (`sync:read`, active participant in `:id`).
- **Response (`200 OK`)**: Returns synced `PersistedHubRoomMemory` (`version`, `coveredSeq`, `foldedCount`, `entries: TraceableSummaryEntry[]`, `artifactRefs`, `humanNotes`).
- **Invariants**:
  - Every `TraceableSummaryEntry` inherits exact Layer-2 `VisibilityAcl` from its source message(s) — `human_only` / `allowlist` messages NEVER leak into shared bot summaries.
  - Editing or retracting/deleting a message invalidates stale `RoomMemory` entries immediately (retracted text NEVER lingers).

#### `PATCH /api/hub/v1/conversations/:id/memory`
- **Auth**: `Bearer <accessToken>` (`sync:write` + replay protection, active participant in `:id`).
- **Request Body**: `{ "entryId"?: "rm_...", "humanVerified"?: true, "correctionNote"?: "...", "humanNotes"?: "..." }`.
- **Response (`200 OK`)**: Updated `PersistedHubRoomMemory` preserving original `sourceMessageIds` and `coveredSeqRange`.

#### `POST /api/hub/v1/conversations/:id/offline-replay`
- **Auth**: `Bearer <accessToken>` (`sync:write` + replay protection, active participant in `:id`).
- **Request Body**:
  ```json
  {
    "items": [
      { "kind": "create", "mutationId": "m1", "messageId": "msg_client_1", "idempotencyKey": "idem_1", "text": "..." },
      { "kind": "edit", "mutationId": "m2", "idempotencyKey": "idem_2", "messageId": "msg_client_1", "baseVersion": 1, "nextText": "..." },
      { "kind": "retract", "mutationId": "m3", "idempotencyKey": "idem_3", "messageId": "msg_client_2", "baseVersion": 1, "reason": "..." }
    ]
  }
  ```
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "conversationId": "conv_...",
    "resumeCursor": "<opaque-hmac-cursor>",
    "latestSeq": 8,
    "outcomes": [
      { "mutationId": "m1", "kind": "create", "status": "deduplicated", "messageId": "msg_client_1", "seq": 2, "version": 1 },
      { "mutationId": "m2", "kind": "edit", "status": "applied", "messageId": "msg_client_1", "version": 2 },
      { "mutationId": "m3", "kind": "retract", "status": "rejected_tombstoned", "messageId": "msg_client_2", "errorCode": "DELETED_CONFLICT" }
    ]
  }
  ```

---

## 4. Official Session Bidirectional Adapter Contract & Codex App-Server Spec (Item #3B)

### 4.1 `GET /api/hub/v1/adapters/bidirectional-contracts`
- **Auth**: `Bearer <accessToken>` (`sync:read`).
- **Response (`200 OK`)**: Returns declarative bidirectional contracts for **all 14 authorized platform adapters** (`antigravity`, `meta-muse`, `grok`, `dot`, `hark`, `gemini`, `qwen`, `doubao`, `gemini-web`, `hermes`, `cue`, `ds-bot`, `today`, `orca`).
- **Mandatory Honesty & Credential Locality Fields**:
  - `simulatedOnly: true`
  - `realLoginStatus: "pending_user_authorization"`
  - `allowsCloudCookieUpload: false`
  - `supportsMacMiniResidentNode: true`
  - `cookieLocality`: `"local_desktop_only"` (all T2/T4 adapters), `"private_gateway_token_only"` (T3), or `"api_key_vault_only"` (T1).
  - Any payload attempting to transmit `cookie`, `cookies`, `storageState`, `electronPartition`, `persist:*`, `OSID`, `__Secure-1PSID`, `refreshToken`, `notary`, `noisePrivateKey`, or `localCliCredentials` to Hub MUST fail closed with **`403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN`**.

### 4.2 Codex App-Server Bidirectional Contract (`dot` / Local Adapter Reuse)
- **Authoritative Docs**: `https://learn.chatgpt.com/docs/app-server#threads` (`thread/read`, `thread/resume`, `turn/start`, `turn/started`, `item/started`, `item/agentMessage/delta`, `item/completed`, `turn/completed`, `turn/failed`, `turn/interrupt`, aligned with `src/main/dot/dotClient.ts`).
- **Platform Observation Guard (`https://github.com/openai/codex/issues/21743`)**:
  - `openai/codex#21743` documents **Windows/WSL persistence succeeding while an already-open Desktop app fails to live-refresh**.
  - Implementations and reports **MUST NOT extrapolate Windows/WSL live-refresh lag to macOS**. Real Mac behavior may ONLY be claimed after running against a user-authorized blank Mac test thread (never touching user real history).
- **Mandatory 6 Acceptance Dimensions**:
  1. **Persistence**: Exact `(threadId, turnId, itemId)` persisted durably on backend store.
  2. **Open-Desktop Live Refresh**: Explicitly differentiated by host profile (`windows_wsl_lag_simulated` vs `mac_simulated`), with `realAuthorizedBlankMacThreadVerified: false` until verified on an authorized blank Mac thread.
  3. **Reopen Refresh**: Reopening Desktop invokes `thread/read` + `thread/resume` on the same `threadId` and observes exact persisted `turnId` & `itemId`.
  4. **Reverse Server Events**: Official App-Server notifications (`turn/started`, `item/started`, `item/agentMessage/delta`, `item/completed`, `turn/completed`) ingest cleanly into BotArk Hub.
  5. **Reconnect Deduplication**: Replaying identical `(threadId, turnId, itemId)` frames after WebSocket reconnect creates `0` duplicate Hub messages or thread items.
  6. **Unknown Write Outcome → Reconcile-Before-Retry**: On network drop/timeout after `turn/start`, the adapter MUST invoke `thread/read` FIRST to reconcile `clientMutationId` / existing `turnId` & `itemId`:
     - If already persisted → adopt existing IDs, **0 duplicate `turn/start`**.
     - If absent → safely retry `turn/start` once.

---

## 5. Mandatory Security Negative Cases for Rust Hub Parity (`RHEA-630`)

1. **Isolated Account Non-Enumeration & Hard Deny**: `isolated_account` bots MUST NOT appear in `GET /friends/relationships`, `GET /friends/discover`, or natural-language/`@` matching; direct targeting MUST fail `403 ISOLATED_ACCOUNT_DENIED`.
2. **Per-Relationship Isolation**: Pair-isolated friends MUST NOT appear in autonomous discovery or trigger via `@`; direct targeting MUST fail `403 FRIEND_RELATIONSHIP_ISOLATED`; cross-account caller attempting to `PATCH /friends/relationships` for another account's pair MUST fail `403 FORBIDDEN`.
3. **Zero Private DM History & Secret Leakage**: Autonomous friend DMs MUST NEVER leak prior DM messages from Bot A's conversation or any API key/token; secret patterns in instruction MUST fail `403`.
4. **Cycle / Self-Loop / Concurrency Cap**: Circular or self-referential traces MUST fail `DELEGATION_GUARD_BLOCKED`; exceeding `maxConcurrency = 4` MUST fail `429 CONCURRENCY_LIMIT_EXCEEDED`.
5. **RoomMemory Layer-2 ACL & Retraction Scrubbing**: `restricted` / `human_only` messages MUST NOT leak to unauthorized bots via `GET /conversations/:id/context-preview` or `RoomMemory`; retracted messages MUST be scrubbed from `RoomMemory` immediately.
6. **Message-ID Conflict Guard**: Reusing an existing `messageId` with conflicting text or a different actor MUST fail `409 IDEMPOTENCY_CONFLICT`.
7. **Zero Local Cookie Upload**: Any Hub-bound adapter payload containing cookies, OSID, `__Secure-1PSID`, or `persist:*` partition data MUST fail `403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN`.
8. **Offline Desktop / Mac mini Honesty**: All T2/T4 adapters (and `ds-bot` `relay` mode) with offline desktop execution node MUST fail `503 EXECUTION_NODE_OFFLINE` + `nativeWebUrl` (never faking online or routing `gemini-web` to `gemini` API).
