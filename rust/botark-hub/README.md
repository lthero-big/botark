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
BOTARK_HUB_BOOTSTRAP_TOKEN="<bootstrap-token-16+-chars>" \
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
