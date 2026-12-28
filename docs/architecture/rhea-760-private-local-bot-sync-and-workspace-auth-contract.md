# RHEA-760 Stage 1 Contract: Private Local Bot Cross-Device Directory Sync, 4-Layer Execution Capability Model & Real Workspace Authorization

- **Contract ID**: `rhea-760-private-local-bot-sync-and-workspace-auth/v1`
- **Issue Scope**: `RHEA-763` (Stage 1 design + Rust sole backend + synthetic security evidence for `RHEA-760`; unblocks Stage 2 `RHEA-762` and Stage 3 `RHEA-761`)
- **Architecture Mode**: `rust_first` (`rust/botark-hub` is the sole backend source of truth; legacy TS Hub `18842` receives zero new features; no extra SQL/DB service introduced — persisted in existing `EventLogSnapshot`)
- **Test Vectors**: [`docs/architecture/rhea-760-test-vectors.json`](./rhea-760-test-vectors.json)
- **Reused Foundations (Zero Duplication)**:
  - `RHEA-645`: Desktop local execution node registration & heartbeat (`/api/hub/v1/nodes/status`, `90_000 ms` TTL)
  - `RHEA-680` / `RHEA-689`: Canonical 4-tuple routing `(hubId, providerId, accountId, botId)` & pull-only Local Relay lease protocol
  - `RHEA-731` / `RHEA-735`: Orthogonal availability (`rust/botark-hub/src/availability.rs`) & relay media capability gates
  - `RHEA-745` / `RHEA-750`: Unified 4-tuple directory, 5-point atomic revocation cascade, and hybrid group chat Local Relay

---

## 1. Problem Statement & Core Decoupling

Before `RHEA-760`, three independent concerns were conflated:
1. **Same-account cross-device private catalog sync** was blocked behind joining a `shared_workspace`, forcing isolated single-account users on Mac + Web to see 0 local bots and 0 online nodes.
2. **Remote execution capability** was conflated with catalog visibility: local desktop providers without a verified isolated remote execution channel (`meta-muse`, `grok`, `dot`, `hark`, `antigravity`, `cue`, `today`, `orca`, `ds-bot`, etc.) could either not sync their catalog/status at all or risked pretending to be remotely executable.
3. **Cross-account workspace membership** lacked server-side authorization (`rust/botark-hub/src/hub_state.rs:9450-9459`): any same-tenant account could supply an arbitrary `workspaceId` to `set_account_collaboration_policy` / `POST /api/hub/v1/workspace/membership` / `POST /api/hub/v1/accounts/policy` and silently join another user's shared workspace (P0 authorization bypass). Additionally, `revoke_bot_directory_entry` (`hub_state.rs:10687`) unconditionally broadcast `bot.revoked` with `audience_scope = "collaborators"`, risking private `owner_only` `routeKey`/`displayName` metadata leakage over WebSocket.

`RHEA-760` Stage 1 strictly decouples these dimensions in `rust/botark-hub` with fail-closed server-side enforcement.

---

## 2. Four-Layer Orthogonal Status Model

Every local or cloud Bot entry in the unified 4-tuple directory (`routeKey = "{hubId}::{providerId}::{accountId}::{botId}"`) is described by four orthogonal dimensions:

| Layer | Field(s) | Allowed Values | Authority & Invariants |
|---|---|---|---|
| **1. Device Node Health** | `nodeStatus` (on `HubExecutionNodeStatus.status` / `availability.nodeHealth`) & `heartbeatFresh` | `"online"` (heartbeat `<= 90_000 ms`, future skew `<= 60_000 ms`, active device) / `"degraded"` / `"offline"` / `"unknown"` | Server-computed from `execution_nodes`. A node may stay `"online"` with `exposedBotKeys = []` (0 remote-relay bots) while syncing `catalogBotKeys` for same-account private directory visibility. |
| **2. Local Connector Readiness** | `connectorState` (on `HubBotDirectoryItem` & `BotAvailabilityResolution`) | `"ready"` \| `"login_required"` \| `"auth_expired"` \| `"error"` \| `"unknown"` | Strict minimal status enum only. **Zero cookies, tokens, Electron partition names, OSIDs, Noise keys, or raw private history allowed** (`assert_directory_minimal_metadata`). |
| **3. Visibility & Sharing Scope** | `visibilityScope` (on `HubBotDirectoryItem`) | `"owner_only"` \| `"shared_workspace"` | Default-private, explicit opt-in only. Under `isolated_account`, registering with `visibilityScope: "owner_only"` (or omitting `visibilityScope` on `desktop_local_node`) succeeds with `workspaceId = None` (NEVER errors `ISOLATED_ACCOUNT_DENIED`). Cross-account visibility requires `visibilityScope == "shared_workspace"` AND both accounts being active authorized members of the same `shared_workspace`. |
| **4. Execution Capability / Channel Mode** | `executionCapability` (on `HubBotDirectoryItem` & `BotAvailabilityResolution`; alias `channelMode` accepted on input for validation) | `"cloud_direct"` \| `"private_gateway"` \| `"remote_isolated_relay"` \| `"catalog_only_manual_bridge"` | **Server-authoritative.** Client attempts to spoof `"remote_isolated_relay"` (or `acceptsDelegation: true`) for an unverified local provider are force-downgraded by the server to `"catalog_only_manual_bridge"` with `acceptsDelegation = false`. |

