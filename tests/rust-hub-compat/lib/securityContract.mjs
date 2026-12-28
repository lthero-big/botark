/**
 * Shared Hub security contract allowlists and bind-policy assertions for
 * Rust Hub protocol regression suites (`tests/rust-hub-compat/verify-hub-parity.mjs`).
 *
 * Extracted from the retired TS Hub prototype (RHEA-764) so protocol/security
 * regression gates remain completely self-contained and zero-dependency.
 */

export const ALLOWED_AUDIT_ACTIONS = Object.freeze([
  'pairing.issued',
  'pairing.completed',
  'pairing.rejected',
  'ws.ticket_issued',
  'ws.connected',
  'ws.revoked_disconnect',
  'auth.failed',
  'auth.expired',
  'auth.revoked',
  'session.refreshed',
  'session.replay_revoked',
  'device.revoked',
  'stream.closed',
  'envelope.verified',
  'envelope.rejected',
  'replay.blocked',
  'rate_limited',
  'acl.denied',
  'secret.blocked',
  'tool.authorized',
  'tool.denied',
  'attachment.authorized',
  'attachment.denied',
  'message.deleted',
  'account.policy_updated',
  'delegation.created',
  'delegation.denied',
  'delegation.revoked',
  'node.status_updated',
  'dispatch.node_offline',
  'unknown'
])

export const ALLOWED_AUDIT_REASONS = Object.freeze([
  'OK',
  'UNAUTHORIZED',
  'TOKEN_EXPIRED',
  'DEVICE_REVOKED',
  'PEER_MISMATCH',
  'FINGERPRINT_MISMATCH',
  'SIGNATURE_INVALID',
  'REPLAY_DETECTED',
  'RATE_LIMITED',
  'FORBIDDEN',
  'SECRET_REJECTED',
  'MEMBERSHIP_REVOKED',
  'CLIENT_CLOSED',
  'CONTENT_SHREDDED',
  'ACCOUNT_ISOLATED',
  'EXECUTION_NODE_OFFLINE',
  'AMBIGUOUS_NAME_ROUTING'
])

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host).trim().toLowerCase())
}

export function assertSafeBindPolicy(host, tls) {
  if (isLoopbackHost(host)) return
  if (!tls) {
    throw Object.assign(
      new Error(`Refusing to bind non-loopback host "${host}" without TLS 1.3 (key + cert required)`),
      { code: 'TLS_REQUIRED', status: 500, details: { host } }
    )
  }
  const version = tls.tlsVersion ?? '1.3'
  if (version !== '1.3') {
    throw Object.assign(
      new Error(`Non-loopback Hub transport strictly requires TLS 1.3 (got TLS ${version})`),
      { code: 'TLS_REQUIRED', status: 500, details: { host, tlsVersion: version } }
    )
  }
}
