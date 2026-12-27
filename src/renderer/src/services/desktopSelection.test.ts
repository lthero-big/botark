import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { DesktopServerProfilesBridge } from '@shared/desktopServerBridge'
import {
  resetDesktopVaultBridgeStateForTest,
  setDesktopActiveSelection,
  waitForDesktopSelection
} from './desktopHubVaultBridge'

test('desktop WS waits for the latest persisted selection and rejects stale or failed switches', async () => {
  const writes: Array<() => void> = []
  const bridge: Pick<DesktopServerProfilesBridge, 'setActive'> = {
    setActive: ({ hubId, accountId }) => new Promise(resolve => {
      writes.push(() => resolve({
        ok: hubId !== 'missing',
        active: { hubId, accountId: accountId ?? null, namespaceKey: null }
      }))
    })
  }
  try {
    const old = setDesktopActiveSelection({ hubId: 'old', accountId: 'a' }, bridge as DesktopServerProfilesBridge)
    const fallback = setDesktopActiveSelection({ hubId: 'fallback', accountId: 'b' }, bridge as DesktopServerProfilesBridge)
    let ticketRequested = false
    const connect = waitForDesktopSelection().then(ok => { ticketRequested = ok })
    writes[0]()
    assert.equal(await old, false)
    assert.equal(ticketRequested, false)
    writes[1]()
    assert(await fallback)
    await connect
    assert.equal(ticketRequested, true)
    void setDesktopActiveSelection({ hubId: 'missing', accountId: 'c' }, bridge as DesktopServerProfilesBridge)
    writes[2]()
    assert.equal(await waitForDesktopSelection(), false)
  } finally {
    resetDesktopVaultBridgeStateForTest()
  }
})
