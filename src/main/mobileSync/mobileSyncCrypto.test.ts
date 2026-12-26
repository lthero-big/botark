import { createHash, pbkdf2Sync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  decryptAesGcmCombined,
  deriveKeyFromPassphrase,
  encryptAesGcmCombined,
  PBKDF2_DEFAULT_ITERATIONS,
  PBKDF2_MIN_ITERATIONS
} from './mobileSyncCrypto'

const TEST_SALT = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
const TEST_PASSPHRASE = 'botark-hotfix-passphrase-2026'

describe('mobileSyncCrypto PBKDF2-HMAC-SHA256 key derivation', () => {
  it('matches standard Node crypto.pbkdf2Sync HMAC-SHA256 vector and differs from legacy single-pass SHA-256', () => {
    const derived = deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT)
    const expectedPbkdf2 = pbkdf2Sync(
      Buffer.from(TEST_PASSPHRASE, 'utf8'),
      TEST_SALT,
      PBKDF2_DEFAULT_ITERATIONS,
      32,
      'sha256'
    )
    const legacySingleSha256 = createHash('sha256')
      .update(TEST_SALT)
      .update(Buffer.from(TEST_PASSPHRASE, 'utf8'))
      .digest()

    expect(derived.length).toBe(32)
    expect(derived.equals(expectedPbkdf2)).toBe(true)
    expect(derived.equals(legacySingleSha256)).toBe(false)
  })

  it('encrypts/decrypts AES-256-GCM payload with PBKDF2 key and rejects wrong passphrase or legacy single-pass SHA-256 key', () => {
    const keyBase64Url = deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT).toString('base64url')
    const wrongKeyBase64Url = deriveKeyFromPassphrase('wrong-passphrase', TEST_SALT).toString('base64url')
    const legacySha256KeyBase64Url = createHash('sha256')
      .update(TEST_SALT)
      .update(Buffer.from(TEST_PASSPHRASE, 'utf8'))
      .digest()
      .toString('base64url')

    const plaintext = JSON.stringify({ secret: 'hermes-token-canary' })
    const sealed = encryptAesGcmCombined(plaintext, keyBase64Url)

    expect(decryptAesGcmCombined(sealed, keyBase64Url)).toBe(plaintext)
    expect(() => decryptAesGcmCombined(sealed, wrongKeyBase64Url)).toThrow()
    expect(() => decryptAesGcmCombined(sealed, legacySha256KeyBase64Url)).toThrow()
  })

  it('rejects invalid passphrase, short/non-Buffer salt, and low/non-integer iteration counts', () => {
    expect(() => deriveKeyFromPassphrase('', TEST_SALT)).toThrow()
    expect(() => deriveKeyFromPassphrase('   ', TEST_SALT)).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, Buffer.alloc(0))).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, Buffer.alloc(15, 0xaa))).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, 'not-a-buffer' as unknown as Buffer)).toThrow()

    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT, 0)).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT, -1)).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT, 10_000)).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT, PBKDF2_MIN_ITERATIONS - 1)).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT, PBKDF2_MIN_ITERATIONS + 0.5)).toThrow()
    expect(() => deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT, Number.NaN)).toThrow()

    const custom = deriveKeyFromPassphrase(TEST_PASSPHRASE, TEST_SALT, PBKDF2_MIN_ITERATIONS)
    const expectedCustom = pbkdf2Sync(
      Buffer.from(TEST_PASSPHRASE, 'utf8'),
      TEST_SALT,
      PBKDF2_MIN_ITERATIONS,
      32,
      'sha256'
    )
    expect(custom.equals(expectedCustom)).toBe(true)
  })
})
