//! Cryptographic primitives byte-compatible with the TypeScript Hub prototype:
//! - `botark-hub-enc-v1` AES-256-GCM at-rest envelope (`[12B IV][ciphertext][16B GCM tag]`, base64)
//! - HKDF-SHA256 Trust Zone 2B vault key derivation (`salt=hubId`, `info="botark-tz2b-vault-v1"`)
//! - Per-connector DEK envelope encryption with AAD (`botark-tz2b-v1|...`)
//! - Scrypt password hashing & constant-time verification (`scrypt$16384$8$1$salt$derived64`)
//! - HMAC-SHA256 signed sync envelopes and principal/scope-bound opaque sync cursors
//! - RFC 9562 monotonic UUIDv7 generation

use crate::error::{HubError, HubResult};
use crate::models::{BoundCursorPayload, SealedRecordSecret, SignedSyncEnvelope};
use aes_gcm::aead::{Aead, AeadInPlace, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::{STANDARD as BASE64_STD, URL_SAFE_NO_PAD as BASE64_URL};
use base64::Engine;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use http::StatusCode;
use rand::RngCore;
use scrypt::{scrypt, Params as ScryptParams};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

type HmacSha256 = Hmac<Sha256>;

pub const ENVELOPE_FORMAT_V1: &str = "botark-hub-enc-v1";
pub const ATTACHMENT_ENVELOPE_FORMAT_V1: &str = "botark-hub-att-v1";
pub const ENVELOPE_CIPHER_AES_256_GCM: &str = "AES-256-GCM";
pub const TZ2B_HKDF_INFO: &[u8] = b"botark-tz2b-vault-v1";
pub const ATTACHMENT_HKDF_INFO: &[u8] = b"botark-hub-attachment-v1";
pub const COOKIE_BIND_HKDF_INFO: &[u8] = b"botark-hub-cookie-bind-v1";
pub const CSRF_HKDF_INFO: &[u8] = b"botark-hub-web-csrf-v1";

const SCRYPT_N: u32 = 16384;
const SCRYPT_LOG_N: u8 = 14; // 1 << 14 == 16384
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
const SCRYPT_KEYLEN: usize = 64;
const DUMMY_SALT: &[u8] = b"botark-dummy-salt-constant-time!";

static DUMMY_DERIVED: OnceLock<[u8; SCRYPT_KEYLEN]> = OnceLock::new();

fn get_dummy_derived() -> &'static [u8; SCRYPT_KEYLEN] {
    DUMMY_DERIVED.get_or_init(|| {
        let params = ScryptParams::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN)
            .expect("valid scrypt params");
        let mut out = [0u8; SCRYPT_KEYLEN];
        scrypt(b"botark-dummy-password-never-matches", DUMMY_SALT, &params, &mut out)
            .expect("dummy scrypt");
        out
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedEnvelopeV1 {
    pub format: String,
    pub cipher: String,
    pub payload: String,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn random_bytes(len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut buf);
    buf
}

pub fn random_base64url(len: usize) -> String {
    BASE64_URL.encode(random_bytes(len))
}

pub fn random_hex(len: usize) -> String {
    hex::encode(random_bytes(len))
}

pub fn generate_master_key_base64url() -> String {
    random_base64url(32)
}

pub fn decode_base64url_tolerant(input: &str) -> Result<Vec<u8>, base64::DecodeError> {
    let trimmed = input.trim().trim_end_matches('=');
    BASE64_URL.decode(trimmed)
}

pub fn decode_master_key(key_base64url: &str) -> HubResult<Zeroizing<[u8; 32]>> {
    let decoded = decode_base64url_tolerant(key_base64url).map_err(|_| {
        HubError::new(
            "INVALID_INPUT",
            "At-rest encryption key is not valid base64url",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    if decoded.len() != 32 {
        return Err(HubError::new(
            "INVALID_INPUT",
            format!(
                "At-rest encryption key must be 32 bytes (got {})",
                decoded.len()
            ),
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }
    let mut arr = Zeroizing::new([0u8; 32]);
    arr.copy_from_slice(&decoded);
    Ok(arr)
}

pub fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn compute_key_fingerprint(key_base64url: &str) -> String {
    sha256_hex(key_base64url)[..16].to_string()
}

pub fn safe_equal_str(a: &str, b: &str) -> bool {
    let ba = a.as_bytes();
    let bb = b.as_bytes();
    if ba.len() != bb.len() {
        return false;
    }
    bool::from(ba.ct_eq(bb))
}

/// Derives the Trust Zone 2B vault master key using HKDF-SHA256 identically to Node's:
/// `hkdfSync('sha256', Buffer.from(masterKey, 'base64url'), Buffer.from(hubId, 'utf8'), Buffer.from('botark-tz2b-vault-v1', 'utf8'), 32)`
pub fn derive_tz2b_vault_key_base64url(master_key_base64url: &str, hub_id: &str) -> HubResult<String> {
    let ikm = decode_master_key(master_key_base64url)?;
    let hk = Hkdf::<Sha256>::new(Some(hub_id.as_bytes()), ikm.as_slice());
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand(TZ2B_HKDF_INFO, okm.as_mut_slice()).map_err(|_| {
        HubError::internal("HKDF-SHA256 Trust Zone 2B key derivation failed")
    })?;
    Ok(BASE64_URL.encode(okm.as_slice()))
}

/// Derives the dedicated attachment blob encryption key using HKDF-SHA256
/// (`salt = hubId`, `info = "botark-hub-attachment-v1"`).
pub fn derive_attachment_key_base64url(master_key_base64url: &str, hub_id: &str) -> HubResult<String> {
    let ikm = decode_master_key(master_key_base64url)?;
    let hk = Hkdf::<Sha256>::new(Some(hub_id.as_bytes()), ikm.as_slice());
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand(ATTACHMENT_HKDF_INFO, okm.as_mut_slice()).map_err(|_| {
        HubError::internal("HKDF-SHA256 attachment key derivation failed")
    })?;
    Ok(BASE64_URL.encode(okm.as_slice()))
}

/// Derives the Hub Web Refresh Cookie MAC binding key using HKDF-SHA256
/// (`salt = hubId`, `info = "botark-hub-cookie-bind-v1"`).
pub fn derive_cookie_bind_key(master_key_base64url: &str, hub_id: &str) -> HubResult<Zeroizing<[u8; 32]>> {
    let ikm = decode_master_key(master_key_base64url)?;
    let hk = Hkdf::<Sha256>::new(Some(hub_id.as_bytes()), ikm.as_slice());
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand(COOKIE_BIND_HKDF_INFO, okm.as_mut_slice()).map_err(|_| {
        HubError::internal("HKDF-SHA256 cookie bind key derivation failed")
    })?;
    Ok(okm)
}

/// Derives the Hub Web CSRF HMAC signing key using HKDF-SHA256
/// (`salt = hubId`, `info = "botark-hub-web-csrf-v1"`).
pub fn derive_csrf_key(master_key_base64url: &str, hub_id: &str) -> HubResult<Zeroizing<[u8; 32]>> {
    let ikm = decode_master_key(master_key_base64url)?;
    let hk = Hkdf::<Sha256>::new(Some(hub_id.as_bytes()), ikm.as_slice());
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand(CSRF_HKDF_INFO, okm.as_mut_slice()).map_err(|_| {
        HubError::internal("HKDF-SHA256 CSRF key derivation failed")
    })?;
    Ok(okm)
}

/// Computes raw 32-byte HMAC-SHA256 using the crate's existing `Hmac<Sha256>` primitive.
pub fn hmac_sha256_bytes(key: &[u8], msg: &[u8]) -> HubResult<[u8; 32]> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key)
        .map_err(|_| HubError::internal("HMAC-SHA256 init failed"))?;
    mac.update(msg);
    let mut out = [0u8; 32];
    out.copy_from_slice(&mac.finalize().into_bytes());
    Ok(out)
}

/// Encrypts ephemeral in-memory bytes (e.g. `PendingCookieRefreshReceipt`) with a process-ephemeral
/// 256-bit key and AAD using AES-256-GCM. Never persisted to disk.
pub fn seal_ephemeral_memory_bytes(
    plaintext: &[u8],
    key: &[u8; 32],
    aad: &[u8],
) -> HubResult<([u8; 12], Zeroizing<Vec<u8>>)> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| HubError::internal("Failed to initialize ephemeral AES-256-GCM cipher"))?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| HubError::internal("Ephemeral memory encryption failed"))?;
    Ok((iv, Zeroizing::new(ct)))
}

/// Decrypts ephemeral in-memory bytes encrypted by `seal_ephemeral_memory_bytes`.
pub fn unseal_ephemeral_memory_bytes(
    iv: &[u8; 12],
    ciphertext: &[u8],
    key: &[u8; 32],
    aad: &[u8],
) -> HubResult<Zeroizing<Vec<u8>>> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| HubError::internal("Failed to initialize ephemeral AES-256-GCM decipher"))?;
    let pt = cipher
        .decrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| HubError::unauthorized("Authentication failed"))?;
    Ok(Zeroizing::new(pt))
}

