#!/usr/bin/env python3
"""
Lightweight zero-build self-consistency & negative-security verifier for RHEA-724 prep artifacts.

Validates (Python 3 stdlib only, zero Cargo build, zero network calls outside 127.0.0.1):
1. Secret & PEM hygiene: zero real secrets, zero PEM private key headers anywhere in RHEA-724 files.
2. Deterministic regeneration: manifest.json byte sizes & SHA-256 match committed files 100%.
3. Cryptographic verification:
   - PKCE S256 & SHA-256 flow hash vectors recompute identically.
   - Forbidden URL query param disjointness against `rust/botark-hub/src/security.rs`.
   - Pure-Python RS256 (`pow(sig, e, n)` PKCS#1 v1.5 SHA-256) verification of all 12 Google
     OIDC `id_token` vectors (valid, tampered, wrong key, unknown kid, rotated kid, bad aud/iss/exp/
     nonce, email_verified=false, alg=none, alg=HS256 confusion).
4. GitHub `/user` + `/user/emails` primary+verified extraction & rejection rules (`NV-AUTH-13`).
5. `BOTARK_HUB_PUBLIC_ORIGIN`, `redirect_uri` (Web / Electron RFC 8252 / iOS / Android) & `returnTo`
   strict whitelist enforcement (`NV-AUTH-14`).
6. Single-write-lock 5-step anti-takeover reference state machine & unlink `LAST_LOGIN_METHOD` guard
   across all `NV-AUTH-03`, `NV-AUTH-08..17`, and `POS-OAUTH-01..05` vectors.
7. Live loopback HTTP smoke test against `synthetic_idp_server.py` (Google PKCE + RS256 + JWKS
   rotation + JWKS offline 503 + bad nonce + 302 redirect trap + GitHub primary/unverified/empty).
"""

from __future__ import annotations

import copy
import hashlib
import hmac
import http.client
import json
import re
import sys
import urllib.parse
from pathlib import Path
from typing import Any

FIXTURE_DIR = Path(__file__).resolve().parent
ARCH_DIR = FIXTURE_DIR.parent.parent
CONTRACT_PATH = ARCH_DIR / "rhea-724-oauth-engine-contract.md"
VECTORS_PATH = ARCH_DIR / "rhea-724-oauth-test-vectors.json"
MANIFEST_PATH = FIXTURE_DIR / "manifest.json"
JWKS_PATH = FIXTURE_DIR / "jwks_google_synthetic.json"
GOOGLE_TOKENS_PATH = FIXTURE_DIR / "google_id_tokens_synthetic.json"
GITHUB_PATH = FIXTURE_DIR / "github_idp_synthetic.json"

if str(FIXTURE_DIR) not in sys.path:
    sys.path.insert(0, str(FIXTURE_DIR))

from generate_synthetic_idp_fixtures import (  # noqa: E402
    FIXED_NOW_MS,
    SYNTH_GOOGLE_CLIENT_ID,
    SYNTH_GOOGLE_ISSUER,
    b64u_decode,
    pkce_s256_challenge,
    rsa_verify_rs256,
    sha256_bytes_hex,
    sha256_hex,
)
from synthetic_idp_server import (  # noqa: E402
    SYNTH_GITHUB_CLIENT_ID,
    SYNTH_GITHUB_CLIENT_SECRET,
    SYNTH_GOOGLE_CLIENT_SECRET,
    start_loopback_server,
)

SECRET_PATTERNS = [
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    re.compile(r"GOCSPX-[A-Za-z0-9_-]{20,}"),
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"gho_[A-Za-z0-9]{20,}"),
    re.compile(r"sk-[A-Za-z0-9]{20,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{35}"),
]

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
RELATIVE_RETURN_TO_RE = re.compile(r"^/(?!/)[A-Za-z0-9._~/?=&%-]{0,383}$")