### 2.1 Server-Authoritative `executionCapability` Resolution

```text
effectiveLocality == "hub_cloud_connector"  -> "cloud_direct"
effectiveLocality == "hub_private_gateway"  -> "private_gateway"
effectiveLocality == "desktop_local_node":
  if providerId in VERIFIED_LOCAL_RELAY_PROVIDERS ("gemini-web"):
      -> "remote_isolated_relay"
  else (meta-muse, grok, dot, hark, antigravity, cue, today, orca, ds-bot, hermes, etc.):
      -> "catalog_only_manual_bridge"
```

### 2.2 Strict Remote Executability Gate (`availability.isAvailable`)

For any `desktop_local_node` Bot, `availability.isAvailable == true` holds **if and only if ALL FIVE** conditions are simultaneously satisfied:
1. `bot.enabled == true`
2. Server-resolved `executionCapability == "remote_isolated_relay"`
3. Matching execution node is `status == "online"`, `heartbeatFresh == true` (`now - lastHeartbeatAtMs <= 90_000 ms`), and its `deviceId` is active (not revoked)
4. Effective `connectorState == "ready"`
5. `node.exposedBotKeys` contains `bot.routeKey`

If ANY condition fails, `availability.isAvailable` is strictly `false`:
- `executionCapability == "catalog_only_manual_bridge"` → `state: "catalog_only_manual_bridge"`, `isAvailable: false`, `acceptsDelegation: false`, `recoveryAction: "open_official_web"` (with `officialWebUrl` when available). Catalog and live node/connector status still synchronize honestly to the owner's devices.
- `connectorState == "login_required"` → `state: "unconnected"`, `isAvailable: false`, `errorCode: "CONNECTOR_LOGIN_REQUIRED"`.
- `connectorState == "auth_expired"` → `state: "degraded_error"`, `isAvailable: false`, `errorCode: "PROVIDER_AUTH_EXPIRED"`.
- `connectorState == "error"` → `state: "degraded_error"`, `isAvailable: false`, `errorCode: "CONNECTOR_ERROR"`.
- `connectorState == "unknown"` → `state: "unconnected"`, `isAvailable: false`, `errorCode: "CONNECTOR_STATE_UNKNOWN"`.
- Node offline / heartbeat timeout / not in `exposedBotKeys` → `state: "waiting_local_node"`, `isAvailable: false`, `errorCode: "EXECUTION_NODE_OFFLINE"` or `"NODE_HEARTBEAT_TIMEOUT"`.

### 2.3 Execution Node Key Separation (`catalogBotKeys` vs `exposedBotKeys`)

`HubExecutionNodeStatus` is extended (backward-compatible via `#[serde(default)]`) with:
- `catalogBotKeys: string[]`: Bot `routeKey`s mounted on this node for directory and `connectorState` synchronization (may include `owner_only` and `catalog_only_manual_bridge` bots).
- `exposedBotKeys: string[]`: Bot `routeKey`s explicitly authorized for remote isolated Local Relay execution.
  - **Server Enforcement**: On `POST /api/hub/v1/nodes/status`, any key in `exposedBotKeys` whose provider is NOT in `VERIFIED_LOCAL_RELAY_PROVIDERS` is automatically stripped from `exposedBotKeys` and retained only in `catalogBotKeys`.
  - **Zero-Leakage Projection**: On `GET /api/hub/v1/nodes/status` and WS `node` `config.changed` broadcasts, non-owner accounts receive both `exposedBotKeys` and `catalogBotKeys` filtered strictly to enabled, `shared_workspace` bots — every `owner_only` or disabled key is completely stripped.

