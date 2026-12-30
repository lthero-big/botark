import { describe, expect, it } from 'vitest'
import {
  formatDirectDmRelayError,
  RELAY_FAILURE_REASON_CODES,
  sanitizeRelayFailureReason
} from './relayFailureReasons.ts'

describe('Relay failure reasons whitelist (RHEA-923 Scheme B)', () => {
  const MAIN_SESSION_CODES = [
    'MAIN_SESSION_NOT_AUTHORIZED',
    'MAIN_SESSION_AUTOMATION_FORBIDDEN',
    'MAIN_SESSION_AGENT_MISMATCH',
    'MAIN_SESSION_SHARED_SCOPE_FORBIDDEN',
    'MAIN_SESSION_AUTH_REVOKED'
  ] as const

  it('whitelists all 5 main-session error codes and maps each to sanitized guidance', () => {
    for (const code of MAIN_SESSION_CODES) {
      expect(RELAY_FAILURE_REASON_CODES).toContain(code)
      expect(sanitizeRelayFailureReason(code)).toBe(code)
      expect(sanitizeRelayFailureReason(`  ${code}  `)).toBe(code)

      const formatted = formatDirectDmRelayError({ errorCode: code })
      expect(formatted.title).not.toBe('本轮执行未完成')
      expect(formatted.badge.length).toBeGreaterThan(0)
      expect(formatted.toastAction.length).toBeGreaterThan(0)
      // Must never echo internal raw codes or leak paths/IDs
      expect(formatted.title).not.toContain(code)
    }
  })

  it('rejects arbitrary upstream strings, file paths, tokens, and internal IDs from the whitelist', () => {
    const rawLeaks = [
      'Error: /Users/alice/Library/Application Support/BotArk/secrets.json',
      'sk-secret-token-123456',
      'MAIN_SESSION_NOT_AUTHORIZED: acct_real_999',
      'connectrpc HTTP 400 failed_precondition: Reset is not available'
    ]
    for (const leak of rawLeaks) {
      expect(sanitizeRelayFailureReason(leak)).toBeUndefined()
      const formatted = formatDirectDmRelayError({ errorMessage: leak })
      expect(formatted.title).toBe('本轮执行未完成')
      expect(formatted.title).not.toContain(leak)
      expect(formatted.toastAction).not.toContain(leak)
    }
  })
})
