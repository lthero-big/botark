import { asObj } from './parse'

/**
 * Contract for the few Grok platform writes BotArk is allowed to make
 * (complete a task, enable/disable an automation or routine), plus the strict
 * target parsing they depend on. Display parsing lives in `grokLists.ts` and
 * must never decide which object gets written.
 */

export type GrokManageCategory = 'task' | 'automation' | 'routine'

export type GrokManageWriteRequest =
  | {
      op: 'grok.task.complete'
      operationId: string
      accountId: string
      agentId: string
      targetId: string
      seenDone: boolean
    }
  | {
      op: 'grok.automation.set_enabled'
      operationId: string
      accountId: string
      agentId: string
      targetId: string
      category: 'automation' | 'routine'
      enabled: boolean
      seenEnabled: boolean
    }

export interface GrokManageReleaseRequest {
  op: 'release'
  accountId: string
  agentId: string
  category: GrokManageCategory
  targetId: string
}

export type GrokManageRequest = GrokManageWriteRequest | GrokManageReleaseRequest | { op: 'status' }

/** Nothing reached the platform. */
export const GROK_MANAGE_NOT_SENT_CODES = [
  'writes_disabled',
  'invalid_request',
  'not_authorized',
  'login_required',
  'account_changed',
  'permit_denied',
  'permit_expired',
  'system_suspended',
  'canceled',
  'timeout_before_send',
  'proxy_unresolved',
  'connect_failed',
  'list_read_failed',
  'list_format_unknown',
  'list_incomplete',
  'target_not_found',
  'target_ambiguous',
  'target_id_conflict',
  'target_state_unknown',
  'value_changed',
  'target_locked',
  'journal_unavailable',
  'journal_full',
  'operation_conflict'
] as const
export type GrokManageNotSentCode = (typeof GROK_MANAGE_NOT_SENT_CODES)[number]

export type GrokManageCode =
  | GrokManageNotSentCode
  | 'ok'
  | 'already_in_state'
  | 'platform_rejected'
  | 'platform_login_required'
  | 'result_unknown'
  /** Result unknown, but a later read shows the wanted state (possibly changed elsewhere). */
  | 'target_state_reached'

/** Fixed codes only: never an error message, response body, title or name. */
export interface GrokManageResult {
  outcome: 'succeeded' | 'already_in_state' | 'not_sent' | 'rejected' | 'unknown'
  code: GrokManageCode
  /** When a target locked by an unknown result may be released by hand. */
  releasableAtMs?: number
}

export type GrokManageResponse =
  | GrokManageResult
  | { outcome: 'status'; writesEnabled: boolean }
  | { outcome: 'released' }

// ---------------- request validation ----------------

const OPERATION_ID = /^[A-Za-z0-9_-]{8,64}$/

function isId(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/.test(value)
}

function hasExactly(raw: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(raw)
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(raw, key))
}

/** One unexpected field is enough to refuse. */
export function parseGrokManageRequest(value: unknown): GrokManageRequest | null {
  const raw = asObj(value)
  if (!raw) return null
  if (raw['op'] === 'status') return hasExactly(raw, ['op']) ? { op: 'status' } : null
  if (!isId(raw['accountId']) || raw['accountId'] === '*' || !isId(raw['agentId']) || !isId(raw['targetId'])) return null
  const scope = { accountId: raw['accountId'], agentId: raw['agentId'], targetId: raw['targetId'] }
  const category = raw['category']

  if (raw['op'] === 'release') {
    if (!hasExactly(raw, ['op', 'accountId', 'agentId', 'category', 'targetId'])) return null
    if (category !== 'task' && category !== 'automation' && category !== 'routine') return null
    return { op: 'release', ...scope, category }
  }

  const operationId = raw['operationId']
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return null
  if (raw['op'] === 'grok.task.complete') {
    if (!hasExactly(raw, ['op', 'operationId', 'accountId', 'agentId', 'targetId', 'seenDone'])) return null
    if (typeof raw['seenDone'] !== 'boolean') return null
    return { op: 'grok.task.complete', operationId, ...scope, seenDone: raw['seenDone'] }
  }
  if (raw['op'] === 'grok.automation.set_enabled') {
    if (!hasExactly(raw, ['op', 'operationId', 'accountId', 'agentId', 'targetId', 'category', 'enabled', 'seenEnabled'])) return null
    if (category !== 'automation' && category !== 'routine') return null
    if (typeof raw['enabled'] !== 'boolean' || typeof raw['seenEnabled'] !== 'boolean') return null
    return { op: 'grok.automation.set_enabled', operationId, ...scope, category, enabled: raw['enabled'], seenEnabled: raw['seenEnabled'] }
  }
  return null
}

