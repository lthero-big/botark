# BotArk 152 Isolated Test Hub Lab (`RHEA-650`)

> **Honest Scope Boundary**: This deployment is a **single-user isolated test server** backed by the TypeScript `hubPrototype` AES-256-GCM encrypted file store (`event-log.json`, `content-slots.json`, `security-state.json`, `users-state.json`). It is **not** a production multi-tenant server — production storage concurrency and formally authorized cloud-bot execution runtime align with `RHEA-630` (Rust Hub). All accounts and conversations here are **100% synthetic test fixtures** with **zero real provider credentials**.

---

## 1. Topology & Isolation Boundaries

- **Isolated Directory**: `/srv/botark-hub-lab/` (`chmod 0700`, `umask 0077`)
  - `app/`: self-contained copy of `src/main/hubPrototype/*`, `src/shared/hub/types.ts`, and `scripts/hub-lab/*` (zero dependency on Multica agent workspaces, zero `node_modules` required).
  - `data/`: `0600` AES-256-GCM encrypted state files (`event-log.json`, `content-slots.json`, `security-state.json`, `users-state.json`).
  - `backups/`: timestamped encrypted `.tar.gz` archives + `.sha256` manifests (never contains `env` / master key).
  - `logs/`: `hub-lab.log` & `hub-lab.err.log`.
  - `web-dist/`: drop-in hot-switch mount point for `RHEA-648` static Web build (`index.html` + assets).
  - `env`: `0600` file containing synthetic `BOTARK_HUB_MASTER_KEY`, `BOTARK_HUB_BOOTSTRAP_TOKEN`, and synthetic test seed account config.
- **Loopback-Only Listeners**:
  - `127.0.0.1:18841`: Hub Core (`UserAuthGatewayServer` wrapping `StandaloneHubServer` with zero edits to `httpServer.ts`).
  - `127.0.0.1:18842`: Same-origin reverse proxy + Web preview entry (`proxy.mjs`), forwarding `/api/hub/v1/*`, `/api/hub/v1/ws`, and `/ws/hub/v1` to `127.0.0.1:18841`.
- **Private Tailnet HTTPS Only**:
  - Exposed exclusively via `tailscale serve --bg --https=8443 http://127.0.0.1:18842` → `https://netcup-de.tail416d55.ts.net:8443`.
  - **Zero** new `0.0.0.0` public ports; existing `nginx:443` untouched.
- **Resource Cap**:
  - Runs directly on Node `v22.22.0 --experimental-strip-types --max-old-space-size=384` under `systemd` (`botark-hub-lab.service`, `MemoryMax=512M`).

---

## 2. BotArk Unified User Auth API (`/api/hub/v1/auth/*`, Pure JSON, `RHEA-630` Aligned)

Mutating endpoints require anti-replay headers (`X-Hub-Timestamp` + `X-Hub-Nonce`, persisted across restarts). URL query tokens (`?token=...`) are forbidden (`401 URL_TOKEN_FORBIDDEN`). ADR-002 `secretGuard` rejects any cookie/API key/PEM key (`422 SECRET_REJECTED`).

| Endpoint | Auth | Behavior |
|---|---|---|
| `GET /health` | None | Canonical handshake (`hubId`, `protocolVersion`, `minClientVersion`, `serverTimeMs`, `wsPath`), auth capabilities, live stats, and proxy `webDistMounted` flag. |
| `POST /api/hub/v1/auth/login` | Synthetic username + password | Timing-safe `scrypt` verification + brute-force rate limit (`429 RATE_LIMITED`). Issues short-lived device access token (`<= 15m`) + rotatable refresh token + handshake info. |
| `POST /api/hub/v1/auth/refresh` | Refresh token | Rotates access/refresh tokens; reuse of an old refresh token auto-revokes the device & disconnects live WS. |
| `GET /api/hub/v1/auth/me` | `Bearer <accessToken>` | Returns authenticated user profile, current device, and handshake metadata. |
| `GET /api/hub/v1/auth/devices` | `Bearer <accessToken>` | Lists only devices belonging to the caller's `(userId, tenantId)`. |
| `POST /api/hub/v1/auth/devices/:deviceId/revoke` | `Bearer <accessToken>` (`device:manage`) | Owner-only revocation; immediately pushes `session.revoked` and closes active WS (`4401`). |
| `POST /api/hub/v1/auth/logout` | `Bearer <accessToken>` | Revokes the current device session and terminates its live WS streams. |
| `POST /api/hub/v1/auth/register` | Bootstrap Bearer (unless self-reg enabled) | Creates a new synthetic user in encrypted `users-state.json`. |

---

## 3. Mounting `RHEA-648` Formal Web Bundle (Hot-Switch)

Until `RHEA-648` static assets are placed into `/srv/botark-hub-lab/web-dist/` (or another directory passed via `BOTARK_WEB_DIST` / `--web-dist`), `127.0.0.1:18842` serves an explicit diagnostic status page (`webDistMounted: false`).

To switch to the formal `RHEA-648` Web build with zero proxy edits:

```bash
cp -a <rhea-648-web-dist>/. /srv/botark-hub-lab/web-dist/
# Hot-detected automatically on the next request; verify via:
curl -s https://netcup-de.tail416d55.ts.net:8443/health | grep webDistMounted
```

---

## 4. Operations, Backup, Restore & Verification

```bash
# Service status & logs
systemctl status botark-hub-lab.service
tail -n 50 /srv/botark-hub-lab/logs/hub-lab.log

# Encrypted backup (never bundles master key / env)
/srv/botark-hub-lab/app/scripts/hub-lab/backup.sh

# Restore to an isolated verification directory + decrypt integrity check
/srv/botark-hub-lab/app/scripts/hub-lab/restore.sh \
  /srv/botark-hub-lab/backups/botark-hub-lab-<timestamp>.tar.gz \
  /tmp/botark-restore-check \
  --env-file /srv/botark-hub-lab/env

# Run unit tests (zero npm install required)
node --experimental-strip-types --test scripts/hub-lab/test-user-auth.mjs
node --experimental-strip-types --test scripts/test-hub-prototype.ts

# Run live E2E verification against Tailscale HTTPS
set -a && source /srv/botark-hub-lab/env && set +a
node --experimental-strip-types /srv/botark-hub-lab/app/scripts/hub-lab/verify.mjs \
  --url https://netcup-de.tail416d55.ts.net:8443

# Check / tear down Tailscale Serve
tailscale serve status
# To remove HTTPS serve binding:
# tailscale serve --https=8443 off
```
