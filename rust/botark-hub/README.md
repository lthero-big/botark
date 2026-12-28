# BotArk Rust Hub Core Server (`rust/botark-hub`)

Standalone, zero-external-database **Rust Hub** backend core built on **Tokio + Axum**, protocol-compatible with the BotArk Web/Desktop/Mobile clients (`hub-protocol/1.0`, `botark-user-auth/1.0`) and byte-compatible with the TypeScript Hub Prototype at-rest encryption & key derivation contracts.

## Crate Architecture

```text
rust/botark-hub/
├── Cargo.toml
├── src/
│   ├── lib.rs                    # Public crate exports
│   ├── main.rs                   # CLI: `serve`, `migrate`, `export`
│   ├── error.rs                  # HubError + opaque 401 wire semantics
│   ├── crypto.rs                 # AES-256-GCM (botark-hub-enc-v1), HKDF-SHA256 TZ2B, scrypt, HMAC, UUIDv7
│   ├── security.rs               # Loopback bind guard, URL token ban, 64-wide replay bitmap, 60s ReplayGuard, RateLimiter, SecretGuard, SSRF IP classifier
│   ├── models.rs                 # Canonical camelCase JSON models aligned with TS 5-file snapshots & wire API
│   ├── availability.rs           # Orthogonal 5-state Bot Availability State Machine (T1/T2/T3/T4)
│   ├── connectors.rs             # 14-platform catalog, Trust Zone 2B sealed vault, T1/T3 upstream probe & invoke
│   ├── delegation.rs             # Controlled cross-bot delegation + autonomous parallel friend collaboration
│   ├── hub_state.rs              # HubEngine: users, 22+ devices pagination/revoke/archive, WS registry, conversations/messages/shredding, audit, synthetic seeder
│   ├── server.rs                 # Axum HTTP/WS router, CORS/security middleware, --web-dist same-origin SPA mount
│   └── storage/
│       ├── mod.rs                # Pluggable `StorageBackend` trait + InMemory backend
│       ├── encrypted_files.rs    # Atomic 0600 AES-256-GCM 5-file directory backend (TS byte-compatible)
│       ├── sqlite_backend.rs     # Embedded local SQLite (`rusqlite` bundled) encrypted backend + metadata index
│       └── migration.rs          # Idempotent TS 5-file -> Rust migration & lossless rollback export
└── tests/
    ├── crypto_and_storage.rs     # Crypto, Node.js TS byte-level interop, 0700/0600 permissions, SQLite migration & rollback
    ├── auth_devices_security.rs  # 25+ device pagination/search/filter/revoke/archive, replay, secret guard, cross-user isolation
    ├── ws_and_sync.rs            # WS ticket single-use, live push, offline cursor catch-up, instant revoke 4401 kick, --web-dist
    └── connectors_and_delegation.rs # 14-platform catalog, 5-state availability, TZ2B vault, loopback stub, parallel delegation
```

## Build & Test (Memory-Safe on 152 Host)

> **152 Host RAM Guardrail (11 GiB RAM / 0 B Swap):** Always pass `CARGO_BUILD_JOBS=2`.

```bash
cd rust/botark-hub
CARGO_BUILD_JOBS=2 cargo test
CARGO_BUILD_JOBS=2 cargo build --release
```

## Running Standalone

```bash
BOTARK_HUB_MASTER_KEY="<32-byte-base64url-key>" \
BOTARK_SEED_USERNAME="lab_tester" \
BOTARK_SEED_PASSWORD="<synthetic-password>" \
./target/release/botark-hub serve \
  --host 127.0.0.1 \
  --port 18851 \
  --data-dir /tmp/botark-rust-hub-data \
  --web-dist ../../dist/web
```

## Synthetic TS → Rust Migration & Rollback Export

```bash
# Migrate synthetic TS 5-file encrypted directory into embedded SQLite backend (idempotent)
./target/release/botark-hub migrate \
  --from-ts-dir /path/to/synth-ts-data \
  --to-dir /path/to/rust-sqlite-data \
  --to-backend sqlite \
  --master-key "$BOTARK_HUB_MASTER_KEY" \
  --hub-id hub-152-lab

# Lossless rollback export back to TS-compatible 5-file encrypted directory
./target/release/botark-hub export \
  --from-dir /path/to/rust-sqlite-data \
  --from-backend sqlite \
  --to-ts-dir /path/to/rollback-ts-data \
  --master-key "$BOTARK_HUB_MASTER_KEY" \
  --hub-id hub-152-lab
```

## Browser and reverse proxy configuration

The primary and optional secondary listeners allow their HTTP origins on the
actual bound ports. Before upgrading a reverse proxy installation, set
`BOTARK_ALLOWED_ORIGINS=https://hub.example.org,https://hub.example.org:8443`
to the exact browser origins you serve. Omit paths and wildcards. Requests
carrying other origins (including WebSocket upgrades) receive HTTP 403.

Enable `--trust-proxy` only with a local reverse proxy that overwrites
`X-Forwarded-Proto` and `X-Forwarded-For`. Health reports TLS only for one
HTTPS value from a loopback socket. Direct HTTP remains plaintext.

A client that does not consume signed sync envelopes may request
`X-Hub-Capabilities: omit-unused-signing-key-v1` on login, pairing and each
refresh. Write grants, conflicting sync-envelope capabilities and requests
without opt-in retain the signing key. Minimum client version is unchanged.

## Account administration and upgrade