export function grokManageCategory(request: GrokManageWriteRequest): GrokManageCategory {
  return request.op === 'grok.task.complete' ? 'task' : request.category
}

/** The state (`done` or `enabled`) the write is meant to produce. */
export function grokManageDesired(request: GrokManageWriteRequest): boolean {
  return request.op === 'grok.task.complete' ? true : request.enabled
}

export function grokManageSeen(request: GrokManageWriteRequest): boolean {
  return request.op === 'grok.task.complete' ? request.seenDone : request.seenEnabled
}

// ---------------- fixed call constructors ----------------

export interface GrokManageCall {
  readonly service: 'aiserver.v1.GrokBotService'
  readonly method: string
  readonly body: Readonly<Record<string, string | boolean>>
}

const SERVICE = 'aiserver.v1.GrokBotService' as const

/** Service, method and shape are constants; the request supplies only IDs and a boolean. */
export function buildGrokManageWrite(request: GrokManageWriteRequest): GrokManageCall {
  if (request.op === 'grok.task.complete') {
    return {
      service: SERVICE,
      method: 'MarkGrokBotAgentTaskDone',
      body: { agent_id: request.agentId, task_id: request.targetId }
    }
  }
  return {
    service: SERVICE,
    method: request.category === 'routine' ? 'SetGrokBotAgentRoutineEnabled' : 'SetGrokBotAgentAutomationEnabled',
    body: { agent_id: request.agentId, automation_id: request.targetId, is_enabled: request.enabled }
  }
}

export function buildGrokManageRead(category: GrokManageCategory, agentId: string): GrokManageCall {
  if (category === 'task') {
    return { service: SERVICE, method: 'ListGrokBotAgentTasks', body: { agent_id: agentId, include_recently_done: true } }
  }
  return {
    service: SERVICE,
    method: category === 'routine' ? 'ListGrokBotAgentRoutines' : 'ListGrokBotAgentAutomations',
    body: { agent_id: agentId }
  }
}

const MANAGED_METHODS = new Set([
  'markgrokbotagenttaskdone',
  'setgrokbotagentautomationenabled',
  'setgrokbotagentroutineenabled'
])

/** These methods are refused by the generic `call` op, whatever service it names. */
export function isGrokManagedWriteMethod(method: string): boolean {
  return MANAGED_METHODS.has(method.toLowerCase())
}

// ---------------- strict target parsing ----------------

const LIST_KEY: Record<GrokManageCategory, string> = { task: 'tasks', automation: 'automations', routine: 'routines' }

/**
 * Formal outer ID field per category (JSON and proto spelling of one field).
 * Taken from the write request's parameter names; NOT yet confirmed against a
 * real response, which is why writes ship disabled.
 */
const FORMAL_ID: Record<GrokManageCategory, readonly string[]> = {
  task: ['taskId', 'task_id'],
  automation: ['automationId', 'automation_id'],
  routine: ['automationId', 'automation_id']
}
const OTHER_IDS: Record<GrokManageCategory, readonly string[]> = {
  task: ['id'],
  automation: ['id'],
  routine: ['id', 'routineId', 'routine_id']
}

/** Rows of one category, or null when the payload is not a list we recognize. */
export function grokManageRows(category: GrokManageCategory, raw: unknown): Record<string, unknown>[] | null {
  const root = asObj(raw)
  if (!root) return null
  const value = root[LIST_KEY[category]]
  // Proto JSON leaves an empty repeated field out, so `{}` is a real empty list.
  // Any other object without the list is a shape we do not know.
  if (value === undefined) return Object.keys(root).every(isGrokPageKey) ? [] : null
  if (!Array.isArray(value)) return null
  const rows = value.map(asObj)
  return rows.every((row) => row !== null) ? (rows as Record<string, unknown>[]) : null
}

