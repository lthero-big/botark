# Standalone Hub Minimal Prototype (`RHEA-614`)

Isolated, reversible standalone Hub engine, HTTP/HTTPS transport, adversarial-review-hardened security gate, and synthetic test suite built on frozen fork baseline `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`.

- **Zero production coupling**: does not modify `src/shared/hub/` (`RHEA-615`), `tests/hub-security/` (`RHEA-622`), existing stores (`botStore.ts`, `roomStore.ts`, `outboxStore.ts`, `mobileSyncServer.ts`), provider adapters, UI, or shared configs.
- **No SQL / DB lock-in**: implements the three orthogonal minimal storage abstractions (`EventLogStore`, `ErasableContentStore`, `SecurityStateStore`) with pure in-memory and atomic `0600` AES-256-GCM encrypted file backends.
- **No public exposure**: defaults strictly to loopback `127.0.0.1:0` and fails closed (`TLS_REQUIRED`) if configured to bind any non-loopback interface without TLS 1.3 (`minVersion: 'TLSv1.3'`).

---

## 1. Evidence-Backed Storage / Sync / API Audit (`41c02d0`)

| Area | Audited Source Path | Observed Fact | Gap Addressed by This Prototype |
| --- | --- | --- | --- |
| DM Storage | `src/renderer/src/store/workspaceStorage.ts:32-48,103-114`, `src/renderer/src/types.ts:223-249` | Renderer `localStorage` (`bothub-workspace-v1:bot:<id>`), subject to `QuotaExceededError` compaction; `ChatMessage` lacks monotonic `seq`, revisions, physical erasure, and visibility ACL. | Unified `HubConversation` (`dm` = 2-party conversation) + `HubMessageRecord` with server `seq`, versioned `revisions`, physically shredded `ErasableContentStore` slots, and immutable `MessageAuditMeta`. |
| Local Room Storage | `src/renderer/src/rooms/roomStore.ts:107-118`, `src/renderer/src/rooms/roomStorage.ts:32-53` | Separate renderer `localStorage`; `rebaseRoomAfterFrontTrim()` mutates fragile 0-based array-index `members[].cursor`. | Monotonic server `conversationSeq` + principal/scope-bound HMAC opaque cursors + idempotent dry-run cursor translator (`legacyMigration.ts`). |
| Outbox | `src/main/outbox/outboxStore.ts:44-76,108-115`, `src/main/jsonFile.ts:18-48` | Atomic `0600` JSON file with client idempotency key (`id`) and `claim`/`ack`/`release`, bound to one desktop instance. | Reuses atomic `0600` temp-file + rename discipline and persists cross-restart idempotency in `SecurityStateStore`. |
| Mobile Sync | `src/main/mobileSync/mobileSyncServer.ts:12,424-439,525-580,642-643,940-960,1627-1757`, `src/renderer/src/services/mobileSnapshotBuilder.ts:29-30` | Desktop-only HTTP/WS (`0.0.0.0`), accepts `?token=` query auth, static non-expiring Bearer hashes, volatile 2-min in-memory idempotency maps, `syncEpoch` reset on restart, 60-msg cap, capability-only snapshot trimming. | Standalone HTTP/HTTPS Hub forbidding URL `?token=`, enforcing TLS 1.3 on non-loopback, pre-auth rate limiting, uniform anti-enumeration 401s, short-lived sessions + refresh reuse auto-revocation, 64-wide HTTP/2-safe replay bitmap, authorize-before-project, and instant live-stream cut-off on revoke/leave. |
| PeerSync | `src/main/peersync/room.ts`, `room-hub.ts`, `room-store.ts`, `envelope.ts` | Ed25519 signed rosters, epoch hash chain, Lamport clocks (`VIEW_MAX=200`), P2P desktop-only. | Preserves cryptographic envelope rigor via `SignedSyncEnvelope` HMAC-SHA256 + `deviceKeyFingerprint` verification + multi-tenant `tenantId` isolation. |
| ID Generation | `src/shared/id.ts:7-12` | Non-cryptographic `Date.now() + counter + Math.random()`. | RFC 9562 time-sortable cryptographic UUIDv7 (`id.ts`) with 12-bit sub-ms monotonicity. |
| Local Secret Vault | `src/main/securityVault.ts:44-63`, `src/main/mobileSync/mobileSyncCrypto.ts` | OS keychain (`safeStorage`) + AES-256-GCM `[12B IV][ciphertext][16B tag]`. | `secretGuard.ts` blocks cookies, API keys, Bearer headers, PEM keys, and `internal.*` refs (`422 SECRET_REJECTED`); optional AES-256-GCM encryption across all 3 file stores. |

