import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_EXECUTION_NODE_CHANNELS,
  DESKTOP_SERVER_PROFILE_CHANNELS
} from '@shared/desktopServerBridge'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import {
  getGrokMainSessionCoordinator,
  type GrokMainSessionCoordinator
} from '../grok/grokMainSessionCoordinator'

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>()
let currentUserDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => currentUserDataDir
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (p: string) => Buffer.from(`enc:${p}`, 'utf8'),
    decryptStringAsync: async (b: Buffer) => ({ result: b.toString('utf8').slice(4), shouldReEncrypt: false })
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler)
    }
  }
}))

vi.mock('../ipcSecurityGuard', () => ({
  assertMainWindowMainFrameSender: vi.fn()
}))

const mockListAgents = vi.fn()
vi.mock('../grok/grokRpc', () => ({
  clientForGrokAccount: vi.fn(async () => ({
    listAgents: (...args: unknown[]) => mockListAgents(...args)
  })),
  watchUntilReply: vi.fn()
}))

vi.mock('../mobileSync/mobileSyncIpc', () => ({
  stopMobileSyncServer: vi.fn()
}))

import { registerDesktopServerIpc } from './desktopServerIpc'

const HUB_ID = 'hub-ipc-p29'
const ACCOUNT_ID = 'acct-ipc-p29'
const ROUTE_KEY_1 = `${HUB_ID}::grok::${ACCOUNT_ID}::bot-1`
const ROUTE_KEY_2 = `${HUB_ID}::grok::${ACCOUNT_ID}::bot-2`
const ROUTE_KEY_DUAL = `${HUB_ID}::grok::${ACCOUNT_ID}::canon-agent-1`

function makeHubBot(routeKey: string, authorized: boolean): HubBotDirectoryItem {
  const botId = routeKey.split('::')[3] ?? 'bot-1'
  return {
    route: { hubId: HUB_ID, providerId: 'grok', accountId: ACCOUNT_ID, botId },
    routeKey,
    tenantId: 'tenant-1',
    providerId: 'grok',
    displayName: 'Grok IPC',
    accountAlias: ACCOUNT_ID,
    collaborationMode: 'isolated_account',
    locality: 'desktop_local_node',
    executionNodeId: 'node-mac-1',
    visibilityScope: 'owner_only',
    enabled: true,
    acceptsDelegation: false,
    capabilities: ['search'],
    onlineStatus: 'online',
    connectorState: 'ready',
    disambiguationLabel: botId,
    mainSessionDirectDmAuthorized: authorized,
    mainSessionAuthVersion: authorized ? 1 : 0
  }
}