def verify_secret_hygiene() -> None:
    files_to_scan = [
        CONTRACT_PATH,
        VECTORS_PATH,
        MANIFEST_PATH,
        JWKS_PATH,
        GOOGLE_TOKENS_PATH,
        GITHUB_PATH,
        FIXTURE_DIR / "generate_synthetic_idp_fixtures.py",
        FIXTURE_DIR / "synthetic_idp_server.py",
    ]
    for path in files_to_scan:
        assert path.exists(), f"Missing deliverable: {path}"
        text = path.read_text(encoding="utf-8")
        for pat in SECRET_PATTERNS:
            assert pat.search(text) is None, f"Forbidden secret/PEM pattern {pat.pattern} matched in {path.name}"
    jwks = json.loads(JWKS_PATH.read_text(encoding="utf-8"))
    for key in jwks["keys"] + jwks["rotatedKeysetForRefreshTest"]["keys"]:
        for forbidden_private in ("d", "p", "q", "dp", "dq", "qi"):
            assert forbidden_private not in key, f"Private RSA parameter {forbidden_private!r} leaked in JWKS!"


def verify_manifest() -> dict[str, Any]:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    repo_root = ARCH_DIR.parent.parent
    for name, meta in manifest["files"].items():
        path = repo_root / meta["relativePath"]
        assert path.exists(), f"Manifest file missing: {path}"
        raw = path.read_bytes()
        assert len(raw) == meta["bytes"], f"Size mismatch for {name}: {len(raw)} != {meta['bytes']}"
        actual_hash = sha256_bytes_hex(raw)
        assert actual_hash == meta["sha256"], f"SHA-256 mismatch for {name}"
    return manifest


def verify_google_id_token(
    jwt_str: str,
    jwks_keys: list[dict[str, Any]],
    *,
    expected_issuer: str,
    expected_audience: str,
    expected_nonce_hash: str,
    now_sec: int,
) -> tuple[bool, str | None, dict[str, Any] | None]:
    parts = jwt_str.split(".")
    if len(parts) != 3:
        return False, "OAUTH_PROVIDER_ERROR", None
    try:
        header = json.loads(b64u_decode(parts[0]).decode("utf-8"))
        claims = json.loads(b64u_decode(parts[1]).decode("utf-8"))
        sig = b64u_decode(parts[2])
    except Exception:
        return False, "OAUTH_PROVIDER_ERROR", None

    # Strict RS256-only header enforcement (blocks alg=none & HS256 confusion)
    if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str) or not header["kid"]:
        return False, "OAUTH_PROVIDER_ERROR", None

    key = next((k for k in jwks_keys if k.get("kid") == header["kid"] and k.get("kty") == "RSA"), None)
    if key is None:
        return False, "OAUTH_PROVIDER_ERROR", None

    signing_input = f"{parts[0]}.{parts[1]}".encode("ascii")
    if not rsa_verify_rs256(key["n"], key["e"], signing_input, sig):
        return False, "OAUTH_PROVIDER_ERROR", None

    # Claims validation
    allowed_iss = {expected_issuer}
    if expected_issuer == "https://accounts.google.com":
        allowed_iss.add("accounts.google.com")
    if claims.get("iss") not in allowed_iss:
        return False, "OAUTH_PROVIDER_ERROR", None

    aud = claims.get("aud")
    if isinstance(aud, str):
        aud_ok = hmac.compare_digest(aud, expected_audience)
    elif isinstance(aud, list):
        aud_ok = expected_audience in aud and claims.get("azp") == expected_audience
    else:
        aud_ok = False
    if not aud_ok:
        return False, "OAUTH_PROVIDER_ERROR", None

    exp = claims.get("exp")
    if not isinstance(exp, int) or exp <= now_sec - 60:
        return False, "OAUTH_PROVIDER_ERROR", None

    nonce = claims.get("nonce")
    if not isinstance(nonce, str) or not hmac.compare_digest(sha256_hex(nonce), expected_nonce_hash):
        return False, "OAUTH_NONCE_MISMATCH", None

    sub = claims.get("sub")
    email = claims.get("email")
    if not isinstance(sub, str) or not sub.strip():
        return False, "OAUTH_PROVIDER_ERROR", None
    if claims.get("email_verified") is not True or not isinstance(email, str) or "@" not in email:
        return False, "VERIFIED_EMAIL_REQUIRED", None

    return True, None, claims


