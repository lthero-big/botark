import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManageCopyRow, ManageNodeView, ManageStatusView } from './manageClient'
import { ASK_AGAIN_MS, CONFIRM_LIMIT_MS, MAX_ASK_AGAIN_MS, ManageCopyViewer, RECHECK_MS, type ManageCopyApi } from './manageCopyViewer'

const BOT = 'hub::grok::acct::bot'
const scope = (dataType: 'tasks' | 'automations') => ({ nodeId: 'n1', platformAccount: 'pa', bot: BOT, dataType })
const denied = Object.assign(new Error('refused'), { status: 403 })
const offline = Object.assign(new Error('offline'), { status: 0 })

let status: ManageStatusView
let node: ManageNodeView
let rows: ManageCopyRow[]
let content: string
let failing: Error | undefined
let api: { [K in keyof ManageCopyApi]: ReturnType<typeof vi.fn<ManageCopyApi[K]>> }
let viewer: ManageCopyViewer

const row = (title: string, checkedAtMs = Date.now()): ManageCopyRow => {
  content = JSON.stringify({ v: 1, items: [{ title }] })
  return {
    scope: scope('tasks'),
    copy: { snapshotSeq: checkedAtMs, sha256: title, publishedAtMs: checkedAtMs, checkedAtMs },
    refresh: { pending: false, failure: null, failedAtMs: null }
  }
}
const wait = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)
const text = (): string => JSON.stringify(viewer.getView())

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  node = { nodeId: 'n1', platform: 'mac', online: true, macLogin: true, supported: true }
  status = { open: true, code: null, nodes: [node] }
  rows = [row('Water the plants')]
  failing = undefined
  const answer = <T,>(value: () => T) => async (): Promise<T> => {
    if (failing) throw failing
    return value()
  }
  api = {
    status: vi.fn(answer(() => status)),
    copies: vi.fn(answer(() => rows)),
    sharedScopes: vi.fn(answer(() => rows.map((r) => r.scope))),
    read: vi.fn(answer(() => content)),
    refresh: vi.fn(answer(() => 'requested' as const)),
    disable: vi.fn(answer(() => undefined))
  }
  viewer = new ManageCopyViewer({ bot: BOT, nodeId: 'n1', api })
})
afterEach(() => {
  viewer.stop()
  vi.useRealTimers()
})

