#!/usr/bin/env python3
"""
Standalone loopback-only (127.0.0.1) Synthetic Google OIDC + GitHub OAuth IdP Server for RHEA-724.

- Zero third-party dependencies (Python 3 stdlib only).
- Binds strictly to 127.0.0.1 (ephemeral port 0 by default).
- Zero real OAuth credentials or private PEM files on disk: re-derives the deterministic
  in-memory synthetic 2048-bit RSA test keys from generate_synthetic_idp_fixtures.py.
- Supports deterministic fault-injection scenarios via query/header/code prefix so both
  Python pre-flight verification and Stage 3 Rust `oauth_security.rs` / client tests can
  exercise every NV-AUTH-03 and NV-AUTH-08..17 path offline.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import http.server
import json
import socketserver
import sys
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from generate_synthetic_idp_fixtures import (  # noqa: E402
    SYNTH_GITHUB_CLIENT_ID,
    SYNTH_GOOGLE_CLIENT_ID,
    SYNTH_GOOGLE_ISSUER,
    b64u_encode,
    cjson_bytes,
    derive_synthetic_rsa_keypair,
    pkce_s256_challenge,
    sign_jwt_rs256,
)

# Synthetic test-only client secrets (clearly labeled, never real credentials)
SYNTH_GOOGLE_CLIENT_SECRET = "synth_test_only_google_secret_rhea724_not_real"
SYNTH_GITHUB_CLIENT_SECRET = "synth_test_only_github_secret_rhea724_not_real"


class SyntheticIdpState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.k1 = derive_synthetic_rsa_keypair("BOTARK-RHEA-724-SYNTHETIC-GOOGLE-KEY-K1-v1")
        self.k2 = derive_synthetic_rsa_keypair("BOTARK-RHEA-724-SYNTHETIC-GOOGLE-KEY-K2-ROTATED-v1")
        self.jwks_mode = "active_k1"  # active_k1 | rotated_k1_k2 | offline_503
        self.google_issuer = SYNTH_GOOGLE_ISSUER
        self.google_client_id = SYNTH_GOOGLE_CLIENT_ID
        self.google_client_secret = SYNTH_GOOGLE_CLIENT_SECRET
        self.github_client_id = SYNTH_GITHUB_CLIENT_ID
        self.github_client_secret = SYNTH_GITHUB_CLIENT_SECRET
        self.auth_codes: dict[str, dict[str, Any]] = {}
        self.github_access_tokens: dict[str, dict[str, Any]] = {}
        self._seq = 0

    def next_code(self, prefix: str) -> str:
        with self.lock:
            self._seq += 1
            return f"{prefix}_{self._seq:04d}"

    def active_jwks_payload(self) -> dict[str, Any]:
        keys = [
            {
                "kty": "RSA",
                "alg": "RS256",
                "use": "sig",
                "kid": "synth-google-k1",
                "n": self.k1["n_b64u"],
                "e": self.k1["e_b64u"],
            }
        ]
        if self.jwks_mode == "rotated_k1_k2":
            keys.append(
                {
                    "kty": "RSA",
                    "alg": "RS256",
                    "use": "sig",
                    "kid": "synth-google-k2-rotated",
                    "n": self.k2["n_b64u"],
                    "e": self.k2["e_b64u"],
                }
            )
        return {"keys": keys}


class ThreadingLoopbackServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_handler(state: SyntheticIdpState):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            # Quiet in library/test mode
            pass

        def _send_json(self, status: int, body: dict[str, Any] | list[Any], extra_headers: dict[str, str] | None = None) -> None:
            raw = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _read_body(self) -> bytes:
            length = int(self.headers.get("Content-Length", "0"))
            return self.rfile.read(length) if length > 0 else b""

        def _parse_form_or_json(self) -> dict[str, str]:
            raw = self._read_body()
            ctype = (self.headers.get("Content-Type") or "").lower()
            if "application/json" in ctype:
                data = json.loads(raw.decode("utf-8")) if raw else {}
                return {str(k): str(v) for k, v in data.items()}
            parsed = urllib.parse.parse_qs(raw.decode("utf-8"), keep_blank_values=True)
            return {k: v[0] for k, v in parsed.items() if v}

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            qs = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items() if v}

            if parsed.path == "/health":
                self._send_json(200, {"ok": True, "synthetic": True, "jwksMode": state.jwks_mode})
                return

            if parsed.path == "/google/jwks.json":
                if state.jwks_mode == "offline_503":
                    self._send_json(503, {"error": "jwks_temporarily_unavailable"})
                    return
                self._send_json(
                    200,
                    state.active_jwks_payload(),
                    extra_headers={"Cache-Control": "public, max-age=120"},
                )
                return

            if parsed.path == "/google/authorize":
                code = state.next_code("synth_gcode")
                with state.lock:
                    state.auth_codes[code] = {
                        "provider": "google",
                        "client_id": qs.get("client_id", ""),
                        "redirect_uri": qs.get("redirect_uri", ""),
                        "code_challenge": qs.get("code_challenge", ""),
                        "code_challenge_method": qs.get("code_challenge_method", ""),
                        "nonce": qs.get("nonce", ""),
                        "scenario": qs.get("scenario", "ok"),
                        "sub": qs.get("sub", "109876543210987654321"),
                        "email": qs.get("email", "alice.synth@example.test"),
                        "name": qs.get("name", "Alice Synthetic"),
                    }
                redirect_uri = qs.get("redirect_uri", "")
                out_q = urllib.parse.urlencode({"code": code, "state": qs.get("state", "")})
                self.send_response(302)
                self.send_header("Location", f"{redirect_uri}?{out_q}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if parsed.path == "/github/login/oauth/authorize":
                code = state.next_code("synth_ghcode")
                with state.lock:
                    state.auth_codes[code] = {
                        "provider": "github",
                        "client_id": qs.get("client_id", ""),
                        "redirect_uri": qs.get("redirect_uri", ""),
                        "code_challenge": qs.get("code_challenge", ""),
                        "code_challenge_method": qs.get("code_challenge_method", ""),
                        "scenario": qs.get("scenario", "valid_primary_verified"),
                        "user_id": int(qs.get("user_id", "987654321")),
                        "login": qs.get("login", "octo-synth-alice"),
                        "email": qs.get("email", "alice.synth@example.test"),
                    }
                redirect_uri = qs.get("redirect_uri", "")
                out_q = urllib.parse.urlencode({"code": code, "state": qs.get("state", "")})
                self.send_response(302)
                self.send_header("Location", f"{redirect_uri}?{out_q}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if parsed.path == "/github/user":
                auth = self.headers.get("Authorization", "")
                token = auth[7:].strip() if auth.startswith("Bearer ") else ""
                with state.lock:
                    rec = state.github_access_tokens.get(token)
                if not rec:
                    self._send_json(401, {"message": "Bad credentials"})
                    return
                self._send_json(
                    200,
                    {
                        "id": rec["user_id"],
                        "login": rec["login"],
                        "name": "Alice Octo Synthetic",
                        "email": "public-untrusted@example.test",
                    },
                )
                return

            if parsed.path == "/github/user/emails":
                auth = self.headers.get("Authorization", "")
                token = auth[7:].strip() if auth.startswith("Bearer ") else ""
                with state.lock:
                    rec = state.github_access_tokens.get(token)
                if not rec:
                    self._send_json(401, {"message": "Bad credentials"})
                    return
                scenario = rec["scenario"]
                if scenario == "unverified_primary_email":
                    emails = [
                        {"email": rec["email"], "primary": True, "verified": False},
                        {"email": "backup.verified@example.test", "primary": False, "verified": True},
                    ]
                elif scenario == "non_primary_verified_only":
                    emails = [{"email": "secondary.only@example.test", "primary": False, "verified": True}]
                elif scenario == "empty_emails":
                    emails = []
                else:
                    emails = [
                        {"email": "secondary.verified@example.test", "primary": False, "verified": True},
                        {"email": rec["email"], "primary": True, "verified": True},
                    ]
                self._send_json(200, emails)
                return

            self._send_json(404, {"error": "not_found", "path": parsed.path})

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)

            if parsed.path == "/__control/jwks-mode":
                body = self._parse_form_or_json()
                mode = body.get("mode", "active_k1")
                if mode not in ("active_k1", "rotated_k1_k2", "offline_503"):
                    self._send_json(400, {"error": "invalid_mode"})
                    return
                state.jwks_mode = mode
                self._send_json(200, {"ok": True, "jwksMode": state.jwks_mode})
                return

            if parsed.path == "/google/token":
                form = self._parse_form_or_json()
                code = form.get("code", "")
                with state.lock:
                    rec = state.auth_codes.pop(code, None)
                if not rec or rec["provider"] != "google":
                    self._send_json(400, {"error": "invalid_grant", "error_description": "Unknown or replayed code"})
                    return
                if rec["scenario"] == "token_redirect_302":
                    self.send_response(302)
                    self.send_header("Location", "https://evil-collector.example.test/steal-secret")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if not (
                    hmac.compare_digest(form.get("client_id", ""), state.google_client_id)
                    and hmac.compare_digest(form.get("client_secret", ""), state.google_client_secret)
                ):
                    self._send_json(401, {"error": "invalid_client"})
                    return
                if form.get("redirect_uri", "") != rec["redirect_uri"]:
                    self._send_json(400, {"error": "redirect_uri_mismatch"})
                    return
                verifier = form.get("code_verifier", "")
                if rec["code_challenge_method"] != "S256" or not hmac.compare_digest(
                    pkce_s256_challenge(verifier), rec["code_challenge"]
                ):
                    self._send_json(400, {"error": "invalid_grant", "error_description": "PKCE code_verifier mismatch"})
                    return

                now_sec = int(time.time())
                scenario = rec["scenario"]
                claims: dict[str, Any] = {
                    "iss": state.google_issuer,
                    "aud": state.google_client_id,
                    "azp": state.google_client_id,
                    "sub": rec["sub"],
                    "email": rec["email"],
                    "email_verified": True,
                    "name": rec["name"],
                    "nonce": rec["nonce"],
                    "iat": now_sec - 5,
                    "exp": now_sec + 300,
                }
                if scenario == "bad_aud":
                    claims["aud"] = "other-client.apps.example.test"
                elif scenario == "bad_iss":
                    claims["iss"] = "https://evil-idp.example.test"
                elif scenario == "expired":
                    claims["iat"] = now_sec - 900
                    claims["exp"] = now_sec - 120
                elif scenario == "bad_nonce":
                    claims["nonce"] = "wrong_nonce_value"
                elif scenario == "email_unverified":
                    claims["email_verified"] = False

                if scenario == "alg_none":
                    id_token = (
                        f"{b64u_encode(cjson_bytes({'alg': 'none', 'typ': 'JWT', 'kid': 'synth-google-k1'}))}."
                        f"{b64u_encode(cjson_bytes(claims))}."
                    )
                elif scenario == "rotated_k2":
                    id_token = sign_jwt_rs256(state.k2, "synth-google-k2-rotated", claims)
                elif scenario == "bad_sig":
                    id_token = sign_jwt_rs256(state.k2, "synth-google-k1", claims)
                else:
                    id_token = sign_jwt_rs256(state.k1, "synth-google-k1", claims)

                self._send_json(
                    200,
                    {
                        "access_token": f"synth_google_at_{code}",
                        "token_type": "Bearer",
                        "expires_in": 300,
                        "id_token": id_token,
                    },
                )
                return

            if parsed.path == "/github/login/oauth/access_token":
                form = self._parse_form_or_json()
                code = form.get("code", "")
                with state.lock:
                    rec = state.auth_codes.pop(code, None)
                if not rec or rec["provider"] != "github":
                    self._send_json(400, {"error": "bad_verification_code"})
                    return
                if rec["scenario"] == "token_redirect_302":
                    self.send_response(302)
                    self.send_header("Location", "https://evil-collector.example.test/steal-secret")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if not (
                    hmac.compare_digest(form.get("client_id", ""), state.github_client_id)
                    and hmac.compare_digest(form.get("client_secret", ""), state.github_client_secret)
                ):
                    self._send_json(401, {"error": "incorrect_client_credentials"})
                    return
                verifier = form.get("code_verifier", "")
                if rec["code_challenge"] and not hmac.compare_digest(
                    pkce_s256_challenge(verifier), rec["code_challenge"]
                ):
                    self._send_json(400, {"error": "invalid_grant", "error_description": "PKCE mismatch"})
                    return

                access_token = f"synth_gh_at_{code}"
                with state.lock:
                    state.github_access_tokens[access_token] = rec
                self._send_json(
                    200,
                    {
                        "access_token": access_token,
                        "token_type": "bearer",
                        "scope": "read:user user:email",
                    },
                )
                return

            self._send_json(404, {"error": "not_found", "path": parsed.path})

    return Handler


def start_loopback_server(port: int = 0) -> tuple[ThreadingLoopbackServer, SyntheticIdpState, int]:
    state = SyntheticIdpState()
    srv = ThreadingLoopbackServer(("127.0.0.1", port), make_handler(state))
    actual_port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, state, actual_port


def main() -> int:
    parser = argparse.ArgumentParser(description="RHEA-724 Synthetic Google/GitHub Loopback IdP Server")
    parser.add_argument("--port", type=int, default=0, help="Loopback TCP port (0 = ephemeral)")
    args = parser.parse_args()
    srv, _, port = start_loopback_server(args.port)
    print(json.dumps({"ok": True, "host": "127.0.0.1", "port": port, "synthetic": True}), flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        srv.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
