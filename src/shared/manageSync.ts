import type { GrokAutomationItem, GrokTaskItem } from './grokLists'
import { containsLocalSecret } from './hub/localCredential'
import { asObj } from './parse'

/**
 * What the Mac uploads for viewing on other devices, and how the web page reads
 * it back. One builder makes both the preview and the upload, so the preview
 * shows exactly what leaves the Mac.
 */

/** Declared by both sides. Without it on either side nothing changes. */
export const MANAGE_CAPABILITY = 'manage-v1'

export const MANAGE_DATA_TYPES = ['tasks', 'automations'] as const
export type ManageDataType = (typeof MANAGE_DATA_TYPES)[number]

export const MANAGE_ITEM_LIMIT: Record<ManageDataType, number> = { tasks: 200, automations: 100 }
export const MANAGE_CONTENT_BYTES = 64 * 1024
const TEXT_LIMIT = 500
const SUBTASK_LIMIT = 50

export interface ManageSubtask {
  readonly title: string
  readonly done?: boolean
}
export interface ManageTask extends ManageSubtask {
  /** Only a formal, unique ID. Without one the entry can be looked at but never changed. */
  readonly id?: string
  readonly updatedAtMs?: number
  readonly subtasks?: readonly ManageSubtask[]
}
export interface ManageAutomation {
  readonly id?: string
  readonly kind: 'automation' | 'routine'
  readonly name: string
  readonly enabled?: boolean
  readonly schedule?: string
  readonly nextRunAtMs?: number
}
/** An entry that looks like it holds a key. Only its existence is uploaded. */
export interface ManageHidden {
  readonly hidden: true
}
export interface ManageItems {
  tasks: ManageTask | ManageHidden
  automations: ManageAutomation | ManageHidden
}
export interface ManageContent<T extends ManageDataType = ManageDataType> {
  readonly v: 1
  readonly items: readonly ManageItems[T][]
  /** Entries were left out because of the limits. */
  readonly truncated?: true
  /** The platform has more entries than it returned. */
  readonly incomplete?: true
}

const cut = (text: string): string => [...text].slice(0, TEXT_LIMIT).join('')
const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length

function build<T extends ManageDataType>(
  type: T, entries: ManageItems[T][], incomplete: boolean, hide: (entry: string) => boolean
): ManageContent<T> {
  const items: ManageItems[T][] = []
  // Room for the frame and the flags.
  let size = 80
  for (const entry of entries.slice(0, MANAGE_ITEM_LIMIT[type])) {
    const text = JSON.stringify(entry)
    const item = (containsLocalSecret(text) || hide(text) ? { hidden: true } : entry) as ManageItems[T]
    size += bytes(item) + 1
    if (size > MANAGE_CONTENT_BYTES) break
    items.push(item)
  }
  return {
    v: 1,
    items,
    ...(items.length < entries.length ? { truncated: true as const } : {}),
    ...(incomplete ? { incomplete: true as const } : {})
  }
}

const nothing = (): boolean => false

export function buildTasksContent(
  tasks: readonly GrokTaskItem[], incomplete: boolean, hide: (entry: string) => boolean = nothing
): ManageContent<'tasks'> {
  return build('tasks', tasks.map((task) => ({
    ...(task.actionId ? { id: task.actionId } : {}),
    title: cut(task.title),
    ...(task.done === undefined ? {} : { done: task.done }),
    ...(task.updatedAtMs ? { updatedAtMs: task.updatedAtMs } : {}),
    ...(task.subtasks?.length
      ? {
          subtasks: task.subtasks.slice(0, SUBTASK_LIMIT).map((sub) => ({
            title: cut(sub.title),
            ...(sub.done === undefined ? {} : { done: sub.done })
          }))
        }
      : {})
  })), incomplete || tasks.some((task) => (task.subtasks?.length ?? 0) > SUBTASK_LIMIT), hide)
}

export function buildAutomationsContent(
  automations: readonly GrokAutomationItem[], incomplete: boolean, hide: (entry: string) => boolean = nothing
): ManageContent<'automations'> {
  return build('automations', automations.map((item) => ({
    ...(item.actionId ? { id: item.actionId } : {}),
    kind: item.isRoutine ? 'routine' as const : 'automation' as const,
    name: cut(item.name),
    ...(item.isEnabled === undefined ? {} : { enabled: item.isEnabled }),
    ...(item.schedule ? { schedule: cut(item.schedule) } : {}),
    ...(item.nextRunAtMs ? { nextRunAtMs: item.nextRunAtMs } : {})
  })), incomplete, hide)
}

