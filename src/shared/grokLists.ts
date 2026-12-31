import { grokListIsIncomplete, grokManageRows, isGrokPageKey, parseGrokManageRow, type GrokManageCategory } from './grokManage'
import { asObj, str } from './parse'

/**
 * Display parsing for Grok management lists. It separates "could not read",
 * "format not recognized" and "really empty", so a failure is never drawn as
 * an empty list.
 */

export interface GrokSessionItem { sessionId: string; kind: string; updatedAtMs: number }
export interface GrokSubagentItem { key: string; title: string; state: string }
export interface GrokMemoryItem { key: string; text: string }
export interface GrokTaskItem {
  key: string
  title: string
  /** Undefined when the platform did not say, or said something contradictory. */
  done?: boolean
  /** Present only if the row has one valid ID that no other row uses; without it no write is offered. */
  actionId?: string
  updatedAtMs?: number
  subtasks?: { title: string; done?: boolean }[]
}
export interface GrokAutomationItem {
  key: string
  name: string
  schedule: string
  /** Undefined when the platform did not say. */
  isEnabled?: boolean
  isRoutine: boolean
  actionId?: string
  nextRunAtMs?: number
}

export interface GrokListItems {
  sessions: GrokSessionItem
  tasks: GrokTaskItem
  subagents: GrokSubagentItem
  automations: GrokAutomationItem
  routines: GrokAutomationItem
  memories: GrokMemoryItem
}
export type GrokListKind = keyof GrokListItems

export type GrokListResult<T> =
  | { state: 'ok'; items: T[]; incomplete: boolean }
  | { state: 'empty' }
  | { state: 'failed' }
  | { state: 'format_unknown' }

export const GROK_LIST_METHODS: Record<GrokListKind, string> = {
  sessions: 'ListGrokBotAgentSessions',
  tasks: 'ListGrokBotAgentTasks',
  subagents: 'ListGrokBotSubagents',
  automations: 'ListGrokBotAgentAutomations',
  routines: 'ListGrokBotAgentRoutines',
  memories: 'ListGrokBotUserBotMemories'
}

type Row = Record<string, unknown>

const text = (row: Row, ...keys: string[]): string => {
  for (const key of keys) {
    const value = str(row[key]).trim()
    if (value) return value
  }
  return ''
}

/** A time in milliseconds, seconds or ISO text. Undefined when missing or not plausible. */
function time(row: Row, name: string): number | undefined {
  const snake = name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
  for (const key of [`${name}Ms`, `${snake}_ms`, name, snake]) {
    const value = row[key]
    if (value === undefined || value === null || value === '') continue
    const text = String(value).trim()
    const number = /^\d+$/.test(text) ? Number(text) : Date.parse(text)
    const ms = number > 0 && number < 1e11 ? number * 1000 : number
    return ms >= Date.UTC(2015, 0) && ms < Date.UTC(2100, 0) ? ms : undefined
  }
  return undefined
}

function subtasks(row: Row): GrokTaskItem['subtasks'] {
  const list = row['subtasks'] ?? row['subTasks'] ?? row['sub_tasks']
  if (!Array.isArray(list)) return undefined
  return list.map(asObj).flatMap((sub) => {
    const title = sub && text(sub, 'title', 'description', 'name')
    return title ? [{ title, done: parseGrokManageRow('task', sub).state }] : []
  })
}

function plainRows(raw: unknown, key: string): Row[] | null {
  const root = asObj(raw)
  if (!root) return null
  if (root[key] === undefined) return Object.keys(root).every(isGrokPageKey) ? [] : null
  if (!Array.isArray(root[key])) return null
  const rows = (root[key] as unknown[]).map(asObj)
  return rows.every((row) => row !== null) ? (rows as Row[]) : null
}

/** Every valid ID that occurs once; a repeated ID must not offer a write. */
function uniqueActionIds(category: GrokManageCategory, rows: Row[]): (string | undefined)[] {
  const parsed = rows.map((row) => parseGrokManageRow(category, row))
  const counts = new Map<string, number>()
  for (const { mentioned } of parsed) for (const id of mentioned) counts.set(id, (counts.get(id) ?? 0) + 1)
  return parsed.map(({ id }) => (id && counts.get(id) === 1 ? id : undefined))
}

