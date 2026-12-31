# RHEA-767 / RHEA-769 Unified Direct DM, Orthogonal Local Relay Capability Matrix, QueuedOffline & Directory Incremental Sync Contract

- **Contract ID**: `rhea-767-unified-direct-dm-and-relay/v1`
- **Architecture Mode**: `rust_first` (single authoritative Rust Hub backend in `rust/botark-hub`; zero TS Hub `18842` changes)
- **Parent Issue**: `RHEA-767`
- **Stage Issue**: `RHEA-769` (Stage 2 · Rust Backend & Frozen Contract)
- **Consumed By**: Stage 3 (Electron Controlled Local Execution Node + Shared Web/Desktop UI) & Android Unified Client
- **Test Vectors**: `docs/architecture/rhea-767-test-vectors.json`
- **Privacy Attestation**: 100% synthetic actors, nodes, routes, and payloads. Zero real user account IDs, route shortcodes, cookies, tokens, private keys, screenshots, or private chat history.

---

## 1. Scope & Closure of RHEA-768 Adversarial Review Findings

| RHEA-768 Finding | Severity | Closure in Rust Hub (`RHEA-769`) |
|---|---|---|
| **P0-1**: Dual-write loop & `providerSessionId` split across Mac/Web/Android | P0 | Added idempotent `POST /api/hub/v1/conversations/direct` keyed by `(tenantId, accountId, kind="dm", targetRouteKey)`. Mac, Web, and Android post to the same canonical DM (`POST /messages`); Local Relay executes and writes back the single `bot_cursors.provider_session_id`. Fixed `relay.rs` `systemPrefix` so `jobPurpose == "direct_dm"` injects a concise 1-on-1 DM instruction instead of group-chat wording. |
| **P0-3**: `QueuedOffline` vs 4 hard-termination conflicts + Lease field mismatch | P0 | Added explicit `offlineQueuePolicy` (`"fail_closed"` default, `"queue_cancellable"` opt-in with TTL `1_000..=900_000 ms`) and `GroupRelayJobState::QueuedOffline`. Never swallows enqueue errors in `post_message`; preserves unexpired non-revoked `QueuedOffline` across node offline transitions (`fail_group_relay_jobs_node_offline_locked`) and Hub restarts (`reconcile_group_relay_jobs_on_startup_locked`); re-validates live ACL + TTL on node reconnect claim. Frozen Lease contract: `providerSessionId` on `claim`, `outcome: "timeout"`, monotonic `acceptedAtMs` fence, and honest `cancellationOutcome` enum. |
| **P1-1**: Duplicate `/accounts/me/groups` API | P1 | Strictly reused `/api/hub/v1/bot-groups` (`GET`/`POST`/`PATCH`) and `/api/hub/v1/bot-groups/{group_id}` (`PATCH`/`PUT`/`DELETE`) plus backwards-compatible `PUT/POST /api/hub/v1/bot-groups/reorder`. Zero second group table or `/accounts/me/groups` route. |
| **P1-2**: Single `VERIFIED_LOCAL_RELAY_PROVIDERS` coupling Direct DM & auto-collab | P1 | Split `availability.rs` into orthogonal `supports_local_direct_dm_relay` (`gemini-web`, `grok`, `meta-muse`; `dot` stays `catalog_only_manual_bridge`) and `supports_local_auto_collab_relay` (`gemini-web` only). Added `jobPurpose` (`"direct_dm"` \| `"group_chat_relay"` \| `"auto_friend_collab"`) + `initiatedByHuman` guard in `verify_group_relay_job_live_acl_locked`; `enforced_accepts_delegation` remains strictly conservative. |
| **P1-3**: Incremental directory metadata, version conflict & tombstone safety | P1 | Extended `POST /directory/bots`, `POST /directory/bots/batch`, and `PATCH /directory/bots/{route_key}` with validated `avatar`, `role`, `groupId` and monotonic `expectedConfigVersion` (`409 CONFIG_VERSION_CONFLICT`). Explicit single-entry tombstone (`DELETE` / `POST .../revoke` with `tombstone: true` or `callerNodeId`) enforces `bot.execution_node_id == callerNodeId` (`403 EXECUTION_NODE_MISMATCH`); empty batch revoke rejected `400`. |
| **P2-2**: Streaming `progressPreview` bloating `event_log` | P2 | Extended `heartbeat` with optional `progressPreview` (secret-checked, UTF-8 truncated to `<= 200` chars) and `progressPhase`. Pure streaming heartbeats NEVER append to `event_log` or call `persist_event_log(&inner)`; they broadcast ephemeral in-memory `group_relay.job_updated` (`transient: true`) WS frames throttled at `>= 500 ms`. |

