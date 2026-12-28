import { expect, it, vi } from 'vitest'
import { LocalExecutionNodeManager, LocalRelayWorker } from '@main/desktopServer/localExecutionNode'
import { syncLocalNode } from '@/services/localNodeAccess'
import { compatibleMembers, relayReady, workspaceDirectory } from '@/lib/workspaceDirectory'

it('desktop catalog-only consent reaches private Web discovery without starting a relay worker', async () => {
  const hubId = 'synthetic-hub', tenantId = 'lab', accountId = 'alice'
  const auth = { hubId, accountId, accessToken: 'synthetic', endpointUrl: 'https://qa.invalid', clockOffsetMs: 0 }
  const claim = vi.fn()
  const worker = new LocalRelayWorker(new Map([['gemini-web', vi.fn()]]), claim)
  let node
  let bots = []
  const manager = new LocalExecutionNodeManager({
    store: {
      getProfile: () => auth,
      readSessionSecretForMain: async () => ({ deviceId: 'mac', accessToken: 'synthetic' })
    },
    relay: worker,
    postStatus: async input => {
      node = { nodeId: input.nodeId, hubId, accountId, tenantId, status: input.status,
        lastHeartbeatAtMs: Date.now(), catalogBotKeys: input.catalogBotKeys, exposedBotKeys: input.exposedBotKeys }
      return { ok: true, node, latencyMs: 1 }
    }
  })
  vi.stubGlobal('fetch', async (_url, init) => {
    bots = JSON.parse(init.body).bots.map(b => ({
      ...b, tenantId, executionCapability: 'catalog_only_manual_bridge',
      routeKey: [hubId, b.providerId, accountId, b.botId].join('::'),
      route: { hubId, accountId, providerId: b.providerId, botId: b.botId }
    }))
    return Response.json({ bots, failedCount: 0 })
  })
  try {
    await syncLocalNode(manager, auth, hubId, accountId, 'mac', ['dot','grok','meta-muse'].map(providerId => ({
      providerId, displayName: 'Demo', localAccountId: 'local', botId: 'local-id', connectorState: 'ready'
    })), () => true, { publish: true })
    const policy = { hubId, tenantId, accountId, workspaceMode: 'isolated_account' }
    expect(workspaceDirectory(bots, policy, hubId, accountId, tenantId)).toHaveLength(3)
    expect(node.status).toBe('online')
    expect(node.catalogBotKeys).toHaveLength(3)
    expect(node.exposedBotKeys).toEqual([])
    expect(worker.isRunning()).toBe(false)
    expect(claim).not.toHaveBeenCalled()
    expect(bots.some(bot => relayReady(bot, [node], true))).toBe(false)
    const team = { ...policy, workspaceMode: 'shared_workspace', workspaceId: 'ws_demo', accountId: 'bob' }
    const shared = { ...bots[0], collaborationMode: team.workspaceMode, workspaceId: team.workspaceId, visibilityScope: 'shared_workspace' }
    expect(workspaceDirectory([shared, ...bots], team, hubId, 'bob', tenantId)).toEqual([shared])
    expect(compatibleMembers([shared, ...bots], 'bob')).toBe(false)
    expect(workspaceDirectory(bots, team, hubId, 'bob', tenantId)).toEqual([])
    await manager.setOffline('user_offline')
    expect(node.status).toBe('offline')
  } finally {
    await manager.stop()
    vi.unstubAllGlobals()
  }
})
