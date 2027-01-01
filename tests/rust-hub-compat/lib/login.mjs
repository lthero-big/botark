import { randomBytes } from 'node:crypto'

/** A password login of a chosen system. The app itself only ever reports the one it runs on. */
export async function loginAs(endpointUrl, body) {
  const response = await fetch(endpointUrl + '/api/hub/v1/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Timestamp': String(Date.now()),
      'X-Hub-Nonce': 'hubn_' + randomBytes(16).toString('hex'),
    },
    body: JSON.stringify(body),
  })
  const session = await response.json()
  if (!response.ok) throw new Error(`Login refused: ${response.status} ${session.code}`)
  return session
}