---

## 2. Canonical Direct DM Endpoint (`P0-1`)

### `POST /api/hub/v1/conversations/direct`

Idempotently resolves or creates the single canonical DM conversation for `(tenantId, accountId, kind="dm", targetRouteKey)`.

- **Auth**: Active device bearer token (`sync:write`) + standard HTTP replay headers (`X-Hub-Timestamp`, `X-Hub-Nonce`).
- **Request Body**:
  ```json
  {
    "targetRouteKey": "hub-rhea769-synth::grok::acct_r769_owner::local-grok-1",
    "targetRoute": {
      "hubId": "hub-rhea769-synth",
      "providerId": "grok",
      "accountId": "acct_r769_owner",
      "botId": "local-grok-1"
    },
    "title": "Optional Custom DM Title"
  }
  ```
  - At least one of `targetRouteKey` (alias `routeKey`) or `targetRoute` is required. If both are supplied, they must match (`400 INVALID_INPUT` otherwise).
  - `title` is optional (defaults to `bot.displayName`, 1–200 chars, `assert_no_secrets`).
- **Authorization Rules (Fail-Closed)**:
  - Bot must exist in caller's `tenantId` (`404 NOT_FOUND` otherwise).
  - Disabled/revoked bot → `403 COLLAB_PERMISSION_REVOKED`.
  - Same-account owner → allowed for both `owner_only` and `shared_workspace` bots.
  - Cross-account caller targeting `owner_only` bot → **`403 ISOLATED_ACCOUNT_DENIED`**.
  - Cross-account caller outside an authorized active `shared_workspace` → **`403 ISOLATED_ACCOUNT_DENIED`**.
- **Response**:
  - `201 Created` when newly created (`created: true`, `deduplicated: false`).
  - `200 OK` when existing canonical DM returned (`created: false`, `deduplicated: true`).
  ```json
  {
    "ok": true,
    "created": true,
    "deduplicated": false,
    "conversation": { "...HubConversation with kind='dm' and primaryBotRoute..." },
    "data": { "...same HubConversation..." },
    "directDmCapability": "remote_isolated_relay",
    "providerSessionId": null
  }
  ```
- **Single-Source-of-Truth Execution**:
  - Mac, Web, and Android all post human turns to `POST /api/hub/v1/conversations/{dmId}/messages`.
  - When `mentions` is omitted on a canonical DM (`kind == "dm"` with `primaryBotRoute`), the Hub automatically resolves `primaryBotRoute` for routing receipts and Direct DM Local Relay enqueueing.
  - Bot replies written back by `LocalRelayWorker` carry `metadata.kind = "direct_dm_local_relay_reply"` (reserved server-internal metadata; forged external client writes are rejected `403`) and advance the sole `bot_cursors["{tenantId}::{conversationId}::{routeKey}"].provider_session_id` with `provider_session_scope = "direct_dm_local_relay"`.

---

## 3. Orthogonal Capability Matrix & Node Exposure (`P1-2`)

### 3.1 Provider Capability Split (`rust/botark-hub/src/availability.rs`)

| Policy Predicate | Verified Local Providers | Purpose |
|---|---|---|
| `supports_local_direct_dm_relay` | `gemini-web`, `grok`, `meta-muse` | Human-initiated Direct DM Local Relay (`jobPurpose = "direct_dm"`). `dot` (Calpico single room) and all other local providers stay `catalog_only_manual_bridge` (`TARGET_NO_ISOLATED_SESSION` / `CAPABILITY_RESTRICTED_MANUAL_BRIDGE`). |
| `supports_local_auto_collab_relay` | `gemini-web` | Autonomous background collaboration (`POST /delegations`, `POST /friends/autonomous-dm`, `/mcp/friends`), hybrid group relay (`jobPurpose = "group_chat_relay"`), and `enforced_accepts_delegation`. |

