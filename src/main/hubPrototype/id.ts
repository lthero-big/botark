/**
 * Cryptographically strong, time-sortable UUIDv7 & stable Hub ID helpers.
 *
 * Replaces non-cryptographic `Date.now() + Math.random()` IDs (`src/shared/id.ts`)
 * for Hub entities so multi-device offline writes and event logs get collision-free,
 * lexicographically time-ordered identifiers (RFC 9562 UUIDv7 with sub-ms monotonicity).
 */
import { randomBytes } from 'node:crypto'

const HUB_ID_RE = /^[a-z]{2,8}_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SAFE_EXTERNAL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:/-]{1,160}$/

let lastTimestampMs = 0
let subMsSeq = 0

function formatUuidHex(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Generates an RFC 9562 UUIDv7 with 48-bit millisecond timestamp and a 12-bit
 * monotonic sub-millisecond counter (`rand_a`) so bursts within the same ms stay
 * strictly ordered lexicographically.
 */
export function generateUuidV7(nowMs = Date.now()): string {
  let ts = Math.max(0, Math.floor(nowMs))
  if (ts <= lastTimestampMs) {
    subMsSeq += 1
    if (subMsSeq > 0x0fff) {
      lastTimestampMs += 1
      subMsSeq = 0
    }
    ts = lastTimestampMs
  } else {
    lastTimestampMs = ts
    subMsSeq = 0
  }

  const bytes = randomBytes(16)
  // 48-bit big-endian Unix ms timestamp
  const high = Math.floor(ts / 0x10000)
  const low = ts & 0xffff
  bytes[0] = (high >>> 24) & 0xff
  bytes[1] = (high >>> 16) & 0xff
  bytes[2] = (high >>> 8) & 0xff
  bytes[3] = high & 0xff
  bytes[4] = (low >>> 8) & 0xff
  bytes[5] = low & 0xff

  // Version 7 + 12-bit monotonic sequence
  bytes[6] = 0x70 | ((subMsSeq >>> 8) & 0x0f)
  bytes[7] = subMsSeq & 0xff

  // RFC 4122 / 9562 variant 10xxxxxx
  bytes[8] = (bytes[8]! & 0x3f) | 0x80

  return formatUuidHex(bytes)
}

export function createConversationId(nowMs?: number): string {
  return `conv_${generateUuidV7(nowMs)}`
}

export function createMessageId(nowMs?: number): string {
  return `msg_${generateUuidV7(nowMs)}`
}

export function createEventId(nowMs?: number): string {
  return `evt_${generateUuidV7(nowMs)}`
}

export function createDeviceId(nowMs?: number): string {
  return `dev_${generateUuidV7(nowMs)}`
}

export function isValidHubUuidId(value: string): boolean {
  return HUB_ID_RE.test(value)
}

export function isValidEntityId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_EXTERNAL_ID_RE.test(value)
}

export function isValidIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && IDEMPOTENCY_KEY_RE.test(value)
}