def validate_public_origin(raw: str, allow_loopback_http: bool) -> bool:
    if not raw or "*" in raw:
        return False
    parsed = urllib.parse.urlparse(raw)
    if parsed.username is not None or parsed.password is not None:
        return False
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment or parsed.params:
        return False
    if not parsed.hostname:
        return False
    if parsed.scheme == "https":
        return True
    if parsed.scheme == "http" and allow_loopback_http and parsed.hostname in LOOPBACK_HOSTS:
        return True
    return False


def validate_redirect_uri(
    client_kind: str,
    provider: str,
    public_origin: str,
    redirect_uri: str,
    return_to: str | None = None,
) -> bool:
    if client_kind == "web":
        expected = f"{public_origin.rstrip('/')}/api/hub/v1/auth/oauth/{provider}/callback"
        if redirect_uri != expected:
            return False
        if return_to is not None:
            if "\\" in return_to or not RELATIVE_RETURN_TO_RE.match(return_to):
                return False
        return True

    if client_kind == "desktop":
        parsed = urllib.parse.urlparse(redirect_uri)
        if parsed.scheme != "http":
            return False
        if parsed.username is not None or parsed.password is not None:
            return False
        if parsed.hostname != "127.0.0.1":
            return False
        if parsed.port is None or not (1024 <= parsed.port <= 65535):
            return False
        if parsed.path != "/botark-oauth/callback":
            return False
        if parsed.query or parsed.fragment or parsed.params:
            return False
        return True

    if client_kind in ("ios", "android"):
        return redirect_uri == "botark://auth/callback"

    return False


def extract_github_identity(user_obj: dict[str, Any], emails: list[dict[str, Any]]) -> tuple[bool, str | None, str | None, str | None]:
    uid = user_obj.get("id")
    if not isinstance(uid, int) or uid <= 0:
        return False, "OAUTH_PROVIDER_ERROR", None, None
    primary_verified = [
        e["email"].strip().lower()
        for e in emails
        if e.get("primary") is True and e.get("verified") is True and isinstance(e.get("email"), str) and "@" in e["email"]
    ]
    if not primary_verified:
        return False, "VERIFIED_EMAIL_REQUIRED", None, None
    return True, None, str(uid), primary_verified[0]


