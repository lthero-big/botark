/// <reference types="vite/client" />
import type { BotHubBridge } from '@shared/bridge'

declare global {
  const __BOTARK_BUILD_COMMIT__: string | undefined
  const __BOTARK_BUILT_AT__: string | undefined
  const __BOTARK_APP_VERSION__: string | undefined
  interface Window {
    /** Present only inside Electron (exposed by the preload script). */
    electron?: BotHubBridge
  }
}

export {}
