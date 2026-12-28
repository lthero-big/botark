import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron'

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MAX_URL_LENGTH = 2048

export interface SafeExternalUrlOptions {
  readonly allowedProtocols?: readonly ('https:' | 'http:')[]
  readonly allowedHosts?: readonly string[]
  readonly allowLoopbackHttp?: boolean
}

/**
 * Enforces that an Electron IPC call originates strictly from the primary
 * `BrowserWindow`'s top-level `mainFrame`, blocking subframes and embedded
 * platform WebViews from invoking privileged desktop APIs.
 */
export function assertMainWindowMainFrameSender(
  event: Pick<IpcMainInvokeEvent | IpcMainEvent, 'sender' | 'senderFrame'>,
  getMainWindow: () => BrowserWindow | null,
  contextLabel = 'privileged desktop IPC'
): BrowserWindow {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) {
    throw new Error(`Desktop main window is unavailable for ${contextLabel}.`)
  }
  const contents = win.webContents
  if (!contents || contents.isDestroyed()) {
    throw new Error(`Desktop main renderer is unavailable for ${contextLabel}.`)
  }
  if (!event.senderFrame || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
    throw new Error(`Unauthorized IPC sender: ${contextLabel} is restricted to the main renderer frame.`)
  }
  return win
}

/**
 * Enforces that an IPC event comes from the top-level mainFrame of its sender
 * WebContents (used for handlers that already authenticate `event.sender`).
 */
export function assertTopLevelSenderFrame(
  event: Pick<IpcMainInvokeEvent | IpcMainEvent, 'sender' | 'senderFrame'>,
  contextLabel = 'desktop IPC'
): void {
  const mainFrame = (event.sender as { mainFrame?: unknown } | undefined)?.mainFrame
  if (!event.senderFrame || !mainFrame || event.senderFrame !== mainFrame) {
    throw new Error(`Unauthorized IPC sender frame: ${contextLabel} requires top-level mainFrame.`)
  }
}

/**
 * Strictly validates an external URL before passing it to `shell.openExternal`.
 * Rejects control characters, embedded credentials, non-allowlisted protocols
 * (`file:`, `javascript:`, `data:`, `smb:`, etc.), and non-allowlisted hosts.
 */
export function parseSafeExternalUrl(
  rawUrl: unknown,
  options: SafeExternalUrlOptions = {}
): string {
  if (typeof rawUrl !== 'string') {
    throw new TypeError('External URL must be a string.')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new TypeError('External URL is empty, too long, or contains control characters.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError('External URL is malformed.')
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('Embedded credentials in external URLs are forbidden.')
  }
  const protocol = parsed.protocol.toLowerCase()
  const allowedProtocols = options.allowedProtocols ?? ['https:', 'http:']
  if (!allowedProtocols.includes(protocol as 'https:' | 'http:')) {
    throw new TypeError(`Disallowed external URL protocol "${parsed.protocol}".`)
  }
  if (
    protocol === 'http:' &&
    options.allowLoopbackHttp === false &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new TypeError('Cleartext http:// external URLs are restricted to loopback hosts.')
  }
  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const host = parsed.hostname.toLowerCase()
    const allowed = options.allowedHosts.map((h) => h.toLowerCase())
    if (!allowed.includes(host)) {
      throw new TypeError(`External URL host "${parsed.hostname}" is not in the allowlist.`)
    }
  }
  return parsed.toString()
}

/**
 * Strictly validates URLs navigated inside embedded platform WebViews.
 * Allows `https:` (and loopback `http:` only); rejects `file:`, `javascript:`,
 * `data:`, `chrome:`, `devtools:`, and embedded credentials.
 */
export function parseSafeWebViewUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    throw new TypeError('WebView URL must be a string.')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new TypeError('WebView URL is empty, too long, or contains control characters.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError('WebView URL is malformed.')
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('Embedded credentials in WebView URLs are forbidden.')
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'https:') {
    return parsed.toString()
  }
  if (protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed.toString()
  }
  throw new TypeError(`Disallowed WebView URL protocol "${parsed.protocol}".`)
}

function isWithinRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/**
 * Resolves `candidatePath` with real filesystem symlink traversal (`realpathSync`)
 * and verifies it lies strictly within at least one authorized workspace root.
 *
 * Fail-closed guarantees:
 * - Empty `authorizedRoots` always throws.
 * - Rejects NUL bytes, empty paths, `..` traversal, and symlinks pointing outside
 *   the authorized root (including symlinks in existing ancestors of non-existent
 *   leaf targets).
 */
export function assertPathWithinAuthorizedRoots(
  candidatePath: string,
  authorizedRoots: readonly string[]
): { readonly resolvedPath: string; readonly matchedRoot: string } {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) {
    throw new Error('Invalid filesystem path.')
  }
  if (!Array.isArray(authorizedRoots) || authorizedRoots.length === 0) {
    throw new Error('No authorized workspace roots are configured (fail-closed).')
  }

  const realRoots: string[] = []
  for (const root of authorizedRoots) {
    if (typeof root !== 'string' || !root.trim() || root.includes('\0')) continue
    try {
      realRoots.push(realpathSync(resolve(root)))
    } catch {
      /* ignore non-existent root */
    }
  }
  if (realRoots.length === 0) {
    throw new Error('No existing authorized workspace roots are available (fail-closed).')
  }

  const normalizedInput = candidatePath.trim()
  const rawCandidate = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(realRoots[0]!, normalizedInput)

  // Resolve realpath even if the leaf does not exist yet by walking up to the deepest
  // existing filesystem entry via `lstatSync` (which detects dangling symlinks that
  // `existsSync` misses!). Reject any dangling symlink immediately (fail-closed).
  let probe = rawCandidate
  const tailSegments: string[] = []
  let existingEntryStat: ReturnType<typeof lstatSync> | null = null
  while (true) {
    try {
      existingEntryStat = lstatSync(probe)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Unable to inspect canonical filesystem path (fail-closed).')
      }
    }
    const parent = dirname(probe)
    if (parent === probe) break
    const leaf = probe.slice(parent.length).replace(/^[/\\]+/, '')
    if (leaf === '..' || leaf === '.' || leaf.includes('\0')) {
      throw new Error('Path traversal segment is forbidden.')
    }
    tailSegments.unshift(leaf)
    probe = parent
  }

  if (existingEntryStat?.isSymbolicLink() && !existsSync(probe)) {
    throw new Error('Access denied: dangling symbolic link is forbidden (fail-closed).')
  }

  let realAncestor: string
  try {
    realAncestor = realpathSync(probe)
  } catch {
    throw new Error('Unable to resolve canonical filesystem path (fail-closed).')
  }
  const realTarget = tailSegments.length > 0 ? join(realAncestor, ...tailSegments) : realAncestor

  for (const realRoot of realRoots) {
    if (isWithinRoot(realRoot, realTarget)) {
      return { resolvedPath: realTarget, matchedRoot: realRoot }
    }
  }

  throw new Error('Access denied: resolved path escapes authorized workspace roots.')
}
