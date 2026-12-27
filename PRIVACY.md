# Privacy & Network Audit (`lthero-big/botark`)

> **Code-verified baseline**: `lthero-big/botark` (`v0.27.0`, commit baseline `3cb7860`).
> Unlike desktop-only descriptions, this repository includes the **Electron desktop client & local execution node** (`src/`), the **optional self-hosted Rust Hub** (`rust/botark-hub/`), the **shared Web SPA** (`vite.web.config.mts`), and **native iOS / Android clients** (`ios/BotArk/`, `android/BotArk/`). Every claim below maps directly to source files in this repository and can be re-verified with the grep audit commands at the end of this document.

---

## 1. Architecture & Data Flow Boundaries

1. **Desktop Client (`src/main/`, `src/renderer/`)**: Runs locally on your device. Conversations with AI platforms go directly from your machine (or your configured per-account proxy) to each platform you explicitly connect.
2. **Optional Self-Hosted Rust Hub (`rust/botark-hub/`)**: Operated solely by you on your own host when cross-device sync or Web/mobile Hub access is desired. No BotArk-operated cloud backend exists.
3. **Desktop Local Execution Node (`src/main/desktopServer/localExecutionNode.ts`)**: Opt-in bridge that registers an explicit list of user-authorized bots (`exposedBotKeys`) with your configured Hub via `POST /api/hub/v1/nodes/status`. Desktop browser cookies, OS Keychain secrets, and unshared local files are **not** uploaded to the Hub by default.
4. **Shared Web SPA & Native Mobile Clients (`src/shared/mobileClient/`)**: Connect only to the Hub/endpoints you explicitly configure. The Web client enforces `hardwareKeystoreAvailable: false` (`src/shared/mobileClient/hubProfileManager.ts`) and refuses to persist long-term credentials or auto-cache sensitive private chat plaintext. Native iOS/Android clients enforce fail-closed OS Keychain / Android Keystore storage (`src/shared/mobileClient/sessionGuard.ts`).

---

## 2. Outbound Network Domain Inventory (Code-Verified)

BotArk makes **no** background connections to vendor telemetry servers. Outbound requests occur only for (a) AI platforms or optional integrations you explicitly configure, (b) your self-hosted Hub, or (c) GitHub release update checks.

### 2.1 AI Platform Connectors (Opt-In per Connected Account)

| Platform | Outbound Hosts / Origins | Source Reference |
| :--- | :--- | :--- |
| **Grok Bot** | `https://api2.cursor.sh`, `https://auth.grok.com`, `https://cursor.com`, `https://x.ai` | `src/main/grok/connectClient.ts`, `src/main/grok/grokSandAuth.ts`, `src/main/grok/grokLogin.ts`, `rust/botark-hub/src/connectors.rs` |
| **Meta Muse** | `https://muse.ai`, `wss://hatch.metaaivm.com` | `src/main/muse/`, `src/main/muse-native/` |
| **ChatGPT Dot** | `https://chatgpt.com`, `https://auth.openai.com`, `https://api.openai.com`, `wss://codex-cloud-backend.chatgpt.com` | `src/main/dot/` |
| **Google Antigravity** | `https://antigravity.google.com`, `https://aicode.clients6.google.com`, `https://accounts.google.com`, `https://accounts.youtube.com`, `https://www.google.com` | `src/main/antigravity/` |
| **Gemini Web** | `https://gemini.google.com`, `https://content-push.googleapis.com`, `https://accounts.google.com`, `https://accounts.youtube.com`, `https://www.google.com` | `src/main/gemini-web/`, `src/main/gemini-web/geminiWebAttachments.ts` |
| **Google Gemini (API Key)** | `https://generativelanguage.googleapis.com` (or user-configured Base URL) | `src/main/gemini/`, `rust/botark-hub/src/connectors.rs` |
| **Hark** | `https://app.hark.com` | `src/main/hark/` |
| **Cue (Manus)** | `https://cue.im`, `https://api.manus.im`, `https://api.manus.ai`, `wss://api.manus.im` | `src/main/cue/` |
| **Today** | `https://api.today.ai`, `https://auth.today.ai`, `https://today.ai` | `src/main/today/todayClient.ts` |
| **Orca** | `https://orca.dev` (invoked through local `orca` CLI when configured) | `src/main/orca/orcaClient.ts` |
| **Qwen (DashScope)** | `https://dashscope.aliyuncs.com`, `https://dashscope-intl.aliyuncs.com` | `src/main/qwen/`, `src/main/hubPrototype/cloudConnectorRuntime.ts`, `rust/botark-hub/src/connectors.rs` |
| **Doubao (Volcengine Ark)** | `https://ark.cn-beijing.volces.com` | `src/main/doubao/`, `src/main/hubPrototype/cloudConnectorRuntime.ts`, `rust/botark-hub/src/connectors.rs` |
| **Hermes** | User-configured gateway URL (default loopback `http://127.0.0.1:8642`) | `src/main/hermes/` |
| **DS Bot** | User-configured local endpoint (default `http://127.0.0.1:3080` or `http://127.0.0.1:8797/mcp`) or user-paired `wss://relay.dsbot.app` | `src/main/dsbot/`, `src/renderer/src/components/dsbot/DsBotConnectForm.tsx` |

