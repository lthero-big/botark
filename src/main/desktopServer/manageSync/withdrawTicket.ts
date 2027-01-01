import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { asObj } from '@shared/parse'
import type { ManageEndpoint } from './manageSyncStore'

/** Everything needed to end one Hub login, and where to send it. */
export interface WithdrawTicket {
  readonly hubId: string
  readonly accountId: string
  readonly deviceId: string
  readonly endpoint: ManageEndpoint
  readonly ticket: string
}

const PREFIX = 'mt1'

/**
 * The keychain encryption of the system hides a text but does not notice changes to it. So it only
 * holds a random key, and that key protects the ticket together with its destination.
 */
export async function sealTicket(
  value: WithdrawTicket, protect: (text: string) => Promise<string>
): Promise<string> {
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return [
    PREFIX, await protect(key.toString('base64')), iv.toString('base64'),
    cipher.getAuthTag().toString('base64'), body.toString('base64')
  ].join('.')
}

/** Throws if the keychain is not available or anything was changed. */
export async function openTicket(
  sealed: string, unprotect: (sealed: string) => Promise<string>
): Promise<WithdrawTicket> {
  const [prefix, key, iv, tag, body, ...rest] = sealed.split('.')
  if (prefix !== PREFIX || !key || !iv || !tag || !body || rest.length) throw new Error('bad_ticket')
  const opened = Buffer.from(await unprotect(key), 'base64')
  const decipher = createDecipheriv('aes-256-gcm', opened, Buffer.from(iv, 'base64'), { authTagLength: 16 })
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  const text = Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8')
  const value = asObj(JSON.parse(text))
  const named = ['hubId', 'accountId', 'deviceId', 'ticket'].every((key) => typeof value?.[key] === 'string')
  if (!named || !asObj(value?.['endpoint'])) throw new Error('bad_ticket')
  return value as unknown as WithdrawTicket
}
