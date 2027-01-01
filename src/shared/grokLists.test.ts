import { describe, expect, it } from 'vitest'
import { parseGrokList, readGrokList } from './grokLists'
import { WRITE_PAGE_KEYS, buildGrokManageWrite, parseGrokManageRequest, resolveGrokManageTarget } from './grokManage'

describe('Grok list reading', () => {
  it('separates failure, unknown format and a really empty list', async () => {
    expect(await readGrokList('tasks', async () => { throw new Error('secret body') })).toEqual({ state: 'failed' })
    for (const raw of [null, [], 'text', { tasks: 'x' }, { tasks: [1] }, { error: 'x' }, { automations: [] }]) {
      expect(parseGrokList('tasks', raw)).toEqual({ state: 'format_unknown' })
    }
    for (const raw of [{}, { tasks: [] }, { tasks: [], nextPageToken: '' }, { nextPageToken: '' }]) {
      expect(parseGrokList('tasks', raw)).toEqual({ state: 'empty' })
    }
  })

  it.each(['sessions', 'subagents', 'automations', 'routines', 'memories'] as const)('does the same for %s', (kind) => {
    expect(parseGrokList(kind, {})).toEqual({ state: 'empty' })
    expect(parseGrokList(kind, { [kind]: [] })).toEqual({ state: 'empty' })
    expect(parseGrokList(kind, { [kind]: {} })).toEqual({ state: 'format_unknown' })
    expect(parseGrokList(kind, { other: [] })).toEqual({ state: 'format_unknown' })
  })

  it('never calls unreadable rows or an unread page empty', () => {
    expect(parseGrokList('memories', { memories: [{ blob: 1 }] })).toEqual({ state: 'format_unknown' })
    expect(parseGrokList('tasks', { tasks: [], nextPageToken: 'x' })).toEqual({ state: 'format_unknown' })
    expect(parseGrokList('memories', { memories: [{ text: 'a' }, {}] })).toMatchObject({ state: 'ok', incomplete: true })
    expect(parseGrokList('memories', { memories: [{ text: 'a' }], hasMore: true })).toMatchObject({ incomplete: true })
  })

  it('shows rows without a valid unique ID but offers no write for them', () => {
    const result = parseGrokList('tasks', { tasks: [
      { taskId: 'a', title: 'A', done: false }, { title: 'no id', done: false }, { taskId: 'b', title: 'B1' }, { task_id: 'b', title: 'B2' }
    ] })
    expect(result).toMatchObject({ state: 'ok', items: [{ actionId: 'a', done: false }, { title: 'no id' }, {}, {}] })
    expect(result.state === 'ok' && result.items.map((item) => item.actionId)).toEqual(['a', undefined, undefined, undefined])
    expect(result.state === 'ok' && result.items[2]!.done).toBeUndefined()
  })

  it('keeps the same ID apart in automations and routines, and leaves a missing state unknown', () => {
    expect(parseGrokList('automations', { automations: [{ automationId: 'x', recordJson: '{"id":"x","name":"N"}' }] }))
      .toMatchObject({ items: [{ name: 'N', actionId: 'x', isRoutine: false, isEnabled: undefined }] })
    expect(parseGrokList('routines', { routines: [{ automationId: 'x', name: 'R', isEnabled: false }] }))
      .toMatchObject({ items: [{ actionId: 'x', isRoutine: true, isEnabled: false }] })
  })
})

describe('strict target', () => {
  const task = (row: object, id = 't') => resolveGrokManageTarget('task', { tasks: [row] }, 'agent', id)
  it.each([
    [{ taskId: 't', done: true }, true],
    [{ task_id: 't', status: 'TASK_STATUS_IN_PROGRESS' }, false],
    [{ taskId: 't', task_id: 't', id: 't', state: 'completed' }, true]
  ])('accepts %j', (row, state) => expect(task(row)).toEqual({ ok: true, state }))
  it.each([
    [{ taskId: 't', task_id: 'u', done: false }, 'target_id_conflict'],
    [{ taskId: 't', id: 'u', done: false }, 'target_id_conflict'],
    [{ taskId: 't', status: 'NOT_DONE' }, 'target_state_unknown'],
    [{ taskId: 't', done: 'false' }, 'target_state_unknown'],
    [{ taskId: 't', done: false, status: 'DONE' }, 'target_state_unknown'],
    [{ taskId: 't ', done: false }, 'target_not_found']
  ])('refuses %j', (row, code) => expect(task(row)).toEqual({ ok: false, code }))
  it.each([{ hasMore: true }, { next_cursor: 'x' }, { pagination: { hasNextPage: true } }, { truncated: true },
    { totalCount: 2 }, { total_size: '0' }, { cursor: 'x' }, { pageInfo: {}, page_info: { endCursor: 'x' } }])('refuses an unfinished list %j', (extra) => {
    expect(resolveGrokManageTarget('task', { tasks: [{ taskId: 't', done: false }], ...extra }, 'agent', 't')).toEqual({ ok: false, code: 'list_incomplete' })
  })
})

