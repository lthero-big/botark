import type { BotHubBridge } from '@shared/bridge'

/**
 * Safe accessor for the preload bridge. Returns `undefined` when the renderer
 * runs in a plain browser (`npm run dev:web`), so callers must handle that.
 */
export function getBridge(): BotHubBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.electron
}

export const isElectron = getBridge() !== undefined

/**
 * True only when executing inside a real browser window without Electron preload
 * (`typeof window !== 'undefined' && !window.electron`). Keeps Node SSR tests
 * of desktop components unaffected while enabling full Web UI in browsers.
 */
export function isPureWebBrowser(): boolean {
  if (typeof window === 'undefined' || getBridge() !== undefined) return false
  const proto = window.location?.protocol ?? ''
  return proto === 'http:' || proto === 'https:'
}

export const runtimePlatform: string = getBridge()?.platform ?? 'web'
