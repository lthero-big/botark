# RHEA-745 Stage 1 Contract: Local Bot Unified Directory, Atomic Revocation & Hybrid Group Local Relay

- **Contract ID**: `rhea-745-local-bot-directory-relay/v1`
- **Issue Scope**: `RHEA-750` (Stage 1 backend & contract prerequisite for `RHEA-745`; unblocks Stage 2 `RHEA-751`)
- **Architecture Mode**: `rust_first` (`rust/botark-hub` is the sole backend source of truth; legacy TS Hub `18842` receives zero new features)
- **Test Vectors**: [`docs/architecture/rhea-745-test-vectors.json`](./rhea-745-test-vectors.json)
- **Reused Foundations (Zero Duplication)**:
  - `RHEA-645`: Desktop local execution node registration & heartbeat (`/api/hub/v1/nodes/status`, `/api/hub/v1/execution-nodes/check`)
  - `RHEA-680`: Canonical 4-tuple routing `(hubId, providerId, accountId, botId)` & pull-only Local Relay lease protocol
  - `RHEA-689`: Closed-platform 3-state capability gate (`closedPlatformCollabCapability`, `TARGET_NO_ISOLATED_SESSION`)
  - `RHEA-731` / `RHEA-735`: Orthogonal availability (`rust/botark-hub/src/availability.rs`) & relay media capability gates
  - `RHEA-747`: Controlled Electron main-process WS transport & separated `HTTP / auth / WS / node` readiness truth

---

## 1. Unified 4-Tuple Bot Directory Authority Contract

All four Stage 2 UI entry points — **Contacts / Friends Directory**, **`@` Mention Candidates**, **Group Creation Member Picker**, and **Collaboration Target Search** — MUST converge on the single canonical 4-tuple identity:

```text
routeKey = "{hubId}::{providerId}::{accountId}::{botId}"
```

### 1.1 Authoritative Directory Entry Fields

Returned consistently across:
- `GET /api/hub/v1/directory/bots` (optional `?scope=shared` filter)
- `GET /api/hub/v1/directory/bots/availability`
- `GET /api/hub/v1/workspace/contacts`
- `GET /api/hub/v1/friends/discover`

| Field | Type | Authority / Semantics |
|---|---|---|
| `route` | `{ hubId, providerId, accountId, botId }` | Canonical 4-tuple; name-only routing is strictly forbidden (`AMBIGUOUS_NAME_ROUTING_FORBIDDEN`). |
| `routeKey` | `string` | Unique deduplication key (`hubId::providerId::accountId::botId`). Upsert & list responses guarantee zero duplicates. |
| `displayName` | `string` | 1–120 chars, secret-scanned. |
| `accountAlias` | `string` | Human-readable account label from account collaboration policy. |
| `providerId` | `string` | Validated against `ALLOWED_BOT_PLATFORMS`. |
| `locality` | `"cloud_bot" \| "desktop_local_node"` | Declared execution locality. |
| `effectiveLocality` | `"hub_cloud_connector" \| "hub_private_gateway" \| "desktop_local_node"` | Server-derived effective locality from `availability::resolve_effective_locality`. Local bots NEVER report cloud locality. |
| `executionNodeId` | `string?` | Required for `desktop_local_node`; must belong to the caller's own `(tenantId, accountId, actorId)`. |
| `nodeDisplayName` | `string?` | Dynamically hydrated from the matching `execution_nodes` record. |
| `onlineStatus` | `"online" \| "offline" \| "busy" \| "error"` | For `desktop_local_node`, computed strictly from live node `status`, fresh heartbeat (`<= 90_000 ms`), active device, and `node.exposedBotKeys.contains(routeKey)`. Unknown/stale/unexposed ALWAYS resolves to `"offline"`. |
| `collaborationMode` | `"isolated_account" \| "shared_workspace"` | Account collaboration policy state. |
| `workspaceId` | `string?` | Bound shared workspace ID (cleared when `isolated_account` or `authorizationScope == "owner_only"`). |
| `authorizationScope` | `"owner_only" \| "shared_workspace"` | Per-bot visibility scope. `"owner_only"` bots are strictly private to the owner account and NEVER appear to collaborators, even if the owner account is in `shared_workspace`. |
| `capabilities` | `string[]` | Secret-scanned capability tags. |
| `acceptsDelegation` | `boolean` | Whether bot accepts cross-bot delegation. |
| `enabled` | `boolean` | `false` after revocation; disabled bots never appear in any shared or active directory view. |
| `revokedAtMs` | `number?` | Server timestamp of atomic revocation. |
| `disambiguationLabel` | `string` | Deterministic human disambiguation label containing displayName, accountAlias, providerId, locality/node, botId, and hubId. |
| `availability` | `BotAvailabilityResolution` | Orthogonal availability state (`cloud_ready`, `local_online`, `waiting_local_node`, `unconnected`, `revoked`, `degraded_error`), heartbeat freshness, and honest recovery guidance (present on `/directory/bots/availability` and `/friends/discover`). |
| `closedPlatformCollabCapability` | `ClosedPlatformCollabCapability` | 3-state capability gate (`auto_background_collab`, `requires_local_node_online`, `manual_bridge_or_deeplink`) + `honestLimitation` (present on `/directory/bots/availability` and `/friends/discover`). |

