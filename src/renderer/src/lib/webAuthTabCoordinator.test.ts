import { describe, expect, it, vi } from 'vitest'
import {
  clearHubBotAppearanceForTests,
  getHubBotAppearance,
  setHubBotAppearance
} from './hubBotAppearance'
import {
  clearHubConversationPrefsForTests,
  getLocalHubConversationRenamedTitle,
  setLocalHubConversationRenamedTitle
} from './hubConversationPrefs'
import {
  ForbiddenAuthBroadcastCredentialError,
  InvalidAuthBroadcastPayloadError,
  WEB_AUTH_BROADCAST_CHANNEL_NAME,
  WEB_AUTH_PROTOCOL_VERSION,
  WEB_AUTH_SCOPED_STORAGE_KEYS,
  WebAuthScopeRevokedError,
  assertSafeAuthBroadcastPayload,
  createWebAuthTabCoordinator,
  makeWebAuthScopeKey,
  purgeHubProfileLocalWebState,
  purgeScopedLocalWebState,
  type BroadcastChannelLike,
  type BroadcastMessageEventLike,
  type StorageLike,
  type WebAuthBroadcastEvent,
  type WebLockManagerLike
} from './webAuthTabCoordinator'

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>()

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [k, v] of this.map.entries()) {
      try {
        out[k] = JSON.parse(v)
      } catch {
        out[k] = v
      }
    }
    return out
  }
}

class MockBroadcastBus {
  readonly sentPayloads: Array<{ channelName: string; data: unknown }> = []
  private readonly channelsByName = new Map<string, Set<MockBroadcastChannel>>()
  private readonly asyncDelivery: boolean

  constructor(options?: { asyncDelivery?: boolean }) {
    this.asyncDelivery = options?.asyncDelivery ?? false
  }

  createChannel(name: string): BroadcastChannelLike {
    const ch = new MockBroadcastChannel(this, name)
    let set = this.channelsByName.get(name)
    if (!set) {
      set = new Set()
      this.channelsByName.set(name, set)
    }
    set.add(ch)
    return ch
  }

  dispatch(sender: MockBroadcastChannel, name: string, data: unknown): void {
    this.sentPayloads.push({ channelName: name, data })
    const cloned = structuredClone(data)
    const deliver = () => {
      const set = this.channelsByName.get(name)
      if (!set) return
      for (const target of set) {
        if (target === sender || target.closed) continue
        target.emit(cloned)
      }
    }
    if (this.asyncDelivery) {
      queueMicrotask(deliver)
    } else {
      deliver()
    }
  }

  injectRaw(name: string, data: unknown): void {
    const set = this.channelsByName.get(name)
    if (!set) return
    for (const target of set) {
      if (!target.closed) target.emit(data)
    }
  }

  unregister(channel: MockBroadcastChannel, name: string): void {
    this.channelsByName.get(name)?.delete(channel)
  }
}

class MockBroadcastChannel implements BroadcastChannelLike {
  closed = false
  private readonly listeners = new Set<(event: BroadcastMessageEventLike) => void>()

  constructor(
    private readonly bus: MockBroadcastBus,
    private readonly name: string
  ) {}

  postMessage(message: unknown): void {
    if (this.closed) throw new Error('BroadcastChannel is closed')
    this.bus.dispatch(this, this.name, message)
  }

  close(): void {
    this.closed = true
    this.listeners.clear()
    this.bus.unregister(this, this.name)
  }

  addEventListener(_type: 'message', listener: (event: BroadcastMessageEventLike) => void): void {
    this.listeners.add(listener)
  }

  removeEventListener(_type: 'message', listener: (event: BroadcastMessageEventLike) => void): void {
    this.listeners.delete(listener)
  }

  emit(data: unknown): void {
    for (const listener of this.listeners) {
      listener({ data })
    }
  }
}

class MockWebLockManager implements WebLockManagerLike {
  readonly requestedLockNames: string[] = []
  private readonly tails = new Map<string, Promise<void>>()

  async request<T>(
    name: string,
    _options: { mode?: 'exclusive' | 'shared' },
    callback: () => Promise<T> | T
  ): Promise<T> {
    this.requestedLockNames.push(name)
    const prev = this.tails.get(name) ?? Promise.resolve()
    let release!: () => void
    const cur = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => cur)
    this.tails.set(name, tail)

    await prev
    try {
      return await callback()
    } finally {
      release()
      if (this.tails.get(name) === tail) {
        this.tails.delete(name)
      }
    }
  }
}

