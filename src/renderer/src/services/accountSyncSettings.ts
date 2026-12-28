import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface AccountSyncPreference {
  /** Per `(hubId, accountId)` opt-in cross-device sync switch. Defaults strictly to `false` (`RHEA-768 P1-3`). */
  readonly crossDeviceSyncEnabled: boolean
  /** Independent toggle for migrating legacy local DM history. Defaults strictly to `false` (zero default upload). */
  readonly legacyHistoryMigrationEnabled: boolean
  /** Timestamp when the user explicitly confirmed cross-device sync (if any). */
  readonly enabledAtMs?: number
}

const DEFAULT_PREF: AccountSyncPreference = {
  crossDeviceSyncEnabled: false,
  legacyHistoryMigrationEnabled: false
}

export function makeAccountSyncScopeKey(hubId: string, accountId: string): string {
  return `${hubId.trim()}::${accountId.trim()}`
}

interface AccountSyncSettingsState {
  readonly byScope: Readonly<Record<string, AccountSyncPreference>>
  getPreference(hubId?: string | null, accountId?: string | null): AccountSyncPreference
  setCrossDeviceSyncEnabled(hubId: string, accountId: string, enabled: boolean): void
  setLegacyHistoryMigrationEnabled(hubId: string, accountId: string, enabled: boolean): void
}

export const useAccountSyncSettingsStore = create<AccountSyncSettingsState>()(
  persist(
    (set, get) => ({
      byScope: {},
      getPreference(hubId, accountId) {
        if (!hubId || !accountId) return DEFAULT_PREF
        return get().byScope[makeAccountSyncScopeKey(hubId, accountId)] ?? DEFAULT_PREF
      },
      setCrossDeviceSyncEnabled(hubId, accountId, enabled) {
        const key = makeAccountSyncScopeKey(hubId, accountId)
        set((state) => {
          const prev = state.byScope[key] ?? DEFAULT_PREF
          return {
            byScope: {
              ...state.byScope,
              [key]: {
                ...prev,
                crossDeviceSyncEnabled: enabled,
                ...(enabled ? { enabledAtMs: Date.now() } : {})
              }
            }
          }
        })
      },
      setLegacyHistoryMigrationEnabled(hubId, accountId, enabled) {
        const key = makeAccountSyncScopeKey(hubId, accountId)
        set((state) => {
          const prev = state.byScope[key] ?? DEFAULT_PREF
          return {
            byScope: {
              ...state.byScope,
              [key]: {
                ...prev,
                legacyHistoryMigrationEnabled: enabled
              }
            }
          }
        })
      }
    }),
    {
      name: 'botark-account-sync-prefs-v1',
      version: 1
    }
  )
)