### 1.2 Deterministic Disambiguation & Deduplication

- **Deduplication**: `register_bot` and `upsert_bot_directory_locked` upsert strictly by `(tenant_id, route_key)`. `list_visible_bots` additionally guards with a `route_key` deduplication set.
- **Same-Name Disambiguation Format**:
  - Local bot (`desktop_local_node`): `"{displayName} · {accountAlias} ({providerId} · local:{nodeDisplayNameOrId} · {botId} · {hubId})"`
  - Cloud bot (`cloud_bot` / `hub_private_gateway`): `"{displayName} · {accountAlias} ({providerId} · cloud · {botId} · {hubId})"`
- Same `displayName` across different accounts, different desktop nodes, different localities (cloud vs local), or different `botId`s is always uniquely distinguishable.

### 1.3 Unauthorized Local Bot Zero-Leakage Guarantee

1. An unregistered local Bot never exists in Hub storage.
2. A local Bot registered with `authorizationScope: "owner_only"` (or under an `isolated_account`) is **never** returned to other accounts in:
   - `GET /api/hub/v1/directory/bots`
   - `GET /api/hub/v1/directory/bots/availability`
   - `GET /api/hub/v1/workspace/contacts`
   - `GET /api/hub/v1/friends/discover`
   - `GET /api/hub/v1/nodes/status` (`exposedBotKeys` is filtered for non-owner accounts to exclude `owner_only` / disabled route keys)
   - WebSocket `bot.updated` / `config.changed` broadcasts (`owner_only` bot updates use `audience_scope = "account_only"`; collaborator node events strip `owner_only` keys from `exposedBotKeys`).
3. Registering a bot with `authorizationScope: "shared_workspace"` while the account is in `isolated_account` fails closed with `403 ISOLATED_ACCOUNT_DENIED`. Passing a mismatched `workspaceId` fails closed with `403 WORKSPACE_MISMATCH`.
4. Binding a `desktop_local_node` bot to an `executionNodeId` owned by another account fails closed with `403 FORBIDDEN`.

---

## 2. Local Bot Lifecycle, Atomic Revocation & Real-Time WS Broadcasts (Gap #5)

### 2.1 State Machine