### 2.2 Optional Integrations & Release Updates

| Feature | Outbound Hosts / Origins | Trigger & Source Reference |
| :--- | :--- | :--- |
| **Self-Hosted BotArk Hub** | User-configured loopback (`http://127.0.0.1:18741` / `18842` / `18851`) or HTTPS Hub origin | Only when user adds/connects a Hub profile (`src/main/desktopServer/hubTransport.ts`, `src/main/desktopServer/networkSecurity.ts`) |
| **Slack Socket Mode** | Slack Web API & Socket Mode WebSocket via `@slack/web-api` / `@slack/socket-mode` | Opt-in only when user supplies `xapp-` / `xoxb-` tokens (`src/main/slack/slackIpc.ts`) |
| **Bitwarden Vault** | `https://vault.bitwarden.com` (or self-hosted Bitwarden URL) | Opt-in only when user configures Bitwarden credential provider (`src/main/credentials/bitwardenProvider.ts`) |
| **External MCP / Multica MCP** | User-configured MCP server URLs only (SSRF private-IP guard in Hub) | Opt-in only (`src/main/mcp/`, `rust/botark-hub/src/connectors.rs`, `rust/botark-hub/src/security.rs`) |
| **Cloudflare Tunnel (`cloudflared`)** | `https://<ephemeral>.trycloudflare.com` or user's named Cloudflare tunnel | Opt-in manual action when user enables a tunnel for Dispatch MCP or Workspace Portal (`src/main/mcp/cloudflaredTunnel.ts`, `src/main/mcp/workspacePortal.ts`) |
| **Desktop Update Check** | `https://api.github.com/repos/qybaihe/botark/releases/latest`, `https://github.com/qybaihe/botark/releases/...` | Desktop release check (`src/main/updater.ts`, `src/main/updateCheck.ts`) |

---

## 3. Listening Ports & Bind Boundaries

All listeners default to **loopback-only (`127.0.0.1`)** except the opt-in LAN Mobile Sync server and explicit operator-configured PeerSync / Hub non-loopback overrides.