### 3.2 Orthogonal Node Key Lists (`POST /api/hub/v1/nodes/status`)

- `exposedBotKeys`: Server-filtered by `supports_local_auto_collab_relay` (`gemini-web` only). Unverified providers are stripped into `catalogBotKeys`.
- `directDmBotKeys` *(new, optional)*: Server-filtered by `supports_local_direct_dm_relay` (`gemini-web`, `grok`, `meta-muse` only). `dot` and other unverified providers are stripped into `catalogBotKeys`.
- `catalogBotKeys`: Read-only catalog visibility across devices of the same account.
- **Zero Leakage Guarantee (`RHEA-760`)**: For cross-account workspace collaborators, `list_execution_nodes` and `node` `config.changed` WS frames strip all `owner_only` route keys from `exposedBotKeys`, `directDmBotKeys`, and `catalogBotKeys`. Removing a key from `directDmBotKeys` immediately cancels active `direct_dm` relay jobs (`revoked_cancelled`).

### 3.3 Orthogonal Availability Fields (`GET /api/hub/v1/directory/bots/availability` & `GET /api/hub/v1/directory/bots`)

- `HubBotDirectoryItem` preserves `executionCapability` and `acceptsDelegation` (`RHEA-760` compatible) and adds `directDmCapability` (`cloud_direct` | `private_gateway` | `remote_isolated_relay` | `catalog_only_manual_bridge`).
- `BotAvailabilityResolution` preserves `executionCapability`, `state`, and `isAvailable` (`RHEA-760` compatible) and adds:
  - `directDmExecutionCapability`
  - `directDmAvailable` (`bool`)
  - `directDmState` (`cloud_ready` | `local_online` | `waiting_local_node` | `unconnected` | `degraded_error` | `revoked` | `catalog_only_manual_bridge`)
  - `autoCollabExecutionCapability`
  - `autoCollabAvailable` (`bool`)

### 3.4 Relay Job Purpose Isolation (`jobPurpose`)

`GroupRelayJobRecord.jobPurpose`: `"direct_dm"` | `"group_chat_relay"` | `"auto_friend_collab"`.

`verify_group_relay_job_live_acl_locked` enforces:
1. `direct_dm`: MUST have `initiatedByHuman == true`, conversation `kind == "dm"`, NOT a `collab_threads` or `delegations` backing conversation, `supports_local_direct_dm_relay(providerId) == true`, and active participant + same-account/authorized-workspace ACL. Violations fail closed with `DIRECT_DM_AUTOMATION_FORBIDDEN` or `COLLAB_PERMISSION_REVOKED`.
2. `group_chat_relay` / `auto_friend_collab`: MUST satisfy `supports_local_auto_collab_relay(providerId) == true`; `auto_friend_collab` additionally requires `bot.accepts_delegation == true`.

---

## 4. `QueuedOffline` State Machine & Frozen Lease Contract (`P0-3` & `P2-2`)

### 4.1 Explicit Offline Queue Policy

On `POST /api/hub/v1/conversations/{conversation_id}/messages` and `POST /api/hub/v1/conversations/{conversation_id}/dispatch`:
- `offlineQueuePolicy`: `"fail_closed"` (default) | `"queue_cancellable"` (explicit user opt-in).
- `offlineQueueTtlMs`: optional integer in `[1000, 900000]` (default `900000` ms = 15 minutes; values outside range return `400 INVALID_INPUT`).

Behavior when target execution node is offline / heartbeat timed out:
- **`fail_closed` (default)**:
  - `POST /messages`: commits human message and returns explicit `routingReceipts[i]` with `deliveryStatus: "node_offline_queueable"`, `queueable: true`, `errorCode: "NODE_OFFLINE"` (or `"NODE_HEARTBEAT_TIMEOUT"`), `offlineQueuePolicy: "fail_closed"`, and `queueableHint` (never silently swallowed).
  - `POST /dispatch` with `failOnAllOffline: true` or direct `enqueue_group_relay_job_locked`: returns `503 EXECUTION_NODE_OFFLINE` (or `NODE_HEARTBEAT_TIMEOUT`).
