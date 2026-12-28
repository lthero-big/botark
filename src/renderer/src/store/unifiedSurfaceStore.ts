import { create } from 'zustand'

export type UnifiedMainSurface = 'bot' | 'hub-conversation'
export type HubOpsDrawerTab = 'server' | 'directory' | null

export interface UnifiedSurfaceState {
  /** Which conversation surface is active in the single AppShell center pane. */
  readonly activeSurface: UnifiedMainSurface
  /** Live sidebar filter query shared across local bots, local rooms, and Hub conversations. */
  readonly sidebarQuery: string
  /** On-demand modal drawer for low-frequency Server/Security or Bot Directory ops (never stacked in right aside). */
  readonly hubOpsDrawer: HubOpsDrawerTab
  /** On-demand New Hub DM/Group modal triggered from the unified sidebar. */
  readonly initialMemberKey?: string
  readonly newHubConversationOpen: boolean
  /** On-demand Context Inspector drawer triggered from ChatHeader or LunaChatPane. */
  readonly contextInspectorOpen: boolean

  readonly setActiveSurface: (surface: UnifiedMainSurface) => void
  readonly setSidebarQuery: (query: string) => void
  readonly openHubOpsDrawer: (tab: Exclude<HubOpsDrawerTab, null>) => void
  readonly closeHubOpsDrawer: () => void
  readonly setNewHubConversationOpen: (open: boolean, initialMemberKey?: string) => void
  readonly setContextInspectorOpen: (open: boolean) => void
  readonly toggleContextInspector: () => void
}

export const useUnifiedSurfaceStore = create<UnifiedSurfaceState>((set) => ({
  activeSurface: 'bot',
  sidebarQuery: '',
  hubOpsDrawer: null,
  newHubConversationOpen: false,
  contextInspectorOpen: false,

  setActiveSurface: (activeSurface) => set({ activeSurface }),
  setSidebarQuery: (sidebarQuery) => set({ sidebarQuery }),
  openHubOpsDrawer: (hubOpsDrawer) => set({ hubOpsDrawer }),
  closeHubOpsDrawer: () => set({ hubOpsDrawer: null }),
  setNewHubConversationOpen: (newHubConversationOpen, initialMemberKey) => set({ newHubConversationOpen, initialMemberKey, ...(newHubConversationOpen ? { hubOpsDrawer: null } : {}) }),
  setContextInspectorOpen: (contextInspectorOpen) => set({ contextInspectorOpen }),
  toggleContextInspector: () => set((s) => ({ contextInspectorOpen: !s.contextInspectorOpen }))
}))