describe('desktopServerIpc main-session authoritative agent validation & revoke reconciliation (RHEA-940 P2-9, Gap 4)', () => {
  let coordinator: GrokMainSessionCoordinator

  beforeAll(async () => {
    currentUserDataDir = mkdtempSync(join(tmpdir(), 'botark-ipc-p29-'))
    registerDesktopServerIpc(() => null)
    coordinator = getGrokMainSessionCoordinator()

    const upsert = ipcHandlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.upsert)!
    const saveCred = ipcHandlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.saveSession)!
    const setActive = ipcHandlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.setActive)!
    await upsert({}, { hubId: HUB_ID, displayName: 'Loopback', endpointUrl: 'http://127.0.0.1:18851', allowIsolatedLoopback: true })
    await saveCred({}, {
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      deviceId: 'dev-mac-p29',
      deviceKeyFingerprint: 'fp-p29',
      sessionId: 'sess-p29',
      accessToken: 'tok-p29',
      refreshToken: 'ref-p29',
      accessExpiresAtMs: Date.now() + 60_000,
      scopes: ['hub:read', 'hub:write']
    })
    await setActive({}, { hubId: HUB_ID, accountId: ACCOUNT_ID })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    coordinator.clearAuthoritativeAgents('*')
  })

  afterAll(() => {
    if (currentUserDataDir) {
      rmSync(currentUserDataDir, { recursive: true, force: true })
    }
  })

  it('P2-9: beginMainSessionGrant validates agentId against main-process authoritative list and rejects forged agentId', async () => {
    const begin = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.beginMainSessionGrant)!
    mockListAgents.mockResolvedValueOnce({ agents: [{ id: 'agent-real-1' }] })

    // 1. Renderer supplies forged agentId not in authoritative list -> REJECTED!
    const forgedRes = (await begin(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_KEY_1,
        localAccountId: 'loc-grok-1',
        selectedAgentId: 'agent-forged-999'
      }
    )) as { ok: boolean; errorCode?: string }
    expect(forgedRes.ok).toBe(false)
    expect(forgedRes.errorCode).toBe('MAIN_SESSION_AGENT_MISMATCH')
    expect(mockListAgents).toHaveBeenCalledTimes(1)

    // 2. Real authoritative agentId succeeds!
    const validRes = (await begin(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_KEY_1,
        localAccountId: 'loc-grok-1',
        selectedAgentId: 'agent-real-1'
      }
    )) as { ok: boolean; grant?: { agentId: string; authVersion: number } }
    expect(validRes.ok).toBe(true)
    expect(validRes.grant?.agentId).toBe('agent-real-1')
  })

  it('P2-9 & Gap 4: reconcileMainSessionGrants revokes grant locally and queues Hub revoke when main-process roster removes agent', async () => {
    const begin = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.beginMainSessionGrant)!
    const confirm = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.confirmMainSessionGrant)!
    const reconcile = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.reconcileMainSessionGrants)!
    const list = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.listMainSessionGrants)!

    coordinator.recordAuthoritativeAgents('loc-grok-2', ['agent-real-2'])
    const b = (await begin(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_KEY_2,
        localAccountId: 'loc-grok-2',
        selectedAgentId: 'agent-real-2'
      }
    )) as { ok: boolean; grant?: { authVersion: number } }
    expect(b.ok).toBe(true)
    expect(
      (await confirm({}, { hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_KEY_2, authVersion: 1 })) as {
        ok: boolean
      }
    ).toMatchObject({ ok: true })

    // Main-process roster_changed DELETED removes agent-real-2 even if renderer still passes stale binding!
    coordinator.applyAuthoritativeRosterDelta('loc-grok-2', 'DELETED', 'agent-real-2')

    const rec = (await reconcile(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        hubBots: [makeHubBot(ROUTE_KEY_2, true)],
        localBindings: [
          { routeKey: ROUTE_KEY_2, localAccountId: 'loc-grok-2', selectedAgentId: 'agent-real-2' }
        ]
      }
    )) as { revokedRouteKeys: string[]; needsHubRevokeRouteKeys: string[] }
    expect(rec.revokedRouteKeys).toContain(ROUTE_KEY_2)
    expect(rec.needsHubRevokeRouteKeys).toContain(ROUTE_KEY_2)
    const remaining = (await list({}, { hubId: HUB_ID, accountId: ACCOUNT_ID })) as Array<{ routeKey: string }>
    expect(remaining.some((g) => g.routeKey === ROUTE_KEY_2)).toBe(false)
  })

  it('RHEA-963: dual-field Grok payload (id !== agentId) accepts canonical agentId, rejects row id fail-closed, preserves grant on reconcile, and matches GrokBotAdapter', async () => {
    const begin = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.beginMainSessionGrant)!
    const confirm = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.confirmMainSessionGrant)!
    const reconcile = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.reconcileMainSessionGrants)!
    const list = ipcHandlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.listMainSessionGrants)!

    const dualFieldPayload = {
      agents: [
        {
          id: 'row-uuid-1',
          agentId: 'canon-agent-1',
          legacyAgentId: 'canon-agent-1',
          name: 'QA Probe Bot'
        }
      ]
    }
    mockListAgents.mockResolvedValueOnce(dualFieldPayload)

    // 1. Cold cache: passing raw row UUID `id` MUST still fail closed (no dual-alias weakening!)
    const rowIdRes = (await begin(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_KEY_DUAL,
        localAccountId: 'loc-grok-dual',
        selectedAgentId: 'row-uuid-1'
      }
    )) as { ok: boolean; errorCode?: string }
    expect(rowIdRes.ok).toBe(false)
    expect(rowIdRes.errorCode).toBe('MAIN_SESSION_AGENT_MISMATCH')
    expect(mockListAgents).toHaveBeenCalledTimes(1)

    // Verify renderer GrokBotAdapter extracts the exact same canonical ID as main-process authoritative roster.
    // Dynamic path keeps `tsconfig.node.json` decoupled from renderer DOM types while running real GrokBotAdapter code in Vitest.
    const grokAdapterModulePath = '../../adapters/grokbot/GrokBotAdapter'
    const { extractAgents } = (await import(grokAdapterModulePath)) as {
      extractAgents: (payload: unknown) => Array<{ id: string }>
    }
    const adapterAgents = extractAgents(dualFieldPayload)
    expect(adapterAgents).toHaveLength(1)
    expect(adapterAgents[0]!.id).toBe('canon-agent-1')
    expect(coordinator.hasAuthoritativeAgent('loc-grok-dual', adapterAgents[0]!.id)).toBe(true)
    expect(coordinator.hasAuthoritativeAgent('loc-grok-dual', 'row-uuid-1')).toBe(false)

    // 2. Canonical `agentId` succeeds and confirms cleanly.
    const canonRes = (await begin(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_KEY_DUAL,
        localAccountId: 'loc-grok-dual',
        selectedAgentId: adapterAgents[0]!.id
      }
    )) as { ok: boolean; grant?: { agentId: string; authVersion: number } }
    expect(canonRes.ok).toBe(true)
    expect(canonRes.grant?.agentId).toBe('canon-agent-1')
    expect(
      (await confirm(
        {},
        { hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_KEY_DUAL, authVersion: canonRes.grant!.authVersion }
      )) as { ok: boolean }
    ).toMatchObject({ ok: true })

    // 3. Reconcile keeps the confirmed grant while canonical `canon-agent-1` remains authoritative.
    const keptRec = (await reconcile(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        hubBots: [makeHubBot(ROUTE_KEY_DUAL, true)],
        localBindings: [
          { routeKey: ROUTE_KEY_DUAL, localAccountId: 'loc-grok-dual', selectedAgentId: 'canon-agent-1' }
        ]
      }
    )) as { revokedRouteKeys: string[]; needsHubRevokeRouteKeys: string[] }
    expect(keptRec.revokedRouteKeys).not.toContain(ROUTE_KEY_DUAL)
    expect(keptRec.needsHubRevokeRouteKeys).not.toContain(ROUTE_KEY_DUAL)
    const activeGrants = (await list({}, { hubId: HUB_ID, accountId: ACCOUNT_ID })) as Array<{ routeKey: string }>
    expect(activeGrants.some((g) => g.routeKey === ROUTE_KEY_DUAL)).toBe(true)

    // 4. Reconcile revokes only after canonical `canon-agent-1` is removed from authoritative roster.
    coordinator.applyAuthoritativeRosterDelta('loc-grok-dual', 'DELETED', 'canon-agent-1')
    const revokedRec = (await reconcile(
      {},
      {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        hubBots: [makeHubBot(ROUTE_KEY_DUAL, true)],
        localBindings: [
          { routeKey: ROUTE_KEY_DUAL, localAccountId: 'loc-grok-dual', selectedAgentId: 'canon-agent-1' }
        ]
      }
    )) as { revokedRouteKeys: string[]; needsHubRevokeRouteKeys: string[] }
    expect(revokedRec.revokedRouteKeys).toContain(ROUTE_KEY_DUAL)
    expect(revokedRec.needsHubRevokeRouteKeys).toContain(ROUTE_KEY_DUAL)
    const afterDeleteGrants = (await list({}, { hubId: HUB_ID, accountId: ACCOUNT_ID })) as Array<{ routeKey: string }>
    expect(afterDeleteGrants.some((g) => g.routeKey === ROUTE_KEY_DUAL)).toBe(false)
  })
})