```mermaid
stateDiagram-v2
    [*] --> UnregisteredLocal: Exists only on Desktop
    UnregisteredLocal --> RegisteredOwnerOnly: POST /directory/bots (owner_only)
    UnregisteredLocal --> RegisteredSharedOffline: POST /directory/bots (shared_workspace)
    RegisteredOwnerOnly --> RegisteredSharedOffline: PATCH authorizationScope=shared_workspace
    RegisteredSharedOffline --> LocalOnline: POST /nodes/status (online + exposedBotKeys includes routeKey)
    LocalOnline --> WaitingLocalNode: Node offline OR heartbeat > 90s
    WaitingLocalNode --> LocalOnline: Fresh online heartbeat
    LocalOnline --> Revoked: DELETE /directory/bots/{routeKey} OR /revoke OR PATCH enabled=false
    RegisteredSharedOffline --> Revoked: DELETE /directory/bots/{routeKey} OR /revoke
    WaitingLocalNode --> Revoked: DELETE /directory/bots/{routeKey} OR /revoke
    LocalOnline --> IsolatedAccount: Account switches to isolated_account
    Revoked --> RegisteredSharedOffline: Explicit re-register POST /directory/bots
```

### 2.2 Explicit Revocation & Unbind Endpoints

- `DELETE /api/hub/v1/directory/bots/{route_key}`
- `POST /api/hub/v1/directory/bots/{route_key}/revoke` (idempotent alias; optional JSON body `{ "reason": "..." }`)
- `PATCH /api/hub/v1/directory/bots/{route_key}` with `{ "enabled": false }` (invokes the exact same atomic revocation cascade)

**Ownership & Anti-Enumeration**:
- Cross-tenant or nonexistent `route_key` → `404 NOT_FOUND`
- Same-tenant bot owned by another account → `403 FORBIDDEN`
- Idempotent re-revoke by owner → `200 OK` with `"alreadyRevoked": true` (still enforces clean `exposedBotKeys` & zero active leases).

### 2.3 Atomic 5-Point Revocation Guarantee

Triggered atomically on: (a) explicit bot revoke (`DELETE` / `POST .../revoke` / `PATCH enabled=false`), (b) account switching to `isolated_account`, (c) `PATCH authorizationScope="owner_only"` (for cross-account access), and (d) node removing `routeKey` from `exposedBotKeys` via `POST /nodes/status`:

1. **Immediate Shared Visibility Removal**: Bot is disabled (`enabled=false`, `acceptsDelegation=false`, `onlineStatus="offline"`, `revokedAtMs=now`) or scoped `owner_only`, immediately disappearing from `list_visible_bots`, `workspace/contacts`, `friends/discover`, and `directory/bots/availability` shared views. Persisted workspace contact grants & cross-account delegations referencing `routeKey` are revoked immediately.
2. **Synchronous Execution Node Pruning**: On explicit bot revoke, `routeKey` is atomically removed from `exposed_bot_keys` of every `execution_nodes` record owned by `(tenantId, accountId)`, returning `prunedNodeIds`.
3. **Immediate Lease & Active Run Cancellation (`revoked_cancelled`)**:
   - All active `group_relay_jobs` targeting `routeKey` (or cross-account jobs when switching to `isolated_account` / `owner_only`) transition atomically to `state = "revoked_cancelled"`, `errorCode = "COLLAB_PERMISSION_REVOKED"`.
   - All matching active `FriendCollabRun`s and `FriendCollabThread`s are atomically cancelled via `revoke_collab_runs_matching` (`revoked_cancelled` / `closed_revoked`) with relay attachment grants invalidated.
   - Subsequent worker `heartbeat` returns `200 OK` with `{ "ok": true, "runState": "revoked_cancelled", "cancelRequested": true, "revoked": true, "cancelReason": "COLLAB_PERMISSION_REVOKED" }`.
   - Subsequent worker `complete` returns `403 FORBIDDEN` with `code: "COLLAB_PERMISSION_REVOKED"`.
4. **Immediate Real-Time WS Broadcast**:
   - Emits `bot.revoked` (`domain: "bot"`, `entityKey: "bot:{routeKey}"`, `revoked: true`, `enabled: false`, `routeKey`, `prunedNodeIds`) to owner + shared-workspace collaborators (and former workspace collaborators on `isolated_account` switch).
   - Emits `config.changed` (`domain: "node"`, `entityKey: "node:{nodeId}"`) for every pruned node.
   - Emits `group_relay.job_updated` on each affected conversation so connected clients immediately clear in-progress indicators.