---

## 2. Adversarial-Review-Hardened Architecture

1. **Three Minimal Storage Abstractions** (`src/main/hubPrototype/security.ts`):
   - `EventLogStore` (`event-log.json`): append-only event metadata + `contentSlotId` refs only — NEVER stores erasable raw plaintext.
   - `ErasableContentStore` (`content-slots.json`): `put` / `get` / `shred` slots; soft-deleting a message physically shreds all revision and child attachment slots while the event log stays append-only.
   - `SecurityStateStore` (`security-state.json`): persists devices, revocations, pairing tickets, seen nonces, 64-wide replay windows, idempotency ledger, resource grants, and strictly allowlisted structured audit entries across restarts.
2. **Mobile HTTP/2 Concurrency-Safe Replay Protection**:
   - Replaces strict `clientSeq <= lastSeq` with a persisted **64-wide sliding window bitmap** (`verifyAndAdvanceReplayWindow`) + time-window nonce dedup (`ReplayGuard`). Out-of-order concurrent requests (e.g., `seq=12` before `seq=11`) succeed while duplicate replays and out-of-window sequences fail closed (`401`).
3. **Security Release-Blocker Gates (`Overview rev 6` + `RHEA-622` PR #5)**:
   - Non-loopback strictly requires TLS 1.3 (`minVersion: 'TLSv1.3'`); URL `?token=` forbidden everywhere (`RFC 6750 §2.3`).
   - Pre-auth rate limiting runs BEFORE authentication; authentication failures return uniform opaque `401 UNAUTHORIZED` (anti-enumeration), while server-side audit logs record strictly allowlisted structured fields (zero raw/truncated `summary`).
   - `tenantId` same-name room isolation, real-time membership verification, `agent + tool` dual-factor authorization, parent-audience attachment inheritance, principal/scope-bound HMAC opaque cursors, visibility-gated offline conflict responses, and instant cut-off of active push streams on device revoke or room leave.
   - `src/main/hubPrototype/rhea622Adapter.ts` executes all 17 `RHEA-622` acceptance cases directly against real `HubStore` (zero adapter-side pre-filtering).

---

## 3. Reproducible Verification Commands

Lightweight zero-install execution (Node >= 22.19):

```bash
node --test scripts/test-hub-prototype.ts
```

When workspace dependencies are installed (e.g. CI):

```bash
npm run typecheck:node
npx vitest run src/main/hubPrototype/hub.test.ts
```

---

## 4. Residual Integration Items & Open Decisions

1. **Stage 2 Shared Contract Convergence**: Once `RHEA-615` (PR #6) merges after its adversarial revision, swap `src/main/hubPrototype/contract.ts` to `@shared/hub/types` and connect `src/shared/hub/contextCompiler.ts`.
2. **Real TLS 1.3 / WSS Upgrade & Mobile Keystore**: Real WebSocket upgrade with one-time handshake ticket, Android/iOS certificate validation, and removing Android `SecureVault.kt` plaintext fallback remain mandatory before any non-loopback deployment.
3. **Production Storage Engine Choice**: Intentionally deferred per Overview rev 6 behind the 3 storage abstractions (`EventLogStore` / `ErasableContentStore` / `SecurityStateStore`).
4. **Desktop Bridge Node Identity**: Confirm whether remote desktop bridge nodes use mTLS client certificates or Ed25519 device-key signatures (reusing `src/main/peersync/keys.ts`).
