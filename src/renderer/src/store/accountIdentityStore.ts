import type { AccountCollaborationMode } from '@shared/hub/types'
import { create } from 'zustand'
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware'

const STORAGE_KEY = 'botark-account-identity-v1'
export const DEFAULT_LOCAL_HUB_ID = 'local-desktop'

const memoryFallback = new Map<string, string>()

const safeStorage: StateStorage = {
  getItem: (name) => {
    try {
      if (typeof localStorage !== 'undefined') return localStorage.getItem(name)
    } catch {
      /* ignore unavailable storage */
    }
    return memoryFallback.get(name) ?? null
  },
  setItem: (name, value) => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(name, value)
        return
      }
    } catch {
      /* ignore unavailable storage */
    }
    memoryFallback.set(name, value)
  },
  removeItem: (name) => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(name)
        return
      }
    } catch {
      /* ignore unavailable storage */
    }
    memoryFallback.delete(name)
  }
}

/**
 * Non-secret per-account identity & isolation metadata keyed strictly by `accountId`.
 * Never stores tokens, cookies, passwords, chat history, or private memory.
 */
export interface AccountIdentityMeta {
  /** Custom user-configured alias/nickname for multi-account disambiguation. */
  alias?: string
  /** Optional Hub identifier when bound to a standalone Hub (defaults to `local-desktop`). */
  hubId?: string
  /** Human-readable Hub label shown in disambiguation badges when multiple Hubs exist. */
  hubLabel?: string
  /** Fail-closed default: `isolated_account` unless explicitly enabled for `shared_workspace`. */
  collaborationMode: AccountCollaborationMode
  /** Optional shared workspace scope when `collaborationMode === 'shared_workspace'`. */
  workspaceId?: string
}

export const DEFAULT_ACCOUNT_IDENTITY_META: AccountIdentityMeta = {
  collaborationMode: 'isolated_account'
}

function sanitizeSegment(raw: string | undefined): string | undefined {
  const cleaned = raw?.trim().replace(/::/g, '-')
  return cleaned || undefined
}

export interface AccountIdentityState {
  entries: Record<string, AccountIdentityMeta>
  setAccountAlias: (accountId: string, alias: string) => void
  setAccountHub: (accountId: string, hubId: string, hubLabel?: string) => void
  setAccountCollaborationMode: (accountId: string, mode: AccountCollaborationMode, workspaceId?: string) => void
  updateAccountIdentity: (accountId: string, patch: Partial<AccountIdentityMeta>) => void
  removeAccountIdentity: (accountId: string) => void
  resetAccountIdentities: () => void
}

export const useAccountIdentityStore = create<AccountIdentityState>()(
  persist(
    (set) => ({
      entries: {},
      setAccountAlias: (accountId, alias) =>
        set((state) => {
          const prev = state.entries[accountId] ?? { ...DEFAULT_ACCOUNT_IDENTITY_META }
          const nextAlias = alias.trim() || undefined
          return {
            entries: {
              ...state.entries,
              [accountId]: { ...prev, alias: nextAlias }
            }
          }
        }),
      setAccountHub: (accountId, hubId, hubLabel) =>
        set((state) => {
          const prev = state.entries[accountId] ?? { ...DEFAULT_ACCOUNT_IDENTITY_META }
          return {
            entries: {
              ...state.entries,
              [accountId]: {
                ...prev,
                hubId: sanitizeSegment(hubId) ?? DEFAULT_LOCAL_HUB_ID,
                hubLabel: hubLabel?.trim() || undefined
              }
            }
          }
        }),
      setAccountCollaborationMode: (accountId, mode, workspaceId) =>
        set((state) => {
          const prev = state.entries[accountId] ?? { ...DEFAULT_ACCOUNT_IDENTITY_META }
          return {
            entries: {
              ...state.entries,
              [accountId]: {
                ...prev,
                collaborationMode: mode,
                workspaceId: mode === 'shared_workspace' ? (workspaceId?.trim() || prev.workspaceId || 'ws-default') : undefined
              }
            }
          }
        }),
      updateAccountIdentity: (accountId, patch) =>
        set((state) => {
          const prev = state.entries[accountId] ?? { ...DEFAULT_ACCOUNT_IDENTITY_META }
          const nextMode = patch.collaborationMode ?? prev.collaborationMode
          const next: AccountIdentityMeta = {
            ...prev,
            ...patch,
            alias: patch.alias !== undefined ? (patch.alias.trim() || undefined) : prev.alias,
            hubId: patch.hubId !== undefined ? (sanitizeSegment(patch.hubId) ?? DEFAULT_LOCAL_HUB_ID) : prev.hubId,
            hubLabel: patch.hubLabel !== undefined ? (patch.hubLabel.trim() || undefined) : prev.hubLabel,
            collaborationMode: nextMode,
            workspaceId:
              nextMode === 'shared_workspace'
                ? (patch.workspaceId !== undefined ? patch.workspaceId.trim() || undefined : prev.workspaceId)
                : undefined
          }
          return {
            entries: {
              ...state.entries,
              [accountId]: next
            }
          }
        }),
      removeAccountIdentity: (accountId) =>
        set((state) => {
          if (!Object.hasOwn(state.entries, accountId)) return state
          const next = { ...state.entries }
          delete next[accountId]
          return { entries: next }
        }),
      resetAccountIdentities: () => set({ entries: {} })
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => safeStorage),
      partialize: (state) => ({ entries: state.entries })
    }
  )
)