/// Builds the AAD binding attachment ciphertext to `(tenantId, conversationId, attachmentId)`
/// to prevent cross-conversation or cross-tenant blob swapping at rest.
pub fn build_attachment_aad(tenant_id: &str, conversation_id: &str, attachment_id: &str) -> String {
    format!("{}|{}|{}", tenant_id, conversation_id, attachment_id)
}

/// Encrypts raw attachment bytes into a `botark-hub-att-v1` AES-256-GCM JSON envelope with AAD.
pub fn encrypt_attachment_blob(bytes: &[u8], key_base64url: &str, aad: &str) -> HubResult<String> {
    let key = decode_master_key(key_base64url)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_slice())
        .map_err(|_| HubError::internal("Failed to initialize AES-256-GCM attachment cipher"))?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let nonce = Nonce::from_slice(&iv);
    let ct_and_tag = cipher
        .encrypt(
            nonce,
            Payload {
                msg: bytes,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| HubError::internal("AES-256-GCM attachment encryption failed"))?;

    let mut combined = Vec::with_capacity(12 + ct_and_tag.len());
    combined.extend_from_slice(&iv);
    combined.extend_from_slice(&ct_and_tag);

    let envelope = EncryptedEnvelopeV1 {
        format: ATTACHMENT_ENVELOPE_FORMAT_V1.to_string(),
        cipher: ENVELOPE_CIPHER_AES_256_GCM.to_string(),
        payload: BASE64_STD.encode(&combined),
    };
    serde_json::to_string(&envelope)
        .map_err(|e| HubError::internal(format!("Attachment envelope serialization failed: {e}")))
}