5. **Minimal Metadata, Zero Secrets, Zero Private DM Disruption**:
   - `POST /directory/bots`, `PATCH /directory/bots/{route_key}`, and `POST /nodes/status` enforce `assert_directory_minimal_metadata` (`assert_no_local_credential_upload` + forbidden key rejection + `assert_no_secrets`). Any cookie, `storageState`, `electronPartition`, `osid`, `__Secure-1PSID`, `refreshToken`, `noisePrivateKey`, `apiKey`, `password`, `rawPrivateHistory`, `privateChatHistory`, `fullChatHistory`, `unauthorizedDirectory`, or secret token value is rejected with `403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN` or `403 SECRET_REJECTED`.
   - Owner private DM conversations, message history, and desktop local credentials are **never** migrated, deleted, or modified (`dmHistoryPreserved: true`, `credentialsIsolated: true`).

---

## 3. Hybrid Cloud Group Chat Local Relay Execution & Write-Back Contract (Gap #6)

### 3.1 Heterogeneous Dispatch Triggers

In a group conversation composed of authorized `cloud_bot` participants and `desktop_local_node` local Bot participants within the same actual `workspace`:

1. **`POST /api/hub/v1/conversations/{conversation_id}/dispatch`**
   - Request fields:
     - `targetRoutes: BotRouteTuple[]` (required)
     - `failOnAllOffline?: boolean` (default `false`)
     - `prompt?: string` (optional; secret-scanned)
     - `sourceMessageId?: string` (alias `messageId`; optional; validates message exists & is active in `conversation_id`, used as fallback prompt text and idempotency anchor)
     - `enqueueLocalRelay?: boolean` (defaults to `true` when `prompt` or `sourceMessageId` is provided)
     - `timeoutMs?: number` (clamped `5_000..=180_000`, default `60_000`)
   - Response:
     ```json
     {
       "ok": true,
       "receipts": [
         {
           "route": { "hubId": "...", "providerId": "gemini", "accountId": "...", "botId": "..." },
           "routeKey": "...",
           "locality": "cloud_bot",
           "effectiveLocality": "hub_cloud_connector",
           "deliveryStatus": "routed_cloud",
           "queueable": false
         },
         {
           "route": { "hubId": "...", "providerId": "meta-muse", "accountId": "...", "botId": "..." },
           "routeKey": "...",
           "locality": "desktop_local_node",
           "effectiveLocality": "desktop_local_node",
           "executionNodeId": "node-mac-1",
           "nodeDisplayName": "Mac Studio Local",
           "deliveryStatus": "routed_local_node",
           "relayJobId": "grj_...",
           "relayState": "queued",
           "queueable": false
         }
       ],
       "relayJobs": [ { "jobId": "grj_...", "state": "queued", "isolatedSessionMode": "fresh_session", "includesFullHistory": false, "..." : "..." } ],
       "anyNodeOffline": false,
       "anyCapabilityRestricted": false
     }
     ```

2. **`POST /api/hub/v1/conversations/{conversation_id}/messages` (with `mentions: BotRouteTuple[]`)**
   - On a `group` conversation, when a human participant posts a message with `mentions` targeting an authorized, online, isolated-session-capable `desktop_local_node` bot, Hub atomically enqueues a `GroupRelayJobRecord` bound to `sourceMessageId = message.messageId` and populates `routingReceipts[].relayJobId` and `routingReceipts[].relayState = "queued"`.
   - Cloud bots in `mentions` receive `deliveryStatus: "routed_cloud"` (handled via `/api/hub/v1/connector-runs`).
   - Offline local bots receive `deliveryStatus: "node_offline_queueable"` (`EXECUTION_NODE_OFFLINE` or `NODE_HEARTBEAT_TIMEOUT`) with zero jobs enqueued.
   - Closed platforms without isolated sessions receive `deliveryStatus: "capability_restricted"` (`TARGET_NO_ISOLATED_SESSION`) with zero jobs enqueued.
   - Unauthorized / isolated / revoked bots fail closed with `403`.