---

## 3. Real Shared Workspace Authorization State Machine (P0 Security Fix)

### 3.1 Threat Model & Anti-Arbitrary-ID Invariants

- **Vulnerability Fixed**: Previously, `set_account_collaboration_policy` (`hub_state.rs:9450-9459`) accepted any non-empty `workspaceId` string without verifying workspace existence or membership. Any same-tenant attacker guessing or fabricating `workspaceId` could enter `shared_workspace` and read victims' shared bots, execution nodes, and workspace grants.
- **Hard Invariants**:
  1. Workspace IDs are generated exclusively server-side using CSPRNG (`ws_<24 hex chars>`, 96-bit entropy). Clients CANNOT create or join a workspace by supplying an arbitrary `workspaceId`.
  2. `set_account_collaboration_policy` (invoked by `POST /api/hub/v1/workspace/membership`, `POST /api/hub/v1/accounts/policy`, `PATCH /api/hub/v1/accounts/{account_id}/collaboration`) **MUST** verify that `ctx.account_id` is an `active` member of `workspaceId` in `event_log.shared_workspaces` for `ctx.tenant_id`. Any nonexistent, uninvited, pending-invite, declined, left, or revoked `workspaceId` fails closed with **`403 WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED`** and writes a `deny` audit entry.
  3. Defense-in-depth: `can_accounts_collaborate_locked(inner, tenant_id, acc_a, acc_b)` verifies BOTH policy alignment (`shared_workspace` + equal `workspaceId`) AND active membership of BOTH `acc_a` and `acc_b` in `event_log.shared_workspaces`.
  4. Anti-enumeration: `GET /api/hub/v1/workspaces` returns ONLY workspaces where the caller is an active member plus non-expired pending invites explicitly addressed to the caller. Non-members probing any `workspaceId` via invite/revoke/leave/membership receive `403 WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED` uniformly regardless of whether the ID exists.
  5. Single-use invite codes (`wsinv_<32 hex>`) are hashed with SHA-256 before persistence (`inviteCodeSha256`); plaintext codes are returned once on creation and never stored or re-emitted.

### 3.2 Workspace Authorization State Machine

```mermaid
stateDiagram-v2
    [*] --> IsolatedAccount: Default on user creation
    IsolatedAccount --> ActiveWorkspaceMember: POST /workspaces (creator becomes owner)
    IsolatedAccount --> InvitePending: Owner/Admin calls POST /workspaces/{id}/invites
    InvitePending --> ActiveWorkspaceMember: Invitee calls POST /workspaces/invites/{id}/accept
    InvitePending --> InviteDeclined: Invitee calls POST /workspaces/invites/{id}/decline
    InvitePending --> InviteRevoked: Owner/Admin calls POST /workspaces/invites/{id}/revoke
    InvitePending --> InviteExpired: expiresAtMs <= now
    ActiveWorkspaceMember --> IsolatedAccount: Switch mode to isolated_account (membership retained)
    IsolatedAccount --> ActiveWorkspaceMember: Switch mode to shared_workspace (ONLY if active member)
    ActiveWorkspaceMember --> MemberRevoked: Owner/Admin calls POST /workspaces/{id}/members/{accountId}/revoke
    ActiveWorkspaceMember --> MemberLeft: Member calls POST /workspaces/{id}/leave
    MemberRevoked --> IsolatedAccount: Atomic 5-point revoke cascade (owner_only & local DM preserved)
    MemberLeft --> IsolatedAccount: Atomic 5-point revoke cascade (owner_only & local DM preserved)
    MemberRevoked --> InvitePending: Explicit new invite required to re-join
    MemberLeft --> InvitePending: Explicit new invite required to re-join
```

### 3.3 Workspace REST Endpoints

All write endpoints require device auth (`sync:write`) and HTTP replay verification (`X-Hub-Timestamp`, `X-Hub-Nonce`).