- **`queue_cancellable` (explicit opt-in)**:
  - Runs full ACL, secret, capability, connector-readiness, and active-device checks FIRST.
  - Persists `GroupRelayJobRecord` with `state = "queued_offline"`, `expiresAtMs = now + ttlMs`.
  - Returns in `routingReceipts[i]` AND `relayJobs[i]`: `jobId` / `relayJobId`, `status: "queued_offline"`, `expiresAtMs`, `errorCode: "NODE_OFFLINE"`.

### 4.2 State Lifecycle & Hard-Termination Fixes

| Event | `QueuedOffline` Behavior | Claimed / Running Job Behavior |
|---|---|---|
| Node goes offline (`fail_group_relay_jobs_node_offline_locked`) | **Preserved** (never killed) | Immediately transitions to `node_offline` (`NODE_DISCONNECTED_AFTER_ACCEPT`) |
| Hub restart (`reconcile_group_relay_jobs_on_startup_locked`) | Unexpired & enabled bot: **Preserved**; expired → `timeout` (`OFFLINE_QUEUE_TTL_EXPIRED`); revoked bot → `revoked_cancelled` | Transitions to `failed` (`HUB_RESTART_INTERRUPTED`) |
| TTL expires (`now >= expiresAtMs`) | Transitions to `timeout` (`OFFLINE_QUEUE_TTL_EXPIRED`) | N/A (`deadlineAtMs` → `UPSTREAM_TIMEOUT`) |
| User cancels (`POST .../relay-jobs/{jobId}/cancel`) | Transitions to `cancelled` + `cancellationOutcome: "queued_cancelled"` | Transitions to `cancelled` + `cancellationOutcome: "local_wait_aborted"` |
| Bot / workspace / node key revoked | Immediately transitions to `revoked_cancelled` (`COLLAB_PERMISSION_REVOKED`) | Immediately transitions to `revoked_cancelled` (`COLLAB_PERMISSION_REVOKED`) |
| Node reconnects & claims (`POST /nodes/{node}/collab-jobs/claim`) | Re-checks live ACL + TTL; transitions unexpired job to `claimed` and resets execution `deadlineAtMs = now + timeoutMs` | N/A |

### 4.3 Frozen Pull-Only Lease & Streaming Heartbeat Contract

1. **Claim** (`POST /api/hub/v1/nodes/{node}/collab-jobs/claim`):
   - Request accepts `exposedBotKeys` (for `group_chat_relay`/`auto_friend_collab` + `direct_dm`) and/or `directDmBotKeys` (strictly for `direct_dm`). Any key not authorized on the node fails closed `403 NODE_LEASE_MISMATCH`.
   - Lease response uses canonical **`providerSessionId`** (never `collabProviderSessionId` for group/direct DM leases) plus `jobPurpose`, `leaseId`, `leaseExpiresAtMs`, `systemPrefix`, `prompt`, `authorizedExcerpts`, `dedupKey`, `timeoutMs`.
2. **Heartbeat** (`POST /api/hub/v1/nodes/{node}/collab-jobs/{lease}/heartbeat`):
   - Request fields: `phase` (`dispatching` | `accepted_by_platform` | `streaming` | `waiting_platform_approval`), optional `acceptedAtMs`, optional `platformApprovalRef`, optional `progressPreview` (validated by `assert_no_secrets` → `403 SECRET_REJECTED`, server-truncated to `<= 200` chars), optional `progressPhase` (`<= 64` chars).
   - **Persistence & Throttling Guarantee (`P2-2`)**:
     - Durable transitions (state change, first `acceptedAtMs` latch, `platformApprovalRef` change) persist `group_relay.job_updated` to `event_log` (without storing `progressPreview` in `event_log`).
     - Pure streaming heartbeats (already `running` with `acceptedAtMs` latched) **NEVER** append to `event_log` or call `persist_event_log(&inner)` (`persisted: false`). Instead, they emit ephemeral in-memory `group_relay.job_updated` (`transient: true`, `progressPreview`, `progressPhase`) WS frames to authorized conversation subscribers, throttled at **`>= 500 ms`** per `jobId` (`throttled: true` when suppressed).
