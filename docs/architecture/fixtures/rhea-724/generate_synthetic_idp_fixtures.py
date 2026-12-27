#!/usr/bin/env python3
"""
Deterministic, stdlib-only synthetic IdP fixture & test-vector generator for RHEA-724.

Security & Privacy guarantees:
- 100% synthetic test-only identities, URLs (.example.test / 127.0.0.1), and client IDs.
- NEVER writes any PEM private key or real OAuth Client Secret to disk or git.
- Derives deterministic 2048-bit test-only RSA keypairs strictly in memory from fixed
  synthetic domain labels so RS256 signatures are mathematically valid (verifiable by both
  pure Python and Rust `ring::signature::RSA_PKCS1_2048_8192_SHA256`) while keeping
  committed fixtures 100% public-only (JWKS n/e + pre-signed JWT test vectors).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sys
from pathlib import Path
from typing import Any

FIXTURE_DIR = Path(__file__).resolve().parent
ARCH_DIR = FIXTURE_DIR.parent.parent
VECTORS_PATH = ARCH_DIR / "rhea-724-oauth-test-vectors.json"

# Fixed synthetic reference timestamp: 2026-12-27T15:00:00Z (seconds & ms)
FIXED_NOW_SEC = 1798383600
FIXED_NOW_MS = FIXED_NOW_SEC * 1000

SYNTH_PUBLIC_ORIGIN = "https://bots.example.test"
SYNTH_GOOGLE_ISSUER = "https://accounts.google.com"
SYNTH_GOOGLE_CLIENT_ID = "synth-google-client-rhea724.apps.example.test"
SYNTH_GITHUB_CLIENT_ID = "synth_github_client_rhea724"

# ASN.1 DER DigestInfo prefix for SHA-256 (RFC 8017 Section 9.2)
SHA256_DIGEST_INFO_PREFIX = bytes.fromhex(
    "3031300d060960864801650304020105000420"
)


def b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def b64u_decode(text: str) -> bytes:
    pad = "=" * ((4 - len(text) % 4) % 4)
    return base64.urlsafe_b64decode(text + pad)


def cjson_bytes(obj: Any) -> bytes:
    return json.dumps(obj, separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode("utf-8")


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_bytes_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def pkce_s256_challenge(verifier: str) -> str:
    return b64u_encode(hashlib.sha256(verifier.encode("ascii")).digest())


def _is_probable_prime(n: int) -> bool:
    if n < 2:
        return False
    small_primes = (
        2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61,
        67, 71, 73, 79, 83, 89, 97, 101, 103, 107, 109, 113, 127,
    )
    for p in small_primes:
        if n == p:
            return True
        if n % p == 0:
            return False
    # Miller-Rabin with fixed deterministic bases
    d = n - 1
    s = 0
    while d % 2 == 0:
        d //= 2
        s += 1
    for a in (2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37):
        x = pow(a, d, n)
        if x == 1 or x == n - 1:
            continue
        for _ in range(s - 1):
            x = pow(x, 2, n)
            if x == n - 1:
                break
        else:
            return False
    return True


def _deterministic_1024bit_prime(seed_label: str) -> int:
    """Deterministically derives a 1024-bit probable prime strictly for synthetic RS256 tests."""
    chunks = [
        hashlib.sha256(f"{seed_label}|blk|{i}".encode("utf-8")).digest()
        for i in range(4)
    ]
    cand = int.from_bytes(b"".join(chunks), "big")
    # Ensure top two bits set (so p * q is guaranteed 2048-bit) and odd
    cand |= (1 << 1023) | (1 << 1022) | 1
    while not _is_probable_prime(cand):
        cand += 2
    return cand


def derive_synthetic_rsa_keypair(label: str) -> dict[str, Any]:
    """Derives an in-memory 2048-bit synthetic test-only RSA keypair (never serialized to disk)."""
    e = 65537
    p = _deterministic_1024bit_prime(f"{label}|p")
    q = _deterministic_1024bit_prime(f"{label}|q")
    assert p != q
    n = p * q
    assert n.bit_length() == 2048
    phi = (p - 1) * (q - 1)
    d = pow(e, -1, phi)
    n_bytes = n.to_bytes(256, "big")
    e_bytes = e.to_bytes(3, "big")
    return {
        "n": n,
        "e": e,
        "d": d,
        "n_b64u": b64u_encode(n_bytes),
        "e_b64u": b64u_encode(e_bytes),
    }


def rsa_sign_rs256(key: dict[str, Any], signing_input: bytes) -> bytes:
    """RFC 8017 RSASSA-PKCS1-v1_5 SHA-256 signature."""
    digest = hashlib.sha256(signing_input).digest()
    t = SHA256_DIGEST_INFO_PREFIX + digest
    k = 256  # 2048-bit modulus
    ps_len = k - len(t) - 3
    assert ps_len >= 8
    em = b"\x00\x01" + (b"\xff" * ps_len) + b"\x00" + t
    m = int.from_bytes(em, "big")
    sig = pow(m, key["d"], key["n"])
    return sig.to_bytes(k, "big")


def rsa_verify_rs256(n_b64u: str, e_b64u: str, signing_input: bytes, sig_bytes: bytes) -> bool:
    """Pure-Python RSASSA-PKCS1-v1_5 SHA-256 verifier (matches `ring` RSA_PKCS1_2048_8192_SHA256)."""
    n_bytes = b64u_decode(n_b64u)
    e_bytes = b64u_decode(e_b64u)
    if len(n_bytes) < 256 or len(sig_bytes) != len(n_bytes):
        return False
    n = int.from_bytes(n_bytes, "big")
    e = int.from_bytes(e_bytes, "big")
    s = int.from_bytes(sig_bytes, "big")
    if s >= n:
        return False
    em = pow(s, e, n).to_bytes(len(n_bytes), "big")
    digest = hashlib.sha256(signing_input).digest()
    t = SHA256_DIGEST_INFO_PREFIX + digest
    ps_len = len(n_bytes) - len(t) - 3
    if ps_len < 8:
        return False
    expected = b"\x00\x01" + (b"\xff" * ps_len) + b"\x00" + t
    return hmac.compare_digest(em, expected)


def sign_jwt_rs256(key: dict[str, Any], kid: str, claims: dict[str, Any]) -> str:
    header = {"alg": "RS256", "typ": "JWT", "kid": kid}
    h_b64 = b64u_encode(cjson_bytes(header))
    p_b64 = b64u_encode(cjson_bytes(claims))
    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    sig = rsa_sign_rs256(key, signing_input)
    return f"{h_b64}.{p_b64}.{b64u_encode(sig)}"


def build_all() -> dict[str, Any]:
    k1 = derive_synthetic_rsa_keypair("BOTARK-RHEA-724-SYNTHETIC-GOOGLE-KEY-K1-v1")
    k2 = derive_synthetic_rsa_keypair("BOTARK-RHEA-724-SYNTHETIC-GOOGLE-KEY-K2-ROTATED-v1")

    # Public-only JWKS (k1 active, k2 rotated-only catalog for rotation tests)
    jwks_active = {
        "schemaVersion": "rhea-724-synthetic-jwks/v1",
        "privacyAttestation": {
            "syntheticOnly": True,
            "containsPrivateKeyMaterial": False,
            "containsRealCredentials": False,
        },
        "keys": [
            {
                "kty": "RSA",
                "alg": "RS256",
                "use": "sig",
                "kid": "synth-google-k1",
                "n": k1["n_b64u"],
                "e": k1["e_b64u"],
            }
        ],
        "rotatedKeysetForRefreshTest": {
            "keys": [
                {
                    "kty": "RSA",
                    "alg": "RS256",
                    "use": "sig",
                    "kid": "synth-google-k1",
                    "n": k1["n_b64u"],
                    "e": k1["e_b64u"],
                },
                {
                    "kty": "RSA",
                    "alg": "RS256",
                    "use": "sig",
                    "kid": "synth-google-k2-rotated",
                    "n": k2["n_b64u"],
                    "e": k2["e_b64u"],
                },
            ]
        },
    }

    # Deterministic synthetic flow crypto vectors
    google_pkce_verifier = "rhea724_synth_google_pkce_verifier_0123456789ABCDEF"
    github_pkce_verifier = "rhea724_synth_github_pkce_verifier_0123456789ABCDEF"
    app_pkce_verifier = "rhea724_synth_app_client_pkce_verifier_9876543210XY"
    wrong_app_pkce_verifier = "rhea724_synth_wrong_client_pkce_verifier_0000000000"
    google_state = "synth_state_google_rhea724_7f9a3c1e8b2d4f6a"
    google_nonce = "synth_nonce_google_rhea724_9d4e2a7c5b1f8e3a"
    wrong_nonce = "synth_nonce_wrong_rhea724_000000000000000000"
    browser_cookie = "synth_flow_cookie_rhea724_4c8b1e6f2a9d3c7e"
    other_browser_cookie = "synth_flow_cookie_other_browser_aaaaaaaaaa"
    exchange_code = "synth_exch_rhea724_1a2b3c4d5e6f708192a3b4c5"
    link_code = "synth_link_rhea724_9f8e7d6c5b4a39281706f5e4"

    base_claims = {
        "iss": SYNTH_GOOGLE_ISSUER,
        "aud": SYNTH_GOOGLE_CLIENT_ID,
        "azp": SYNTH_GOOGLE_CLIENT_ID,
        "sub": "109876543210987654321",
        "email": "alice.synth@example.test",
        "email_verified": True,
        "name": "Alice Synthetic",
        "nonce": google_nonce,
        "iat": FIXED_NOW_SEC - 30,
        "exp": FIXED_NOW_SEC + 300,
    }

    valid_jwt = sign_jwt_rs256(k1, "synth-google-k1", base_claims)

    # Tampered payload (sub changed without re-signing)
    h_part, _, sig_part = valid_jwt.split(".")
    tampered_claims = dict(base_claims, sub="999999999999999999999")
    tampered_jwt = f"{h_part}.{b64u_encode(cjson_bytes(tampered_claims))}.{sig_part}"

    # Wrong key (signed by k2 but presented with kid=synth-google-k1)
    wrong_key_jwt = sign_jwt_rs256(k2, "synth-google-k1", base_claims)

    # Unknown kid (signed by k2 with kid=synth-google-k2-rotated — triggers JWKS refresh)
    rotated_kid_jwt = sign_jwt_rs256(k2, "synth-google-k2-rotated", base_claims)
    unknown_kid_jwt = sign_jwt_rs256(k2, "synth-google-unknown-kid", base_claims)

    wrong_aud_jwt = sign_jwt_rs256(
        k1, "synth-google-k1", dict(base_claims, aud="other-app.apps.example.test")
    )
    wrong_iss_jwt = sign_jwt_rs256(
        k1, "synth-google-k1", dict(base_claims, iss="https://evil-idp.example.test")
    )
    expired_jwt = sign_jwt_rs256(
        k1, "synth-google-k1", dict(base_claims, iat=FIXED_NOW_SEC - 900, exp=FIXED_NOW_SEC - 120)
    )
    wrong_nonce_jwt = sign_jwt_rs256(
        k1, "synth-google-k1", dict(base_claims, nonce=wrong_nonce)
    )
    unverified_email_jwt = sign_jwt_rs256(
        k1, "synth-google-k1", dict(base_claims, email_verified=False)
    )
    # Algorithm confusion attacks
    alg_none_jwt = (
        f"{b64u_encode(cjson_bytes({'alg': 'none', 'typ': 'JWT', 'kid': 'synth-google-k1'}))}."
        f"{b64u_encode(cjson_bytes(base_claims))}."
    )
    hs256_header = b64u_encode(cjson_bytes({"alg": "HS256", "typ": "JWT", "kid": "synth-google-k1"}))
    hs256_payload = b64u_encode(cjson_bytes(base_claims))
    hs256_sig = b64u_encode(
        hmac.new(
            b64u_decode(k1["n_b64u"]),
            f"{hs256_header}.{hs256_payload}".encode("ascii"),
            hashlib.sha256,
        ).digest()
    )
    alg_hs256_jwt = f"{hs256_header}.{hs256_payload}.{hs256_sig}"

    google_tokens_fixture = {
        "schemaVersion": "rhea-724-synthetic-google-id-tokens/v1",
        "referenceNowSec": FIXED_NOW_SEC,
        "expectedIssuer": SYNTH_GOOGLE_ISSUER,
        "expectedAudience": SYNTH_GOOGLE_CLIENT_ID,
        "expectedNonce": google_nonce,
        "expectedNonceHash": sha256_hex(google_nonce),
        "cases": [
            {
                "id": "GOOGLE-JWT-VALID",
                "vectorRef": "POS-OAUTH-01",
                "expectValid": True,
                "expectedErrorCode": None,
                "jwt": valid_jwt,
                "claims": base_claims,
            },
            {
                "id": "GOOGLE-JWT-TAMPERED-PAYLOAD",
                "vectorRef": "NV-AUTH-12a",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": tampered_jwt,
            },
            {
                "id": "GOOGLE-JWT-WRONG-KEY-FOR-KID",
                "vectorRef": "NV-AUTH-12b",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": wrong_key_jwt,
            },
            {
                "id": "GOOGLE-JWT-UNKNOWN-KID",
                "vectorRef": "NV-AUTH-12c",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": unknown_kid_jwt,
            },
            {
                "id": "GOOGLE-JWT-ROTATED-KID-PASSES-AFTER-REFRESH",
                "vectorRef": "POS-OAUTH-JWKS-ROTATE",
                "expectValidWithActiveJwksOnly": False,
                "expectValidAfterRefresh": True,
                "expectedErrorCodeBeforeRefresh": "OAUTH_PROVIDER_ERROR",
                "jwt": rotated_kid_jwt,
            },
            {
                "id": "GOOGLE-JWT-WRONG-AUD",
                "vectorRef": "NV-AUTH-12d",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": wrong_aud_jwt,
            },
            {
                "id": "GOOGLE-JWT-WRONG-ISS",
                "vectorRef": "NV-AUTH-12e",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": wrong_iss_jwt,
            },
            {
                "id": "GOOGLE-JWT-EXPIRED",
                "vectorRef": "NV-AUTH-12f",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": expired_jwt,
            },
            {
                "id": "GOOGLE-JWT-NONCE-MISMATCH",
                "vectorRef": "NV-AUTH-12g",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_NONCE_MISMATCH",
                "jwt": wrong_nonce_jwt,
            },
            {
                "id": "GOOGLE-JWT-EMAIL-UNVERIFIED",
                "vectorRef": "NV-AUTH-12h",
                "expectValid": False,
                "expectedErrorCode": "VERIFIED_EMAIL_REQUIRED",
                "jwt": unverified_email_jwt,
            },
            {
                "id": "GOOGLE-JWT-ALG-NONE",
                "vectorRef": "NV-AUTH-12i",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": alg_none_jwt,
            },
            {
                "id": "GOOGLE-JWT-ALG-HS256-CONFUSION",
                "vectorRef": "NV-AUTH-12j",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "jwt": alg_hs256_jwt,
            },
        ],
    }

    github_fixture = {
        "schemaVersion": "rhea-724-synthetic-github-idp/v1",
        "privacyAttestation": {
            "syntheticOnly": True,
            "containsRealCredentials": False,
        },
        "scenarios": {
            "valid_primary_verified": {
                "vectorRef": "POS-OAUTH-02",
                "user": {
                    "id": 987654321,
                    "login": "octo-synth-alice",
                    "name": "Alice Octo Synthetic",
                    "email": "public-untrusted@example.test",
                },
                "emails": [
                    {
                        "email": "secondary.verified@example.test",
                        "primary": False,
                        "verified": True,
                        "visibility": None,
                    },
                    {
                        "email": "Alice.Synth@Example.Test",
                        "primary": True,
                        "verified": True,
                        "visibility": "private",
                    },
                ],
                "expectedSubject": "987654321",
                "expectedVerifiedEmail": "alice.synth@example.test",
                "expectAllow": True,
            },
            "unverified_primary_email": {
                "vectorRef": "NV-AUTH-13a",
                "user": {
                    "id": 987654322,
                    "login": "octo-synth-unverified",
                    "name": "Unverified Synthetic",
                    "email": "unverified.primary@example.test",
                },
                "emails": [
                    {
                        "email": "unverified.primary@example.test",
                        "primary": True,
                        "verified": False,
                        "visibility": "public",
                    },
                    {
                        "email": "backup.verified@example.test",
                        "primary": False,
                        "verified": True,
                        "visibility": None,
                    },
                ],
                "expectAllow": False,
                "expectedHttpStatus": 403,
                "expectedErrorCode": "VERIFIED_EMAIL_REQUIRED",
            },
            "non_primary_verified_only": {
                "vectorRef": "NV-AUTH-13b",
                "user": {
                    "id": 987654323,
                    "login": "octo-synth-nonprimary",
                    "name": "NonPrimary Synthetic",
                    "email": None,
                },
                "emails": [
                    {
                        "email": "secondary.only@example.test",
                        "primary": False,
                        "verified": True,
                        "visibility": None,
                    }
                ],
                "expectAllow": False,
                "expectedHttpStatus": 403,
                "expectedErrorCode": "VERIFIED_EMAIL_REQUIRED",
            },
            "empty_emails": {
                "vectorRef": "NV-AUTH-13c",
                "user": {
                    "id": 987654324,
                    "login": "octo-synth-empty",
                    "name": "EmptyEmail Synthetic",
                    "email": "profile-only@example.test",
                },
                "emails": [],
                "expectAllow": False,
                "expectedHttpStatus": 403,
                "expectedErrorCode": "VERIFIED_EMAIL_REQUIRED",
            },
            "token_endpoint_302_redirect_trap": {
                "vectorRef": "NV-AUTH-11b",
                "tokenResponseStatus": 302,
                "locationHeader": "https://evil-collector.example.test/steal-secret",
                "expectAllow": False,
                "expectedErrorCode": "OAUTH_PROVIDER_ERROR",
                "mustNotFollowRedirect": True,
            },
        },
    }

    # Write fixture files first so manifest can hash them accurately
    jwks_path = FIXTURE_DIR / "jwks_google_synthetic.json"
    google_tokens_path = FIXTURE_DIR / "google_id_tokens_synthetic.json"
    github_path = FIXTURE_DIR / "github_idp_synthetic.json"

    for path, payload in [
        (jwks_path, jwks_active),
        (google_tokens_path, google_tokens_fixture),
        (github_path, github_fixture),
    ]:
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # Build top-level test vectors document
    vectors = {
        "schemaVersion": "rhea-724-oauth-test-vectors/v1",
        "contractId": "rhea-724-oauth-engine-contract/v1",
        "contractDoc": "docs/architecture/rhea-724-oauth-engine-contract.md",
        "alignedIssues": [
            "RHEA-720",
            "RHEA-721",
            "RHEA-722",
            "RHEA-723",
            "RHEA-724",
            "RHEA-726",
            "RHEA-727",
            "RHEA-728",
            "RHEA-710",
        ],
        "referenceNowSec": FIXED_NOW_SEC,
        "referenceNowMs": FIXED_NOW_MS,
        "privacyAttestation": {
            "syntheticOnly": True,
            "containsRealUserData": False,
            "containsRealSecrets": False,
            "containsPrivateKeyMaterial": False,
            "liveGoogleGitHubTested": False,
        },
        "canonicalCryptoVectors": {
            "pkceGoogleS256": {
                "codeVerifier": google_pkce_verifier,
                "codeChallenge": pkce_s256_challenge(google_pkce_verifier),
                "codeChallengeMethod": "S256",
            },
            "pkceGithubS256": {
                "codeVerifier": github_pkce_verifier,
                "codeChallenge": pkce_s256_challenge(github_pkce_verifier),
                "codeChallengeMethod": "S256",
            },
            "appClientPkceS256": {
                "appCodeVerifier": app_pkce_verifier,
                "appCodeChallenge": pkce_s256_challenge(app_pkce_verifier),
                "wrongAppCodeVerifier": wrong_app_pkce_verifier,
                "wrongAppCodeChallenge": pkce_s256_challenge(wrong_app_pkce_verifier),
            },
            "hashes": {
                "state": google_state,
                "stateHash": sha256_hex(google_state),
                "nonce": google_nonce,
                "nonceHash": sha256_hex(google_nonce),
                "browserCookie": browser_cookie,
                "browserBindingHash": sha256_hex(browser_cookie),
                "otherBrowserCookie": other_browser_cookie,
                "otherBrowserBindingHash": sha256_hex(other_browser_cookie),
                "exchangeCode": exchange_code,
                "exchangeCodeHash": sha256_hex(exchange_code),
                "linkCode": link_code,
                "linkCodeHash": sha256_hex(link_code),
            },
            "forbiddenQueryParamsFromSecurityRs": [
                "token",
                "access_token",
                "auth",
                "bearer",
                "secret",
                "api_key",
                "ticket",
                "ws_ticket",
            ],
            "allowedOAuthQueryParams": [
                "code",
                "state",
                "exchange_code",
                "app_state",
                "mode",
                "purpose",
                "invite",
                "returnTo",
                "link_code",
                "auth_error",
                "link_error",
                "linked",
            ],
        },
        "publicOriginValidationVectors": [
            {"id": "ORIGIN-OK-01", "value": "https://bots.example.test", "allowLoopbackHttp": False, "expectValid": True},
            {"id": "ORIGIN-OK-02", "value": "https://bots.example.test:8443", "allowLoopbackHttp": False, "expectValid": True},
            {"id": "ORIGIN-OK-03", "value": "http://127.0.0.1:18852", "allowLoopbackHttp": True, "expectValid": True},
            {"id": "ORIGIN-BAD-01", "value": "http://bots.example.test", "allowLoopbackHttp": False, "expectValid": False, "reason": "non_https_public"},
            {"id": "ORIGIN-BAD-02", "value": "http://127.0.0.1:18852", "allowLoopbackHttp": False, "expectValid": False, "reason": "http_disallowed_when_public"},
            {"id": "ORIGIN-BAD-03", "value": "https://*.example.test", "allowLoopbackHttp": False, "expectValid": False, "reason": "wildcard_forbidden"},
            {"id": "ORIGIN-BAD-04", "value": "https://bots.example.test/subpath", "allowLoopbackHttp": False, "expectValid": False, "reason": "path_forbidden"},
            {"id": "ORIGIN-BAD-05", "value": "https://bots.example.test?a=1", "allowLoopbackHttp": False, "expectValid": False, "reason": "query_forbidden"},
            {"id": "ORIGIN-BAD-06", "value": "https://bots.example.test#frag", "allowLoopbackHttp": False, "expectValid": False, "reason": "fragment_forbidden"},
            {"id": "ORIGIN-BAD-07", "value": "https://user:pass@bots.example.test", "allowLoopbackHttp": False, "expectValid": False, "reason": "userinfo_forbidden"},
            {"id": "ORIGIN-BAD-08", "value": "", "allowLoopbackHttp": True, "expectValid": False, "reason": "empty_origin"},
        ],
        "redirectUriValidationVectors": [
            {
                "id": "REDIR-OK-WEB",
                "clientKind": "web",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": f"{SYNTH_PUBLIC_ORIGIN}/api/hub/v1/auth/oauth/google/callback",
                "returnTo": "/settings/security",
                "expectValid": True,
            },
            {
                "id": "REDIR-OK-DESKTOP-RFC8252",
                "clientKind": "desktop",
                "provider": "github",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "http://127.0.0.1:49152/botark-oauth/callback",
                "expectValid": True,
            },
            {
                "id": "REDIR-OK-IOS",
                "clientKind": "ios",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "botark://auth/callback",
                "expectValid": True,
            },
            {
                "id": "REDIR-OK-ANDROID",
                "clientKind": "android",
                "provider": "github",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "botark://auth/callback",
                "expectValid": True,
            },
            {
                "id": "REDIR-BAD-OPEN-HTTPS",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "web",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "https://evil.example.test/callback",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-WEB-RETURNTO-PROTOCOL-RELATIVE",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "web",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": f"{SYNTH_PUBLIC_ORIGIN}/api/hub/v1/auth/oauth/google/callback",
                "returnTo": "//evil.example.test/phish",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-WEB-RETURNTO-BACKSLASH",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "web",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": f"{SYNTH_PUBLIC_ORIGIN}/api/hub/v1/auth/oauth/google/callback",
                "returnTo": "/\\evil.example.test",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-DESKTOP-NON-LOOPBACK",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "desktop",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "http://127.0.0.1.evil.example.test:49152/botark-oauth/callback",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-DESKTOP-PRIVILEGED-PORT",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "desktop",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "http://127.0.0.1:80/botark-oauth/callback",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-DESKTOP-WRONG-PATH",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "desktop",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "http://127.0.0.1:49152/wrong/path",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-DESKTOP-USERINFO",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "desktop",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "http://attacker@127.0.0.1:49152/botark-oauth/callback",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-MOBILE-EVIL-HOST",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "ios",
                "provider": "google",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "botark://evil/callback",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
            {
                "id": "REDIR-BAD-JAVASCRIPT-SCHEME",
                "vectorRef": "NV-AUTH-14",
                "clientKind": "android",
                "provider": "github",
                "publicOrigin": SYNTH_PUBLIC_ORIGIN,
                "redirectUri": "javascript:alert(1)",
                "expectValid": False,
                "expectedErrorCode": "OAUTH_REDIRECT_INVALID",
            },
        ],
        "decisionStateMachineVectors": [
            {
                "id": "NV-AUTH-03",
                "title": "Empty DB + OAuth enabled must never bootstrap first admin",
                "dbState": {
                    "users": [],
                    "oauthIdentities": [],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "login", "provider": "google", "inviteId": None},
                "verifiedIdentity": {
                    "provider": "google",
                    "subject": "109876543210987654321",
                    "email": "first.attacker@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 403,
                    "errorCode": "INVITATION_REQUIRED",
                    "auditAction": "oauth.login_denied",
                    "usersCreated": 0,
                    "identitiesCreated": 0,
                    "sessionIssued": False,
                },
            },
            {
                "id": "NV-AUTH-08",
                "title": "Default-off OAuth rejects all /auth/oauth/* with 404 OAUTH_DISABLED",
                "config": {
                    "oauthEnabled": False,
                    "googleEnabled": False,
                    "githubEnabled": False,
                },
                "endpointsTested": [
                    "GET /api/hub/v1/auth/oauth/google/start",
                    "GET /api/hub/v1/auth/oauth/github/start",
                    "GET /api/hub/v1/auth/oauth/google/callback",
                    "POST /api/hub/v1/auth/oauth/google/link/start",
                    "POST /api/hub/v1/auth/oauth/exchange",
                    "DELETE /api/hub/v1/auth/oauth/google",
                ],
                "expected": {
                    "httpStatus": 404,
                    "errorCode": "OAUTH_DISABLED",
                    "healthOAuthProviders": [],
                    "methodsOAuthProviders": [],
                },
            },
            {
                "id": "NV-AUTH-09",
                "title": "Unknown Google/GitHub user without invite is rejected with zero side effects",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_admin_1",
                            "accountId": "acct_admin_1",
                            "tenantId": "default",
                            "role": "admin",
                            "status": "active",
                            "email": "admin@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        }
                    ],
                    "oauthIdentities": [],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "login", "provider": "github", "inviteId": None},
                "verifiedIdentity": {
                    "provider": "github",
                    "subject": "555000111",
                    "email": "stranger@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 403,
                    "errorCode": "INVITATION_REQUIRED",
                    "auditAction": "oauth.login_denied",
                    "usersCreated": 0,
                    "identitiesCreated": 0,
                    "sessionIssued": False,
                },
            },
            {
                "id": "NV-AUTH-10",
                "title": "Tampered / missing-cookie / cross-browser / replayed state is rejected",
                "subcases": [
                    {"case": "tampered_state", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                    {"case": "missing_flow_cookie", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                    {"case": "cross_browser_cookie_mismatch", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                    {"case": "replayed_consumed_state", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                    {"case": "expired_flow_ttl_over_600s", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                    {"case": "provider_mismatch_google_vs_github", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                ],
            },
            {
                "id": "NV-AUTH-11",
                "title": "PKCE code_verifier mismatch (upstream & app exchange) and 302 redirect trap rejected",
                "subcases": [
                    {"case": "upstream_pkce_verifier_rejected", "expectedErrorCode": "OAUTH_PROVIDER_ERROR"},
                    {"case": "upstream_token_302_redirect_blocked", "expectedErrorCode": "OAUTH_PROVIDER_ERROR"},
                    {"case": "exchange_wrong_app_code_verifier", "expectedErrorCode": "OAUTH_PKCE_MISMATCH"},
                    {"case": "exchange_replayed_code", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                    {"case": "exchange_expired_code", "expectedErrorCode": "OAUTH_STATE_INVALID"},
                ],
            },
            {
                "id": "NV-AUTH-15a",
                "title": "Same-email takeover against existing ACTIVE local password user blocked (no invite)",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_admin_1",
                            "accountId": "acct_admin_1",
                            "tenantId": "default",
                            "role": "admin",
                            "status": "active",
                            "email": "admin@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        },
                        {
                            "userId": "usr_alice_1",
                            "accountId": "acct_alice_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "active",
                            "email": "alice.synth@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        },
                    ],
                    "oauthIdentities": [],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "login", "provider": "google", "inviteId": None},
                "verifiedIdentity": {
                    "provider": "google",
                    "subject": "109876543210987654321",
                    "email": "alice.synth@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 409,
                    "errorCode": "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED",
                    "auditAction": "oauth.takeover_blocked",
                    "usersCreated": 0,
                    "identitiesCreated": 0,
                    "sessionIssued": False,
                },
            },
            {
                "id": "NV-AUTH-15b",
                "title": "Same-email takeover against admin-precreated PENDING user blocked EVEN WITH valid invite",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_admin_1",
                            "accountId": "acct_admin_1",
                            "tenantId": "default",
                            "role": "admin",
                            "status": "active",
                            "email": "admin@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        },
                        {
                            "userId": "usr_pending_bob",
                            "accountId": "acct_pending_bob",
                            "tenantId": "default",
                            "role": "member",
                            "status": "pending",
                            "email": "bob.pending@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        },
                    ],
                    "oauthIdentities": [],
                    "invites": [
                        {
                            "inviteId": "inv_valid_1",
                            "tenantId": "default",
                            "role": "member",
                            "targetEmail": "bob.pending@example.test",
                            "maxUses": 1,
                            "uses": 0,
                            "expiresAtMs": FIXED_NOW_MS + 3600000,
                            "revokedAtMs": None,
                            "createdBy": "usr_admin_1",
                        }
                    ],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "invite_register", "provider": "google", "inviteId": "inv_valid_1"},
                "verifiedIdentity": {
                    "provider": "google",
                    "subject": "209876543210987654322",
                    "email": "bob.pending@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 409,
                    "errorCode": "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED",
                    "auditAction": "oauth.takeover_blocked",
                    "inviteConsumed": False,
                    "usersCreated": 0,
                    "identitiesCreated": 0,
                    "sessionIssued": False,
                },
            },
            {
                "id": "NV-AUTH-16a",
                "title": "Cross-account link hijacking returns 409 IDENTITY_IN_USE",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_alice_1",
                            "accountId": "acct_alice_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "active",
                            "email": "alice@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        },
                        {
                            "userId": "usr_mallory_1",
                            "accountId": "acct_mallory_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "active",
                            "email": "mallory@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        },
                    ],
                    "oauthIdentities": [
                        {
                            "tenantId": "default",
                            "userId": "usr_alice_1",
                            "provider": "google",
                            "subject": "109876543210987654321",
                            "email": "alice@example.test",
                        }
                    ],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {
                    "purpose": "link",
                    "provider": "google",
                    "linkUserId": "usr_mallory_1",
                    "linkTokenVersion": 1,
                    "reauthFresh": True,
                },
                "verifiedIdentity": {
                    "provider": "google",
                    "subject": "109876543210987654321",
                    "email": "alice@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 409,
                    "errorCode": "IDENTITY_IN_USE",
                    "auditAction": "oauth.takeover_blocked",
                    "identitiesCreated": 0,
                },
            },
            {
                "id": "NV-AUTH-16b",
                "title": "Duplicate provider link on same user returns 409 PROVIDER_ALREADY_LINKED",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_alice_1",
                            "accountId": "acct_alice_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "active",
                            "email": "alice@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        }
                    ],
                    "oauthIdentities": [
                        {
                            "tenantId": "default",
                            "userId": "usr_alice_1",
                            "provider": "google",
                            "subject": "109876543210987654321",
                            "email": "alice@example.test",
                        }
                    ],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {
                    "purpose": "link",
                    "provider": "google",
                    "linkUserId": "usr_alice_1",
                    "linkTokenVersion": 1,
                    "reauthFresh": True,
                },
                "verifiedIdentity": {
                    "provider": "google",
                    "subject": "999000999000999",
                    "email": "alice.other@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 409,
                    "errorCode": "PROVIDER_ALREADY_LINKED",
                    "identitiesCreated": 0,
                },
            },
            {
                "id": "NV-AUTH-16c",
                "title": "Link flow with stale re-auth or bumped token_version rejected",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_alice_1",
                            "accountId": "acct_alice_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "active",
                            "email": "alice@example.test",
                            "hasPassword": True,
                            "tokenVersion": 2,
                        }
                    ],
                    "oauthIdentities": [],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {
                    "purpose": "link",
                    "provider": "github",
                    "linkUserId": "usr_alice_1",
                    "linkTokenVersion": 1,
                    "reauthFresh": True,
                },
                "verifiedIdentity": {
                    "provider": "github",
                    "subject": "987654321",
                    "email": "alice@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 401,
                    "errorCode": "UNAUTHORIZED",
                    "identitiesCreated": 0,
                },
            },
            {
                "id": "NV-AUTH-17a",
                "title": "Unlinking last login method on OAuth-only account returns 409 LAST_LOGIN_METHOD",
                "unlinkScenario": {
                    "hasPassword": False,
                    "linkedProviders": ["google"],
                    "targetProvider": "google",
                    "reauthFresh": True,
                },
                "expected": {
                    "httpStatus": 409,
                    "errorCode": "LAST_LOGIN_METHOD",
                    "unlinked": False,
                },
            },
            {
                "id": "NV-AUTH-17b",
                "title": "Unlinking OAuth succeeds when password exists or >= 2 OAuth providers exist",
                "unlinkScenario": {
                    "hasPassword": True,
                    "linkedProviders": ["google"],
                    "targetProvider": "google",
                    "reauthFresh": True,
                },
                "expected": {
                    "httpStatus": 200,
                    "errorCode": None,
                    "unlinked": True,
                    "auditAction": "oauth.identity_unlinked",
                },
            },
            {
                "id": "POS-OAUTH-01",
                "title": "Bound active user logs in via Google/GitHub and receives single-use exchange_code",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_alice_1",
                            "accountId": "acct_alice_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "active",
                            "email": "alice.synth@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        }
                    ],
                    "oauthIdentities": [
                        {
                            "tenantId": "default",
                            "userId": "usr_alice_1",
                            "provider": "google",
                            "subject": "109876543210987654321",
                            "email": "alice.synth@example.test",
                        }
                    ],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "login", "provider": "google", "inviteId": None},
                "verifiedIdentity": {
                    "provider": "google",
                    "subject": "109876543210987654321",
                    "email": "alice.synth@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 200,
                    "errorCode": None,
                    "auditAction": "oauth.login_succeeded",
                    "sessionIssued": True,
                    "matchedUserId": "usr_alice_1",
                },
            },
            {
                "id": "POS-OAUTH-02-DISABLED",
                "title": "Bound DISABLED user is rejected with 403 USER_DISABLED",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_alice_1",
                            "accountId": "acct_alice_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "disabled",
                            "email": "alice.synth@example.test",
                            "hasPassword": True,
                            "tokenVersion": 2,
                        }
                    ],
                    "oauthIdentities": [
                        {
                            "tenantId": "default",
                            "userId": "usr_alice_1",
                            "provider": "google",
                            "subject": "109876543210987654321",
                            "email": "alice.synth@example.test",
                        }
                    ],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "login", "provider": "google", "inviteId": None},
                "verifiedIdentity": {
                    "provider": "google",
                    "subject": "109876543210987654321",
                    "email": "alice.synth@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 403,
                    "errorCode": "USER_DISABLED",
                    "auditAction": "oauth.login_denied",
                    "sessionIssued": False,
                },
            },
            {
                "id": "POS-OAUTH-03-INVITE",
                "title": "Valid invite creates passwordless active user with server-generated IDs & binds OAuth",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_admin_1",
                            "accountId": "acct_admin_1",
                            "tenantId": "default",
                            "role": "admin",
                            "status": "active",
                            "email": "admin@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        }
                    ],
                    "oauthIdentities": [],
                    "invites": [
                        {
                            "inviteId": "inv_valid_carol",
                            "tenantId": "default",
                            "role": "member",
                            "targetEmail": "carol.invited@example.test",
                            "maxUses": 1,
                            "uses": 0,
                            "expiresAtMs": FIXED_NOW_MS + 3600000,
                            "revokedAtMs": None,
                            "createdBy": "usr_admin_1",
                        }
                    ],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "invite_register", "provider": "github", "inviteId": "inv_valid_carol"},
                "verifiedIdentity": {
                    "provider": "github",
                    "subject": "777888999",
                    "email": "carol.invited@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 200,
                    "errorCode": None,
                    "auditAction": "oauth.login_succeeded",
                    "inviteConsumed": True,
                    "usersCreated": 1,
                    "identitiesCreated": 1,
                    "sessionIssued": True,
                },
            },
            {
                "id": "POS-OAUTH-04-INVITE-TARGET-MISMATCH",
                "title": "Invite target_email mismatch denies OAuth registration without consuming invite",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_admin_1",
                            "accountId": "acct_admin_1",
                            "tenantId": "default",
                            "role": "admin",
                            "status": "active",
                            "email": "admin@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        }
                    ],
                    "oauthIdentities": [],
                    "invites": [
                        {
                            "inviteId": "inv_valid_carol",
                            "tenantId": "default",
                            "role": "member",
                            "targetEmail": "carol.invited@example.test",
                            "maxUses": 1,
                            "uses": 0,
                            "expiresAtMs": FIXED_NOW_MS + 3600000,
                            "revokedAtMs": None,
                            "createdBy": "usr_admin_1",
                        }
                    ],
                    "registrationPolicy": "invite_only",
                },
                "flow": {"purpose": "invite_register", "provider": "github", "inviteId": "inv_valid_carol"},
                "verifiedIdentity": {
                    "provider": "github",
                    "subject": "777888000",
                    "email": "wrong.person@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 403,
                    "errorCode": "INVITATION_REQUIRED",
                    "auditAction": "oauth.login_denied",
                    "inviteConsumed": False,
                    "usersCreated": 0,
                    "identitiesCreated": 0,
                    "sessionIssued": False,
                },
            },
            {
                "id": "POS-OAUTH-05-EXPLICIT-LINK",
                "title": "Authenticated user explicitly links GitHub with fresh re-auth",
                "dbState": {
                    "users": [
                        {
                            "userId": "usr_alice_1",
                            "accountId": "acct_alice_1",
                            "tenantId": "default",
                            "role": "member",
                            "status": "active",
                            "email": "alice@example.test",
                            "hasPassword": True,
                            "tokenVersion": 1,
                        }
                    ],
                    "oauthIdentities": [],
                    "invites": [],
                    "registrationPolicy": "invite_only",
                },
                "flow": {
                    "purpose": "link",
                    "provider": "github",
                    "linkUserId": "usr_alice_1",
                    "linkTokenVersion": 1,
                    "reauthFresh": True,
                },
                "verifiedIdentity": {
                    "provider": "github",
                    "subject": "987654321",
                    "email": "alice@example.test",
                    "emailVerified": True,
                },
                "expected": {
                    "httpStatus": 200,
                    "errorCode": None,
                    "auditAction": "oauth.identity_linked",
                    "identitiesCreated": 1,
                },
            },
        ],
        "dualTrackExchangeContract": {
            "rhea710CookieModeDisabled": {
                "endpoint": "POST /api/hub/v1/auth/oauth/exchange",
                "returnsJsonRefreshToken": True,
                "setsRefreshCookie": False,
                "setsCsrfHeader": False,
                "exchangeCodeTtlWebSec": 30,
                "exchangeCodeTtlAppSec": 60,
            },
            "rhea710CookieModeEnabledWeb": {
                "endpoint": "POST /api/hub/v1/auth/oauth/exchange",
                "returnsJsonRefreshToken": False,
                "setsRefreshCookie": True,
                "setsCsrfHeader": True,
                "forbidsRefreshCookieOnOAuthStartAndCallback": True,
                "flowCookieNameHttps": "__Secure-botark_oauth_flow",
                "flowCookieNameLoopbackHttp": "botark_oauth_flow",
            },
        },
        "fixtureFiles": {
            "jwksGoogle": "docs/architecture/fixtures/rhea-724/jwks_google_synthetic.json",
            "googleIdTokens": "docs/architecture/fixtures/rhea-724/google_id_tokens_synthetic.json",
            "githubIdp": "docs/architecture/fixtures/rhea-724/github_idp_synthetic.json",
        },
    }

    VECTORS_PATH.write_text(json.dumps(vectors, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # Manifest of all generated JSON artifacts
    manifest_entries = {}
    for name, path in [
        ("jwks_google_synthetic.json", jwks_path),
        ("google_id_tokens_synthetic.json", google_tokens_path),
        ("github_idp_synthetic.json", github_path),
        ("rhea-724-oauth-test-vectors.json", VECTORS_PATH),
    ]:
        raw = path.read_bytes()
        manifest_entries[name] = {
            "relativePath": str(path.relative_to(ARCH_DIR.parent.parent)),
            "bytes": len(raw),
            "sha256": sha256_bytes_hex(raw),
        }

    manifest = {
        "schemaVersion": "rhea-724-fixture-manifest/v1",
        "privacyAttestation": {
            "syntheticOnly": True,
            "containsRealUserData": False,
            "containsRealSecrets": False,
            "containsPrivateKeyMaterial": False,
        },
        "files": manifest_entries,
    }
    (FIXTURE_DIR / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return manifest


def main() -> int:
    manifest = build_all()
    print(f"Generated {len(manifest['files'])} RHEA-724 synthetic OAuth artifacts:")
    for name, meta in manifest["files"].items():
        print(f"  - {name}: {meta['bytes']} bytes, sha256={meta['sha256'][:16]}...")
    return 0


if __name__ == "__main__":
    sys.exit(main())