describe('shared copies on the page', () => {
  it('shows the copy with its time while the Mac is off, and asks nothing of it', async () => {
    status = { ...status, nodes: [{ ...node, online: false }] }
    rows = [row('Water the plants', Date.now() - 3_600_000)]
    viewer.start()
    await wait()
    expect(viewer.getView()).toMatchObject({
      access: 'granted', node: { online: false },
      sections: { tasks: { content: { items: [{ title: 'Water the plants' }] }, updatedAtMs: Date.now() - 3_600_000 } }
    })
    expect(api.refresh).not.toHaveBeenCalled()
  })

  it('keeps the old content while a newer one is on its way and when reading fails', async () => {
    rows = [row('old', Date.now() - 3_600_000)]
    viewer.start()
    await wait()
    expect(api.refresh).toHaveBeenCalledTimes(1)
    expect(viewer.getView().sections.tasks).toMatchObject({ refreshing: true, content: { items: [{ title: 'old' }] } })
    rows = [{ ...rows[0]!, refresh: { pending: false, failure: 'read_failed', failedAtMs: Date.now() } }]
    await wait(3_000)
    expect(viewer.getView().sections.tasks).toMatchObject({
      refreshing: false, failure: 'read_failed', content: { items: [{ title: 'old' }] }
    })
    // Not again by itself, only when asked to.
    expect(api.refresh).toHaveBeenCalledTimes(1)
    viewer.retry('tasks')
    await wait()
    expect(api.refresh).toHaveBeenCalledTimes(2)
  })

  it('asks again on the same page after a request that failed', async () => {
    rows = [row('old', Date.now() - 3_600_000)]
    api.refresh.mockRejectedValueOnce(offline)
    viewer.start()
    await wait()
    expect(api.refresh).toHaveBeenCalledTimes(1)
    expect(viewer.getView().sections.tasks?.refreshing).toBe(false)
    await wait(RECHECK_MS)
    expect(api.refresh).toHaveBeenCalledTimes(2)
    expect(viewer.getView().sections.tasks?.refreshing).toBe(true)
  })

  it('asks again when a request was lost, ever more rarely, and stops once there is a newer copy', async () => {
    // Accepted, then forgotten by a restart of the Hub: nothing is pending and nothing gets newer.
    rows = [row('old', Date.now() - 3_600_000)]
    viewer.start()
    await wait()
    await wait(ASK_AGAIN_MS - 1_000)
    expect(api.refresh).toHaveBeenCalledTimes(1)
    await wait(1_000 + RECHECK_MS)
    expect(api.refresh).toHaveBeenCalledTimes(2)
    await wait(ASK_AGAIN_MS + RECHECK_MS)
    expect(api.refresh).toHaveBeenCalledTimes(2)
    await wait(ASK_AGAIN_MS)
    expect(api.refresh).toHaveBeenCalledTimes(3)
    await wait(2 * 3_600_000)
    const calls = api.refresh.mock.calls.length
    expect(calls).toBeLessThanOrEqual(5 + 2 * 3_600_000 / MAX_ASK_AGAIN_MS)
    await wait(MAX_ASK_AGAIN_MS + RECHECK_MS)
    expect(api.refresh).toHaveBeenCalledTimes(calls + 1)

    rows = [row('new')]
    await wait(MAX_ASK_AGAIN_MS + RECHECK_MS)
    expect(text()).toContain('new')
    expect(api.refresh.mock.calls.length).toBeLessThanOrEqual(calls + 2)
    const answered = api.refresh.mock.calls.length
    await wait(3_600_000)
    expect(api.refresh).toHaveBeenCalledTimes(answered)
  })

  it('sends one request however many reasons there are to look', async () => {
    rows = [row('old', Date.now() - 3_600_000)]
    let finish: () => void = () => undefined
    api.refresh.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve('requested') }))
    viewer.start()
    await wait()
    for (let i = 0; i < 5; i++) viewer.notice('manage.changed')
    await wait()
    expect(api.refresh).toHaveBeenCalledTimes(1)
    finish()
    await wait()
    expect(api.refresh).toHaveBeenCalledTimes(1)
  })

  it('asks at once when the page is looked at again, and for another source', async () => {
    rows = [row('old', Date.now() - 3_600_000)]
    viewer.start()
    await wait()
    viewer.resume()
    await wait()
    expect(api.refresh).toHaveBeenCalledTimes(2)
    rows = [{ ...rows[0]!, scope: { ...rows[0]!.scope, platformAccount: 'pb' } }]
    viewer.notice('manage.changed')
    await wait()
    expect(api.refresh).toHaveBeenCalledTimes(3)
  })

  it('never calls an unknown format an empty list', async () => {
    rows = [row('x')]
    content = '{"v":9,"items":[]}'
    viewer.start()
    await wait()
    expect(viewer.getView().sections.tasks).toMatchObject({ unreadable: true })
    expect(viewer.getView().sections.tasks?.content).toBeUndefined()
  })

  it('removes the content at once on a withdrawal, before the server is asked', async () => {
    viewer.start()
    await wait()
    expect(text()).toContain('Water the plants')
    rows = []
    viewer.notice('manage.revoked')
    expect(text()).not.toContain('Water the plants')
    await wait()
    expect(viewer.getView().access).toBe('not_shared')
  })

  it('drops an answer that was still on its way when access ended', async () => {
    let finish: (value: string) => void = () => undefined
    api.read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    viewer.start()
    await wait()
    failing = denied
    viewer.notice('manage.revoked')
    finish(content)
    await wait()
    expect(text()).not.toContain('Water the plants')
    expect(viewer.getView().access).toBe('not_granted')
  })

  it('removes the content 60 seconds after the last confirmation, and brings it back', async () => {
    viewer.start()
    await wait()
    failing = offline
    await wait(CONFIRM_LIMIT_MS - 1)
    expect(text()).toContain('Water the plants')
    await wait(1)
    expect(viewer.getView()).toMatchObject({ access: 'unconfirmed', sections: {} })
    failing = undefined
    await wait(RECHECK_MS)
    expect(text()).toContain('Water the plants')
  })

  it('removes it before anything is shown when a sleeping page wakes up', async () => {
    viewer.start()
    await wait()
    failing = offline
    vi.setSystemTime(Date.now() + CONFIRM_LIMIT_MS)
    viewer.resume()
    expect(viewer.getView().access).toBe('unconfirmed')
  })

  it.each([
    [{ open: false, code: 'manage_awaiting_confirmation' }, 'awaiting_confirmation'],
    [{ open: false, code: 'manage_locked' }, 'locked']
  ])('hides everything while management is closed: %j', async (closed, access) => {
    viewer.start()
    await wait()
    status = { ...status, ...closed }
    await wait(RECHECK_MS)
    expect(viewer.getView()).toMatchObject({ access, sections: {} })
  })

  it('tells "not allowed" from "not turned on"', async () => {
    api.copies.mockResolvedValue([])
    viewer.start()
    await wait()
    expect(viewer.getView().access).toBe('not_granted')
    api.sharedScopes.mockResolvedValue([])
    await wait(RECHECK_MS)
    expect(viewer.getView().access).toBe('not_shared')
  })

  it('stays silent with a Hub that does not know it', async () => {
    api.status.mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }))
    viewer.start()
    await wait()
    expect(viewer.getView().access).toBe('unavailable')
  })

  it('switches off, and leaves nothing in memory after closing', async () => {
    viewer.start()
    await wait()
    rows = []
    await viewer.disable()
    expect(api.disable).toHaveBeenCalledWith(BOT)
    expect(viewer.getView()).toMatchObject({ access: 'not_shared', sections: {} })
    rows = [row('again')]
    viewer.notice('manage.changed')
    await wait()
    viewer.stop()
    expect(text()).not.toContain('again')
    const calls = api.status.mock.calls.length
    await wait(10 * RECHECK_MS)
    expect(api.status).toHaveBeenCalledTimes(calls)
  })
})

it('never touches persistent browser storage', async () => {
  const touched = vi.fn()
  const trap = new Proxy({}, { get: touched, set: () => { touched(); return true } })
  for (const name of ['localStorage', 'sessionStorage', 'indexedDB', 'caches']) vi.stubGlobal(name, trap)
  viewer.start()
  await wait()
  viewer.notice('manage.changed')
  await wait(RECHECK_MS)
  viewer.stop()
  expect(touched).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
