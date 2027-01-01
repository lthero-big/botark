import { describe, expect, it } from 'vitest'
import {
  buildAutomationsContent,
  buildTasksContent,
  MANAGE_CONTENT_BYTES,
  parseManageContent
} from './manageSync'

const KEY = ['sk', 'ant', 'api03', 'A'.repeat(48)].join('-')

describe('shared copies', () => {
  it('uploads only what the preview shows, and reads it back', () => {
    const content = buildTasksContent([
      {
        key: '0:t1', title: 'Water the plants', done: false, actionId: 't1', updatedAtMs: 1_790_000_000_000,
        subtasks: [{ title: 'Balcony', done: true }]
      },
      { key: '1:', title: 'Unknown state' }
    ], false)
    expect(content).toEqual({
      v: 1,
      items: [
        { id: 't1', title: 'Water the plants', done: false, updatedAtMs: 1_790_000_000_000, subtasks: [{ title: 'Balcony', done: true }] },
        { title: 'Unknown state' }
      ]
    })
    expect(parseManageContent('tasks', JSON.stringify(content))).toEqual(content)
    const automations = buildAutomationsContent([
      { key: '0:a1', name: 'Morning', schedule: '0 8 * * *', isEnabled: true, isRoutine: false, actionId: 'a1' },
      { key: '1:a1', name: 'Evening', schedule: '', isRoutine: true, actionId: 'a1' }
    ], true)
    expect(automations).toEqual({
      v: 1, incomplete: true,
      items: [
        { id: 'a1', kind: 'automation', name: 'Morning', enabled: true, schedule: '0 8 * * *' },
        { id: 'a1', kind: 'routine', name: 'Evening' }
      ]
    })
    expect(parseManageContent('automations', JSON.stringify(automations))).toEqual(automations)
  })

  it('hides an entry that holds a key without leaving a part of it', () => {
    const content = buildTasksContent([{ key: '0', title: `Use ${KEY} here` }, { key: '1', title: 'Fine' }], false)
    expect(content.items).toEqual([{ hidden: true }, { title: 'Fine' }])
    expect(JSON.stringify(content)).not.toContain(KEY.slice(0, 20))
  })

  it('stays within the limits and says that something is missing', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ key: String(i), title: `Task ${i}` }))
    const cut = buildTasksContent(many, false)
    expect([cut.items.length, cut.truncated]).toEqual([200, true])
    const large = buildTasksContent(many.map((task) => ({ ...task, title: '界'.repeat(600) })), false)
    expect(new TextEncoder().encode(JSON.stringify(large)).length).toBeLessThanOrEqual(MANAGE_CONTENT_BYTES)
    expect(large.truncated).toBe(true)
  })

  it.each([
    'not json', '[]', '{}', '{"v":2,"items":[]}', '{"v":1}', '{"v":1,"items":[{"title":5}]}', '{"v":1,"items":[null]}'
  ])('does not call an unknown format an empty list: %s', (json) => {
    expect(parseManageContent('tasks', json)).toBeNull()
  })
})