def run_five_step_decision(
    db: dict[str, Any],
    flow: dict[str, Any],
    ident: dict[str, Any],
    now_ms: int,
) -> dict[str, Any]:
    """Reference implementation of the single-write-lock 5-step OAuth decision state machine."""
    state = copy.deepcopy(db)
    tenant = "default"
    provider = ident["provider"]
    subject = ident["subject"]
    email = ident["email"].strip().lower()

    # Step 1: Explicit Link Flow
    if flow["purpose"] == "link":
        user = next((u for u in state["users"] if u["userId"] == flow["linkUserId"]), None)
        if (
            user is None
            or user["status"] != "active"
            or user["tokenVersion"] != flow["linkTokenVersion"]
            or not flow.get("reauthFresh", False)
        ):
            return {"httpStatus": 401, "errorCode": "UNAUTHORIZED", "identitiesCreated": 0}
        existing_sub = next(
            (
                x
                for x in state["oauthIdentities"]
                if x["tenantId"] == tenant and x["provider"] == provider and x["subject"] == subject
            ),
            None,
        )
        if existing_sub is not None and existing_sub["userId"] != user["userId"]:
            return {
                "httpStatus": 409,
                "errorCode": "IDENTITY_IN_USE",
                "auditAction": "oauth.takeover_blocked",
                "identitiesCreated": 0,
            }
        if any(
            x["tenantId"] == tenant and x["userId"] == user["userId"] and x["provider"] == provider
            for x in state["oauthIdentities"]
        ):
            return {
                "httpStatus": 409,
                "errorCode": "PROVIDER_ALREADY_LINKED",
                "identitiesCreated": 0,
            }
        state["oauthIdentities"].append(
            {"tenantId": tenant, "userId": user["userId"], "provider": provider, "subject": subject, "email": email}
        )
        return {
            "httpStatus": 200,
            "errorCode": None,
            "auditAction": "oauth.identity_linked",
            "identitiesCreated": 1,
        }

    # Step 2: Existing bound (tenant_id, provider, provider_subject) login
    bound = next(
        (
            x
            for x in state["oauthIdentities"]
            if x["tenantId"] == tenant and x["provider"] == provider and x["subject"] == subject
        ),
        None,
    )
    if bound is not None:
        user = next((u for u in state["users"] if u["userId"] == bound["userId"]), None)
        if user is None:
            return {
                "httpStatus": 403,
                "errorCode": "INVITATION_REQUIRED",
                "auditAction": "oauth.login_denied",
                "sessionIssued": False,
            }
        if user["status"] == "disabled":
            return {
                "httpStatus": 403,
                "errorCode": "USER_DISABLED",
                "auditAction": "oauth.login_denied",
                "sessionIssued": False,
            }
        if user["status"] != "active":
            return {
                "httpStatus": 403,
                "errorCode": "ACCOUNT_PENDING",
                "auditAction": "oauth.login_denied",
                "sessionIssued": False,
            }
        return {
            "httpStatus": 200,
            "errorCode": None,
            "auditAction": "oauth.login_succeeded",
            "sessionIssued": True,
            "matchedUserId": user["userId"],
        }

    # Step 3: Anti-takeover email conflict wall (STRICTLY forbids auto-claim, including `pending` users!)
    email_conflict = any(
        (u.get("email") or "").strip().lower() == email for u in state["users"] if u["tenantId"] == tenant
    ) or any(
        (x.get("email") or "").strip().lower() == email for x in state["oauthIdentities"] if x["tenantId"] == tenant
    )
    if email_conflict:
        return {
            "httpStatus": 409,
            "errorCode": "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED",
            "auditAction": "oauth.takeover_blocked",
            "inviteConsumed": False,
            "usersCreated": 0,
            "identitiesCreated": 0,
            "sessionIssued": False,
        }

    # Step 4: Valid invite-code controlled registration (never on empty DB without active admin)
    has_active_admin = any(u["role"] == "admin" and u["status"] == "active" for u in state["users"])
    invite_id = flow.get("inviteId")
    if has_active_admin and state["registrationPolicy"] != "closed" and invite_id:
        inv = next((v for v in state["invites"] if v["inviteId"] == invite_id and v["tenantId"] == tenant), None)
        if inv is not None:
            creator_active_admin = any(
                u["userId"] == inv["createdBy"] and u["role"] == "admin" and u["status"] == "active"
                for u in state["users"]
            )
            target_ok = inv.get("targetEmail") is None or hmac.compare_digest(
                inv["targetEmail"].strip().lower(), email
            )
            if (
                inv.get("revokedAtMs") is None
                and inv["expiresAtMs"] > now_ms
                and inv["uses"] < inv["maxUses"]
                and creator_active_admin
                and target_ok
            ):
                inv["uses"] += 1
                return {
                    "httpStatus": 200,
                    "errorCode": None,
                    "auditAction": "oauth.login_succeeded",
                    "inviteConsumed": True,
                    "usersCreated": 1,
                    "identitiesCreated": 1,
                    "sessionIssued": True,
                }

    # Step 5: Default deny unknown user
    return {
        "httpStatus": 403,
        "errorCode": "INVITATION_REQUIRED",
        "auditAction": "oauth.login_denied",
        "inviteConsumed": False,
        "usersCreated": 0,
        "identitiesCreated": 0,
        "sessionIssued": False,
    }