type Row = Record<string, unknown>
const optional = (row: Row, key: string, type: 'string' | 'number' | 'boolean'): boolean =>
  row[key] === undefined || typeof row[key] === type
const isSubtask = (value: unknown): boolean => {
  const row = asObj(value)
  return row !== null && typeof row['title'] === 'string' && optional(row, 'done', 'boolean')
}

const ITEM_CHECKS: Record<ManageDataType, (row: Row) => boolean> = {
  tasks: (row) => isSubtask(row) && optional(row, 'id', 'string') && optional(row, 'updatedAtMs', 'number') &&
    (row['subtasks'] === undefined || (Array.isArray(row['subtasks']) && row['subtasks'].every(isSubtask))),
  automations: (row) => typeof row['name'] === 'string' && (row['kind'] === 'automation' || row['kind'] === 'routine') &&
    optional(row, 'id', 'string') && optional(row, 'enabled', 'boolean') &&
    optional(row, 'schedule', 'string') && optional(row, 'nextRunAtMs', 'number')
}

/** Null for anything we do not know; the page must then not show an empty list. */
export function parseManageContent<T extends ManageDataType>(type: T, json: string): ManageContent<T> | null {
  let root: Row | null
  try {
    root = asObj(JSON.parse(json))
  } catch {
    return null
  }
  if (root?.['v'] !== 1 || !Array.isArray(root['items'])) return null
  const ok = root['items'].every((value) => {
    const row = asObj(value)
    return row !== null && (row['hidden'] === true || ITEM_CHECKS[type](row))
  })
  return ok ? (root as unknown as ManageContent<T>) : null
}

// ---------------- between the Mac window and its main process ----------------

/** A logout was refused because its withdrawal could not be saved. Shown to the user as it is. */
export const WITHDRAWAL_NOT_SAVED =
  '没有退出：这台 Mac 保存不了撤销记录，也联系不上服务器，现在退出会让其他设备继续看到已同步的内容。请检查磁盘空间，或联网后再退出。'

export interface ManageShareRef {
  readonly hubId: string
  readonly accountId: string
  /** Route key of the bot. */
  readonly bot: string
  /** The local Grok login and agent this bot is linked to. */
  readonly localAccountId: string
  readonly agentId: string
}

/** Why sharing cannot be changed right now. Fixed codes only. */
export type ManageShareBlock =
  /** Not a Mac, or the Hub does not offer it: show nothing. */
  | 'unavailable'
  | 'offline'
  | 'awaiting_confirmation'
  | 'locked'
  /** This login was recorded with another platform, or before the server was reset. */
  | 'relogin'

export type ManageReadState =
  | 'ok'
  | 'read_failed'
  | 'format_unknown'
  | 'login_required'
  /** Not uploaded: something in it looks like a secret and could not be left out by itself. */
  | 'withheld'

export interface ManageShareState {
  readonly block?: ManageShareBlock
  readonly shared: boolean
  /** Device IDs that may look. */
  readonly grantees: readonly string[]
  /** The last change of devices was cut off. `grantees` is what is allowed now. */
  readonly incomplete?: boolean
  /** A withdrawal is saved here but the Hub has not confirmed it yet. */
  readonly pendingRevocation: boolean
  readonly lastSyncAtMs?: number
  readonly lastRead?: ManageReadState
}

export interface ManageSharePreview {
  /** Needed to allow. Missing if something could not be read or changed while it was read. */
  readonly previewId?: string
  readonly tasks: { readonly state: ManageReadState; readonly content?: ManageContent<'tasks'> }
  readonly automations: { readonly state: ManageReadState; readonly content?: ManageContent<'automations'> }
}

export type ManageShareResult =
  | { readonly ok: true; readonly pending?: boolean }
  | { readonly ok: false; readonly code: ManageShareBlock | 'preview_required' | 'invalid_request' | 'login_required' | 'failed' }

export interface ManageSharingBridge {
  getState(ref: ManageShareRef): Promise<ManageShareState>
  preview(ref: ManageShareRef): Promise<ManageSharePreview>
  /** The complete list of devices that may look, for exactly what that preview showed. */
  allow(ref: ManageShareRef, grantees: readonly string[], previewId: string): Promise<ManageShareResult>
  disable(ref: ManageShareRef): Promise<ManageShareResult>
  onChanged(listener: () => void): () => void
}

export const MANAGE_SHARING_CHANNELS = {
  getState: 'manage-sharing:get-state',
  preview: 'manage-sharing:preview',
  allow: 'manage-sharing:allow',
  disable: 'manage-sharing:disable',
  changed: 'manage-sharing:changed'
} as const