it('accepts paging fields that agree the list is complete', () => {
  for (const extra of [{ totalCount: 1 }, { total_count: '1', nextPageToken: '', hasMore: false }, { pagination: { total: 1, cursor: null, totalPages: 1 } }]) {
    expect(resolveGrokManageTarget('task', { tasks: [{ taskId: 't', done: false }], ...extra }, 'agent', 't')).toEqual({ ok: true, state: false })
  }
  expect(parseGrokList('tasks', { tasks: [{ taskId: 't', title: 'T' }], totalCount: 2 })).toMatchObject({ state: 'ok', incomplete: true })
  expect(parseGrokList('tasks', { totalCount: 2 })).toEqual({ state: 'format_unknown' })
})

it('checks the value of every field name a write accepts', () => {
  const resolve = (extra: object) => resolveGrokManageTarget('task', { tasks: [{ taskId: 't', done: false }], ...extra }, 'agent', 't')
  for (const key of WRITE_PAGE_KEYS) {
    expect(resolve({ [key]: 'x' }), key).toEqual({ ok: false, code: 'list_incomplete' })
    expect(resolve({ pagination: { [key]: 'x' } }), key).toEqual({ ok: false, code: 'list_incomplete' })
    const complete = [{}, false, '', 1, 0].filter((value) => resolve({ [key]: value }).ok)
    expect(complete, key).toHaveLength(1)
  }
})

it('leaves the display as tolerant as before of names a write refuses', () => {
  for (const extra of [{ hasPreview: false }, { customCursor: '' }, { unheardOf: 1 }]) {
    expect(parseGrokList('tasks', { tasks: [{ taskId: 't', title: 'T' }], ...extra })).toMatchObject({ state: 'ok', incomplete: false })
  }
})

it('refuses two spellings of the nested record, and offers no write for them', () => {
  const row = { automationId: 'a', isEnabled: true, recordJson: '{"id":"b"}', record_json: '{"id":"a"}' }
  for (const id of ['a', 'b']) {
    expect(resolveGrokManageTarget('automation', { automations: [row] }, 'agent', id)).toEqual({ ok: false, code: 'target_id_conflict' })
  }
  const shown = parseGrokList('automations', { automations: [row] })
  expect(shown.state === 'ok' && shown.items[0]!.actionId).toBeUndefined()
})

it('builds only the three fixed calls', () => {
  const base = { operationId: 'operation', accountId: 'a', agentId: 'g', targetId: 't' }
  const request = parseGrokManageRequest({ op: 'grok.automation.set_enabled', ...base, category: 'routine', enabled: true, seenEnabled: false })
  expect(request?.op === 'grok.automation.set_enabled' && buildGrokManageWrite(request)).toEqual({
    service: 'aiserver.v1.GrokBotService', method: 'SetGrokBotAgentRoutineEnabled', body: { agent_id: 'g', automation_id: 't', is_enabled: true }
  })
  expect(parseGrokManageRequest({ op: 'grok.automation.set_enabled', ...base, category: 'task', enabled: true, seenEnabled: false })).toBeNull()
})

it('reads times and subtasks, and leaves out what is not plausible', () => {
  const row = { task_id: 'a', title: 'A', updated_at: '2026-12-31T06:20:00Z', subtasks: [{ title: 'B', completed: true }, { note: 1 }] }
  const parsed = parseGrokList('tasks', { tasks: [row, { task_id: 'c', title: 'C', updated_at: 'soon' }] })
  if (parsed.state !== 'ok') throw new Error(parsed.state)
  expect(parsed.items[0]).toMatchObject({ updatedAtMs: Date.parse(row.updated_at), subtasks: [{ title: 'B' }] })
  expect(parsed.items[1]?.updatedAtMs).toBeUndefined()
})
