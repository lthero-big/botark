/**
 * Local-first secret isolation guard for the Hub prototype.
 *
 * Enforces the project security boundary:
 * - Raw provider cookies, OAuth/Bearer tokens, API keys, PEM private keys, and
 *   local `bothub-vault` / `internal.*` blobs must NEVER enter the Hub event log
 *   or cross-device sync stream.
 * - Default mode is fail-closed (`assertNoSecrets`) on live Hub writes; dry-run
 *   legacy migration uses `redactSecretsInText` to report findings without mutating
 *   source stores.
 */
import { HubError } from './contract.ts'

export interface SecretFinding {
  rule: string
  location: string
}

interface SecretPattern {
  rule: string
  regex: RegExp
}

const FORBIDDEN_KEY_RE =
  /^(?:internal\.|cookie|set-cookie|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|vault[_-]?blob|session[_-]?cookie|sapisid|psid)/i

const SECRET_TEXT_PATTERNS: readonly SecretPattern[] = [
  { rule: 'pem-private-key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'openai-style-key', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { rule: 'github-token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { rule: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/ },
  { rule: 'bearer-header', regex: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]{12,}/i },
  { rule: 'google-auth-cookie', regex: /\b(?:SAPISID|__Secure-1PSID|__Secure-3PSID|SIDCC)=[^\s;]{8,}/ },
  { rule: 'vault-internal-ref', regex: /\binternal\.[a-zA-Z0-9._:-]{3,}\b/ }
]

export function scanTextForSecrets(text: string, location = 'text'): SecretFinding[] {
  const findings: SecretFinding[] = []
  for (const pattern of SECRET_TEXT_PATTERNS) {
    if (pattern.regex.test(text)) {
      findings.push({ rule: pattern.rule, location })
    }
  }
  return findings
}

export function scanMetadataForSecrets(
  value: unknown,
  path = 'metadata',
  depth = 0
): SecretFinding[] {
  if (depth > 6 || value === null || value === undefined) return []
  if (typeof value === 'string') {
    return scanTextForSecrets(value, path)
  }
  if (Array.isArray(value)) {
    const out: SecretFinding[] = []
    for (let i = 0; i < value.length; i++) {
      out.push(...scanMetadataForSecrets(value[i], `${path}[${i}]`, depth + 1))
    }
    return out
  }
  if (typeof value === 'object') {
    const out: SecretFinding[] = []
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = `${path}.${key}`
      if (FORBIDDEN_KEY_RE.test(key)) {
        out.push({ rule: 'forbidden-secret-key', location: nextPath })
        continue
      }
      out.push(...scanMetadataForSecrets(entry, nextPath, depth + 1))
    }
    return out
  }
  return []
}

export function assertNoSecrets(text: string, metadata?: Record<string, unknown>): void {
  const findings: SecretFinding[] = [
    ...scanTextForSecrets(text, 'text'),
    ...(metadata ? scanMetadataForSecrets(metadata, 'metadata') : [])
  ]
  if (findings.length > 0) {
    throw new HubError(
      'SECRET_REJECTED',
      `Blocked secret material from entering Hub sync log (${findings.map((f) => `${f.rule}@${f.location}`).join(', ')})`,
      422,
      { findings }
    )
  }
}

export function redactSecretsInText(text: string): { text: string; findings: SecretFinding[] } {
  const findings: SecretFinding[] = []
  let redacted = text
  for (const pattern of SECRET_TEXT_PATTERNS) {
    const globalRe = new RegExp(pattern.regex.source, pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`)
    if (globalRe.test(redacted)) {
      findings.push({ rule: pattern.rule, location: 'text' })
      redacted = redacted.replace(globalRe, `[REDACTED:${pattern.rule}]`)
    }
  }
  return { text: redacted, findings }
}
