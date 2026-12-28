/**
 * Deprecated legacy sidebar/card directory actions module (`RHEA-768 P0-4 / P1-5`).
 *
 * - `<SyncedBots />` ("我的跨端 Bot · N") has been removed from the sidebar in favor of
 *   the single deduplicated Bot list.
 * - Diagnostic & governance actions (Share / Make Private / Revoke / Open Official Web)
 *   now live exclusively inside `BotDetailDrawer`.
 */
export function DirectoryActions() {
  return null
}

export function SyncedBots() {
  return null
}
