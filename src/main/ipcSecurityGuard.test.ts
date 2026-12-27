import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  assertMainWindowMainFrameSender,
  assertPathWithinAuthorizedRoots,
  assertTopLevelSenderFrame,
  parseSafeExternalUrl,
  parseSafeWebViewUrl
} from './ipcSecurityGuard'

describe('ipcSecurityGuard', () => {
  let rootDir: string
  let authorizedDir: string
  let outsideDir: string

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'botark-ipc-guard-'))
    authorizedDir = join(rootDir, 'authorized-workspace')
    outsideDir = join(rootDir, 'outside-secret')
    mkdirSync(join(authorizedDir, 'sub'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(authorizedDir, 'sub', 'ok.txt'), 'ok', 'utf8')
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret', 'utf8')
    // Real symlinks attempting to escape authorized root (both live and dangling)
    symlinkSync(join(outsideDir, 'secret.txt'), join(authorizedDir, 'escape-file.txt'))
    symlinkSync(outsideDir, join(authorizedDir, 'escape-dir'))
    symlinkSync(join(outsideDir, 'nonexistent-target.txt'), join(authorizedDir, 'dangling-file.txt'))
    symlinkSync(join(outsideDir, 'nonexistent-dir'), join(authorizedDir, 'dangling-dir'))
  })

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('enforces mainWindow mainFrame sender isolation and blocks subframes / foreign WebViews', () => {
    const mainFrame = { routingId: 1 }
    const subFrame = { routingId: 2 }
    const mainContents = { mainFrame, isDestroyed: () => false }
    const foreignContents = { mainFrame: { routingId: 9 }, isDestroyed: () => false }
    const mainWindow = { isDestroyed: () => false, webContents: mainContents } as unknown as BrowserWindow

    expect(
      assertMainWindowMainFrameSender(
        { sender: mainContents as never, senderFrame: mainFrame as never },
        () => mainWindow,
        'test'
      )
    ).toBe(mainWindow)

    expect(() =>
      assertMainWindowMainFrameSender(
        { sender: mainContents as never, senderFrame: subFrame as never },
        () => mainWindow,
        'test'
      )
    ).toThrow(/Unauthorized IPC sender/)

    expect(() =>
      assertMainWindowMainFrameSender(
        { sender: foreignContents as never, senderFrame: foreignContents.mainFrame as never },
        () => mainWindow,
        'test'
      )
    ).toThrow(/Unauthorized IPC sender/)

    expect(() =>
      assertMainWindowMainFrameSender(
        { sender: mainContents as never, senderFrame: mainFrame as never },
        () => null,
        'test'
      )
    ).toThrow(/unavailable/)

    expect(() =>
      assertTopLevelSenderFrame({ sender: mainContents as never, senderFrame: subFrame as never }, 'test')
    ).toThrow(/Unauthorized IPC sender frame/)
  })

  it('strictly validates external URLs and blocks dangerous schemes, credentials, and host escapes', () => {
    expect(parseSafeExternalUrl('https://muse.ai/app', { allowedProtocols: ['https:'], allowedHosts: ['muse.ai', 'www.muse.ai'] }))
      .toBe('https://muse.ai/app')
    expect(parseSafeExternalUrl('https://botark.space/docs')).toBe('https://botark.space/docs')

    expect(() => parseSafeExternalUrl('file:///etc/passwd')).toThrow(/Disallowed/)
    expect(() => parseSafeExternalUrl('javascript:alert(1)')).toThrow(/Disallowed/)
    expect(() => parseSafeExternalUrl('data:text/html,<script>alert(1)</script>')).toThrow(/Disallowed/)
    expect(() => parseSafeExternalUrl('smb://192.168.1.5/share')).toThrow(/Disallowed/)
    expect(() => parseSafeExternalUrl('https://user:pass@muse.ai/app')).toThrow(/credentials/)
    expect(() => parseSafeExternalUrl('https://muse.ai/app\r\nX-Evil: 1')).toThrow(/control/)
    expect(() =>
      parseSafeExternalUrl('https://evil.muse.ai.attacker.com/', {
        allowedProtocols: ['https:'],
        allowedHosts: ['muse.ai', 'www.muse.ai']
      })
    ).toThrow(/allowlist/)
  })

  it('strictly validates WebView URLs (https or loopback http only)', () => {
    expect(parseSafeWebViewUrl('https://gemini.google.com/app')).toBe('https://gemini.google.com/app')
    expect(parseSafeWebViewUrl('http://127.0.0.1:18852/')).toBe('http://127.0.0.1:18852/')

    expect(() => parseSafeWebViewUrl('http://192.168.1.152:18852/')).toThrow(/Disallowed/)
    expect(() => parseSafeWebViewUrl('file:///tmp/evil.html')).toThrow(/Disallowed/)
    expect(() => parseSafeWebViewUrl('javascript:void(0)')).toThrow(/Disallowed/)
    expect(() => parseSafeWebViewUrl('chrome://settings')).toThrow(/Disallowed/)
    expect(() => parseSafeWebViewUrl('https://user:secret@gemini.google.com/')).toThrow(/credentials/)
  })

  it('enforces realpath + symlink escape prevention on authorized workspace roots (fail-closed)', () => {
    // Empty roots -> fail-closed
    expect(() => assertPathWithinAuthorizedRoots(join(authorizedDir, 'sub', 'ok.txt'), [])).toThrow(
      /No authorized workspace roots/
    )

    // Valid existing file inside root
    const okExisting = assertPathWithinAuthorizedRoots(join(authorizedDir, 'sub', 'ok.txt'), [authorizedDir])
    expect(okExisting.resolvedPath).toBe(realpathSync(join(authorizedDir, 'sub', 'ok.txt')))

    // Valid not-yet-created file inside root
    const okNew = assertPathWithinAuthorizedRoots(join(authorizedDir, 'sub', 'new-file.md'), [authorizedDir])
    expect(okNew.resolvedPath).toBe(join(realpathSync(authorizedDir), 'sub', 'new-file.md'))

    // Path traversal via `..`
    expect(() =>
      assertPathWithinAuthorizedRoots(join(authorizedDir, '..', 'outside-secret', 'secret.txt'), [authorizedDir])
    ).toThrow(/escapes authorized workspace roots/)

    // Direct symlink pointing outside root
    expect(() =>
      assertPathWithinAuthorizedRoots(join(authorizedDir, 'escape-file.txt'), [authorizedDir])
    ).toThrow(/escapes authorized workspace roots/)

    // Not-yet-created file beneath a symlinked directory escaping root
    expect(() =>
      assertPathWithinAuthorizedRoots(join(authorizedDir, 'escape-dir', 'new-pwn.txt'), [authorizedDir])
    ).toThrow(/escapes authorized workspace roots/)

    // Dangling symlink pointing to a non-existent file outside root (P1 regression)
    expect(() =>
      assertPathWithinAuthorizedRoots(join(authorizedDir, 'dangling-file.txt'), [authorizedDir])
    ).toThrow(/dangling symbolic link|escapes authorized workspace roots/)

    // Child beneath a dangling directory symlink pointing outside root (P1 regression)
    expect(() =>
      assertPathWithinAuthorizedRoots(join(authorizedDir, 'dangling-dir', 'pwn.txt'), [authorizedDir])
    ).toThrow(/dangling symbolic link|escapes authorized workspace roots/)

    // NUL byte injection
    expect(() => assertPathWithinAuthorizedRoots(`${authorizedDir}/ok.txt\0.png`, [authorizedDir])).toThrow(
      /Invalid filesystem path/
    )
  })
})