/// Decrypts a `botark-hub-att-v1` AES-256-GCM JSON envelope verifying its bound AAD.
pub fn decrypt_attachment_blob(raw_json: &str, key_base64url: &str, aad: &str) -> HubResult<Vec<u8>> {
    let key = decode_master_key(key_base64url)?;
    let parsed: EncryptedEnvelopeV1 = serde_json::from_str(raw_json).map_err(|_| {
        HubError::new(
            "INVALID_INPUT",
            "Invalid encrypted attachment envelope",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    if parsed.format != ATTACHMENT_ENVELOPE_FORMAT_V1
        || parsed.cipher != ENVELOPE_CIPHER_AES_256_GCM
    {
        return Err(HubError::new(
            "INVALID_INPUT",
            "Invalid encrypted attachment envelope header",
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }
    let combined = BASE64_STD.decode(parsed.payload.trim()).map_err(|_| {
        HubError::new(
            "INVALID_INPUT",
            "Invalid base64 payload in encrypted attachment envelope",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    if combined.len() < 28 {
        return Err(HubError::new(
            "INVALID_INPUT",
            "Truncated encrypted attachment payload",
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }
    let (iv, ct_and_tag) = combined.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key.as_slice())
        .map_err(|_| HubError::internal("Failed to initialize AES-256-GCM attachment decipher"))?;
    cipher
        .decrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: ct_and_tag,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| {
            HubError::new(
                "FORBIDDEN",
                "Attachment ciphertext authentication failed (wrong key, AAD mismatch, or tampered payload)",
                StatusCode::FORBIDDEN,
            )
        })
}

/// Encrypts plaintext into the exact TS-compatible `botark-hub-enc-v1` JSON envelope
/// using a caller-provided 12-byte IV (for deterministic vector verification).
/// Payload layout: `base64([12B IV][ciphertext][16B GCM auth tag])`.
pub fn encrypt_at_rest_with_iv(
    plaintext: &str,
    key_base64url: &str,
    iv: &[u8; 12],
) -> HubResult<String> {
    encrypt_buffer(plaintext.as_bytes().to_vec(), key_base64url, *iv)
}

pub(crate) fn encrypt_buffer(
    mut bytes: Vec<u8>,
    key_base64url: &str,
    iv: [u8; 12],
) -> HubResult<String> {
    let key = decode_master_key(key_base64url)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_slice())
        .map_err(|_| HubError::internal("Failed to initialize AES-256-GCM cipher"))?;
    cipher
        .encrypt_in_place(Nonce::from_slice(&iv), &[], &mut bytes)
        .map_err(|_| HubError::internal("AES-256-GCM encryption failed"))?;
    // 12-byte IV ends at a base64 quantum boundary.
    // Standard base64 contains no JSON escape characters.
    const PREFIX: &str = r#"{"format":"botark-hub-enc-v1","cipher":"AES-256-GCM","payload":""#;
    const SUFFIX: &str = r#""}"#;
    let len = PREFIX.len() + 16 + bytes.len().div_ceil(3) * 4 + SUFFIX.len();
    let mut envelope = String::with_capacity(len);
    envelope.push_str(PREFIX);
    BASE64_STD.encode_string(iv, &mut envelope);
    BASE64_STD.encode_string(&bytes, &mut envelope);
    envelope.push_str(SUFFIX);
    Ok(envelope)
}

/// Encrypts plaintext into the exact TS-compatible `botark-hub-enc-v1` JSON envelope.
/// Payload layout: `base64([12B IV][ciphertext][16B GCM auth tag])`.
pub fn encrypt_at_rest(plaintext: &str, key_base64url: &str) -> HubResult<String> {
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    encrypt_at_rest_with_iv(plaintext, key_base64url, &iv)
}

/// Decrypts a `botark-hub-enc-v1` JSON envelope produced by either TS or Rust.
pub fn decrypt_at_rest(raw_json: &str, key_base64url: &str) -> HubResult<String> {
    let key = decode_master_key(key_base64url)?;
    let parsed: EncryptedEnvelopeV1 = serde_json::from_str(raw_json).map_err(|_| {
        HubError::new(
            "INVALID_INPUT",
            "Invalid encrypted Hub storage envelope",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    if parsed.format != ENVELOPE_FORMAT_V1 || parsed.cipher != ENVELOPE_CIPHER_AES_256_GCM {
        return Err(HubError::new(
            "INVALID_INPUT",
            "Invalid encrypted Hub storage envelope",
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }

    let combined = BASE64_STD.decode(parsed.payload.trim()).map_err(|_| {
        HubError::new(
            "INVALID_INPUT",
            "Invalid base64 payload in encrypted Hub storage envelope",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    if combined.len() < 28 {
        return Err(HubError::new(
            "INVALID_INPUT",
            "Truncated encrypted Hub storage payload",
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }

    let (iv, ct_and_tag) = combined.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key.as_slice())
        .map_err(|_| HubError::internal("Failed to initialize AES-256-GCM decipher"))?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(iv), ct_and_tag)
        .map_err(|_| {
            HubError::new(
                "INVALID_INPUT",
                "Encrypted Hub storage authentication failed (wrong key or tampered payload)",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    String::from_utf8(plaintext).map_err(|_| {
        HubError::new(
            "INVALID_INPUT",
            "Decrypted Hub storage payload is not valid UTF-8",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })
}

/// Builds the exact Trust Zone 2B AAD string matching `cloudConnectorVault.ts`.
pub fn build_connector_aad(
    tenant_id: &str,
    hub_id: &str,
    provider_id: &str,
    account_id: &str,
    bot_id: &str,
    connector_id: &str,
    key_version: u32,
) -> Vec<u8> {
    format!(
        "botark-tz2b-v1|{}|{}|{}|{}|{}|{}|v{}",
        tenant_id, hub_id, provider_id, account_id, bot_id, connector_id, key_version
    )
    .into_bytes()
}

/// Per-connector envelope encryption matching `sealRecordSecret` in `cloudConnectorVault.ts`.
pub fn seal_record_secret(
    secret_json: &str,
    master_key: &[u8; 32],
    aad: &[u8],
    version: u32,
) -> HubResult<SealedRecordSecret> {
    let mut data_key = Zeroizing::new([0u8; 32]);
    rand::thread_rng().fill_bytes(data_key.as_mut_slice());

    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let data_cipher = Aes256Gcm::new_from_slice(data_key.as_slice())
        .map_err(|_| HubError::internal("AES-256-GCM init failed"))?;
    let ct_and_tag = data_cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: secret_json.as_bytes(),
                aad,
            },
        )
        .map_err(|_| HubError::internal("Connector secret encryption failed"))?;
    let split_idx = ct_and_tag.len() - 16;
    let (ciphertext, tag) = ct_and_tag.split_at(split_idx);

    let mut wrap_iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut wrap_iv);
    let wrap_cipher = Aes256Gcm::new_from_slice(master_key.as_slice())
        .map_err(|_| HubError::internal("AES-256-GCM wrap init failed"))?;
    let wrapped_and_tag = wrap_cipher
        .encrypt(
            Nonce::from_slice(&wrap_iv),
            Payload {
                msg: data_key.as_slice(),
                aad,
            },
        )
        .map_err(|_| HubError::internal("Connector DEK wrap failed"))?;
    let wrap_split = wrapped_and_tag.len() - 16;
    let (wrapped_key, wrap_tag) = wrapped_and_tag.split_at(wrap_split);

    Ok(SealedRecordSecret {
        version,
        iv_base64: BASE64_STD.encode(iv),
        tag_base64: BASE64_STD.encode(tag),
        wrapped_key_base64: BASE64_STD.encode(wrapped_key),
        wrapped_key_iv_base64: BASE64_STD.encode(wrap_iv),
        wrapped_key_tag_base64: BASE64_STD.encode(wrap_tag),
        ciphertext_base64: BASE64_STD.encode(ciphertext),
    })
}

/// Unseals a per-connector secret encrypted by either TS or Rust `sealRecordSecret`.
pub fn unseal_record_secret(
    sealed: &SealedRecordSecret,
    master_key: &[u8; 32],
    aad: &[u8],
) -> HubResult<String> {
    let wrap_iv = BASE64_STD
        .decode(sealed.wrapped_key_iv_base64.trim())
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    let wrapped_key = BASE64_STD
        .decode(sealed.wrapped_key_base64.trim())
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    let wrap_tag = BASE64_STD
        .decode(sealed.wrapped_key_tag_base64.trim())
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    if wrap_iv.len() != 12 || wrap_tag.len() != 16 {
        return Err(HubError::forbidden("Connector secret integrity check failed"));
    }

    let mut wrapped_combined = Vec::with_capacity(wrapped_key.len() + 16);
    wrapped_combined.extend_from_slice(&wrapped_key);
    wrapped_combined.extend_from_slice(&wrap_tag);

    let wrap_cipher = Aes256Gcm::new_from_slice(master_key.as_slice())
        .map_err(|_| HubError::internal("AES-256-GCM unwrap init failed"))?;
    let data_key = Zeroizing::new(
        wrap_cipher
            .decrypt(
                Nonce::from_slice(&wrap_iv),
                Payload {
                    msg: &wrapped_combined,
                    aad,
                },
            )
            .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?,
    );

    let iv = BASE64_STD
        .decode(sealed.iv_base64.trim())
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    let ciphertext = BASE64_STD
        .decode(sealed.ciphertext_base64.trim())
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    let tag = BASE64_STD
        .decode(sealed.tag_base64.trim())
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err(HubError::forbidden("Connector secret integrity check failed"));
    }

    let mut ct_combined = Vec::with_capacity(ciphertext.len() + 16);
    ct_combined.extend_from_slice(&ciphertext);
    ct_combined.extend_from_slice(&tag);

    let data_cipher = Aes256Gcm::new_from_slice(data_key.as_slice())
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    let plaintext = data_cipher
        .decrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: &ct_combined,
                aad,
            },
        )
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))?;
    String::from_utf8(plaintext)
        .map_err(|_| HubError::forbidden("Connector secret integrity check failed"))
}

/// Scrypt password hashing compatible with TS `hashPasswordScrypt`:
/// `scrypt$16384$8$1$<16B salt base64url>$<64B key base64url>`
pub fn hash_password_scrypt(password: &str) -> HubResult<String> {
    if password.len() < 10 || password.len() > 128 {
        return Err(HubError::invalid_input("Password must be 10-128 characters"));
    }
    if password.trim().is_empty() {
        return Err(HubError::invalid_input("Password cannot be blank whitespace"));
    }
    let salt = random_bytes(16);
    let params = ScryptParams::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN)
        .map_err(|_| HubError::internal("Invalid scrypt params"))?;
    let mut derived = Zeroizing::new([0u8; SCRYPT_KEYLEN]);
    scrypt(password.as_bytes(), &salt, &params, derived.as_mut_slice())
        .map_err(|_| HubError::internal("Scrypt key derivation failed"))?;
    Ok(format!(
        "scrypt${}${}${}${}${}",
        SCRYPT_N,
        SCRYPT_R,
        SCRYPT_P,
        BASE64_URL.encode(&salt),
        BASE64_URL.encode(derived.as_slice())
    ))
}

fn run_dummy_scrypt(password: &str) {
    let params = ScryptParams::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN)
        .expect("valid dummy scrypt params");
    let mut dummy = [0u8; SCRYPT_KEYLEN];
    let _ = scrypt(password.as_bytes(), DUMMY_SALT, &params, &mut dummy);
    let _ = dummy.ct_eq(get_dummy_derived());
}

/// Constant-time scrypt password verification compatible with TS `verifyPasswordScrypt`.
pub fn verify_password_scrypt(password: &str, stored_hash: &str) -> bool {
    if password.is_empty() || password.len() > 128 {
        run_dummy_scrypt("invalid");
        return false;
    }
    let parts: Vec<&str> = stored_hash.split('$').collect();
    if parts.len() != 6 || parts[0] != "scrypt" {
        run_dummy_scrypt(password);
        return false;
    }
    let n: u32 = match parts[1].parse::<u32>() {
        Ok(v) if v >= 2 && v.is_power_of_two() => v,
        _ => {
            run_dummy_scrypt(password);
            return false;
        }
    };
    let log_n = n.trailing_zeros() as u8;
    let r: u32 = match parts[2].parse() {
        Ok(v) if v >= 1 && v <= 64 => v,
        _ => return false,
    };
    let p: u32 = match parts[3].parse() {
        Ok(v) if v >= 1 && v <= 16 => v,
        _ => return false,
    };
    let salt = match decode_base64url_tolerant(parts[4]) {
        Ok(s) if s.len() >= 8 => s,
        _ => return false,
    };
    let expected = match decode_base64url_tolerant(parts[5]) {
        Ok(e) if e.len() == SCRYPT_KEYLEN => e,
        _ => return false,
    };

    let params = match ScryptParams::new(log_n, r, p, expected.len()) {
        Ok(pr) => pr,
        Err(_) => return false,
    };
    let mut derived = Zeroizing::new(vec![0u8; expected.len()]);
    if scrypt(password.as_bytes(), &salt, &params, derived.as_mut_slice()).is_err() {
        return false;
    }
    bool::from(derived.as_slice().ct_eq(&expected))
}

pub fn canonical_sync_envelope_string(envelope: &SignedSyncEnvelope) -> String {
    serde_json::to_string(&serde_json::json!([
        envelope.envelope_id,
        envelope.tenant_id,
        envelope.account_id,
        envelope.device_id,
        envelope.device_key_fingerprint,
        envelope.session_id,
        envelope.nonce,
        envelope.client_seq,
        envelope.sent_at_ms,
        envelope.resource_type,
        envelope.resource_id,
        envelope.action,
        envelope.payload_hash
    ]))
    .unwrap_or_default()
}

pub fn sign_sync_envelope(envelope: &mut SignedSyncEnvelope, signing_key_base64url: &str) -> HubResult<()> {
    let key = decode_base64url_tolerant(signing_key_base64url)
        .map_err(|_| HubError::internal("Invalid signing key"))?;
    let mut mac = <HmacSha256 as Mac>::new_from_slice(&key)
        .map_err(|_| HubError::internal("HMAC init failed"))?;
    mac.update(canonical_sync_envelope_string(envelope).as_bytes());
    envelope.hmac_signature = hex::encode(mac.finalize().into_bytes());
    Ok(())
}

pub fn verify_sync_envelope_signature(
    envelope: &SignedSyncEnvelope,
    signing_key_base64url: &str,
) -> bool {
    if envelope.hmac_signature.is_empty() {
        return false;
    }
    let key = match decode_base64url_tolerant(signing_key_base64url) {
        Ok(k) => k,
        Err(_) => return false,
    };
    let mut mac = match <HmacSha256 as Mac>::new_from_slice(&key) {
        Ok(m) => m,
        Err(_) => return false,
    };
    mac.update(canonical_sync_envelope_string(envelope).as_bytes());
    let expected = hex::encode(mac.finalize().into_bytes());
    safe_equal_str(&envelope.hmac_signature, &expected)
}

pub fn seal_bound_cursor(payload: &BoundCursorPayload, cursor_secret: &[u8]) -> HubResult<String> {
    let json_bytes = serde_json::to_vec(payload)
        .map_err(|_| HubError::internal("Cursor serialization failed"))?;
    let encoded = BASE64_URL.encode(&json_bytes);
    let mut mac = <HmacSha256 as Mac>::new_from_slice(cursor_secret)
        .map_err(|_| HubError::internal("Cursor HMAC init failed"))?;
    mac.update(encoded.as_bytes());
    let tag = BASE64_URL.encode(mac.finalize().into_bytes());
    Ok(format!("cur_{}.{}", encoded, tag))
}

pub fn unseal_bound_cursor(
    opaque_cursor: &str,
    expected_tenant_id: &str,
    expected_actor_id: &str,
    expected_device_id: &str,
    expected_scope: &str,
    cursor_secret: &[u8],
) -> HubResult<BoundCursorPayload> {
    if !opaque_cursor.starts_with("cur_") {
        return Err(HubError::new(
            "INVALID_CURSOR",
            "Malformed opaque sync cursor",
            StatusCode::BAD_REQUEST,
        ));
    }
    let rest = &opaque_cursor[4..];
    let dot = rest.find('.').ok_or_else(|| {
        HubError::new(
            "INVALID_CURSOR",
            "Malformed opaque sync cursor",
            StatusCode::BAD_REQUEST,
        )
    })?;
    if dot == 0 {
        return Err(HubError::new(
            "INVALID_CURSOR",
            "Malformed opaque sync cursor",
            StatusCode::BAD_REQUEST,
        ));
    }
    let encoded = &rest[..dot];
    let mac = &rest[dot + 1..];

    let mut verifier = <HmacSha256 as Mac>::new_from_slice(cursor_secret)
        .map_err(|_| HubError::internal("Cursor HMAC init failed"))?;
    verifier.update(encoded.as_bytes());
    let expected_mac = BASE64_URL.encode(verifier.finalize().into_bytes());
    if !safe_equal_str(mac, &expected_mac) {
        return Err(HubError::new(
            "INVALID_CURSOR",
            "Sync cursor signature verification failed",
            StatusCode::FORBIDDEN,
        ));
    }

    let decoded = decode_base64url_tolerant(encoded).map_err(|_| {
        HubError::new(
            "INVALID_CURSOR",
            "Corrupt opaque sync cursor payload",
            StatusCode::BAD_REQUEST,
        )
    })?;
    let parsed: BoundCursorPayload = serde_json::from_slice(&decoded).map_err(|_| {
        HubError::new(
            "INVALID_CURSOR",
            "Corrupt opaque sync cursor payload",
            StatusCode::BAD_REQUEST,
        )
    })?;
    if parsed.v != 1
        || parsed.tenant_id != expected_tenant_id
        || parsed.actor_id != expected_actor_id
        || parsed.device_id != expected_device_id
        || parsed.scope != expected_scope
    {
        return Err(HubError::new(
            "INVALID_CURSOR",
            "Sync cursor does not match caller principal, device, tenant, or scope",
            StatusCode::FORBIDDEN,
        ));
    }
    Ok(parsed)
}

static LAST_UUID_TS_SEQ: AtomicU64 = AtomicU64::new(0);

/// Generates an RFC 9562 UUIDv7 with 48-bit millisecond timestamp and 12-bit monotonic sequence.
pub fn generate_uuid_v7(now_ms_val: i64) -> String {
    let ts_input = now_ms_val.max(0) as u64;
    let mut prev = LAST_UUID_TS_SEQ.load(Ordering::Relaxed);
    let (ts, seq) = loop {
        let prev_ts = prev >> 12;
        let prev_seq = prev & 0x0fff;
        let (next_ts, next_seq) = if ts_input <= prev_ts {
            if prev_seq >= 0x0fff {
                (prev_ts + 1, 0)
            } else {
                (prev_ts, prev_seq + 1)
            }
        } else {
            (ts_input, 0)
        };
        let next_packed = (next_ts << 12) | (next_seq & 0x0fff);
        match LAST_UUID_TS_SEQ.compare_exchange_weak(
            prev,
            next_packed,
            Ordering::SeqCst,
            Ordering::Relaxed,
        ) {
            Ok(_) => break (next_ts, next_seq as u16),
            Err(actual) => prev = actual,
        }
    };

    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);

    bytes[0] = ((ts >> 40) & 0xff) as u8;
    bytes[1] = ((ts >> 32) & 0xff) as u8;
    bytes[2] = ((ts >> 24) & 0xff) as u8;
    bytes[3] = ((ts >> 16) & 0xff) as u8;
    bytes[4] = ((ts >> 8) & 0xff) as u8;
    bytes[5] = (ts & 0xff) as u8;

    bytes[6] = 0x70 | (((seq >> 8) & 0x0f) as u8);
    bytes[7] = (seq & 0xff) as u8;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    let h = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

#[test]
fn at_rest_envelope_matches_serde_for_all_base64_padding_lengths() {
    let key = [42u8; 32];
    let encoded_key = BASE64_URL.encode(key);
    let iv = [0xff; 12];
    let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
    for plaintext in ["", "a", "ab", "跨端\n\""] {
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&iv), plaintext.as_bytes())
            .unwrap();
        let legacy = serde_json::to_string(&EncryptedEnvelopeV1 {
            format: ENVELOPE_FORMAT_V1.into(),
            cipher: ENVELOPE_CIPHER_AES_256_GCM.into(),
            payload: BASE64_STD.encode([iv.as_slice(), &ciphertext].concat()),
        })
        .unwrap();
        let actual = encrypt_at_rest_with_iv(plaintext, &encoded_key, &iv).unwrap();
        assert_eq!(actual.as_bytes(), legacy.as_bytes());
        assert_eq!(decrypt_at_rest(&actual, &encoded_key).unwrap(), plaintext);
    }
}
