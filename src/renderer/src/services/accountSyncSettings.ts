import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface AccountSyncPreference {
  /** Per `(hubId, accountId)` opt-in cross-device sync switch. Defaults strictly to `false` for fresh accounts (`RHEA-768 P1-3`). */
  readonly crossDeviceSyncEnabled: boolean
  /** Independent toggle for migrating legacy local DM history. Defaults strictly to `false` (zero default upload). */
  readonly legacyHistoryMigrationEnabled: boolean
  /** True once the user explicitly toggled `crossDeviceSyncEnabled` so auto-upgrade never overrides manual opt-out. */
  readonly userConfigured?: boolean
  /** Timestamp when the user explicitly confirmed or migrated cross-device sync (if any). */
  readonly enabledAtMs?: number
}

const DEFAULT_PREF: AccountSyncPreference = {
  crossDeviceSyncEnabled: false,
  legacyHistoryMigrationEnabled: false
}

/**
 * Older versions (before `userConfigured` existed) persisted `{ crossDeviceSyncEnabled: false, enabledAtMs: <ts> }`
 * when a user enabled cross-device sync and later manually turned it OFF. Preserve that explicit opt-out.
 */
function isExplicitUserOptOut(pref?: AccountSyncPreference): boolean {
  if (!pref) return false
  if (pref.userConfigured === true) return true
  return pref.crossDeviceSyncEnabled === false && typeof pref.enabledAtMs === 'number'
}

export function makeAccountSyncScopeKey(hubId: string, accountId: string): string {
  return `${hubId.trim()}::${accountId.trim()}`
}

interface AccountSyncSettingsState {
  readonly byScope: Readonly<Record<string, AccountSyncPreference>>
  getPreference(hubId?: string | null, accountId?: string | null): AccountSyncPreference
  setCrossDeviceSyncEnabled(hubId: string, accountId: string, enabled: boolean): void
  setLegacyHistoryMigrationEnabled(hubId: string, accountId: string, enabled: boolean): void
  /**
   * Seamless upgrade for accounts that ALREADY had synced desktop local bots before `RHEA-788`:
   * enables `crossDeviceSyncEnabled` once without ever touching `legacyHistoryMigrationEnabled`
   * (always remains `false`) and without overriding an explicit user opt-out.
   */
  migrateSyncedAccountDefault(hubId: string, accountId: string, hasSyncedLocalBots: boolean): boolean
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
                userConfigured: true,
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
      },
      migrateSyncedAccountDefault(hubId, accountId, hasSyncedLocalBots) {
        if (!hubId || !accountId || !hasSyncedLocalBots) return false
        const key = makeAccountSyncScopeKey(hubId, accountId)
        const prev = get().byScope[key]
        if (isExplicitUserOptOut(prev) || prev?.crossDeviceSyncEnabled === true) {
          return false
        }
        set((state) => {
          const cur = state.byScope[key] ?? DEFAULT_PREF
          if (isExplicitUserOptOut(cur) || cur.crossDeviceSyncEnabled === true) return state
          return {
            byScope: {
              ...state.byScope,
              [key]: {
                ...cur,
                crossDeviceSyncEnabled: true,
                legacyHistoryMigrationEnabled: cur.legacyHistoryMigrationEnabled ?? false,
                enabledAtMs: Date.now()
              }
            }
          }
        })
        return true
      }
    }),
    {
      name: 'botark-account-sync-prefs-v1',
      version: 1
    }
  )
)
