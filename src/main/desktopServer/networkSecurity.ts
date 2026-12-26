import type { BrowserWindow, OnHeadersReceivedListenerDetails } from 'electron'
import type { HubProfile } from '@shared/hub/types'
import {
  buildDesktopCspHeader,
  deriveAllowedConnectOrigins,
  type DesktopNetworkPolicySnapshot
} from '@shared/desktopServerBridge'

export interface DesktopNetworkSecurityOptions {
  readonly getProfiles: () => readonly HubProfile[]
  readonly devServerOrigin?: string
}

export function getDesktopNetworkPolicySnapshot(
  profiles: readonly HubProfile[]
): DesktopNetworkPolicySnapshot {
  const { allowedConnectOrigins, loopbackTestingAllowedOrigins } = deriveAllowedConnectOrigins(profiles)
  return {
    allowedConnectOrigins,
    loopbackTestingAllowedOrigins,
    tlsMinVersion: 'TLSv1.3',
    certificateBypassAllowed: false,
    publicBindAllowed: false,
    rendererMetaCspAligned: true
  }
}

export function applyCspToResponseHeaders(
  responseHeaders: Record<string, string[]> | undefined,
  cspValue: string
): Record<string, string[]> {
  const next: Record<string, string[]> = {}
  if (responseHeaders) {
    for (const [key, value] of Object.entries(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') continue
      next[key] = value
    }
  }
  next['Content-Security-Policy'] = [cspValue]
  return next
}

export function isMainWindowDocumentRequest(
  details: Pick<OnHeadersReceivedListenerDetails, 'webContentsId' | 'resourceType'>,
  mainWebContentsId: number
): boolean {
  return details.webContentsId === mainWebContentsId && details.resourceType === 'mainFrame'
}

/**
 * Attaches strict, fail-closed network security boundaries to the main Electron window:
 * 1. Dynamic `Content-Security-Policy` header scoped ONLY to `'self'` + registered Hub origins
 *    (plus loopback dev server when unpackaged). Intersects cleanly with `src/renderer/index.html`.
 * 2. Strict `certificate-error` rejection (fail-closed: never calls `callback(true)` to bypass TLS).
 */
export function attachDesktopNetworkSecurity(
  win: BrowserWindow,
  options: DesktopNetworkSecurityOptions
): void {
  const mainContentsId = win.webContents.id

  win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    if (!isMainWindowDocumentRequest(details, mainContentsId)) {
      callback({ responseHeaders: details.responseHeaders })
      return
    }
    const csp = buildDesktopCspHeader(options.getProfiles(), {
      devServerOrigin: options.devServerOrigin
    })
    callback({
      responseHeaders: applyCspToResponseHeaders(details.responseHeaders, csp)
    })
  })

  // Fail-closed TLS certificate verification: NEVER bypass certificate errors on the main window.
  win.webContents.on('certificate-error', (event, url, error, _certificate, callback) => {
    event.preventDefault()
    console.warn(`[desktop-server] blocked TLS certificate error (${error}) for ${url}`)
    callback(false)
  })
}