| Method & Path | Role / ACL | Request | Response |
|---|---|---|---|
| `POST /api/hub/v1/workspaces` | Any authenticated active account | `{ name, description?, activate?: true, accountAlias? }` | `201`: `{ ok, workspace, activated, policy? }` (server generates `ws_...` ID) |
| `GET /api/hub/v1/workspaces` | Any authenticated active account | — | `200`: `{ ok, workspaces, pendingInvites, activeWorkspaceId, collaborationMode }` (strict anti-enumeration) |
| `POST /api/hub/v1/workspaces/{workspace_id}/invites` | Active `owner` or `admin` of `workspace_id` | `{ targetAccountId?, targetUsername?, role?: "member"\|"admin", singleUseCode?: bool, ttlMs? }` | `201`: `{ ok, invite, inviteCode? }` (`inviteCode` returned once when code-based) |
| `POST /api/hub/v1/workspaces/invites/{invite_id}/accept` | Directed invitee (`targetAccountId == ctx.accountId`) OR holder of valid single-use `inviteCode` (`invite_id` or `"by-code"`) | `{ inviteCode?, activate?: true, accountAlias? }` | `200`: `{ ok, workspace, invite, activated, policy? }` |
| `POST /api/hub/v1/workspaces/invites/{invite_id}/decline` | Directed invitee only | `{}` | `200`: `{ ok, invite }` |
| `POST /api/hub/v1/workspaces/invites/{invite_id}/revoke` | Active `owner`/`admin` of invite's workspace (or active inviter) | `{}` | `200`: `{ ok, invite }` |
| `POST /api/hub/v1/workspaces/{workspace_id}/members/{account_id}/revoke` | Active `owner`/`admin` (admin cannot revoke owner; owner cannot self-revoke) | `{ reason? }` | `200`: `{ ok, workspaceId, revokedAccountId, impact, dmHistoryPreserved: true, credentialsIsolated: true }` |
| `POST /api/hub/v1/workspaces/{workspace_id}/leave` | Active member of `workspace_id` | `{}` | `200`: `{ ok, workspaceId, accountId, impact, dmHistoryPreserved: true, credentialsIsolated: true }` |

**Revoke / Leave Atomic Cascade**:
- Marks target member `revoked` or `left`.
- If target's active policy is `shared_workspace` for `workspace_id`, atomically transitions target's policy to `isolated_account` (`workspaceId = None`) triggering the full 5-point cascade:
  1. Shared directory removal + `bot.revoked` broadcast ONLY for bots that were actually shared (`visibilityScope != "owner_only"`);
  2. Cross-account workspace grants & delegations revoked;
  3. Cross-account group WebSocket streams immediately terminated (`4403 account_isolated`);
  4. In-flight cross-account `group_relay_jobs` and `FriendCollabRun`s immediately cancelled (`revoked_cancelled` / `COLLAB_PERMISSION_REVOKED`);
  5. **Owner's private `owner_only` local Bot catalog, private DMs, and local credentials remain 100% intact.**

---

## 4. Same-Account Private Opt-In, Batch Endpoints, WS Isolation & Dispatch Gates

### 4.1 Batch Directory Endpoints

1. **`POST /api/hub/v1/directory/bots/batch`** (`sync:write` + replay guard)
   - Validates entire payload via `assert_directory_minimal_metadata` (rejects cookies, tokens, Electron partitions, API keys, secrets, raw private history with `403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN` or `403 SECRET_REJECTED`).
   - Request: `{ bots: BotRegisterItem[] (1..=64), atomic?: bool (default true) }`.
   - `atomic == true`: validates all items before mutating any state; fails atomically on first error with `itemIndex` / `botId` details.
   - `atomic == false`: returns per-item `{ index, botId, ok, bot?, error? }` results with `succeededCount` / `failedCount`.
   - Enforces server-authoritative `executionCapability`, `connectorState`, and `visibilityScope` per item.

2. **`POST /api/hub/v1/directory/bots/batch-revoke`** (`sync:write` + replay guard)
   - Validates payload via `assert_directory_minimal_metadata`.
   - Request: `{ routeKeys: string[] (1..=64), reason?: string }`.
   - Atomically validates ownership of ALL `routeKeys` (`404 NOT_FOUND` cross-tenant/missing, `403 FORBIDDEN` non-owner) before mutating any bot.
   - Atomically revokes all requested bots, prunes BOTH `exposedBotKeys` and `catalogBotKeys` on all owned nodes, cancels active group/collab relay leases (`revoked_cancelled`), emits properly scoped WS `bot.revoked` events, and preserves private DM history & local credentials.