// These patterns are deliberately loose: they decide what the display calls
// incomplete. Writes also require exact names, see `WRITE_PAGE_KEYS`.
const PAGE_BOX = /^(?:pagination|paging|page_?info)$/i
const PAGE_FLAG = /^(?:has_?(?:more|next|prev)\w*|(?:is_?)?truncated)$/i
/** Any cursor or token, current or next: we never send one, so a value means the rows are one page of several. */
const PAGE_CURSOR = /^(?:\w*(?:cursor|page_?token|continuation_?token)|next(?:_?(?:token|page|offset))?)$/i
const ROW_TOTAL = /^(?:total(?:_?(?:count|size|items|results|rows|records))?|count)$/i
const PAGE_TOTAL = /^(?:total_?pages|page_?count)$/i
const ROW_OFFSET = /^offset$/i

export function isGrokPageKey(key: string): boolean {
  return [PAGE_BOX, PAGE_FLAG, PAGE_CURSOR, ROW_TOTAL, PAGE_TOTAL, ROW_OFFSET].some((pattern) => pattern.test(key))
}

/** Proto JSON writes 64-bit counts as strings. */
function wholeNumber(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d{1,15}$/.test(value)) return Number(value)
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

/**
 * True unless every paging signal in the response agrees that these `rowCount`
 * rows are the whole list. A value we cannot interpret counts as incomplete, and
 * so does any field we do not know inside a paging object (`inPageBox`).
 */
export function grokListIsIncomplete(raw: unknown, rowCount: number, inPageBox = false): boolean {
  const source = asObj(raw)
  if (!source) return false
  return Object.entries(source).some(([key, value]) => {
    if (!isGrokPageKey(key)) return inPageBox
    if (value == null) return false
    if (PAGE_BOX.test(key)) return !asObj(value) || grokListIsIncomplete(value, rowCount, true)
    if (PAGE_FLAG.test(key)) return value !== false
    if (PAGE_CURSOR.test(key)) return value !== ''
    if (ROW_TOTAL.test(key)) return wholeNumber(value) !== rowCount
    if (PAGE_TOTAL.test(key)) return wholeNumber(value) !== 1 && !(rowCount === 0 && wholeNumber(value) === 0)
    return wholeNumber(value) !== 0
  })
}

const WRITE_PAGE_BOXES: ReadonlySet<string> = new Set(['pagination', 'paging', 'pageInfo', 'page_info'])
/** Exact names a write accepts beside its list or inside a paging object. Every other name refuses the write. */
export const WRITE_PAGE_KEYS: ReadonlySet<string> = new Set([
  ...WRITE_PAGE_BOXES,
  'hasMore', 'has_more', 'hasNext', 'has_next', 'hasNextPage', 'has_next_page', 'hasPreviousPage', 'has_previous_page',
  'truncated', 'isTruncated', 'is_truncated',
  'cursor', 'nextCursor', 'next_cursor', 'endCursor', 'end_cursor',
  'pageToken', 'page_token', 'nextToken', 'next_token', 'nextPageToken', 'next_page_token',
  'total', 'totalCount', 'total_count', 'totalSize', 'total_size', 'count',
  'totalPages', 'total_pages', 'pageCount', 'page_count',
  'offset'
])

/** Whether every field, at any paging level, has an exactly known name. The values are checked separately. */
function hasOnlyWritePageKeys(source: Record<string, unknown>, listKey?: string): boolean {
  return Object.entries(source).every(([key, value]) => {
    if (key === listKey) return true
    if (!WRITE_PAGE_KEYS.has(key)) return false
    const box = WRITE_PAGE_BOXES.has(key) ? asObj(value) : null
    return !box || hasOnlyWritePageKeys(box)
  })
}

interface GrokManageRow {
  /** Valid, conflict-free formal outer ID. */
  id?: string
  /** Every ID the row mentions, so a conflicted row still counts as a duplicate. */
  mentioned: string[]
  conflict: boolean
  state?: boolean
}

function agreed(values: readonly unknown[]): { value?: boolean; conflict: boolean } {
  const present = values.filter((value) => value !== undefined)
  if (present.some((value) => typeof value !== 'boolean')) return { conflict: true }
  const distinct = new Set(present as boolean[])
  if (distinct.size > 1) return { conflict: true }
  return { value: [...distinct][0], conflict: false }
}

const DONE_STATUS = new Set(['DONE', 'COMPLETED', 'COMPLETE'])
const OPEN_STATUS = new Set(['OPEN', 'TODO', 'PENDING', 'QUEUED', 'ACTIVE', 'RUNNING', 'IN_PROGRESS', 'BLOCKED', 'WAITING', 'PAUSED'])