3. **Job Inspection & Cancellation**
   - `GET /api/hub/v1/conversations/{conversation_id}/relay-jobs` — lists group relay jobs for active participants.
   - `POST /api/hub/v1/conversations/{conversation_id}/relay-jobs/{job_id}/cancel` — cancels an active job (`state = "cancelled"`), broadcasts `group_relay.job_updated`, and signals `cancelRequested: true` on the worker's next heartbeat.

### 3.2 Pull-Only Local Relay Worker Protocol (`jobKind: "group_chat_relay"`)

Reuses the existing pull-only Local Relay endpoints — Hub **never** opens inbound connections to desktop machines:

1. **Claim**: `POST /api/hub/v1/nodes/{node}/collab-jobs/claim`
   - Authenticated by the bot-owner account's active desktop device (`node.tenant_id == ctx.tenant_id && node.account_id == ctx.account_id && node.owner_id == ctx.actor_id && node.device_id == ctx.device_id`).
   - Verifies every requested `exposedBotKeys` entry is authorized on `node`.
   - Re-verifies live bot authorization, workspace collaboration policy, and `!no_isolated_session` before minting a lease.
   - Returned lease ALWAYS enforces:
     - `jobKind: "group_chat_relay"`
     - `isolatedSessionMode: "fresh_session"`
     - `includesFullHistory: false`
     - `nodeId`, `deviceId`, `targetRoute`, `targetRouteKey`, `leaseId`, `leaseExpiresAtMs`
     - `leaseBinding = sha256("{deviceId}:{nodeId}:{leaseId}:{targetRouteKey}")` (stored server-side)
     - Minimal `prompt` and `authorizedExcerpts` scoped strictly to the triggering group turn (never private DM history, never secrets).

2. **Heartbeat**: `POST /api/hub/v1/nodes/{node}/collab-jobs/{lease}/heartbeat`
   - Phases: `"dispatching"`, `"accepted_by_platform"`, `"streaming"`, `"waiting_platform_approval"` (requires `platformApprovalRef`).
   - Renews `leaseExpiresAtMs` by `35_000 ms`, updates `job.state`, and broadcasts `group_relay.job_updated`.
   - If revoked mid-flight, returns `{ "ok": true, "jobKind": "group_chat_relay", "runState": "revoked_cancelled", "cancelRequested": true, "revoked": true, "cancelReason": "COLLAB_PERMISSION_REVOKED" }`.

3. **Complete & Real Group Write-Back**: `POST /api/hub/v1/nodes/{node}/collab-jobs/{lease}/complete`
   - Outcomes: `"completed"`, `"cancelled"`, `"failed"`, `"auth_expired"`, `"timeout"`.
   - For `"completed"`:
     1. Verifies node ownership, active device, online fresh heartbeat, `exposedBotKeys`, lease binding, and non-expired lease.
     2. Re-verifies live bot enabled status, `!no_isolated_session`, and cross-account shared workspace policy (anti-TOCTOU).
     3. Rejects secrets & local credentials (`assert_no_secrets` + `assert_no_local_credential_upload`).
     4. Requires non-empty `replyText` and non-empty isolated `providerSessionId`; rejects `providerSessionId` if already bound to any OTHER conversation's `bot_cursors` or any `collab_threads` (prevents main-thread pollution).
     5. Writes a real assistant `HubMessage` into `conversation_id` via server-internal `post_bot_message_with_attachments` (`authorKind: "bot"`, `authorRoute: targetRoute`, `authorDisplayName: bot.displayName`) with structured provenance metadata:
        ```json
        {
          "kind": "group_local_relay_reply",
          "executionLocality": "desktop_local_node",
          "executionNodeId": "node-mac-1",
          "nodeDisplayName": "Mac Studio Local",
          "route": { "hubId": "...", "providerId": "...", "accountId": "...", "botId": "..." },
          "routeKey": "...",
          "relayJobId": "grj_...",
          "leaseId": "njl_...",
          "sourceMessageId": "msg_...",
          "isolatedSessionMode": "fresh_session",
          "includesFullHistory": false,
          "providerSessionId": "isolated_sess_..."
        }
        ```
     6. External HTTP/WS clients are strictly forbidden from posting `metadata.kind == "group_local_relay_reply"` (`403 FORBIDDEN`).
     7. Broadcasts both `message.created` (with real bot message) and `group_relay.job_updated` (`state: "completed"`, `replyMessageId`) over WS to all authorized conversation participants.

