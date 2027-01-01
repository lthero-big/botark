import { afterEach, expect, it, vi } from 'vitest'
import { getHubComposerDraft, setHubComposerDraft } from '@/components/hub-client/hubAttachmentDraft'
import {
  flushComposerDraftsToStorage, flushReadingPositionsToStorage,
  getConversationReadingPosition, getPersistedComposerDraft,
  saveConversationReadingPosition, setPersistedComposerDraft
} from '@/lib/webBuildUpdate'
import { useHubConnectionStore as store, type HubServerProfile } from './hubConnectionStore'

afterEach(() => {
  vi.unstubAllGlobals()
  store.setState(store.getInitialState(), true)
})

it.each(['logout', 'revoke', 'remove'])('purges memory and storage after %s without losing sibling data', async (action) => {
  const storage = new Map<string, string>()
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key)
  } })
  vi.stubGlobal('fetch', async () => { throw new Error('offline') })
  const profile = {
    id: 'p', hubId: 'hub1', endpointUrl: 'https://test.invalid', clockOffsetMs: 0,
    accounts: [{ accountId: 'a', deviceId: 'dev', accessToken: 'short', refreshToken: 'local',
      accessExpiresAtMs: Date.now() + 120000 }]
  } as unknown as HubServerProfile
  store.setState({ profiles: [profile], activeProfileId: 'p', activeAccountId: 'a' })
  const key = 'hub1::a::chat'
  const other = 'hub10::a::chat'
  for (const k of [key, other]) {
    setPersistedComposerDraft(k, k)
    saveConversationReadingPosition(k, { scrollTop: 1, atBottom: false })
    setHubComposerDraft(k, { text: k, attachments: [] })
  }
  if (action === 'logout') {
    expect(await store.getState().logoutCurrentUser()).toBe(false)
    expect(store.getState().notice?.text).toContain('服务端未确认')
  } else if (action === 'remove') expect(await store.getState().removeProfile('p')).toBe(true)
  else store.getState().handleSessionRevoked('hub1', 'a', 'revoked')
  flushComposerDraftsToStorage()
  flushReadingPositionsToStorage()
  expect(store.getState().getActiveSession()).toBeNull()
  expect(getPersistedComposerDraft(key)).toBe('')
  expect(getConversationReadingPosition(key)).toBeNull()
  expect(getHubComposerDraft(key).text).toBe('')
  expect(getHubComposerDraft(other).text).toBe(other)
  expect([...storage.values()].join('')).not.toContain(key)
  expect([...storage.values()].join('')).toContain(other)
})