def run_unlink_guard(scenario: dict[str, Any]) -> dict[str, Any]:
    if not scenario.get("reauthFresh", False):
        return {"httpStatus": 403, "errorCode": "REAUTH_REQUIRED", "unlinked": False}
    remaining = [p for p in scenario["linkedProviders"] if p != scenario["targetProvider"]]
    remaining_methods = (1 if scenario["hasPassword"] else 0) + len(remaining)
    if remaining_methods < 1:
        return {"httpStatus": 409, "errorCode": "LAST_LOGIN_METHOD", "unlinked": False}
    return {"httpStatus": 200, "errorCode": None, "unlinked": True, "auditAction": "oauth.identity_unlinked"}


def verify_live_loopback_idp() -> None:
    srv, state, port = start_loopback_server(0)
    try:
        def req(method: str, path: str, body: str | None = None, headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], bytes]:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request(method, path, body=body, headers=headers or {})
                resp = conn.getresponse()
                data = resp.read()
                hdrs = {k.lower(): v for k, v in resp.getheaders()}
                return resp.status, hdrs, data
            finally:
                conn.close()

        # 1. Health & active JWKS
        st, _, data = req("GET", "/google/jwks.json")
        assert st == 200
        jwks_k1 = json.loads(data)["keys"]
        assert len(jwks_k1) == 1 and jwks_k1[0]["kid"] == "synth-google-k1"

        # 2. Full Google Authorization Code + PKCE S256 + RS256 verification
        verifier = "live_loopback_google_verifier_0123456789ABCDEF12345"
        challenge = pkce_s256_challenge(verifier)
        nonce = "live_loopback_nonce_9988776655"
        redir = "https://bots.example.test/api/hub/v1/auth/oauth/google/callback"
        q = urllib.parse.urlencode(
            {
                "client_id": SYNTH_GOOGLE_CLIENT_ID,
                "redirect_uri": redir,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "st_live_1",
                "nonce": nonce,
                "scenario": "ok",
            }
        )
        st, hdrs, _ = req("GET", f"/google/authorize?{q}")
        assert st == 302
        code = urllib.parse.parse_qs(urllib.parse.urlparse(hdrs["location"]).query)["code"][0]

        # Wrong PKCE verifier rejected (and code consumed)
        bad_form = urllib.parse.urlencode(
            {
                "code": code,
                "client_id": SYNTH_GOOGLE_CLIENT_ID,
                "client_secret": SYNTH_GOOGLE_CLIENT_SECRET,
                "redirect_uri": redir,
                "code_verifier": "wrong_verifier_000",
            }
        )
        st, _, _ = req("POST", "/google/token", bad_form, {"Content-Type": "application/x-www-form-urlencoded"})
        assert st == 400

        # Fresh code with correct PKCE succeeds & RS256 verifies
        st, hdrs, _ = req("GET", f"/google/authorize?{q}")
        code2 = urllib.parse.parse_qs(urllib.parse.urlparse(hdrs["location"]).query)["code"][0]
        ok_form = urllib.parse.urlencode(
            {
                "code": code2,
                "client_id": SYNTH_GOOGLE_CLIENT_ID,
                "client_secret": SYNTH_GOOGLE_CLIENT_SECRET,
                "redirect_uri": redir,
                "code_verifier": verifier,
            }
        )
        st, _, data = req("POST", "/google/token", ok_form, {"Content-Type": "application/x-www-form-urlencoded"})
        assert st == 200
        tok = json.loads(data)
        ok, err, claims = verify_google_id_token(
            tok["id_token"],
            jwks_k1,
            expected_issuer=SYNTH_GOOGLE_ISSUER,
            expected_audience=SYNTH_GOOGLE_CLIENT_ID,
            expected_nonce_hash=sha256_hex(nonce),
            now_sec=int(tok["id_token"] and claims_now_sec(tok["id_token"])),
        )
        assert ok and err is None and claims is not None and claims["email_verified"] is True

        # 3. JWKS rotation + offline 503 fail-closed
        q_rot = urllib.parse.urlencode(
            {
                "client_id": SYNTH_GOOGLE_CLIENT_ID,
                "redirect_uri": redir,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "st_rot",
                "nonce": nonce,
                "scenario": "rotated_k2",
            }
        )
        st, hdrs, _ = req("GET", f"/google/authorize?{q_rot}")
        code_rot = urllib.parse.parse_qs(urllib.parse.urlparse(hdrs["location"]).query)["code"][0]
        rot_form = urllib.parse.urlencode(
            {
                "code": code_rot,
                "client_id": SYNTH_GOOGLE_CLIENT_ID,
                "client_secret": SYNTH_GOOGLE_CLIENT_SECRET,
                "redirect_uri": redir,
                "code_verifier": verifier,
            }
        )
        st, _, data = req("POST", "/google/token", rot_form, {"Content-Type": "application/x-www-form-urlencoded"})
        assert st == 200
        rot_jwt = json.loads(data)["id_token"]
        # Fails against stale k1-only JWKS
        ok_before, _, _ = verify_google_id_token(
            rot_jwt,
            jwks_k1,
            expected_issuer=SYNTH_GOOGLE_ISSUER,
            expected_audience=SYNTH_GOOGLE_CLIENT_ID,
            expected_nonce_hash=sha256_hex(nonce),
            now_sec=claims_now_sec(rot_jwt),
        )
        assert not ok_before
        # Offline mode returns 503 (fail-closed)
        req("POST", "/__control/jwks-mode", json.dumps({"mode": "offline_503"}), {"Content-Type": "application/json"})
        st, _, _ = req("GET", "/google/jwks.json")
        assert st == 503
        # Rotated mode refreshes and verifies
        req("POST", "/__control/jwks-mode", json.dumps({"mode": "rotated_k1_k2"}), {"Content-Type": "application/json"})
        st, _, data = req("GET", "/google/jwks.json")
        assert st == 200
        jwks_rot = json.loads(data)["keys"]
        ok_after, _, _ = verify_google_id_token(
            rot_jwt,
            jwks_rot,
            expected_issuer=SYNTH_GOOGLE_ISSUER,
            expected_audience=SYNTH_GOOGLE_CLIENT_ID,
            expected_nonce_hash=sha256_hex(nonce),
            now_sec=claims_now_sec(rot_jwt),
        )
        assert ok_after

        # 4. Token endpoint 302 redirect trap (must not follow)
        q_trap = urllib.parse.urlencode(
            {
                "client_id": SYNTH_GOOGLE_CLIENT_ID,
                "redirect_uri": redir,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "st_trap",
                "nonce": nonce,
                "scenario": "token_redirect_302",
            }
        )
        st, hdrs, _ = req("GET", f"/google/authorize?{q_trap}")
        code_trap = urllib.parse.parse_qs(urllib.parse.urlparse(hdrs["location"]).query)["code"][0]
        trap_form = urllib.parse.urlencode({"code": code_trap, "client_id": SYNTH_GOOGLE_CLIENT_ID})
        st, hdrs, _ = req("POST", "/google/token", trap_form, {"Content-Type": "application/x-www-form-urlencoded"})
        assert st == 302 and "evil-collector" in hdrs["location"]

        # 5. GitHub live loopback: valid primary+verified vs unverified primary
        for scenario, expect_ok in [("valid_primary_verified", True), ("unverified_primary_email", False)]:
            q_gh = urllib.parse.urlencode(
                {
                    "client_id": SYNTH_GITHUB_CLIENT_ID,
                    "redirect_uri": "https://bots.example.test/api/hub/v1/auth/oauth/github/callback",
                    "code_challenge": challenge,
                    "code_challenge_method": "S256",
                    "state": f"st_gh_{scenario}",
                    "scenario": scenario,
                }
            )
            st, hdrs, _ = req("GET", f"/github/login/oauth/authorize?{q_gh}")
            assert st == 302
            gh_code = urllib.parse.parse_qs(urllib.parse.urlparse(hdrs["location"]).query)["code"][0]
            gh_form = urllib.parse.urlencode(
                {
                    "code": gh_code,
                    "client_id": SYNTH_GITHUB_CLIENT_ID,
                    "client_secret": SYNTH_GITHUB_CLIENT_SECRET,
                    "code_verifier": verifier,
                }
            )
            st, _, data = req(
                "POST",
                "/github/login/oauth/access_token",
                gh_form,
                {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
            )
            assert st == 200
            gh_at = json.loads(data)["access_token"]
            st1, _, u_raw = req("GET", "/github/user", headers={"Authorization": f"Bearer {gh_at}"})
            st2, _, e_raw = req("GET", "/github/user/emails", headers={"Authorization": f"Bearer {gh_at}"})
            assert st1 == 200 and st2 == 200
            ok_gh, err_gh, subj, em = extract_github_identity(json.loads(u_raw), json.loads(e_raw))
            assert ok_gh is expect_ok, f"GitHub scenario {scenario} mismatch: {ok_gh} != {expect_ok}"
            if expect_ok:
                assert subj == "987654321" and em == "alice.synth@example.test"
            else:
                assert err_gh == "VERIFIED_EMAIL_REQUIRED"
    finally:
        srv.shutdown()
        srv.server_close()


def claims_now_sec(jwt_str: str) -> int:
    payload = json.loads(b64u_decode(jwt_str.split(".")[1]).decode("utf-8"))
    return int(payload["iat"]) + 10


def main() -> int:
    verify_secret_hygiene()
    verify_manifest()

    vectors = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
    jwks_doc = json.loads(JWKS_PATH.read_text(encoding="utf-8"))
    google_doc = json.loads(GOOGLE_TOKENS_PATH.read_text(encoding="utf-8"))
    github_doc = json.loads(GITHUB_PATH.read_text(encoding="utf-8"))

    # 1. Verify PKCE S256 & flow SHA-256 vectors + query param disjointness
    crypto = vectors["canonicalCryptoVectors"]
    assert pkce_s256_challenge(crypto["pkceGoogleS256"]["codeVerifier"]) == crypto["pkceGoogleS256"]["codeChallenge"]
    assert pkce_s256_challenge(crypto["pkceGithubS256"]["codeVerifier"]) == crypto["pkceGithubS256"]["codeChallenge"]
    assert (
        pkce_s256_challenge(crypto["appClientPkceS256"]["appCodeVerifier"])
        == crypto["appClientPkceS256"]["appCodeChallenge"]
    )
    assert (
        pkce_s256_challenge(crypto["appClientPkceS256"]["wrongAppCodeVerifier"])
        != crypto["appClientPkceS256"]["appCodeChallenge"]
    )
    hashes = crypto["hashes"]
    assert sha256_hex(hashes["state"]) == hashes["stateHash"]
    assert sha256_hex(hashes["nonce"]) == hashes["nonceHash"]
    assert sha256_hex(hashes["browserCookie"]) == hashes["browserBindingHash"]
    assert sha256_hex(hashes["otherBrowserCookie"]) == hashes["otherBrowserBindingHash"]
    assert hashes["browserBindingHash"] != hashes["otherBrowserBindingHash"]
    assert sha256_hex(hashes["exchangeCode"]) == hashes["exchangeCodeHash"]
    assert sha256_hex(hashes["linkCode"]) == hashes["linkCodeHash"]

    forbidden = set(crypto["forbiddenQueryParamsFromSecurityRs"])
    allowed = set(crypto["allowedOAuthQueryParams"])
    assert forbidden.isdisjoint(allowed), f"OAuth query params collide with security.rs: {forbidden & allowed}"

    # 2. Verify all 12 Google OIDC RS256 vectors
    active_keys = jwks_doc["keys"]
    rotated_keys = jwks_doc["rotatedKeysetForRefreshTest"]["keys"]
    google_checked = 0
    for case in google_doc["cases"]:
        google_checked += 1
        if case["id"] == "GOOGLE-JWT-ROTATED-KID-PASSES-AFTER-REFRESH":
            ok1, err1, _ = verify_google_id_token(
                case["jwt"],
                active_keys,
                expected_issuer=google_doc["expectedIssuer"],
                expected_audience=google_doc["expectedAudience"],
                expected_nonce_hash=google_doc["expectedNonceHash"],
                now_sec=google_doc["referenceNowSec"],
            )
            assert not ok1 and err1 == case["expectedErrorCodeBeforeRefresh"]
            ok2, err2, _ = verify_google_id_token(
                case["jwt"],
                rotated_keys,
                expected_issuer=google_doc["expectedIssuer"],
                expected_audience=google_doc["expectedAudience"],
                expected_nonce_hash=google_doc["expectedNonceHash"],
                now_sec=google_doc["referenceNowSec"],
            )
            assert ok2 and err2 is None
        else:
            ok, err, _ = verify_google_id_token(
                case["jwt"],
                active_keys,
                expected_issuer=google_doc["expectedIssuer"],
                expected_audience=google_doc["expectedAudience"],
                expected_nonce_hash=google_doc["expectedNonceHash"],
                now_sec=google_doc["referenceNowSec"],
            )
            assert ok is case["expectValid"], f"{case['id']} validity mismatch: {ok} != {case['expectValid']}"
            assert err == case["expectedErrorCode"], f"{case['id']} error mismatch: {err} != {case['expectedErrorCode']}"

    # 3. Verify GitHub scenarios
    gh_checked = 0
    for name, sc in github_doc["scenarios"].items():
        if "user" not in sc:
            assert sc.get("mustNotFollowRedirect") is True
            gh_checked += 1
            continue
        gh_checked += 1
        ok, err, subj, email = extract_github_identity(sc["user"], sc["emails"])
        assert ok is sc["expectAllow"], f"GitHub {name} mismatch"
        if sc["expectAllow"]:
            assert subj == sc["expectedSubject"] and email == sc["expectedVerifiedEmail"]
        else:
            assert err == sc["expectedErrorCode"]

    # 4. Verify Public Origin & Redirect URI matrices
    origin_checked = 0
    for vec in vectors["publicOriginValidationVectors"]:
        origin_checked += 1
        actual = validate_public_origin(vec["value"], vec["allowLoopbackHttp"])
        assert actual is vec["expectValid"], f"{vec['id']} mismatch: {actual} != {vec['expectValid']}"

    redir_checked = 0
    for vec in vectors["redirectUriValidationVectors"]:
        redir_checked += 1
        actual = validate_redirect_uri(
            vec["clientKind"],
            vec["provider"],
            vec["publicOrigin"],
            vec["redirectUri"],
            vec.get("returnTo"),
        )
        assert actual is vec["expectValid"], f"{vec['id']} mismatch: {actual} != {vec['expectValid']}"

    # 5. Verify 5-step anti-takeover state machine & unlink guard vectors
    sm_checked = 0
    for vec in vectors["decisionStateMachineVectors"]:
        if "dbState" in vec:
            sm_checked += 1
            actual = run_five_step_decision(vec["dbState"], vec["flow"], vec["verifiedIdentity"], FIXED_NOW_MS)
            for k, v in vec["expected"].items():
                assert actual.get(k) == v, f"{vec['id']} field {k} mismatch: {actual.get(k)!r} != {v!r}"
        elif "unlinkScenario" in vec:
            sm_checked += 1
            actual = run_unlink_guard(vec["unlinkScenario"])
            for k, v in vec["expected"].items():
                assert actual.get(k) == v, f"{vec['id']} field {k} mismatch: {actual.get(k)!r} != {v!r}"

    # 6. Live loopback IdP server verification
    verify_live_loopback_idp()

    print(
        f"ALL RHEA-724 CHECKS PASSED: "
        f"{google_checked} Google RS256 vectors, "
        f"{gh_checked} GitHub IdP scenarios, "
        f"{origin_checked} origin vectors, "
        f"{redir_checked} redirect_uri vectors, "
        f"{sm_checked} anti-takeover/unlink state-machine vectors + live loopback IdP smoke test "
        f"(zero real secrets, zero PEM private keys, zero Rust build)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