### 3.3 Fail-Closed Degradation Matrix (Never Pretend Cloud Execution)

| Condition | Directory / Availability | Group Dispatch / Relay Behavior | Error Code |
|---|---|---|---|
| Node `status == "offline"` | `onlineStatus: "offline"`, `availability.state: "waiting_local_node"`, `isAvailable: false` | Zero relay jobs enqueued; in-flight group jobs fail closed to `node_offline`; never pretends cloud execution | `EXECUTION_NODE_OFFLINE` / `NODE_DISCONNECTED_AFTER_ACCEPT` |
| Node heartbeat stale (`> 90_000 ms`) | `onlineStatus: "offline"`, `heartbeatFresh: false`, `availability.state: "waiting_local_node"` | Zero relay jobs enqueued; claim/heartbeat/complete fail closed | `NODE_HEARTBEAT_TIMEOUT` |
| Closed platform without isolated session (`dot`, `orca`, `today`, `cue`, `ds-bot`) | `closedPlatformCollabCapability.uiBadgeMode: "manual_bridge_or_deeplink"`, `targetSupport.isolatedSessionMode: "none"` | Zero relay jobs enqueued; receipt `deliveryStatus: "capability_restricted"`; main thread untouched; honest MCP/manual bridge guidance | `TARGET_NO_ISOLATED_SESSION` |
| Bot revoked (`DELETE` / `/revoke` / `PATCH enabled=false`) or removed from `exposedBotKeys` | Removed from all 4 shared views | Active leases immediately `revoked_cancelled`; complete returns `403` | `COLLAB_PERMISSION_REVOKED` |
| Cross-account `isolated_account` or `authorizationScope: "owner_only"` | Zero visibility to non-owner across all 4 views + `nodes/status` + WS | Dispatch fails closed with `403`; active cross-account leases immediately `revoked_cancelled` | `ISOLATED_ACCOUNT_DENIED` / `COLLAB_PERMISSION_REVOKED` |
| Cross-tenant access | Zero visibility | `404 NOT_FOUND` (anti-enumeration) | `NOT_FOUND` |
| Hub restart while jobs active | Startup reconciliation marks interrupted active `group_relay_jobs` as `failed` (`HUB_RESTART_INTERRUPTED`) | Never silently replays interrupted leases | `HUB_RESTART_INTERRUPTED` |

---

## 4. Stage 1 / Stage 2 Handoff & Discipline

- **Stage 1 (`RHEA-750`)** freezes this contract, synthetic test vectors, and the complete Rust Hub backend implementation (`rust/botark-hub/**`) with zero edits to `src/**`, `android/**`, or `ios/**` (zero conflict with PR #67 / PR #78).
- **Stage 2 (`RHEA-751`)** wires Electron `LocalRelayWorker` (`jobKind: "group_chat_relay"` + `"friend_collab"`), Settings explicit local Bot registration/revocation, and the 4-entry unified UI directory against this frozen contract.
- **Privacy & Resource Discipline**: All test vectors and automated tests are 100% synthetic (zero real user accounts, zero cookies, zero real screenshots or private chats). Full Rust compilation and `cargo test --locked` execute on GitHub Actions CI.