| Component | Default Bind / Port | Exposure & Security Boundary | Source Reference |
| :--- | :--- | :--- | :--- |
| **Standalone Rust Hub (`botark-hub`)** | `127.0.0.1:18851` (+ optional `--web-port`, e.g. `18852`) | **Fail-closed**: `assert_safe_bind_policy` rejects any non-loopback host (`TLS_REQUIRED`) unless `--allow-non-loopback` is explicitly passed. Forbids URL query tokens (`?token=`, `?api_key=`, `?ws_ticket=` → `401 URL_TOKEN_FORBIDDEN`), enforces strict CORS allowlist (never `*` or `null`), 64-wide replay bitmap, and 60s nonce replay guard. | `rust/botark-hub/src/main.rs:442,462`, `rust/botark-hub/src/security.rs:34-90` |
| **Workspace Portal** | `127.0.0.1:0` (ephemeral) | Loopback-only (`PORTAL_HOST = '127.0.0.1'`); blocks sensitive key files and `.git`; every write requires an Electron human-approval dialog; auto-closes after 15 min idle, workspace change, or app quit. | `src/main/mcp/workspacePortal.ts:40,660` |
| **Local MCP Hub** | `127.0.0.1:0` | Loopback-only local MCP loopback bridge. | `src/main/mcp/hub.ts:1184` |
| **Dispatch MCP Server** | `127.0.0.1:0` | Loopback-only by default; bearer token stored as SHA-256 hash; public tunnel is off unless explicitly started by the user. | `src/main/mcp/dispatchServer.ts:410,1583` |
| **External Bridge MCP Server** | `127.0.0.1:0` | Loopback-only by default (`LOOPBACK_HOST`). | `src/main/mcp/externalBridge/server.ts:307,1638` |
| **Friend Network MCP Tools** | `127.0.0.1:0` | Loopback-only by default (`LOOPBACK_HOST`). | `src/main/mcp/friendNetworkTools.ts:442,524` |
| **Local Proxy Bridge** | `127.0.0.1:0` | Loopback-only local proxy bridge for per-account fail-closed proxying. | `src/main/localProxyBridge.ts:363` |
| **Today OAuth Callback** | `127.0.0.1:0` | Ephemeral loopback OAuth redirect receiver during sign-in. | `src/main/today/todayClient.ts:760` |
| **TS Hub Prototype / Cloud Connector Runtime / Grok Routine Callback** | `127.0.0.1:0` | Loopback default; fail-closed `TLS_REQUIRED` (`TLSv1.3`) for any non-loopback bind; SSRF IP blocklist on outbound connector/webhook URLs. | `src/main/hubPrototype/httpServer.ts:298,411`, `src/main/hubPrototype/cloudConnectorRuntime.ts:3218,3281`, `src/main/hubPrototype/grokRoutineBridge.ts:2333` |
| **PeerSync Relay** | `127.0.0.1` (default) | Loopback default unless operator explicitly configures host/port. | `src/main/peersync/relay/server.ts:80,441` |
| **Legacy LAN Mobile Sync** | `0.0.0.0:19472` (fallback `0`) | **Opt-in only** (stopped unless user enables LAN Mobile Sync); requires one-time QR pairing and AES-256-GCM transport encryption (`mobileSyncCrypto.ts`). | `src/main/mobileSync/mobileSyncServer.ts:91,580` |
| **Desktop PeerSync Listener** | Opt-in configured host/port | Disabled unless user enables PeerSync; uses authenticated peer handshakes and identity keys. | `src/main/peersync/service.ts:2030` |

**Desktop Renderer Network Hardening (`src/main/desktopServer/networkSecurity.ts`)**:
- Injects a dynamic `Content-Security-Policy` response header scoped exclusively to `'self'` plus registered Hub origins.
- Installs a fail-closed `certificate-error` handler (`callback(false)`): TLS certificate verification errors are **never** bypassed.

---

## 4. At-Rest Encrypted Storage, Credential Isolation & Access Control

### 4.1 Electron Desktop Local Storage
- **OS Keychain Encryption (`src/main/securityVault.ts`, `src/main/safeStorageGuard.ts`)**: Account tokens, API keys, proxy credentials, MCP `env`/`headers` secrets, Slack tokens, Hermes keys, and DS Bot credentials are encrypted via Electron `safeStorage` (macOS Keychain / Windows DPAPI / Linux Secret Service) and written with owner-only `0o600` file permissions.
- **Fail-Closed Plaintext Rejection**: If `safeStorage` is unavailable or Linux falls back to the fixed-key `basic_text` backend, `isSafeStorageEncryptionAvailable` / `rejectLinuxBasicTextBackend` rejects writes instead of falling back to plaintext on disk.
- **Account Partition & Proxy Isolation (`src/main/webContentsViewManager.ts`)**: Each platform account runs in its own Chromium `persist:<accountId>` partition with `contextIsolation: true` and `sandbox: true`. Optional per-account `HTTP`/`SOCKS5` proxies fail closed if credentials cannot be decrypted.
- **Credential Vault & Human Approval Broker (`src/main/credentials/`)**: Supports local Argon2-derived vaults, KeePass KDBX, and opt-in Bitwarden with domain policy checks (`domainPolicy.ts`), per-request approvals (`credentialApprovals.ts`), and an audit log (`credentialAuditLog.ts`).

