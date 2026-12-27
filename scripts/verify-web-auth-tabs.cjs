// Run with Playwright available via NODE_PATH. Uses only synthetic sessions.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')

async function main() {
  const { createServer } = await import('vite')
  const server = await createServer({
    configFile: 'vite.web.config.mts',
    server: { host: '127.0.0.1', port: 0, open: false, hmr: false }
  })
  let browser
  try {
    await server.listen()
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    const ctx = await browser.newContext()
    const pages = await Promise.all([ctx.newPage(), ctx.newPage()])
    const base = 'http://127.0.0.1:' + server.httpServer.address().port
    let rotations = 0
    let stale = 0
    await ctx.route(base + '/probe', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }))
    await ctx.route(base + '/api/**', async route => {
      const req = route.request()
      if (req.url().endsWith('/refresh')) {
        rotations++
        await new Promise(resolve => setTimeout(resolve, 100))
        return route.fulfill({ json: {
          ok: true, device: { deviceId: 'device', sessionId: 's', scopes: [] },
          accessToken: 'rotated', refreshToken: 'private-rotated', accessExpiresAtMs: Date.now() + 300000
        } })
      }
      if (req.headers().authorization === 'Bearer stale') {
        stale++
        return route.fulfill({ status: 401, json: { code: 'UNAUTHORIZED' } })
      }
      return route.fulfill({ json: { ok: true, devices: [] } })
    })
    for (const page of pages) {
      await page.goto(base + '/probe')
      await page.evaluate(async () => {
        localStorage.setItem('botark.hub.client.v1', JSON.stringify({
          version: 1, activeProfileId: 'p', activeAccountId: 'a', scopedData: {},
          profiles: [{ id: 'p', hubId: 'hub', endpointUrl: location.origin, clockOffsetMs: 0,
            userAuthEnabled: true, accounts: [{ accountId: 'a', deviceId: 'device', accessToken: 'stale',
              refreshToken: 'private-stale', accessExpiresAtMs: Date.now() + 300000 }] }]
        }))
        window.events = []
        window.monitor = new BroadcastChannel('botark.auth.v1')
        window.monitor.onmessage = e => window.events.push(e.data)
        window.store = (await import('/src/store/hubConnectionStore.ts')).useHubConnectionStore
        window.store.setState({ wsManualDisconnected: true })
      })
    }
    await Promise.all(pages.map(page => page.evaluate(() => window.store.getState().refreshAuthDirectory())))
    assert.equal(stale, 4)
    assert.equal(rotations, 1)
    for (const page of pages) {
      await page.waitForFunction(() => window.events.length > 0, null, { timeout: 3000 })
      assert.equal(await page.evaluate(() => window.store.getState().getActiveSession()?.accessToken), 'rotated')
      assert.equal(await page.evaluate(() => JSON.stringify(window.events).includes('private-')), false)
    }
    await pages[0].evaluate(() => window.store.getState().removeProfile('p'))
    await pages[1].waitForFunction(() => !window.store.getState().profiles.length, null, { timeout: 3000 })
    console.log('PASS', browser.version(), { stale, rotations })
  } finally {
    await browser?.close()
    await server.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