function seedFourStorageKeys(storage: MemoryStorage): void {
  storage.setItem(
    WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts,
    JSON.stringify({
      'hub-a::acct::conv-1': 'draft target 1',
      'hub-a::acct::conv-2': 'draft target 2',
      'hub-a::acct2::conv-1': 'draft sibling prefix-trap',
      'hub-a2::acct::conv-1': 'draft other-hub prefix-trap',
      'hub-b::acct::conv-1': 'draft hub-b'
    })
  )
  storage.setItem(
    WEB_AUTH_SCOPED_STORAGE_KEYS.readingPositions,
    JSON.stringify({
      'hub-a::acct::conv-1': { scrollTop: 120, atBottom: false, updatedAtMs: 1000 },
      'hub-a::acct::conv-2': { scrollTop: 340, atBottom: true, updatedAtMs: 1001 },
      'hub-a::acct2::conv-1': { scrollTop: 50, atBottom: false, updatedAtMs: 1002 },
      'hub-a2::acct::conv-1': { scrollTop: 80, atBottom: true, updatedAtMs: 1003 },
      'hub-b::acct::conv-1': { scrollTop: 90, atBottom: true, updatedAtMs: 1004 }
    })
  )
  storage.setItem(
    WEB_AUTH_SCOPED_STORAGE_KEYS.convPrefs,
    JSON.stringify({
      'hub-a::acct': { renamedTitles: { 'conv-1': 'Target Title' }, deletedIds: {}, pinnedIds: {}, groupIds: {} },
      'hub-a::acct2': { renamedTitles: { 'conv-1': 'Sibling Title' }, deletedIds: {}, pinnedIds: {}, groupIds: {} },
      'hub-a2::acct': { renamedTitles: { 'conv-1': 'HubA2 Title' }, deletedIds: {}, pinnedIds: {}, groupIds: {} },
      'hub-b::acct': { renamedTitles: { 'conv-1': 'HubB Title' }, deletedIds: {}, pinnedIds: {}, groupIds: {} }
    })
  )
  storage.setItem(
    WEB_AUTH_SCOPED_STORAGE_KEYS.botAppearance,
    JSON.stringify({
      'hub-a::acct': { 'bot-1': { avatarColor: '#ff0000' } },
      'hub-a::acct2': { 'bot-1': { avatarColor: '#00ff00' } },
      'hub-a2::acct': { 'bot-1': { avatarColor: '#0000ff' } },
      'hub-b::acct': { 'bot-1': { avatarColor: '#123456' } }
    })
  )
}