function automationItems(category: 'automation' | 'routine', rows: Row[]): (GrokAutomationItem | null)[] {
  const ids = uniqueActionIds(category, rows)
  return rows.map((row, index) => {
    let record = row
    try {
      record = { ...row, ...asObj(JSON.parse(text(row, 'recordJson', 'record_json') || '{}')) }
    } catch {
      /* show the outer fields */
    }
    const name = text(record, 'name', 'title') || text(row, 'automationId', 'automation_id', 'id')
    if (!name) return null
    return {
      key: `${category}:${index}:${ids[index] ?? ''}`,
      name,
      schedule: text(record, 'triggerDescription', 'scheduleDescription', 'schedule'),
      isEnabled: parseGrokManageRow(category, row).state,
      isRoutine: category === 'routine',
      actionId: ids[index],
      nextRunAtMs: time(record, 'nextRunAt')
    }
  })
}

const PARSERS: { [K in GrokListKind]: (raw: unknown) => (GrokListItems[K] | null)[] | null } = {
  sessions: (raw) => plainRows(raw, 'sessions')?.map((row) => ({
    sessionId: text(row, 'sessionId', 'session_id'),
    kind: text(row, 'kind') || 'main',
    updatedAtMs: Number(row['updatedAtMs'] ?? row['updated_at_ms'] ?? 0) || 0
  })) ?? null,
  tasks: (raw) => {
    const rows = grokManageRows('task', raw)
    if (!rows) return null
    const ids = uniqueActionIds('task', rows)
    return rows.map((row, index) => {
      const title = text(row, 'title', 'description', 'name')
      return title
        ? {
            key: `${index}:${ids[index] ?? ''}`,
            title,
            done: parseGrokManageRow('task', row).state,
            actionId: ids[index],
            updatedAtMs: time(row, 'updatedAt'),
            subtasks: subtasks(row)
          }
        : null
    })
  },
  subagents: (raw) => plainRows(raw, 'subagents')?.map((row, index) => ({
    key: `${index}:${text(row, 'subagentId', 'subagent_id', 'sessionId')}`,
    title: text(row, 'title', 'goal', 'name') || 'Subagent',
    state: text(row, 'status', 'activity') || 'running'
  })) ?? null,
  automations: (raw) => {
    const rows = grokManageRows('automation', raw)
    return rows && automationItems('automation', rows)
  },
  routines: (raw) => {
    const rows = grokManageRows('routine', raw)
    return rows && automationItems('routine', rows)
  },
  memories: (raw) => plainRows(raw, 'memories')?.map((row, index) => {
    const body = text(row, 'text', 'content')
    return body ? { key: `${index}:${text(row, 'factId', 'fact_id')}`, text: body } : null
  }) ?? null
}

export function parseGrokList<K extends GrokListKind>(kind: K, raw: unknown): GrokListResult<GrokListItems[K]> {
  const parsed = PARSERS[kind](raw)
  if (!parsed) return { state: 'format_unknown' }
  const unfinished = grokListIsIncomplete(raw, parsed.length)
  if (parsed.length === 0) return unfinished ? { state: 'format_unknown' } : { state: 'empty' }
  const items = parsed.filter((item): item is NonNullable<typeof item> => item !== null) as GrokListItems[K][]
  // Rows exist but none is readable: saying "empty" would be false.
  if (items.length === 0) return { state: 'format_unknown' }
  return { state: 'ok', items, incomplete: items.length < parsed.length || unfinished }
}

const LIST_METHODS = new Set(Object.values(GROK_LIST_METHODS).map((method) => method.toLowerCase()))

/** Failures of these reads leave the main process as a `GrokListFailure` code only. */
export function isGrokListMethod(method: unknown): boolean {
  return typeof method === 'string' && LIST_METHODS.has(method.toLowerCase())
}

export type GrokListFailure =
  | 'list_aborted'
  | 'list_login_required'
  | 'list_rate_limited'
  | 'list_rejected'
  | 'list_unavailable'
  | 'list_bad_response'
  | 'list_request_failed'

/** Read and parse one list. The error itself is dropped here: it can carry response text. */
export async function readGrokList<K extends GrokListKind>(
  kind: K, read: (method: string) => Promise<unknown>
): Promise<GrokListResult<GrokListItems[K]>> {
  let raw: unknown
  try {
    raw = await read(GROK_LIST_METHODS[kind])
  } catch {
    return { state: 'failed' }
  }
  return parseGrokList(kind, raw)
}