function taskDoneFromStatus(value: unknown): boolean | null | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const name = value.trim().toUpperCase().replace(/[\s-]+/g, '_').replace(/^.*_(?:STATUS|STATE)_/, '')
  if (DONE_STATUS.has(name)) return true
  if (OPEN_STATUS.has(name)) return false
  return null
}

export function parseGrokManageRow(category: GrokManageCategory, row: Record<string, unknown>, agentId?: string): GrokManageRow {
  let conflict = false
  const nested: Record<string, unknown>[] = []
  if (category !== 'task') {
    const texts = [row['recordJson'], row['record_json']].filter((text) => text !== undefined)
    // Two spellings of one field in one row: we cannot tell which one the platform uses.
    if (texts.length > 1) conflict = true
    for (const text of texts) {
      if (text === '') continue
      let record: Record<string, unknown> | null = null
      try {
        record = typeof text === 'string' ? asObj(JSON.parse(text)) : null
      } catch {
        /* a conflict, below */
      }
      if (record) nested.push(record)
      else conflict = true
    }
  }

  const formal = FORMAL_ID[category].map((key) => row[key]).filter((value) => value !== undefined)
  const others = [
    ...OTHER_IDS[category].map((key) => row[key]),
    ...nested.flatMap((record) => [...FORMAL_ID[category], ...OTHER_IDS[category]].map((key) => record[key]))
  ].filter((value) => value !== undefined)
  const all = [...formal, ...others]
  const mentioned = [...new Set(all.map((value) => (typeof value === 'number' ? String(value) : value)).filter(isId))]
  if (all.some((value) => !isId(value)) || mentioned.length > 1) conflict = true

  for (const source of [row, ...nested]) {
    for (const key of ['agentId', 'agent_id']) {
      if (agentId !== undefined && source[key] !== undefined && source[key] !== agentId) conflict = true
    }
    for (const key of ['category', 'kind', 'type']) {
      const declared = source[key]
      if (typeof declared !== 'string') continue
      const named = /(?:^|_)(task|automation|routine)$/i.exec(declared.trim())?.[1]?.toLowerCase()
      if (named && named !== category) conflict = true
    }
  }

  let state: boolean | undefined
  if (category === 'task') {
    const flag = agreed([row['done'], row['isDone'], row['is_done']])
    const statuses = [taskDoneFromStatus(row['status']), taskDoneFromStatus(row['state'])]
    const merged = statuses.includes(null) ? { conflict: true } : agreed([flag.value, ...statuses])
    if (!flag.conflict && !merged.conflict) state = (merged as { value?: boolean }).value
  } else {
    const flag = agreed([row, ...nested].flatMap((source) => ['isEnabled', 'is_enabled', 'enabled'].map((key) => source[key])))
    if (!flag.conflict) state = flag.value
  }

  return { id: !conflict && formal.length > 0 ? mentioned[0] : undefined, mentioned, conflict, state }
}

export type GrokManageTarget =
  | { ok: true; state: boolean }
  | { ok: false; code: Extract<GrokManageNotSentCode, `list_${string}` | `target_${string}`> }

/** Accept exactly one unambiguous row, or refuse. Never matches by title or position. */
export function resolveGrokManageTarget(
  category: GrokManageCategory, raw: unknown, agentId: string, targetId: string
): GrokManageTarget {
  const rows = grokManageRows(category, raw)
  if (!rows) return { ok: false, code: 'list_format_unknown' }
  // For a write, a field we do not know beside the list may be a paging signal too.
  if (!hasOnlyWritePageKeys(asObj(raw)!, LIST_KEY[category]) || grokListIsIncomplete(raw, rows.length)) return { ok: false, code: 'list_incomplete' }
  const matches = rows.map((row) => parseGrokManageRow(category, row, agentId)).filter((row) => row.mentioned.includes(targetId))
  if (matches.length === 0) return { ok: false, code: 'target_not_found' }
  if (matches.length > 1) return { ok: false, code: 'target_ambiguous' }
  const [target] = matches
  if (target!.id !== targetId) return { ok: false, code: 'target_id_conflict' }
  if (target!.state === undefined) return { ok: false, code: 'target_state_unknown' }
  return { ok: true, state: target!.state }
}
