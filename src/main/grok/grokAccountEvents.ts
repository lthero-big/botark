import type { GrokManageCategory } from '@shared/grokManage'

/** Tells the sharing service about the local Grok accounts without either side importing the other. */
export interface GrokAccountListener {
  /** Called before the login is deleted. `*` means every account. */
  accountGone(accountId: string): void
  changed(accountId: string, agentId: string, category: GrokManageCategory): void
}

let current: GrokAccountListener | undefined

export function setGrokAccountListener(listener: GrokAccountListener | undefined): void {
  current = listener
}

export function grokAccountListener(): GrokAccountListener | undefined {
  return current
}
