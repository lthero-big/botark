// Synthetic policy oracle only. Tokens and transport identities are test labels.
export function createFixture() {
  let now = 0
  let paired = false
  let member = true
  const audit = []
  const calls = []
  const sessions = new Map()
  const scope = { tenant: 't1', account: 'a1', actor: 'alice', device: 'phone' }
  const events = [
    { seq: 1, room: 'r1', text: 'first', cookie: 'COOKIE' },
    { seq: 2, room: 'r1', text: 'PRIVATE', audience: 'bob' },
    { seq: 3, room: 'r2', text: 'OTHER_ROOM' },
    { seq: 4, room: 'r1', text: 'last', apiKey: 'KEY' }
  ]
  const files = new Map([
    ['public', { parent: 1, data: 'sample' }],
    ['private', { parent: 2, data: 'PRIVATE_FILE' }],
    ['other', { parent: 3, data: 'OTHER_FILE' }]
  ])

  function request(peer, input) {
    const { op, token } = input
    const action = ['pair', 'sync', 'file', 'tool'].includes(op) ? op : 'unknown'
    function finish(status, data = {}) {
      audit.push({ at: now, action, status, subject: session?.actor ?? 'anonymous' })
      return { status, ...data }
    }
    const session = sessions.get(token)
    if (op === 'pair') {
      if (paired || now >= 5 || peer !== scope.device || input.ticket !== 'ONCE') return finish(401)
      paired = true
      sessions.set('SESSION', { ...scope, expires: now + 10 })
      return finish(201, { token: 'SESSION' })
    }
    if (!session || now >= session.expires || peer !== session.device) return finish(401)
    if (!member || input.room !== 'r1' ||
        Object.keys(scope).some(key => input[key] !== session[key])) return finish(403)

    const visible = event => event.room === input.room &&
      (!event.audience || event.audience === session.actor)
    if (op === 'sync') {
      const cursor = input.cursor ?? 0
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > events.length) return finish(400)
      return finish(200, {
        events: events.filter(e => visible(e) && e.seq > cursor).map(({ seq, text }) => ({ seq, text }))
      })
    }
    if (op === 'file') {
      const file = files.get(input.id)
      if (!file || !events.some(e => e.seq === file.parent && visible(e))) return finish(403)
      return finish(200, { data: file.data })
    }
    if (op === 'tool' && input.agent === 'reader' && input.tool === 'count') {
      calls.push({ agent: input.agent, tool: input.tool })
      return finish(200, { count: events.filter(visible).length })
    }
    return finish(403)
  }
  return {
    request, audit, calls,
    advance(seconds) { now += seconds },
    revoke() { sessions.clear() },
    leave() { member = false }
  }
}