3. **Complete** (`POST /api/hub/v1/nodes/{node}/collab-jobs/{lease}/complete`):
   - Supports `outcome`: `"completed"` | `"cancelled"` | `"failed"` | `"auth_expired"` | **`"timeout"`**.
   - Monotonically latches optional `acceptedAtMs` (once set, never overwritten or cleared) so upstream-accepted turns are never blindly re-dispatched after disconnects.
   - `outcome: "cancelled"` validates `cancellationOutcome` in `["queued_cancelled", "remote_interrupted", "local_wait_aborted", "revoked_cancelled"]` (and allows upgrading an active user-cancelled lease from `local_wait_aborted` to `remote_interrupted` when upstream interruption succeeds).

### 4.4 Consultations Run by the Hub (`hub-consult-v1`, RHEA-885)

A Grok direct DM is the user's main session (RHEA-923). It never gets a friend directory, a control protocol, a consultation or its result, and nothing it answers is read as a directive. This is not "Grok asks other bots": the user asks the Hub.

- **Explicit.** `POST /conversations/{dm}/messages` with `consultTargets: [routeKey, …]` (1–4), or with a text that begins with `/ask Name: question` (one bot) or `/compare A, B: question` (2–4). Names must be exact and unambiguous; a `routeKey` is compared byte for byte and never read as a name. The response has the card in `hubConsult`.
- **Refused input.** Picker and command together (`400 CONSULT_INPUT_CONFLICT`), an empty picker, and either of them outside a direct DM (`400 CONSULT_DM_ONLY`) are refused before anything is stored. They never become an ordinary message.
- **Away from the main session.** The save that stores the user's message also marks it as a consultation (`consultIntent`, internal). `POST …/dispatch` and `POST /connector-runs` refuse marked messages (`409 HUB_CONSULT_MESSAGE`). One exception: while the message has an active card, `/connector-runs` answers `202` with that card as an already handled result (`handledBy: "hub_consult"`, `deduplicated: true`). It starts no main session turn either. The mark does not depend on the card: it holds when the card was never written, and after it was deleted.
- **One `messageId`, one request.** The id and the idempotency key are bound to the first text, targets, files and purpose. An edit does not change that: the edited text under the same id is a conflict. The same request again returns the same card and asks nobody; anything else is `409 IDEMPOTENCY_CONFLICT`.
- **Suggested.** A `[[BOTARK_FRIEND_DM]]` directive of a cloud bot in a direct DM is only a suggestion for one bot. It becomes a card with `stage: "awaiting_confirmation"`, and nothing is sent. `POST /approvals/{approvalId}/decide` with `{"decision": "approved", "binding": <binding of the card>}` sends it once; `rejected` or 10 minutes without an answer send nothing. A refusal in the user's message leaves no card. Groups are not affected.
- **Card.** One message by `hub:consult` ("BotArk Hub"), updated in place with `message.edited`. `metadata.hubConsult.stage` is `awaiting_confirmation`, `running`, `completed`, `failed`, `declined`, `expired` or `not_sent`. Clients must ignore this key on any other author's message; the Hub refuses it from clients (`403`). Results per target are in `metadata.autonomousFriendCollaboration`. `text` always says the same for clients that do not know cards; those cannot confirm.
- **Final check.** `binding` is an HMAC over tenant, account, chat, requester, targets, question, attachments, ticket and deadline. Under the lock that creates a run, and again under the lock that hands it to the target, the Hub checks the binding, the used-up ticket or the user's own message, device, membership, target permission and that question and files are exactly the signed ones. At the hand-over these are the files that were really read. Otherwise the run fails with `CONSULT_NOT_ACTIVE` or a permission error and nothing is sent.
- **Nothing else is sent.** Every consultation has its own thread (`hub-consult:<consultId>`, refused as `topicKey` elsewhere) and starts without thread memory, history, provider session or system prefix.
- **Deletion.** Question, file names and results are stored only in content slots (`<slot>#card`), the run and its thread. The log and its events keep the id and the stage. Deleting the card erases all of them, also from replayed events, references, stored connector answers and result files, and also when an answer arrives later or the Hub restarts in between. Marks, ids, states and times stay for replay protection and the audit. The user's own message is separate and is deleted on its own.
- **Interrupted deletion.** For every message, one save of the event log commits the deletion, together with a list of what is left to erase (`pendingDeletes`). Until then nothing else is touched. If this save fails, the request fails and the message stays as it was, whole in memory and on the disk, whatever is written next. After it everything is hidden at once, then the slots and files are erased, and only then the list is cleared and success is reported. If one of these later steps fails, the request fails too, and the same `DELETE`, the next deletion or the next start continues. Results that come in after the deletion are registered under the same card, so its `DELETE` fails until they are gone as well.
- **Answers about a deleted card.** The answer to a `DELETE`, and the answer of the turn that made the card, show only its id and state, also when that turn had no trigger message.
- **Rollback.** An older Hub cannot read these cards and does not know the marks, so it must not write a directory in the new format. To go back to `1c07044`, stop the Hub and restore the data directory and the replay-protection state from the same backup, together with the binary.
- **Limits.** Only bots of the same account; only the question and the files of that message are sent, never other messages of the chat; at most 4 targets are asked at once per tenant. After a restart a running card says that its result is unknown. It is never sent again by itself, and `POST /collab/runs/{runId}/retry` refuses it (`409 CONSULT_NOT_RETRYABLE`): the user asks again with a new message.