### 4.2 Standalone Rust Hub (`rust/botark-hub/`)
- **At-Rest Envelope Encryption (`rust/botark-hub/src/crypto.rs`, `rust/botark-hub/src/storage/`)**: Both `encrypted-files` and `sqlite` storage backends encrypt state at rest using `botark-hub-enc-v1` (`AES-256-GCM`, 12-byte IV + ciphertext + 16-byte GCM tag) and attachments using `botark-hub-att-v1`, keyed by a 32-byte base64url master key held in `Zeroizing<[u8; 32]>`.
- **Trust Zone 2B Connector Vault**: Cloud connector credentials (when explicitly configured on the Hub) are encrypted with per-connector DEKs derived via HKDF-SHA256 (`salt = hubId`, `info = "botark-tz2b-vault-v1"`) and bound with AAD (`botark-tz2b-v1|...`).
- **Password & Sync Integrity**: User passwords use `scrypt` (`N=16384, r=8, p=1`, 64-byte derived key) with constant-time verification; sync envelopes and principal/scope-bound cursors are signed with HMAC-SHA256.
- **Secret Leak Prevention & Access Control (`rust/botark-hub/src/security.rs`, `rust/botark-hub/src/hub_state.rs`)**: `assert_no_secrets` and `redact_secrets_in_text` guard against accidental secret persistence/logging; every conversation, room, attachment, delegation, and node endpoint enforces per-principal authorization before projecting state.

---

## 5. Zero-Telemetry Verification

BotArk ships **zero** analytics, crash-reporting, or behavioral telemetry SDKs:
- No `sentry`, `posthog`, `mixpanel`, `amplitude`, `segment`, `google-analytics`/`gtag`, `datadog`, `bugsnag`, `plausible`, `umami`, `matomo`, `appinsights`, or Electron `crashReporter` exists in `package.json`, `rust/botark-hub/Cargo.toml`, `src/`, or `rust/botark-hub/src/`.
- The three internal occurrences of the word `telemetry` in non-test source files are strictly local/non-networked:
  1. `src/shared/hub/types.ts` & `src/shared/hub/contextCompiler.ts`: local in-memory warning flag when prompt constraints exceed token budget.
  2. `src/main/grok/grokTranscriptDecoder.ts`: comment documenting that upstream Grok voice-call telemetry frames are skipped during transcript decoding.
  3. `src/main/miniapps/store.ts`: local-only disk record of miniapp call metadata (never transmitted externally).

---

## 6. Reproducible Grep Audit Commands

Run the following commands from the repository root (`lthero-big/botark`) to independently verify every claim above against the live source tree:

### 6.1 Verify Zero Telemetry / Analytics SDKs

```bash
grep -rniE "@sentry|sentry\.io|\bposthog\b|\bmixpanel\b|\bamplitude\b|segment\.io|google-analytics|gtag\(|crashReporter|\bdatadog\b|\bbugsnag\b|plausible\.io|\bumami\b|\bmatomo\b|\bappinsights\b" \
  package.json rust/botark-hub/Cargo.toml src/ rust/botark-hub/src/ \
  --exclude="*.test.*" --exclude="*.spec.*" || echo "OK: 0 telemetry SDK matches"
```

### 6.2 Audit All Non-Test Outbound HTTP(S)/WS(S) Hosts

```bash
grep -rohE "(https?|wss?)://[a-zA-Z0-9._:-]+" src/main/ rust/botark-hub/src/ \
  --exclude="*.test.*" --exclude="*.spec.*" | sort -u
```

### 6.3 Audit All Network Listener Bindings (`listen` / `TcpListener::bind` / `WebSocketServer`)

```bash
grep -rnE "\.listen\(|TcpListener::bind|WebSocketServer\(" src/main/ rust/botark-hub/src/ \
  --exclude="*.test.*" --exclude="*.spec.*"
```

### 6.4 Verify Desktop Fail-Closed Keychain (`safeStorage`) & Linux `basic_text` Rejection

```bash
grep -rnE "isLinuxBasicTextBackend|rejectLinuxBasicTextBackend|chmodSync\(.*0o600\)" \
  src/main/ --exclude="*.test.*"
```

### 6.5 Verify Desktop Fail-Closed TLS Certificate Verification (No Certificate Bypass)

```bash
grep -rnE "certificate-error|rejectUnauthorized:\s*false" src/main/ \
  --exclude="*.test.*" --exclude="*.spec.*"
```

### 6.6 Verify Rust Hub Encryption, Loopback Bind Guard & URL Token Prohibition

```bash
grep -rnE "ENVELOPE_FORMAT_V1|TZ2B_HKDF_INFO|assert_safe_bind_policy|assert_no_url_query_token|assert_no_secrets" \
  rust/botark-hub/src/
```