### 4.2 WebSocket Broadcast Isolation Fix (`bot.revoked` Zero-Leakage)

- In `revoke_bot_directory_entry` and `batch_revoke_bot_directory_entries`:
  - Capture `was_owner_only` (before overwriting `visibility_scope`) and `owner_is_isolated` (from current policy).
  - If `was_owner_only || owner_is_isolated`:
    - `bot.revoked` is recorded and broadcast strictly with `audience_scope = "account_only"` (`collaborator_payload = None`).
    - Any pruned node `config.changed` event is also emitted strictly with `audience_scope = "account_only"` (never leaking `prunedBotRouteKey` or private `displayName` to other accounts).
  - Only if the bot was actively shared in a `shared_workspace` (`!was_owner_only && !owner_is_isolated`) is `bot.revoked` emitted with `audience_scope = "collaborators"`.

### 4.3 Dispatch, Mentions, Conversation Membership & `relay::claim` Gates

| Scenario | Behavior | Status / Code |
|---|---|---|
| `catalog_only_manual_bridge` local Bot (`meta-muse`, `grok`, `dot`, `hark`, `antigravity`, `cue`, `today`, `orca`, `ds-bot`) in `/dispatch`, `/messages` mentions, `/delegations`, or `relay::claim` | NEVER enqueued into `group_relay_jobs` or `FriendCollabRun`; NEVER claimed by Local Relay. | Dispatch/mentions receipt: `deliveryStatus: "capability_restricted"`, `errorCode: "TARGET_NO_ISOLATED_SESSION"` (for no-isolated-session providers) or `"CAPABILITY_RESTRICTED_MANUAL_BRIDGE"`; strict/delegation: `403`. |
| `remote_isolated_relay` (`gemini-web`) with `connectorState != "ready"` (`login_required`, `auth_expired`, `error`, `unknown`) | NEVER enqueued or claimed. | Dispatch/mentions receipt: `deliveryStatus: "connector_not_ready"`, `errorCode: "PROVIDER_AUTH_EXPIRED"` or `"CONNECTOR_NOT_READY"`; strict/delegation: `409 CONNECTOR_NOT_READY` (or `503` on strict dispatch). |
| Owner's private DM or personal single-account group targeting owner's `owner_only` + `remote_isolated_relay` + `connectorState == "ready"` + online exposed node | **Allowed.** Enqueues pull-only `group_chat_relay` / collab run on owner's node and writes back reply. | `200` / `routed_local_node` |
| Any shared conversation containing another account targeting ANY `owner_only` Bot (even when triggered by the Bot's own owner) | **Denied fail-closed** on conversation creation, participant addition, `/dispatch`, `/messages` mentions, and `relay::claim`. | `403 ISOLATED_ACCOUNT_DENIED` |
| Node offline or heartbeat stale (`> 90_000 ms`) on `remote_isolated_relay` ready Bot | Zero relay jobs enqueued; in-flight jobs transition to `node_offline`; directory reports `onlineStatus: "offline"`, `availability.isAvailable: false`. | `deliveryStatus: "node_offline_queueable"`, `EXECUTION_NODE_OFFLINE` / `NODE_HEARTBEAT_TIMEOUT` |

---

## 5. Stage 1 -> Stage 2 / Stage 3 Handoff Discipline

- **Stage 1 (`RHEA-763`)** owns only `rust/botark-hub/**`, `docs/architecture/rhea-760-private-local-bot-sync-and-workspace-auth-contract.md`, and `docs/architecture/rhea-760-test-vectors.json`. Zero edits to `src/**`, `android/**`, `ios/**`, or legacy TS Hub (`18842`).
- **Stage 2 (`RHEA-762`)** consumes these frozen endpoints and 4-layer fields directly across Settings, Contacts/Workspace governance (removing raw `workspaceId` text input), Sidebar, Group Member Picker, `@` Mention Picker, and Electron `LocalExecutionNode` (`catalogBotKeys` vs `exposedBotKeys`).
- **Privacy & Resource Discipline**: 100% synthetic actors/devices/nodes/workspaces; full `cargo test --locked` runs on GitHub Actions CI.