---

## 5. Reused Bot Groups & Directory Incremental Metadata / Tombstone (`P1-1`, `P1-3`)

### 5.1 Strictly Reused `/api/hub/v1/bot-groups*` (`P1-1`)

No `/api/hub/v1/accounts/me/groups` endpoint exists. Clients consume:
- `GET /api/hub/v1/bot-groups`
- `POST /api/hub/v1/bot-groups`
- `PATCH` / `PUT /api/hub/v1/bot-groups/{group_id}` (partial updates preserve `name` when omitted; optional `expectedConfigVersion` → `409 CONFIG_VERSION_CONFLICT`)
- `PUT` / `POST /api/hub/v1/bot-groups/reorder` (and `PATCH /api/hub/v1/bot-groups`) with `{ "orders": [{ "groupId": "...", "sortOrder": 0 }] }`
- `DELETE /api/hub/v1/bot-groups/{group_id}`

All operations preserve `account_only` `config.changed` WS broadcast, cross-account `403`, `assert_no_secrets`, and monotonic `configVersion`.

### 5.2 Directory Incremental Metadata, Monotonic `configVersion` & Safe Tombstone (`P1-3`)

- `POST /api/hub/v1/directory/bots`, `POST /api/hub/v1/directory/bots/batch`, and `PATCH /api/hub/v1/directory/bots/{route_key}`:
  - Support incremental updates of `displayName`, `avatar`, `role`, and `groupId`, all validated through `assert_directory_minimal_metadata`, `parse_and_validate_bot_avatar`, and `assert_no_secrets`.
  - Support optional `expectedConfigVersion` (alias `baseConfigVersion`): if an existing bot has `configVersion > expectedConfigVersion`, the write fails closed with **`409 CONFIG_VERSION_CONFLICT`** (`{ routeKey, expectedConfigVersion, currentConfigVersion }`), preventing stale reconnecting devices from clobbering newer edits.
- Explicit single-entry tombstone (`DELETE /api/hub/v1/directory/bots/{route_key}` or `POST /api/hub/v1/directory/bots/{route_key}/revoke` with `{ "tombstone": true, "callerNodeId": "<nodeId>" }` or `X-BotArk-Node-Id` header):
  - For `desktop_local_node` bots, strictly enforces `bot.executionNodeId == callerNodeId` AND device/account ownership (`403 EXECUTION_NODE_MISMATCH` on mismatch).
  - Sets `tombstonedAtMs`, prunes `exposedBotKeys`/`directDmBotKeys`/`catalogBotKeys`, cancels active relay jobs (`revoked_cancelled`), and emits `bot.revoked` (`account_only` for `owner_only` bots).
  - `POST /api/hub/v1/directory/bots/batch-revoke` rejects empty `routeKeys: []` (`400 INVALID_INPUT`) and enforces `callerNodeId` atomically when supplied.
