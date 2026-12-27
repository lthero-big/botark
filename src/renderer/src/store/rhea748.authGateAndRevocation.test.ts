import {
  changeInputValue,
  clickNode,
  FakeEvent,
  findByTestId,
  testDoc
} from '@/components/hub/_testDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from './hubConnectionStore'
import { ServerConnectionPanel } from '@/components/hub-client/ServerConnectionPanel'

const mounted: Array<{ root: Root; el: ReturnType<typeof testDoc.createElement> }> = []

function mountComponent(node: React.ReactElement) {
  const el = testDoc.createElement('div')
  testDoc.body.appendChild(el)
  const root = createRoot(el as unknown as Element)
  mounted.push({ root, el })
  act(() => {
    root.render(node)
  })
  return el
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function resetStore(
  profiles: HubServerProfile[] = [],
  activeProfileId: string | null = null,
  activeAccountId: string | null = null
) {
  useHubConnectionStore.setState({
    profiles,
    activeProfileId,
    activeAccountId,
    scopedData: {},
    wsStatus: 'disconnected',
    wsManualDisconnected: false,
    wsLastRevokeReason: null,
    syncing: false,
    notice: null
  })
}

beforeEach(() => {
  resetStore()
})

afterEach(() => {
  vi.restoreAllMocks()
  while (mounted.length > 0) {
    const item = mounted.pop()!
    act(() => item.root.unmount())
    if (item.el.parentNode) item.el.parentNode.removeChild(item.el)
  }
})

describe('RHEA-748: ForceChangePasswordGate main login wiring & 403 USER_DISABLED/ACCOUNT_PENDING purge', () => {
  it('blocks syncActiveHub/connectActiveWs on mustChangePassword login, shows ForceChangePasswordGate in ServerConnectionPanel, and connects only after password change', async () => {
    const now = Date.now()
    const profile: HubServerProfile = {
      id: 'srv_rhea748',
      displayName: 'RHEA748 Hub',
      endpointUrl: 'http://127.0.0.1:19852',
      wsUrl: 'ws://127.0.0.1:19852/api/hub/v1/ws',
      hubId: 'hub_rhea748',
      hubVersion: '0.27.1',
      hubRuntime: 'rust',
      protocolVersion: '1',
      minClientVersion: '0.27.0',
      capabilities: ['conversations-v1'],
      compatibility: null,
      latencyMs: 5,
      serverTimeMs: now,
      clockOffsetMs: 0,
      tlsEnabled: false,
      userAuthEnabled: true,
      connectionState: 'idle',
      lastError: null,
      lastProbedAtMs: now,
      accounts: []
    }
    resetStore([profile], null, null)

    const calledUrls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calledUrls.push(url)

      if (url.includes('/api/hub/v1/health')) {
        return Response.json({
          hubId: 'hub_rhea748',
          hubVersion: '0.27.1',
          protocolVersion: '1',
          minClientVersion: '0.27.0',
          capabilities: ['conversations-v1'],
          serverTimeMs: now,
          userAuthEnabled: true,
          oauthProviders: [],
          registrationPolicy: 'closed'
        })
      }
      if (url.includes('/api/hub/v1/auth/methods')) {
        return Response.json({
          passwordEnabled: true,
          oauthProviders: [],
          oauthEnabled: false,
          registrationPolicy: 'closed',
          selfRegistrationEnabled: false
        })
      }
      if (url.includes('/api/hub/v1/auth/login')) {
        return Response.json({
          ok: true,
          mustChangePassword: true,
          accessToken: 'temp_access_tok_748',
          refreshToken: 'temp_refresh_tok_748',
          accessExpiresAtMs: now + 600_000,
          refreshExpiresAtMs: now + 86_400_000,
          user: {
            userId: 'usr_boot_748',
            username: 'root748',
            displayName: 'Bootstrap Admin',
            email: 'root748@example.test',
            tenantId: 'default',
            accountId: 'acct_boot_748',
            role: 'admin',
            status: 'active',
            mustChangePassword: true
          },
          device: {
            deviceId: 'dev_boot_748',
            tenantId: 'default',
            accountId: 'acct_boot_748',
            ownerId: 'usr_boot_748',
            deviceName: 'Chrome Web',
            platform: 'web',
            deviceKeyFingerprint: 'fp_748',
            sessionId: 'sess_boot_748',
            accessExpiresAtMs: now + 600_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:read', 'sync:write'],
            createdAtMs: now,
            lastSeenAtMs: now
          }
        })
      }
      if (url.includes('/api/hub/v1/auth/password/change')) {
        return Response.json({ ok: true })
      }
      if (url.includes('/api/hub/v1/conversations')) return Response.json({ conversations: [] })
      if (url.includes('/api/hub/v1/directory/bots')) return Response.json({ bots: [] })
      if (url.includes('/api/hub/v1/nodes')) return Response.json({ nodes: [] })
      if (url.includes('/api/hub/v1/policy')) return Response.json({ policy: {} })
      if (url.includes('/api/hub/v1/workspace-contacts')) return Response.json({ contacts: [] })
      if (url.includes('/api/hub/v1/delegations')) return Response.json({ delegations: [] })
      if (url.includes('/api/hub/v1/connectors')) return Response.json({ connectors: [] })
      if (url.includes('/api/hub/v1/auth/me')) {
        return Response.json({
          user: {
            userId: 'usr_boot_748',
            username: 'root748',
            displayName: 'Bootstrap Admin',
            email: 'root748@example.test',
            tenantId: 'default',
            accountId: 'acct_boot_748',
            role: 'admin',
            mustChangePassword: false
          },
          currentDevice: { deviceId: 'dev_boot_748' },
          hubId: 'hub_rhea748',
          protocolVersion: '1',
          minClientVersion: '0.27.0',
          serverTimeMs: now,
          wsPath: '/api/hub/v1/ws'
        })
      }
      if (url.includes('/api/hub/v1/auth/devices')) {
        return Response.json({
          currentDeviceId: 'dev_boot_748',
          totalCount: 1,
          filteredCount: 1,
          unfilteredTotalCount: 1,
          counts: { all: 1, current: 1, online: 1, offline: 0, revoked: 0, archived: 0 },
          limit: 50,
          offset: 0,
          hasMore: false,
          includeArchived: false,
          auditEntryCount: 0,
          devices: []
        })
      }
      if (url.includes('/api/hub/v1/collab/')) return new Response('Not found', { status: 404 })
      if (url.includes('/api/hub/v1/ws/tickets')) {
        return new Response(
          JSON.stringify({ code: 'NETWORK_ERROR', error: 'ws skipped in unit test' }),
          { status: 503 }
        )
      }
      return Response.json({ ok: true })
    })

    const onConnected = vi.fn()
    const syncSpy = vi.spyOn(useHubConnectionStore.getState(), 'syncActiveHub')
    const wsSpy = vi.spyOn(useHubConnectionStore.getState(), 'connectActiveWs').mockResolvedValue()

    const container = mountComponent(createElement(ServerConnectionPanel, { onConnected }))
    await flushMicrotasks()

    // Open login form for profile
    act(() => {
      clickNode(findByTestId(container, 'open-pair-server-hub_rhea748'))
    })
    await flushMicrotasks()

    // Submit temporary password credentials
    act(() => {
      changeInputValue(findByTestId(container, 'auth-username-input'), 'root748@example.test')
      changeInputValue(findByTestId(container, 'auth-password-input'), 'TempBootstrap!123')
    })
    await act(async () => {
      findByTestId(container, 'user-login-form')?.dispatchEvent(
        new FakeEvent('submit', { bubbles: true })
      )
    })
    await flushMicrotasks()

    // CRITICAL: ForceChangePasswordGate MUST be shown and ZERO workspace sync / WS calls occurred
    expect(findByTestId(container, 'force-change-password-gate')).toBeTruthy()
    expect(onConnected).not.toHaveBeenCalled()
    expect(syncSpy).not.toHaveBeenCalled()
    expect(wsSpy).not.toHaveBeenCalled()
    expect(calledUrls.some((u) => u.includes('/api/hub/v1/conversations'))).toBe(false)
    expect(calledUrls.some((u) => u.includes('/api/hub/v1/ws/tickets'))).toBe(false)

    // Complete password change with valid 10+ char password
    act(() => {
      changeInputValue(findByTestId(container, 'force-new-password-input'), 'PermanentStrong!748')
      changeInputValue(
        findByTestId(container, 'force-confirm-password-input'),
        'PermanentStrong!748'
      )
    })
    await act(async () => {
      findByTestId(container, 'force-change-password-form')?.dispatchEvent(
        new FakeEvent('submit', { bubbles: true })
      )
    })
    await flushMicrotasks()

    // After password change completes: password/change called, then syncActiveHub & connectActiveWs & onConnected
    expect(calledUrls.some((u) => u.includes('/api/hub/v1/auth/password/change'))).toBe(true)
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(wsSpy).toHaveBeenCalledTimes(1)
    expect(onConnected).toHaveBeenCalledTimes(1)
    expect(useHubConnectionStore.getState().getActiveSession()?.mustChangePassword).toBe(false)
  })

  it.each(['USER_DISABLED', 'ACCOUNT_PENDING'] as const)(
    'immediately purges local credentials, cached messages, and drafts when backend returns 403 %s',
    async (errorCode) => {
      const now = Date.now()
      const scopeKey = makeHubScopeKey('hub_748_rev', 'acct_disabled_1')
      const profile: HubServerProfile = {
        id: 'srv_748_rev',
        displayName: 'Disabled Test Hub',
        endpointUrl: 'http://127.0.0.1:19853',
        wsUrl: 'ws://127.0.0.1:19853/api/hub/v1/ws',
        hubId: 'hub_748_rev',
        hubVersion: '0.27.1',
        hubRuntime: 'rust',
        protocolVersion: '1',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: 5,
        serverTimeMs: now,
        clockOffsetMs: 0,
        tlsEnabled: false,
        userAuthEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: now,
        accounts: [
          {
            accountId: 'acct_disabled_1',
            tenantId: 'default',
            ownerId: 'usr_disabled_1',
            deviceId: 'dev_disabled_1',
            deviceName: 'Chrome Web',
            deviceKeyFingerprint: 'fp_dis',
            sessionId: 'sess_dis',
            accessToken: 'still_unexpired_access_tok',
            refreshToken: 'still_stored_refresh_tok',
            accessExpiresAtMs: now + 600_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:read', 'sync:write'],
            pairedAtMs: now - 10_000,
            authMode: 'user_password',
            authState: 'active'
          }
        ]
      }
      const seededScope = {
        ...createEmptyScopedHubData('hub_748_rev', 'acct_disabled_1'),
        draftsByConversationId: { conv_secret: 'sensitive draft text' },
        messagesByConversationId: {
          conv_secret: [
            {
              tenantId: 'default',
              messageId: 'msg_secret_1',
              conversationId: 'conv_secret',
              seq: 1,
              authorId: 'usr_disabled_1',
              authorKind: 'human' as const,
              authorDeviceId: 'dev_disabled_1',
              text: 'confidential cached message',
              version: 1,
              status: 'active' as const,
              createdAtMs: now,
              updatedAtMs: now
            }
          ]
        }
      }
      useHubConnectionStore.setState({
        profiles: [profile],
        activeProfileId: 'srv_748_rev',
        activeAccountId: 'acct_disabled_1',
        scopedData: { [scopeKey]: seededScope },
        wsStatus: 'connected',
        wsLastRevokeReason: null
      })

      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ code: errorCode, error: `Account rejected: ${errorCode}` }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          )
      )

      await useHubConnectionStore.getState().syncActiveHub()

      const st = useHubConnectionStore.getState()
      expect(st.wsStatus).toBe('revoked')
      expect(st.wsLastRevokeReason).toBe('user_disabled')
      expect(st.activeAccountId).toBeNull()
      expect(st.profiles[0].connectionState).toBe('revoked')
      expect(st.profiles[0].accounts).toHaveLength(0)
      expect(st.scopedData[scopeKey]).toBeUndefined()
      expect(st.profiles[0].lastError).toContain('账号已停用或待激活')
      expect(st.notice?.text).toContain('账号已停用或待激活')
    }
  )
})
