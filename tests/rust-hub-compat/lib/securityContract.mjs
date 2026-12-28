/**
 * Shared Hub audit contract allowlists for Rust Hub protocol regression suites
 * (`tests/rust-hub-compat/verify-hub-parity.mjs`).
 *
 * Extracted from the retired TS Hub prototype (RHEA-764) so protocol/security
 * regression gates remain self-contained and zero-dependency.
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