describe('webAuthTabCoordinator (RHEA-706 Phase 0A)', () => {
  it('serializes 3 concurrent tab 401 refreshes into exactly 1 upstream refresh request', async () => {
    const bus = new MockBroadcastBus({ asyncDelivery: true })
    const locks = new MockWebLockManager()
    const storage = new MemoryStorage()
    const baseNow = 1_700_000_000_000

    const tab1 = createWebAuthTabCoordinator({
      tabId: 'tab-1',
      createChannel: (n) => bus.createChannel(n),
      lockManager: locks,
      storage,
      now: () => baseNow
    })
    const tab2 = createWebAuthTabCoordinator({
      tabId: 'tab-2',
      createChannel: (n) => bus.createChannel(n),
      lockManager: locks,
      storage,
      now: () => baseNow
    })
    const tab3 = createWebAuthTabCoordinator({
      tabId: 'tab-3',
      createChannel: (n) => bus.createChannel(n),
      lockManager: locks,
      storage,
      now: () => baseNow
    })

    const upstreamRefresh = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15))
      return {
        accessToken: 'at_fresh_v2',
        accessExpiresAtMs: baseNow + 15 * 60_000,
        // Tab-local secret must NEVER cross BroadcastChannel
        localResult: { refreshToken: 'rt_local_only_secret' }
      }
    })

    const scope = { hubId: 'hub-prod', accountId: 'acct-alice' }
    const [r1, r2, r3] = await Promise.all([
      tab1.runSerializedRefresh({
        ...scope,
        staleAccessToken: 'at_expired_v1',
        forceRefresh: true,
        performRefresh: upstreamRefresh
      }),
      tab2.runSerializedRefresh({
        ...scope,
        staleAccessToken: 'at_expired_v1',
        forceRefresh: true,
        performRefresh: upstreamRefresh
      }),
      tab3.runSerializedRefresh({
        ...scope,
        staleAccessToken: 'at_expired_v1',
        forceRefresh: true,
        performRefresh: upstreamRefresh
      })
    ])

    expect(upstreamRefresh).toHaveBeenCalledTimes(1)
    expect(r1.accessToken).toBe('at_fresh_v2')
    expect(r2.accessToken).toBe('at_fresh_v2')
    expect(r3.accessToken).toBe('at_fresh_v2')
    expect(r1.reusedFromPeer).toBe(false)
    expect(r2.reusedFromPeer).toBe(true)
    expect(r3.reusedFromPeer).toBe(true)
    expect(r1.lockMode).toBe('web-locks')

    // Exactly 1 broadcast on botark.auth.v1 and zero long-lived credentials in payload.
    expect(bus.sentPayloads).toHaveLength(1)
    expect(bus.sentPayloads[0]!.channelName).toBe(WEB_AUTH_BROADCAST_CHANNEL_NAME)
    const sentJson = JSON.stringify(bus.sentPayloads[0]!.data)
    expect(sentJson).toContain('at_fresh_v2')
    expect(sentJson).not.toContain('rt_local_only_secret')
    expect(sentJson).not.toContain('refreshToken')

    tab1.dispose()
    tab2.dispose()
    tab3.dispose()
  })

  it('safely degrades to in-memory lock serialization when navigator.locks is unavailable', async () => {
    const bus = new MockBroadcastBus()
    const storage = new MemoryStorage()
    const baseNow = 1_700_000_000_000

    const tab = createWebAuthTabCoordinator({
      tabId: 'tab-lockless',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage,
      now: () => baseNow
    })

    expect(tab.getCapabilities().lockMode).toBe('in-memory-fallback')

    const upstreamRefresh = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10))
      return {
        accessToken: 'at_fallback_ok',
        accessExpiresAtMs: baseNow + 10 * 60_000
      }
    })

    const [a, b] = await Promise.all([
      tab.runSerializedRefresh({
        hubId: 'hub-1',
        accountId: 'acct-1',
        staleAccessToken: 'at_old',
        performRefresh: upstreamRefresh
      }),
      tab.runSerializedRefresh({
        hubId: 'hub-1',
        accountId: 'acct-1',
        staleAccessToken: 'at_old',
        performRefresh: upstreamRefresh
      })
    ])

    expect(upstreamRefresh).toHaveBeenCalledTimes(1)
    expect(a.accessToken).toBe('at_fallback_ok')
    expect(b.accessToken).toBe('at_fallback_ok')
    expect(a.lockMode).toBe('in-memory-fallback')

    tab.dispose()
  })

  it('strictly isolates cross-tab events across same-origin multi-account and multi-Hub scopes', () => {
    const bus = new MockBroadcastBus()
    const storage = new MemoryStorage()

    const sender = createWebAuthTabCoordinator({
      tabId: 'tab-sender',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage
    })
    const receiver = createWebAuthTabCoordinator({
      tabId: 'tab-receiver',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage
    })

    const scopeA1 = { hubId: 'hub-a', accountId: 'acct' }
    const scopeA2 = { hubId: 'hub-a', accountId: 'acct2' }
    const scopeB1 = { hubId: 'hub-b', accountId: 'acct' }

    const onA1Refresh = vi.fn()
    const onA1Revoke = vi.fn()
    const onA2Refresh = vi.fn()
    const onA2Revoke = vi.fn()
    const onB1Refresh = vi.fn()
    const onB1Revoke = vi.fn()

    receiver.subscribeScope(scopeA1, { onRefreshed: onA1Refresh, onRevoked: onA1Revoke })
    receiver.subscribeScope(scopeA2, { onRefreshed: onA2Refresh, onRevoked: onA2Revoke })
    receiver.subscribeScope(scopeB1, { onRefreshed: onB1Refresh, onRevoked: onB1Revoke })

    sender.broadcastRefreshed({
      ...scopeA1,
      accessToken: 'at_hub_a_acct',
      accessExpiresAtMs: Date.now() + 300_000
    })

    expect(onA1Refresh).toHaveBeenCalledTimes(1)
    expect(onA1Refresh.mock.calls[0]![0].scopeKey).toBe('hub-a::acct')
    expect(onA2Refresh).not.toHaveBeenCalled()
    expect(onB1Refresh).not.toHaveBeenCalled()
    expect(receiver.getCachedAccessState(scopeA1)?.accessToken).toBe('at_hub_a_acct')
    expect(receiver.getCachedAccessState(scopeA2)).toBeNull()
    expect(receiver.getCachedAccessState(scopeB1)).toBeNull()

    // Now revoke scopeA1: MUST NOT affect scopeA2 or scopeB1.
    sender.broadcastRefreshed({
      ...scopeA2,
      accessToken: 'at_hub_a_acct2',
      accessExpiresAtMs: Date.now() + 300_000
    })
    sender.broadcastRefreshed({
      ...scopeB1,
      accessToken: 'at_hub_b_acct',
      accessExpiresAtMs: Date.now() + 300_000
    })

    sender.notifyRevoked(scopeA1, 'device_revoked')

    expect(onA1Revoke).toHaveBeenCalledTimes(1)
    expect(onA2Revoke).not.toHaveBeenCalled()
    expect(onB1Revoke).not.toHaveBeenCalled()
    expect(receiver.getCachedAccessState(scopeA1)).toBeNull()
    expect(receiver.getCachedAccessState(scopeA2)?.accessToken).toBe('at_hub_a_acct2')
    expect(receiver.getCachedAccessState(scopeB1)?.accessToken).toBe('at_hub_b_acct')

    sender.dispose()
    receiver.dispose()
  })

  it('fails closed when attempting to broadcast refreshToken, signingKey, password, apiKey, cookie, or nested secrets', () => {
    const bus = new MockBroadcastBus()
    const storage = new MemoryStorage()
    const coordinator = createWebAuthTabCoordinator({
      tabId: 'tab-guard',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage
    })

    const forbiddenSamples: Array<Record<string, unknown>> = [
      { refreshToken: 'rt_live_secret' },
      { refresh_token: 'rt_snake_secret' },
      { signingKey: 'sk_raw' },
      { signingKeyBase64Url: 'sk_b64url_secret' },
      { masterKey: 'mk_secret' },
      { privateKey: 'pk_secret' },
      { password: 'hunter2' },
      { apiKey: 'sk-ant-123' },
      { cookie: 'botark_rt=xyz' },
      { nested: { deep: { refreshToken: 'rt_nested_secret' } } }
    ]

    for (const badExtra of forbiddenSamples) {
      expect(() =>
        coordinator.broadcastRefreshed({
          hubId: 'hub-sec',
          accountId: 'acct-sec',
          accessToken: 'at_short',
          accessExpiresAtMs: Date.now() + 60_000,
          ...badExtra
        } as never)
      ).toThrow(ForbiddenAuthBroadcastCredentialError)

      expect(() =>
        coordinator.broadcastEvent({
          version: WEB_AUTH_PROTOCOL_VERSION,
          type: 'auth.refreshed',
          senderTabId: 'tab-guard',
          hubId: 'hub-sec',
          accountId: 'acct-sec',
          scopeKey: makeWebAuthScopeKey('hub-sec', 'acct-sec'),
          accessToken: 'at_short',
          accessExpiresAtMs: Date.now() + 60_000,
          sentAtMs: Date.now(),
          ...badExtra
        } as unknown as WebAuthBroadcastEvent)
      ).toThrow(ForbiddenAuthBroadcastCredentialError)
    }

    // Zero messages ever left the tab!
    expect(bus.sentPayloads).toHaveLength(0)

    // Also reject mismatched scopeKey / unexpected fields.
    expect(() =>
      assertSafeAuthBroadcastPayload({
        version: WEB_AUTH_PROTOCOL_VERSION,
        type: 'auth.refreshed',
        senderTabId: 'tab-x',
        hubId: 'hub-a',
        accountId: 'acct-1',
        scopeKey: 'hub-a::acct-2',
        accessToken: 'at_short',
        accessExpiresAtMs: Date.now() + 60_000,
        sentAtMs: Date.now()
      })
    ).toThrow(InvalidAuthBroadcastPayloadError)

    coordinator.dispose()
  })

  it('drops poisoned inbound BroadcastChannel messages containing forbidden credentials without invoking handlers', () => {
    const bus = new MockBroadcastBus()
    const storage = new MemoryStorage()
    const onRefreshed = vi.fn()
    const onRejectedMessage = vi.fn()

    const tab = createWebAuthTabCoordinator({
      tabId: 'tab-rx',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage,
      onRefreshed,
      onRejectedMessage
    })

    bus.injectRaw(WEB_AUTH_BROADCAST_CHANNEL_NAME, {
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.refreshed',
      senderTabId: 'tab-evil',
      hubId: 'hub-a',
      accountId: 'acct-1',
      scopeKey: 'hub-a::acct-1',
      accessToken: 'at_short',
      accessExpiresAtMs: Date.now() + 60_000,
      sentAtMs: Date.now(),
      signingKeyBase64Url: 'leaked_signing_key'
    })

    expect(onRefreshed).not.toHaveBeenCalled()
    expect(onRejectedMessage).toHaveBeenCalledTimes(1)
    expect(onRejectedMessage.mock.calls[0]![0]).toContain('signingKeyBase64Url')
    expect(tab.getCachedAccessState({ hubId: 'hub-a', accountId: 'acct-1' })).toBeNull()

    tab.dispose()
  })

  it('aborts waiting peer refresh without calling upstream when lock holder revokes the scope', async () => {
    const bus = new MockBroadcastBus()
    const locks = new MockWebLockManager()
    const storage = new MemoryStorage()
    const baseNow = 1_700_000_000_000

    const tab1 = createWebAuthTabCoordinator({
      tabId: 'tab-1',
      createChannel: (n) => bus.createChannel(n),
      lockManager: locks,
      storage,
      now: () => baseNow
    })
    const tab2 = createWebAuthTabCoordinator({
      tabId: 'tab-2',
      createChannel: (n) => bus.createChannel(n),
      lockManager: locks,
      storage,
      now: () => baseNow
    })

    const scope = { hubId: 'hub-rev', accountId: 'acct-rev' }
    const tab2Upstream = vi.fn(async () => ({
      accessToken: 'should_never_run',
      accessExpiresAtMs: baseNow + 300_000
    }))

    const p1 = tab1
      .runSerializedRefresh({
        ...scope,
        staleAccessToken: 'at_old',
        forceRefresh: true,
        performRefresh: async () => {
          await new Promise((r) => setTimeout(r, 15))
          tab1.notifyRevoked(scope, 'device_revoked')
          throw new Error('HTTP 401 DEVICE_REVOKED')
        }
      })
      .catch((err) => err)

    const p2 = tab2
      .runSerializedRefresh({
        ...scope,
        staleAccessToken: 'at_old',
        forceRefresh: true,
        performRefresh: tab2Upstream
      })
      .catch((err) => err)

    const [err1, err2] = await Promise.all([p1, p2])
    expect(err1).toBeInstanceOf(Error)
    expect(err2).toBeInstanceOf(WebAuthScopeRevokedError)
    expect(tab2Upstream).not.toHaveBeenCalled()

    tab1.dispose()
    tab2.dispose()
  })

  it('purges drafts, reading positions, convPrefs, and botAppearance strictly by exact scopeKey on logout/revocation and by hubId on profile removal', () => {
    const bus = new MockBroadcastBus()
    const storageTabA = new MemoryStorage()
    const storageTabB = new MemoryStorage()
    seedFourStorageKeys(storageTabA)
    seedFourStorageKeys(storageTabB)

    const onTabBRevoked = vi.fn()
    const tabA = createWebAuthTabCoordinator({
      tabId: 'tab-a',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage: storageTabA
    })
    const tabB = createWebAuthTabCoordinator({
      tabId: 'tab-b',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage: storageTabB,
      onRevoked: onTabBRevoked
    })

    // 1. Revoke exact scope hub-a::acct -> must purge ONLY hub-a::acct on BOTH tabs,
    //    leaving hub-a::acct2 (prefix-trap), hub-a2::acct (hub prefix-trap), and hub-b::acct intact!
    const { purgeResult } = tabA.notifyRevoked({ hubId: 'hub-a', accountId: 'acct' }, 'device_revoked')
    expect(purgeResult?.removedComposerDraftKeys).toEqual(['hub-a::acct::conv-1', 'hub-a::acct::conv-2'])
    expect(purgeResult?.removedReadingPositionKeys).toEqual(['hub-a::acct::conv-1', 'hub-a::acct::conv-2'])
    expect(purgeResult?.removedConvPrefScopes).toEqual(['hub-a::acct'])
    expect(purgeResult?.removedBotAppearanceScopes).toEqual(['hub-a::acct'])
    expect(onTabBRevoked).toHaveBeenCalledTimes(1)

    for (const storage of [storageTabA, storageTabB]) {
      const snap = storage.snapshot()
      expect(Object.keys(snap[WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts] as Record<string, unknown>)).toEqual([
        'hub-a::acct2::conv-1',
        'hub-a2::acct::conv-1',
        'hub-b::acct::conv-1'
      ])
      expect(Object.keys(snap[WEB_AUTH_SCOPED_STORAGE_KEYS.readingPositions] as Record<string, unknown>)).toEqual([
        'hub-a::acct2::conv-1',
        'hub-a2::acct::conv-1',
        'hub-b::acct::conv-1'
      ])
      expect(Object.keys(snap[WEB_AUTH_SCOPED_STORAGE_KEYS.convPrefs] as Record<string, unknown>)).toEqual([
        'hub-a::acct2',
        'hub-a2::acct',
        'hub-b::acct'
      ])
      expect(Object.keys(snap[WEB_AUTH_SCOPED_STORAGE_KEYS.botAppearance] as Record<string, unknown>)).toEqual([
        'hub-a::acct2',
        'hub-a2::acct',
        'hub-b::acct'
      ])
    }

    // 2. Remove entire profile hub-a -> clears hub-a::acct2 while preserving hub-a2::acct & hub-b::acct!
    const profileRemoval = tabA.notifyProfileRemoved('hub-a', ['acct', 'acct2'])
    expect(profileRemoval.purgeResult.removedComposerDraftKeys).toEqual(['hub-a::acct2::conv-1'])
    expect(profileRemoval.purgeResult.removedReadingPositionKeys).toEqual(['hub-a::acct2::conv-1'])
    expect(profileRemoval.purgeResult.removedConvPrefScopes).toEqual(['hub-a::acct2'])
    expect(profileRemoval.purgeResult.removedBotAppearanceScopes).toEqual(['hub-a::acct2'])

    for (const storage of [storageTabA, storageTabB]) {
      const snap = storage.snapshot()
      expect(Object.keys(snap[WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts] as Record<string, unknown>)).toEqual([
        'hub-a2::acct::conv-1',
        'hub-b::acct::conv-1'
      ])
      expect(Object.keys(snap[WEB_AUTH_SCOPED_STORAGE_KEYS.convPrefs] as Record<string, unknown>)).toEqual([
        'hub-a2::acct',
        'hub-b::acct'
      ])
      expect(Object.keys(snap[WEB_AUTH_SCOPED_STORAGE_KEYS.botAppearance] as Record<string, unknown>)).toEqual([
        'hub-a2::acct',
        'hub-b::acct'
      ])
    }

    // 3. Removing the remaining hubs deletes the empty storage keys cleanly (zero `{}` residue).
    purgeHubProfileLocalWebState('hub-a2', ['acct'], { storage: storageTabA, syncModuleCaches: false })
    purgeScopedLocalWebState({ hubId: 'hub-b', accountId: 'acct' }, { storage: storageTabA, syncModuleCaches: false })
    expect(storageTabA.getItem(WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts)).toBeNull()
    expect(storageTabA.getItem(WEB_AUTH_SCOPED_STORAGE_KEYS.readingPositions)).toBeNull()
    expect(storageTabA.getItem(WEB_AUTH_SCOPED_STORAGE_KEYS.convPrefs)).toBeNull()
    expect(storageTabA.getItem(WEB_AUTH_SCOPED_STORAGE_KEYS.botAppearance)).toBeNull()

    tabA.dispose()
    tabB.dispose()
  })

  it('refreshes distinct (hubId, accountId) scopes independently with zero cross-scope token bleed', async () => {
    const bus = new MockBroadcastBus()
    const locks = new MockWebLockManager()
    const storage = new MemoryStorage()
    const baseNow = 1_700_000_000_000

    const tab1 = createWebAuthTabCoordinator({
      tabId: 'tab-1',
      createChannel: (n) => bus.createChannel(n),
      lockManager: locks,
      storage,
      now: () => baseNow
    })
    const tab2 = createWebAuthTabCoordinator({
      tabId: 'tab-2',
      createChannel: (n) => bus.createChannel(n),
      lockManager: locks,
      storage,
      now: () => baseNow
    })

    const refreshA1 = vi.fn(async () => ({
      accessToken: 'at_hub_a_acct1',
      accessExpiresAtMs: baseNow + 600_000
    }))
    const refreshA2 = vi.fn(async () => ({
      accessToken: 'at_hub_a_acct2',
      accessExpiresAtMs: baseNow + 600_000
    }))
    const refreshB1 = vi.fn(async () => ({
      accessToken: 'at_hub_b_acct1',
      accessExpiresAtMs: baseNow + 600_000
    }))

    const [rA1, rA2, rB1] = await Promise.all([
      tab1.runSerializedRefresh({
        hubId: 'hub-a',
        accountId: 'acct-1',
        staleAccessToken: 'old_a1',
        forceRefresh: true,
        performRefresh: refreshA1
      }),
      tab2.runSerializedRefresh({
        hubId: 'hub-a',
        accountId: 'acct-2',
        staleAccessToken: 'old_a2',
        forceRefresh: true,
        performRefresh: refreshA2
      }),
      tab2.runSerializedRefresh({
        hubId: 'hub-b',
        accountId: 'acct-1',
        staleAccessToken: 'old_b1',
        forceRefresh: true,
        performRefresh: refreshB1
      })
    ])

    expect(refreshA1).toHaveBeenCalledTimes(1)
    expect(refreshA2).toHaveBeenCalledTimes(1)
    expect(refreshB1).toHaveBeenCalledTimes(1)
    expect(rA1.accessToken).toBe('at_hub_a_acct1')
    expect(rA2.accessToken).toBe('at_hub_a_acct2')
    expect(rB1.accessToken).toBe('at_hub_b_acct1')
    expect(rA1.reusedFromPeer).toBe(false)
    expect(rA2.reusedFromPeer).toBe(false)
    expect(rB1.reusedFromPeer).toBe(false)
    expect(new Set(locks.requestedLockNames).size).toBe(3)

    tab1.dispose()
    tab2.dispose()
  })

  it('broadcasts auth.logout across tabs to clear memory state and exact-scope storage without touching other scopes', () => {
    const bus = new MockBroadcastBus()
    const storageA = new MemoryStorage()
    const storageB = new MemoryStorage()
    seedFourStorageKeys(storageA)
    seedFourStorageKeys(storageB)

    const onTabBLogout = vi.fn()
    const tabA = createWebAuthTabCoordinator({
      tabId: 'tab-logout-a',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage: storageA
    })
    const tabB = createWebAuthTabCoordinator({
      tabId: 'tab-logout-b',
      createChannel: (n) => bus.createChannel(n),
      lockManager: null,
      storage: storageB,
      onLogout: onTabBLogout
    })

    tabA.broadcastRefreshed({
      hubId: 'hub-a',
      accountId: 'acct',
      accessToken: 'at_live_before_logout',
      accessExpiresAtMs: Date.now() + 300_000
    })
    tabA.broadcastRefreshed({
      hubId: 'hub-a',
      accountId: 'acct2',
      accessToken: 'at_sibling_stays_live',
      accessExpiresAtMs: Date.now() + 300_000
    })
    expect(tabB.getCachedAccessState({ hubId: 'hub-a', accountId: 'acct' })?.accessToken).toBe(
      'at_live_before_logout'
    )

    tabA.notifyLogout({ hubId: 'hub-a', accountId: 'acct' }, 'user_logout')

    expect(onTabBLogout).toHaveBeenCalledTimes(1)
    expect(onTabBLogout.mock.calls[0]![0]).toMatchObject({
      type: 'auth.logout',
      hubId: 'hub-a',
      accountId: 'acct',
      scopeKey: 'hub-a::acct',
      reason: 'user_logout'
    })
    expect(tabB.getCachedAccessState({ hubId: 'hub-a', accountId: 'acct' })).toBeNull()
    expect(tabB.getCachedAccessState({ hubId: 'hub-a', accountId: 'acct2' })?.accessToken).toBe(
      'at_sibling_stays_live'
    )
    expect(
      Object.keys(storageB.snapshot()[WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts] as Record<string, unknown>)
    ).toEqual(['hub-a::acct2::conv-1', 'hub-a2::acct::conv-1', 'hub-b::acct::conv-1'])

    tabA.dispose()
    tabB.dispose()
  })

  it('synchronizes in-memory convPrefs and botAppearance caches and tolerates corrupted JSON entries', () => {
    const prevWindow = (globalThis as { window?: unknown }).window
    const memStorage = new MemoryStorage()
    try {
      ;(globalThis as { window?: unknown }).window = { localStorage: memStorage }
      clearHubConversationPrefsForTests()
      clearHubBotAppearanceForTests()

      const scopeTarget = makeWebAuthScopeKey('hub-mem', 'acct-target')
      const scopeOther = makeWebAuthScopeKey('hub-mem', 'acct-other')

      setLocalHubConversationRenamedTitle(scopeTarget, 'c1', 'Secret Title')
      setLocalHubConversationRenamedTitle(scopeOther, 'c1', 'Other Title')
      setHubBotAppearance(scopeTarget, 'bot-1', { avatarColor: '#111111' })
      setHubBotAppearance(scopeOther, 'bot-1', { avatarColor: '#222222' })
      // Inject corrupted JSON into composerDrafts to verify cleanup never throws
      memStorage.setItem(WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts, '{corrupted-json')

      const result = purgeScopedLocalWebState({ hubId: 'hub-mem', accountId: 'acct-target' })
      expect(result.removedConvPrefScopes).toEqual([scopeTarget])
      expect(result.removedBotAppearanceScopes).toEqual([scopeTarget])

      expect(getLocalHubConversationRenamedTitle(scopeTarget, 'c1')).toBeNull()
      expect(getLocalHubConversationRenamedTitle(scopeOther, 'c1')).toBe('Other Title')
      expect(getHubBotAppearance(scopeTarget, 'bot-1')).toBeUndefined()
      expect(getHubBotAppearance(scopeOther, 'bot-1')?.avatarColor).toBe('#222222')
    } finally {
      clearHubConversationPrefsForTests()
      clearHubBotAppearanceForTests()
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = prevWindow
      }
    }
  })

  it('coalesces 3 concurrent tabs even when BroadcastChannel IPC lands as a delayed macrotask after Web Lock handoff (RHEA-710 Stage 3 regression)', async () => {
    const delayedListeners = new Set<{ sender: string; fn: (e: BroadcastMessageEventLike) => void }>()
    const locks = new MockWebLockManager()
    const storage = new MemoryStorage()
    const baseNow = 1_700_000_000_000

    const makeDelayedChannel = (tabId: string): BroadcastChannelLike => {
      const own = new Set<(e: BroadcastMessageEventLike) => void>()
      return {
        postMessage(message: unknown) {
          const cloned = structuredClone(message)
          // Simulate Chromium cross-process BroadcastChannel macrotask arriving 15ms AFTER lock handoff
          setTimeout(() => {
            for (const entry of delayedListeners) {
              if (entry.sender === tabId) continue
              entry.fn({ data: cloned })
            }
          }, 15)
        },
        close() {
          for (const entry of [...delayedListeners]) {
            if (entry.sender === tabId) delayedListeners.delete(entry)
          }
          own.clear()
        },
        addEventListener(_type, listener) {
          own.add(listener)
          delayedListeners.add({ sender: tabId, fn: listener })
        },
        removeEventListener(_type, listener) {
          own.delete(listener)
          for (const entry of [...delayedListeners]) {
            if (entry.sender === tabId && entry.fn === listener) delayedListeners.delete(entry)
          }
        }
      }
    }

    const tabs = [1, 2, 3].map((i) =>
      createWebAuthTabCoordinator({
        tabId: `tab-ipc-${i}`,
        createChannel: () => makeDelayedChannel(`tab-ipc-${i}`),
        lockManager: locks,
        storage,
        now: () => baseNow
      })
    )

    const upstreamRefresh = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20))
      return {
        accessToken: 'at_cookie_macrotask_coalesced',
        accessExpiresAtMs: baseNow + 300_000
      }
    })

    const results = await Promise.all(
      tabs.map((tab) =>
        tab.runSerializedRefresh({
          hubId: 'hub-cookie',
          accountId: 'acct-alice',
          staleAccessToken: 'at_cookie_old',
          forceRefresh: true,
          performRefresh: upstreamRefresh
        })
      )
    )

    expect(upstreamRefresh).toHaveBeenCalledTimes(1)
    expect(results.map((r) => r.accessToken)).toEqual([
      'at_cookie_macrotask_coalesced',
      'at_cookie_macrotask_coalesced',
      'at_cookie_macrotask_coalesced'
    ])
    expect(results.filter((r) => !r.reusedFromPeer)).toHaveLength(1)
    expect(results.filter((r) => r.reusedFromPeer)).toHaveLength(2)

    // Verify macrotask-delayed revocation also aborts queued waiter without calling upstream
    const revokedUpstream = vi.fn(async () => ({
      accessToken: 'must_not_run',
      accessExpiresAtMs: baseNow + 300_000
    }))
    const revScope = { hubId: 'hub-cookie', accountId: 'acct-revoked' }
    const [err1, err2] = await Promise.all([
      tabs[0]!
        .runSerializedRefresh({
          ...revScope,
          staleAccessToken: 'at_old',
          forceRefresh: true,
          performRefresh: async () => {
            await new Promise((r) => setTimeout(r, 15))
            tabs[0]!.notifyRevoked(revScope, 'device_revoked')
            throw new Error('HTTP 401 UNAUTHORIZED')
          }
        })
        .catch((e) => e),
      tabs[1]!
        .runSerializedRefresh({
          ...revScope,
          staleAccessToken: 'at_old',
          forceRefresh: true,
          performRefresh: revokedUpstream
        })
        .catch((e) => e)
    ])
    expect(err1).toBeInstanceOf(Error)
    expect(err2).toBeInstanceOf(WebAuthScopeRevokedError)
    expect(revokedUpstream).not.toHaveBeenCalled()

    tabs.forEach((t) => t.dispose())
  })

  it('never hangs under vi.useFakeTimers() in web-locks + BroadcastChannel mode (single-tab & contended error recovery)', async () => {
    vi.useFakeTimers()
    try {
      const bus = new MockBroadcastBus({ asyncDelivery: true })
      const locks = new MockWebLockManager()
      const storage = new MemoryStorage()
      let fakeNow = 1_700_000_000_000

      const tab1 = createWebAuthTabCoordinator({
        tabId: 'tab-fake-1',
        createChannel: (n) => bus.createChannel(n),
        lockManager: locks,
        storage,
        now: () => fakeNow
      })
      const tab2 = createWebAuthTabCoordinator({
        tabId: 'tab-fake-2',
        createChannel: (n) => bus.createChannel(n),
        lockManager: locks,
        storage,
        now: () => fakeNow
      })

      expect(tab1.getCapabilities().lockMode).toBe('web-locks')
      expect(tab1.getCapabilities().broadcastAvailable).toBe(true)

      // 1. Uncontended single-tab refresh MUST resolve without calling vi.advanceTimers*
      const single = await tab1.runSerializedRefresh({
        hubId: 'hub-fake-timer',
        accountId: 'acct-1',
        staleAccessToken: 'at_old',
        forceRefresh: true,
        performRefresh: async () => ({
          accessToken: 'at_fresh_under_fake_timers',
          accessExpiresAtMs: fakeNow + 300_000
        })
      })
      expect(single.accessToken).toBe('at_fresh_under_fake_timers')
      expect(single.reusedFromPeer).toBe(false)
      expect(single.lockMode).toBe('web-locks')

      // 2. Contended 2-tab refresh where holder advances clock >= 5ms and fails without broadcasting
      //    MUST settle boundedly (never deadlock on frozen setTimeout) so waiter runs upstream cleanly.
      const failScope = { hubId: 'hub-fake-timer', accountId: 'acct-contended-fail' }
      const waiterRefresh = vi.fn(async () => ({
        accessToken: 'at_waiter_recovered',
        accessExpiresAtMs: fakeNow + 300_000
      }))
      const p1 = tab1
        .runSerializedRefresh({
          ...failScope,
          staleAccessToken: 'at_old',
          forceRefresh: true,
          performRefresh: async () => {
            await Promise.resolve()
            fakeNow += 25
            throw new Error('transient_network_error')
          }
        })
        .catch((e) => e)
      const p2 = tab2.runSerializedRefresh({
        ...failScope,
        staleAccessToken: 'at_old',
        forceRefresh: true,
        performRefresh: waiterRefresh
      })

      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1).toBeInstanceOf(Error)
      expect(r2.accessToken).toBe('at_waiter_recovered')
      expect(r2.reusedFromPeer).toBe(false)
      expect(waiterRefresh).toHaveBeenCalledTimes(1)

      tab1.dispose()
      tab2.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
