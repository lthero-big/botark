import type { PlatformId } from '@adapters/types'
import { desktopCopy } from '@/lib/desktopCopy'
import { t } from '@/lib/i18n'
import { getPlatformCapability } from '@/lib/platformCapabilities'
import type { SettingsTab } from './SettingsView'

export interface PlatformSettingsEntry {
  id: PlatformId
  tab: SettingsTab
  desc: string
}

export const PLATFORM_SETTINGS_ENTRIES = [
  { id: 'meta-muse', tab: 'muse-accounts', desc: 'Noise WSS' },
  { id: 'dot', tab: 'dot-accounts', desc: 'Calpico Room' },
  { id: 'grok', tab: 'grok-accounts', desc: 'Sand PKCE' },
  { id: 'hark', tab: 'hark-accounts', desc: 'Project workspace' },
  { id: 'gemini', tab: 'gemini-accounts', desc: 'Gemini API Key' },
  { id: 'qwen', tab: 'qwen-accounts', desc: 'Qwen API Key' },
  { id: 'doubao', tab: 'doubao-accounts', desc: 'Doubao API Key' },
  { id: 'gemini-web', tab: 'gemini-web-accounts', desc: 'Gemini Web · Gems' },
  { id: 'hermes', tab: 'hermes-accounts', desc: 'Local gateway' },
  { id: 'antigravity', tab: 'antigravity-accounts', desc: 'Google Cloud' },
  { id: 'cue', tab: 'cue-accounts', desc: 'Cue native / API' },
  { id: 'ds-bot', tab: 'ds-bot-accounts', desc: 'DSH open-source team' },
  { id: 'orca', tab: 'orca-accounts', desc: 'Orca CLI bots' },
  { id: 'today', tab: 'today-accounts', desc: 'Today personal agent' }
] as const satisfies readonly PlatformSettingsEntry[]

export const PLATFORM_SETTINGS_TABS = PLATFORM_SETTINGS_ENTRIES.map((entry) => entry.tab)

export function isPlatformSettingsTab(tab: SettingsTab): boolean {
  return (PLATFORM_SETTINGS_TABS as readonly SettingsTab[]).includes(tab)
}

export function isBotConnectionsTab(tab: SettingsTab): boolean {
  return tab === 'bot-connections' || isPlatformSettingsTab(tab)
}

export function platformSettingsEntryForTab(tab: SettingsTab): PlatformSettingsEntry | undefined {
  return PLATFORM_SETTINGS_ENTRIES.find((entry) => entry.tab === tab)
}

export function defaultSettingsTabForPlatform(platformId: PlatformId | undefined): SettingsTab {
  return PLATFORM_SETTINGS_ENTRIES.find((entry) => entry.id === platformId)?.tab ?? 'muse-accounts'
}

/**
 * Canonical 5-category functional Settings IA (organized by user task, never local vs cloud tech split).
 */
export type SettingsCategoryId =
  | 'server-sync'
  | 'bots-accounts'
  | 'directory-collab'
  | 'workspace-mcp'
  | 'reading-security'

export interface SettingsCategoryMeta {
  readonly id: SettingsCategoryId
  readonly defaultTab: SettingsTab
  readonly labelZh: string
  readonly labelEn: string
  readonly scopeZh: string
  readonly scopeEn: string
}

export const SETTINGS_CATEGORIES: readonly SettingsCategoryMeta[] = [
  {
    id: 'server-sync',
    defaultTab: 'server-connection',
    labelZh: '服务器与同步',
    labelEn: 'Servers & Sync',
    scopeZh: '当前服务器与本设备会话',
    scopeEn: 'Active server & this device'
  },
  {
    id: 'bots-accounts',
    defaultTab: 'bot-connections',
    labelZh: 'Bot 与账号',
    labelEn: 'Bots & Accounts',
    scopeZh: '已接入平台账号（本机与云端统一管理）',
    scopeEn: 'Connected accounts (local & server)'
  },
  {
    id: 'directory-collab',
    defaultTab: 'directory-collab',
    labelZh: '通讯录与协作授权',
    labelEn: 'Directory & Collab',
    scopeZh: '当前服务器协作空间与跨号权限',
    scopeEn: 'Active server collaboration & grants'
  },
  {
    id: 'workspace-mcp',
    defaultTab: 'mcp-hub',
    labelZh: '工作区与 MCP',
    labelEn: 'Workspace & MCP',
    scopeZh: '工作区目录与本机工具能力',
    scopeEn: 'Workspaces & local tool capabilities'
  },
  {
    id: 'reading-security',
    defaultTab: 'general',
    labelZh: '阅读、消息与安全',
    labelEn: 'Reading, Messages & Security',
    scopeZh: '阅读偏好同步全端会话 · 凭据安全仅本设备',
    scopeEn: 'Reading prefs across all chats · local security'
  }
] as const

export function resolveSettingsCategory(tab: SettingsTab): SettingsCategoryId {
  if (tab === 'server-connection' || tab === 'mobile-sync' || tab === 'peer-sync') {
    return 'server-sync'
  }
  if (tab === 'overview' || tab === 'bot-connections' || isPlatformSettingsTab(tab)) {
    return 'bots-accounts'
  }
  if (tab === 'directory-collab') {
    return 'directory-collab'
  }
  if (tab === 'mcp-hub' || tab === 'dispatch-mcp' || tab === 'schedules' || tab === 'proxy-pool') {
    return 'workspace-mcp'
  }
  return 'reading-security'
}

export function getSettingsCategoryMeta(categoryId: SettingsCategoryId): SettingsCategoryMeta {
  return (
    SETTINGS_CATEGORIES.find((cat) => cat.id === categoryId) ?? SETTINGS_CATEGORIES[0]!
  )
}

/**
 * Formats a local sidebar session group name cleanly so the legacy built-in `'Workspace'`
 * key renders as "默认分组" (preventing confusion with Collaboration Space / Hub Workspace)
 * without mutating persisted user data.
 */
export function formatSessionGroupName(name: string | undefined): string {
  const trimmed = (name ?? '').trim()
  if (!trimmed) return desktopCopy('未分组', 'Ungrouped')
  if (trimmed === 'Workspace') return desktopCopy('默认分组', 'Default group')
  if (trimmed === 'New section') return t('New section')
  if (trimmed.startsWith('New section ')) {
    return t('New section') + trimmed.slice('New section'.length)
  }
  return trimmed
}

/** Short honest capability tag for each platform in unified Settings. */
export function formatPlatformCapabilityTag(platformId: PlatformId): {
  readonly label: string
  readonly tone: 'neutral' | 'accent'
} {
  const cap = getPlatformCapability(platformId)
  if (cap.tier === 'T1') {
    return { label: desktopCopy('云端直连', 'Cloud'), tone: 'accent' }
  }
  if (cap.tier === 'T3') {
    return { label: desktopCopy('私网网关', 'Gateway'), tone: 'neutral' }
  }
  if (cap.tier === 'T4') {
    return { label: desktopCopy('桌面节点', 'Desktop'), tone: 'neutral' }
  }
  return { label: desktopCopy('桌面 / 节点', 'Desktop node'), tone: 'neutral' }
}
