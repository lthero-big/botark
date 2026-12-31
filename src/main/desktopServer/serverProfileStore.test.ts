import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getLocale: () => 'en' }
}))

import { SERVER_NOT_REMOVED } from '@shared/desktopServerBridge'
import {
  DESKTOP_SERVER_CREDENTIALS_FILE,
  DESKTOP_SERVER_PROFILES_FILE,
  DesktopServerProfileStore,
  type DesktopSafeStorageAdapter
} from './serverProfileStore'

describe('DesktopServerProfileStore', () => {
  let dir: string
  let encryptionAvailable = true
  let linuxBasicText = false
  let encryptSpy: ReturnType<typeof vi.fn<(plain: string) => Promise<Buffer>>>
  let store: DesktopServerProfileStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-desktop-server-'))
    encryptionAvailable = true
    linuxBasicText = false
    encryptSpy = vi.fn(async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'))

    const safeStorage: DesktopSafeStorageAdapter = {
      isEncryptionAvailable: () => encryptionAvailable,
      isAsyncEncryptionAvailable: async () => encryptionAvailable,
      getSelectedStorageBackend: () => (linuxBasicText ? 'basic_text' : 'gnome_libsecret'),
      encryptStringAsync: encryptSpy,
      decryptStringAsync: async (buf: Buffer) => {
        const text = buf.toString('utf8')
        if (!text.startsWith('enc:')) throw new Error('corrupt ciphertext')
        return { result: text.slice(4), shouldReEncrypt: false }
      }
    }

    store = new DesktopServerProfileStore({
      userDataDir: dir,
      safeStorage,
      now: () => 1_700_000_000_000
    })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('persists multi-hub profiles and strictly isolates encrypted (hubId, accountId) sessions with 0600 perms', async () => {
    const addA = await store.upsertProfile({
      hubId: 'hub-work',
      displayName: 'Work Hub',
      endpointUrl: 'https://work.botark.example:8443'
    })
    const addB = await store.upsertProfile({
      hubId: 'hub-home',
      displayName: 'Home Hub',
      endpointUrl: 'http://127.0.0.1:18742',
      allowIsolatedLoopback: true
    })
    expect(addA.ok).toBe(true)
    expect(addB.ok).toBe(true)

    const statusWork = await store.saveSessionCredential({
      hubId: 'hub-work',
      accountId: 'acc-work',
      deviceId: 'dev-work-01',
      deviceKeyFingerprint: 'fp-work-01',
      sessionId: 'sess-work-01',
      accessToken: 'secret-access-token-work',
      refreshToken: 'secret-refresh-token-work',
      signingKeyBase64Url: 'secret-sign-key-work',
      accessExpiresAtMs: 1_700_000_900_000,
      scopes: ['sync:read', 'sync:write']
    })

    // Redaction-safe status view must NEVER include raw tokens
    expect(statusWork.hasSession).toBe(true)
    expect(statusWork.namespaceKey).toBe('hub-work::acc-work')
    expect(JSON.stringify(statusWork)).not.toContain('secret-access-token-work')
    expect(JSON.stringify(statusWork)).not.toContain('secret-refresh-token-work')
    expect(JSON.stringify(statusWork)).not.toContain('secret-sign-key-work')

    // On-disk files must never contain plaintext tokens and must be mode 0600 on POSIX
    const profilesDisk = readFileSync(join(dir, DESKTOP_SERVER_PROFILES_FILE), 'utf8')
    const credsDisk = readFileSync(join(dir, DESKTOP_SERVER_CREDENTIALS_FILE), 'utf8')
    expect(profilesDisk).not.toContain('secret-access-token-work')
    expect(credsDisk).not.toContain('secret-access-token-work')
    expect(credsDisk).not.toContain('secret-refresh-token-work')
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, DESKTOP_SERVER_PROFILES_FILE)).mode & 0o777).toBe(0o600)
      expect(statSync(join(dir, DESKTOP_SERVER_CREDENTIALS_FILE)).mode & 0o777).toBe(0o600)
    }

    // Reusing the same deviceId on another Hub must be rejected
    await expect(
      store.saveSessionCredential({
        hubId: 'hub-home',
        accountId: 'acc-home',
        deviceId: 'dev-work-01',
        deviceKeyFingerprint: 'fp-home-01',
        sessionId: 'sess-home-01',
        accessToken: 'secret-access-token-home',
        accessExpiresAtMs: 1_700_000_900_000,
        scopes: ['sync:read']
      })
    ).rejects.toThrow(/already bound to Hub "hub-work"/)

    // Independent deviceId on hub-home succeeds and stays isolated
    await store.saveSessionCredential({
      hubId: 'hub-home',
      accountId: 'acc-home',
      deviceId: 'dev-home-01',
      deviceKeyFingerprint: 'fp-home-01',
      sessionId: 'sess-home-01',
      accessToken: 'secret-access-token-home',
      accessExpiresAtMs: 1_700_000_900_000,
      scopes: ['sync:read']
    })

    const activeRes = await store.setActiveSelection({ hubId: 'hub-work', accountId: 'acc-work' })
    expect(activeRes.ok).toBe(true)
    expect(activeRes.active.namespaceKey).toBe('hub-work::acc-work')

    // The logins are deleted, then the list of servers cannot be written: said as it is, can be repeated
    const writing = vi.spyOn(store as unknown as { writeDisk: () => Promise<void> }, 'writeDisk')
    writing.mockRejectedValueOnce(new Error('ENOSPC'))
    await expect(store.removeProfile('hub-home')).rejects.toThrow(SERVER_NOT_REMOVED)
    expect((await store.getSessionStatus({ hubId: 'hub-home', accountId: 'acc-home' })).hasSession).toBe(false)
    expect(store.getProfile('hub-home')).toBeTruthy()
    expect(await store.removeProfile('hub-home')).toEqual({ ok: true, hubId: 'hub-home', purgedNamespaces: [] })
    expect(store.getProfile('hub-home')).toBeFalsy()
    await store.upsertProfile({ hubId: 'hub-home', displayName: 'Home Hub', endpointUrl: 'https://home.botark.example' })
    await store.saveSessionCredential({
      hubId: 'hub-home', accountId: 'acc-home', deviceId: 'dev-home-01', deviceKeyFingerprint: 'fp-home-01',
      sessionId: 'sess-home-01', accessToken: 'secret-access-token-home', accessExpiresAtMs: 1_700_000_900_000, scopes: ['sync:read']
    })

    // Removing hub-work purges ONLY hub-work::* namespaces and clears active selection
    const removed = await store.removeProfile('hub-work')
    expect(removed.ok).toBe(true)
    expect(removed.purgedNamespaces).toEqual(['hub-work::acc-work'])
    expect(store.getActiveSelection()).toEqual({ hubId: null, accountId: null, namespaceKey: null })
    expect((await store.getSessionStatus({ hubId: 'hub-work', accountId: 'acc-work' })).hasSession).toBe(false)
    expect((await store.getSessionStatus({ hubId: 'hub-home', accountId: 'acc-home' })).hasSession).toBe(true)
  })

  it('fails closed when safeStorage is unavailable or falls back to Linux basic_text', async () => {
    await store.upsertProfile({
      hubId: 'hub-sec',
      displayName: 'Sec Hub',
      endpointUrl: 'https://sec.botark.example'
    })

    linuxBasicText = true
    await expect(
      store.saveSessionCredential({
        hubId: 'hub-sec',
        accountId: 'acc-1',
        deviceId: 'dev-1',
        deviceKeyFingerprint: 'fp-1',
        sessionId: 'sess-1',
        accessToken: 'must-not-write-plaintext',
        accessExpiresAtMs: 1_700_000_900_000,
        scopes: ['sync:read']
      })
    ).rejects.toThrow(/basic_text|Secret Service/)
    expect(encryptSpy).not.toHaveBeenCalled()

    linuxBasicText = false
    encryptionAvailable = false
    await expect(
      store.saveSessionCredential({
        hubId: 'hub-sec',
        accountId: 'acc-1',
        deviceId: 'dev-1',
        deviceKeyFingerprint: 'fp-1',
        sessionId: 'sess-1',
        accessToken: 'must-not-write-plaintext',
        accessExpiresAtMs: 1_700_000_900_000,
        scopes: ['sync:read']
      })
    ).rejects.toThrow(/safeStorage/)
  })

  it('detects legacy LAN config and suppresses auto-start once any standalone_hub profile exists', async () => {
    writeFileSync(join(dir, 'mobile-sync-enabled.json'), JSON.stringify({ enabled: true }), 'utf8')
    writeFileSync(
      join(dir, 'mobile-sync-devices.json'),
      JSON.stringify([{ id: 'old-iphone-1' }, { id: 'old-android-2' }]),
      'utf8'
    )

    // Before configuring any standalone Hub, legacy LAN compatibility remains allowed
    const before = store.getLegacyLanMigrationStatus()
    expect(before.detected).toBe(true)
    expect(before.legacyAutoStartEnabled).toBe(true)
    expect(before.legacyPairedDeviceCount).toBe(2)
    expect(before.standaloneHubConfigured).toBe(false)
    expect(before.autoStartSuppressedByStandaloneHub).toBe(false)
    expect(store.shouldAutoStartLegacyMobileSync()).toBe(true)

    // Once a standalone_hub profile is added, auto-start is suppressed while legacy data stays readable
    await store.upsertProfile({
      hubId: 'hub-main',
      displayName: 'Main Hub',
      endpointUrl: 'https://hub.botark.example'
    })

    const after = store.getLegacyLanMigrationStatus()
    expect(after.standaloneHubConfigured).toBe(true)
    expect(after.autoStartSuppressedByStandaloneHub).toBe(true)
    expect(after.legacyPairedDeviceCount).toBe(2)
    expect(store.shouldAutoStartLegacyMobileSync()).toBe(false)

    const dismissed = await store.dismissLegacyLanMigration()
    expect(dismissed.dismissed).toBe(true)

    const disabled = await store.markLegacyLanDisabledOnDisk()
    expect(disabled.legacyAutoStartEnabled).toBe(false)
    expect(disabled.legacyPairedDeviceCount).toBe(2)
  })
})
