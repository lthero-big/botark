# Standalone Hub Minimal Prototype (`RHEA-614`)

Isolated, reversible standalone Hub engine, HTTP/HTTPS transport, security gate, and synthetic test suite built on frozen fork baseline `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`.

- **Zero production coupling**: does not modify `src/shared/hub/` (owned by `RHEA-615`, PR #6), `tests/hub-security/` (owned by `RHEA-622`, PR #5), existing stores (`botStore.ts`, `roomStore.ts`, `outboxStore.ts`, `mobileSyncServer.ts`), provider adapters, UI, or shared configs.
- **No SQL / DB lock-in**: uses a pluggable `HubStorageBackend<PersistedHubDocument>` abstraction with pure in-memory and atomic `0600` AES-256-GCM encrypted file implementations.
- **No public exposure**: defaults strictly to loopback `127.0.0.1:0` and fails closed (`TLS_REQUIRED`) if configured to bind any non-loopback interface without TLS credentials.

---

## 1. Evidence-Backed Storage / Sync / API Audit (`41c02d0`)

| Area | Audited Source Path | Observed Fact | Gap Addressed by This Prototype |
| --- | --- | --- | --- |
| DM Storage | `src/renderer/src/store/workspaceStorage.ts:32-48,103-114`, `src/renderer/src/types.ts:223-249` | Stored in renderer `localStorage` (`bothub-workspace-v1:bot:<id>`), subject to `QuotaExceededError` compaction; `ChatMessage` lacks monotonic `seq`, revision history, soft-delete tombstone, and visibility ACL. | Unified `HubConversation` (`dm` = 2-party conversation) + `HubMessage` with server-assigned `seq`, versioned `revisions`, scrubbed soft-delete tombstone, and immutable `MessageAuditMeta`. |
| Local Room Storage | `src/renderer/src/rooms/roomStore.ts:107-118`, `src/renderer/src/rooms/roomStorage.ts:32-53` | Stored separately in renderer `localStorage` (`botark-collaboration-rooms:room:<id>`); `rebaseRoomAfterFrontTrim()` mutates fragile 0-based array-index `members[].cursor` on front-trim compaction. | Monotonic server `conversationSeq` + principal-bound HMAC opaque cursors + dry-run cursor translator (`legacyMigration.ts`). |
| Outbox | `src/main/outbox/outboxStore.ts:44-76,108-115`, `src/main/jsonFile.ts:18-48` | Atomic `0600` JSON file with client idempotency key (`id`) and `claim`/`ack`/`release` crash recovery, but bound to one desktop process. | Reuses the atomic `0600` temp-file + rename discipline and adds persistent cross-restart idempotency ledger scoped by `(op, tenantId, actorId, deviceId, conversationId, key)`. |
| Mobile Sync | `src/main/mobileSync/mobileSyncServer.ts:12,424-439,525-580,642-643,940-960,1627-1757`, `src/renderer/src/services/mobileSnapshotBuilder.ts:29-30` | Desktop-only HTTP/WS (`0.0.0.0`), accepts `?token=` query auth on WS, static non-expiring Bearer hashes, volatile 2-minute in-memory idempotency maps, `syncEpoch`/`syncRevision` reset on restart, 60-message cap, and capability-based snapshot trimming instead of per-principal/room authorization. | Standalone HTTP/HTTPS Hub forbidding URL `?token=`, enforcing TLS on non-loopback, short-lived access tokens + single-use refresh rotation (reuse auto-revokes device), authorize-before-project across snapshot/pull/preview/stream, and instant live-stream cut-off on revoke/leave. |
| PeerSync | `src/main/peersync/room.ts`, `room-hub.ts`, `room-store.ts`, `envelope.ts` | Ed25519 signed rosters, epoch hash chain, Lamport clocks (`VIEW_MAX=200`), P2P desktop-only. | Preserves cryptographic envelope rigor via `SignedSyncEnvelope` HMAC-SHA256 verification + monotonic `clientSeq` + `tenantId` isolation. |
| ID Generation | `src/shared/id.ts:7-12` | `Date.now().toString(36) + counter + Math.random()` (non-cryptographic, not collision-proof across offline devices). | RFC 9562 time-sortable cryptographic UUIDv7 (`id.ts`) with 12-bit sub-ms monotonicity. |
| Local Secret Vault | `src/main/securityVault.ts:44-63`, `src/main/mobileSync/mobileSyncCrypto.ts` | OS keychain (`safeStorage`, fail-closed on Linux basic text) and AES-256-GCM `[12B IV][ciphertext][16B tag]`. | `secretGuard.ts` blocks cookies, API keys, Bearer headers, PEM keys, and `internal.*` refs from ever entering the Hub log (`422 SECRET_REJECTED`); optional AES-256-GCM at-rest file encryption matches `mobileSyncCrypto.ts` wire layout. |

---

## 2. Module Layout & Alignment with `RHEA-615` / `RHEA-622`

| File | Responsibility | Stage 2 Alignment |
| --- | --- | --- |
| `src/main/hubPrototype/contract.ts` | Isolated temporary mock contract mirroring `RHEA-615` (`PR #6 d4bee77`) | Replace with `@shared/hub/types` (`HubEventStoreContract`, `SyncCursorRequest`/`Response`, `LightweightConversationPreview`, `ConversationReadWatermark`, `ShortLivedSessionCredential`, `SignedSyncEnvelope`, `OfflineMessageMutation`) once PR #6 merges. |
| `src/main/hubPrototype/id.ts` | RFC 9562 UUIDv7 monotonic IDs + entity/idempotency validators | Reusable directly in Stage 2 Hub core. |
| `src/main/hubPrototype/secretGuard.ts` | Local-first secret isolation (fail-closed write guard + dry-run redactor) | Complements `RHEA-615` `delegationGuard` redaction on write ingress. |
| `src/main/hubPrototype/security.ts` | `HubStorageBackend` (`InMemoryHubStorage` / `FileHubStorage` + AES-256-GCM), HMAC `SignedSyncEnvelope` & bound opaque cursor sealing, `ReplayGuard`, `RateLimiter`, allowlisted redacted audit, `assertSafeBindPolicy`, `assertNoUrlQueryToken` | Directly enforces `Overview rev 6` & `RHEA-622` 5 release-blocker gates. |
| `src/main/hubPrototype/eventStore.ts` | `HubStore` core engine: multi-tenant `(tenantId, accountId)` isolation, peer-bound single-use pairing, short-lived session rotation + reuse auto-revocation, live `openStream` with instant revoke/leave cut-off, attachment parent-audience inheritance, `HubEventStoreContract` adapter, `applyOfflineMutation` (idempotency + CAS + tombstone-wins), compaction & snapshot fallback | Core standalone Hub runtime prototype. |
| `src/main/hubPrototype/httpServer.ts` | Zero-dependency Node `http`/`https` standalone server (`/api/hub/v1/*`) | Prototype transport; rejects `?token=`, enforces anti-replay headers & rate limits. |
| `src/main/hubPrototype/legacyMigration.ts` | Read-only dry-run converter for synthetic DM + CollabRoom snapshots | Translates array-index `cursor` to monotonic `seq`, redacts leaked secrets, 100% idempotent. |
| `src/main/hubPrototype/rhea622Adapter.ts` | Isolated adapter wiring `RHEA-622` (`PR #5 c2a3ac5`) `request(peer, input)` / `advance` / `revoke` / `leave` directly to real `HubStore` (zero adapter-side pre-filtering) | Verifies all 17 `RHEA-622` security acceptance assertions against the live prototype engine. |
| `src/main/hubPrototype/hubSuite.ts` & `hub.test.ts` | 32 synthetic unit, HTTP E2E, and `RHEA-622` security tests (Vitest CI entry point) | Runs in CI via `npm test`. |
| `scripts/test-hub-prototype.ts` | Zero-install Node 22 native test runner (`node --test`) | Runs all 32 tests in <0.5s without downloading Electron. |

---

## 3. Reproducible Verification Commands

Lightweight zero-install execution (Node >= 22.19):

```bash
node --test scripts/test-hub-prototype.ts
```

When full workspace dependencies are installed (e.g. CI):

```bash
npm run typecheck:node
npx vitest run src/main/hubPrototype/hub.test.ts
```

---

## 4. Residual Integration Items & Open Decisions (For Team Lead / Lthero)

1. **Stage 2 Shared Contract Convergence**: Once `RHEA-615` (PR #6) merges to `main`, swap `src/main/hubPrototype/contract.ts` imports to `@shared/hub/types` and connect `src/shared/hub/contextCompiler.ts` to `HubStore` incremental pulls.
2. **Real TLS / WSS Transport & Mobile Keystore Integration**: Prototype enforces TLS policy at bind time (`node:https`), forbids `?token=`, and proves instant live-stream cut-off in-process (`openStream`). Real WebSocket upgrade with one-time handshake ticket, strict certificate pinning/CA verification on Android/iOS, and removing Android `SecureVault.kt` plaintext fallback remain Stage 2/3 integration gates before any non-loopback deployment.
3. **Production Storage Engine Choice**: Intentionally deferred per Overview rev 6 (`HubStorageBackend` isolates the storage boundary so SQLite / Postgres / encrypted local WAL can be plugged in without changing protocol semantics).
4. **Desktop Bridge Node & Provider Token Boundary**: Confirm whether remote desktop bridge nodes use mTLS client certificates or Ed25519 device-key challenges (reusing `src/main/peersync/keys.ts`) when forwarding authorized local tool/adapter runs.