Stop every writer before using `botark-hub admin`. Supply the same
`BOTARK_HUB_MASTER_KEY`, Hub ID, data directory and storage backend used by
the server. Keep command output containing a temporary password or bootstrap
token out of logs. Run these commands on a trusted host.

```sh
botark-hub admin list-users --data-dir "$DATA" --hub-id "$HUB" --storage-backend "$STORE"
botark-hub admin promote --user-id "$UID_TO_PROMOTE" --data-dir "$DATA" --hub-id "$HUB" --storage-backend "$STORE"
```

For a new installation use `admin bootstrap --username NAME --email EMAIL`
with the same storage options and pipe a password on stdin from a trusted
source. Alternatively, `admin init-token` issues a single-use token for
`POST /api/hub/v1/auth/bootstrap` with `bootstrapToken`, `email` or `username`,
and `password`. The challenge expires after 15 minutes or five bad attempts.
Both paths require zero active administrators and force a password change on first login.
The Hub trims and lowercases email addresses. The legacy static
`BOTARK_HUB_BOOTSTRAP_TOKEN` is ignored on every listener. The old
`/pairing/challenges` route requires an administrator device bearer and
only issues challenges for that same owner and account.

For an existing store run `list-users` on an isolated backup first. Check
the intended account's tenant, user ID and status. Promote the existing
identity with `--tenant-id` and `--user-id` to preserve ownership and devices.
Promotion activates the account. Never promote a disabled account without
explicit authorization. No account is automatically promoted during migration.

For a new store the authorized operator can use this Bash example in an
unrecorded local terminal with the master key already injected securely.
Disable shell tracing and core dumps. Password input must be piped.
Do not place secrets in arguments, shell history, env files or log collectors.

```bash
set +x
ulimit -c 0
umask 077
read -r -p 'Admin email: ' mail
( read -rs -p 'Initial password: ' pw && printf '%s\n' "$pw" ) |
  botark-hub admin bootstrap --email "$mail" --data-dir "$DATA" --hub-id "$HUB" --storage-backend "$STORE"
unset mail
```

Start on loopback, sign in, change the initial password and verify
`auth/me` and `admin.bootstrap_completed` before enabling any other access.
Keep invite URLs and activation paths out of proxy logs and referrers.
Use a protected one-time delivery channel for temporary credentials.

`admin reset-password --user-id ID` returns a temporary password once and
revokes all sessions. The next login can only change the password or log out.

Take a consistent backup of the full store before first startup. Each backend also saves the encrypted v1 user snapshot as
`users-state.v1.<milliseconds>.bak` with mode 0600. SQLite adds metadata
columns in place. Duplicate ownership within a tenant stops migration for
manual review. Existing device sessions upgrade at refresh. For rollback,
stop the Hub and restore the whole matching backup in isolation. Reconcile
revocations before accepting traffic since an old backup can restore access.

### Client contract

Paths below are relative to `/api/hub/v1`. Send existing replay headers
`X-Hub-Timestamp` and `X-Hub-Nonce` on writes. Use the device bearer for
authenticated calls. Admin operations also require `device:manage`.

- `GET /auth/methods` and the `auth` object in health advertise
  `selfRegistrationEnabled=false`, `oauthProviders=[]`, and
  `registrationPolicy` (`invite_only` by default, or `closed`).
- `POST /admin/invites` accepts `role`, `targetEmail`, `expiresAtMs` or `expiresInHours`,
  `maxUses` (1–50, default 1) and `note`. The response contains the only
  copy of `inviteToken` (alias `token`). Preview via `GET /auth/invites/{token}` and activate via `POST /auth/invites/{token}/activate` for a JSON login session. List or revoke via `GET /admin/invites` and
  `DELETE /admin/invites/{inviteId}`. Use `GET` or `PATCH /admin/auth-policy`
  for policy. Only default-tenant admins can change the global policy.
- `POST /auth/register` takes `inviteToken`, `password`, and `email` or
  `username`. The invitation determines tenant and role. Matching a target
  email leaves `emailVerified=false`. Login accepts either identifier.
- `GET /admin/users` lists users. `POST /admin/users` returns a
  `temporaryPassword` for the supplied identity. Set `generateTemporaryPassword=false`
  for a pending account without a password. `POST /admin/users/{userId}/reset-password`
  issues a temporary password, revokes sessions and forces a password change. `PATCH /admin/users/{userId}`
  sets `role` or `status`. Use `POST /admin/users/{userId}/force-logout`
  to terminate sessions. `POST /auth/password/change` accepts
  `currentPassword` and `newPassword` and preserves only the requesting device.
- `POST /auth/pairing/challenges` limits `allowedScopes` to the current
  device. Use `POST /auth/logout` to revoke the current session.
- `GET /audit` returns the caller's events. `GET /admin/audit?offset=0&limit=50`
  reads the tenant's audit log newest first with a maximum page size of 200,
  filters `category`, `action`, `actorId`, `outcome` and returns `total` and `hasMore`.

### Synthetic verification

On Linux with Node 22+, Bash, OpenSSL and esbuild 0.28.2 installed, run from
the repository root. The test bundles the actual Web admin client in memory,
starts a temporary SQLite Hub and a loopback TLS proxy with a pinned test
certificate, and destroys their temporary store on exit.

```sh
export CARGO_BUILD_JOBS=2
cargo test --locked --manifest-path rust/botark-hub/Cargo.toml --test auth_governance_security
cargo build --locked --manifest-path rust/botark-hub/Cargo.toml
node scripts/verify-rhea-723-auth.mjs
```
