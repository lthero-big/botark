export const DESKTOP_PERMALINK_CHANNELS = {
  open: 'desktop-permalink:open',
  received: 'desktop-permalink:received',
  ready: 'desktop-permalink:ready'
} as const

export interface DesktopPermalinkForwardEvent {
  readonly url: string
  readonly scheme: 'https' | 'http' | 'botark'
  readonly origin: string | null
  readonly hubId: string | null
  readonly conversationId: string
  readonly messageId: string
  readonly canonicalPath: string
}

export type DesktopPermalinkOpenResult =
  | { readonly ok: true; readonly forwarded: DesktopPermalinkForwardEvent }
  | { readonly ok: false; readonly code: string; readonly message: string }

export interface DesktopPermalinkBridge {
  open(rawUrl: string): Promise<DesktopPermalinkOpenResult>
  onReceived(listener: (event: DesktopPermalinkForwardEvent) => void): () => void
}
