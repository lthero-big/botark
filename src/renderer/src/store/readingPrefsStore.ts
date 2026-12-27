import { create } from 'zustand'
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware'
import {
  DEFAULT_GLOBAL_READING_PREFS,
  resolveLongMessageAlignment,
  type ConversationReadingPref,
  type GlobalReadingPrefs,
  type MessageExpandOverride
} from '@/lib/longMessageReading'

const STORAGE_KEY = 'botark-reading-prefs-v1'
const MAX_MESSAGE_OVERRIDES = 500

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

export function readingMessageKey(botId: string, messageId: string): string {
  return `${botId}::${messageId}`
}

function pruneOverrides(
  overrides: Record<string, MessageExpandOverride>,
  order: string[]
): { overrides: Record<string, MessageExpandOverride>; order: string[] } {
  if (order.length <= MAX_MESSAGE_OVERRIDES) return { overrides, order }
  const nextOrder = order.slice(order.length - MAX_MESSAGE_OVERRIDES)
  const kept = new Set(nextOrder)
  const nextOverrides: Record<string, MessageExpandOverride> = {}
  for (const key of nextOrder) {
    const val = overrides[key]
    if (val && kept.has(key)) nextOverrides[key] = val
  }
  return { overrides: nextOverrides, order: nextOrder }
}

export interface ReadingPrefsState {
  global: GlobalReadingPrefs
  conversationPrefs: Record<string, ConversationReadingPref>
  messageOverrides: Record<string, MessageExpandOverride>
  messageOverrideOrder: string[]
  setGlobalPrefs: (patch: Partial<GlobalReadingPrefs>) => void
  setConversationPref: (conversationId: string, patch: Partial<ConversationReadingPref>) => void
  clearConversationPref: (conversationId: string) => void
  setMessageOverride: (botId: string, messageId: string, state: MessageExpandOverride) => void
  clearMessageOverride: (botId: string, messageId: string) => void
  resetReadingPrefs: () => void
}

export const useReadingPrefsStore = create<ReadingPrefsState>()(
  persist(
    (set) => ({
      global: { ...DEFAULT_GLOBAL_READING_PREFS },
      conversationPrefs: {},
      messageOverrides: {},
      messageOverrideOrder: [],
      setGlobalPrefs: (patch) =>
        set((state) => ({
          global: {
            ...state.global,
            ...patch,
            longMessageAlignment: resolveLongMessageAlignment(
              patch.longMessageAlignment ?? state.global.longMessageAlignment
            )
          }
        })),
      setConversationPref: (conversationId, patch) =>
        set((state) => {
          const existing = state.conversationPrefs[conversationId] ?? { mode: 'inherit' as const }
          return {
            conversationPrefs: {
              ...state.conversationPrefs,
              [conversationId]: { ...existing, ...patch }
            }
          }
        }),
      clearConversationPref: (conversationId) =>
        set((state) => {
          if (!Object.hasOwn(state.conversationPrefs, conversationId)) return state
          const next = { ...state.conversationPrefs }
          delete next[conversationId]
          return { conversationPrefs: next }
        }),
      setMessageOverride: (botId, messageId, overrideState) =>
        set((state) => {
          const key = readingMessageKey(botId, messageId)
          const nextOverrides = { ...state.messageOverrides, [key]: overrideState }
          const nextOrder = [...state.messageOverrideOrder.filter((item) => item !== key), key]
          const pruned = pruneOverrides(nextOverrides, nextOrder)
          return {
            messageOverrides: pruned.overrides,
            messageOverrideOrder: pruned.order
          }
        }),
      clearMessageOverride: (botId, messageId) =>
        set((state) => {
          const key = readingMessageKey(botId, messageId)
          if (!Object.hasOwn(state.messageOverrides, key)) return state
          const nextOverrides = { ...state.messageOverrides }
          delete nextOverrides[key]
          return {
            messageOverrides: nextOverrides,
            messageOverrideOrder: state.messageOverrideOrder.filter((item) => item !== key)
          }
        }),
      resetReadingPrefs: () =>
        set({
          global: { ...DEFAULT_GLOBAL_READING_PREFS },
          conversationPrefs: {},
          messageOverrides: {},
          messageOverrideOrder: []
        })
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => safeStorage),
      merge: (persisted, current) => {
        const snapshot = (persisted ?? {}) as Partial<ReadingPrefsState>
        const persistedGlobal = snapshot.global
        return {
          ...current,
          ...snapshot,
          global: {
            ...DEFAULT_GLOBAL_READING_PREFS,
            ...(persistedGlobal ?? {}),
            longMessageAlignment: resolveLongMessageAlignment(persistedGlobal?.longMessageAlignment)
          }
        }
      },
      partialize: (state) => ({
        global: state.global,
        conversationPrefs: state.conversationPrefs,
        messageOverrides: state.messageOverrides,
        messageOverrideOrder: state.messageOverrideOrder
      })
    }
  )
)
