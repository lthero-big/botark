import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OutboxStore } from '@main/outbox/outboxStore'
import { turnPrompt, type CollabRoom, type RoomMessage } from '@/rooms/model'
import { advanceRoomMemory, rebuildRoomMemory } from '@/rooms/roomMemory'
import {
  makeThreeBotRoom,
  SYNTHETIC_QUOTE_REFERENCES,
  THREE_BOT_SPECS
} from './fixtures'

describe('RHEA-617 Regression: Quote/Reference Preservation & Edit/Delete Lifecycle', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function createTempOutboxStore(): OutboxStore {
    const dir = mkdtempSync(join(tmpdir(), 'botark-rhea617-outbox-'))
    tempDirs.push(dir)
    return new OutboxStore({ filePath: join(dir, 'outbox.json') })
  }

  it('preserves explicit quoted references across turnPrompt, missedBrief, missedTrigger, and tight budgets', () => {
    const base = makeThreeBotRoom({ withSessionIds: true, withReferences: true })

    // Append 10 follow-up messages so the initial human brief + its references fall outside default recentWindow (8).
    const laterMessages: RoomMessage[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `syn-quote-turn-${idx + 1}`,
      author: THREE_BOT_SPECS[idx % 3]!.name,
      authorBotId: THREE_BOT_SPECS[idx % 3]!.botId,
      text: `Discussion turn ${idx + 1}: verifying reference retention under window slide.`,
      createdAt: 1_700_000_001_000 + idx * 1_000
    }))

    const triggerWithQuote: RoomMessage = {
      id: 'syn-trigger-with-quote',
      author: 'User',
      text: '@AlphaBot Verify the quoted snippet below without altering routing.',
      references: [
        {
          label: 'Quoted SLA clause #42',
          text: 'EXPLICIT_TRIGGER_QUOTE_TOKEN_77412: p99 delivery latency < 2s'
        }
      ],
      createdAt: 1_700_000_020_000
    }

    const room = advanceRoomMemory({
      ...base,
      messages: [...base.messages, ...laterMessages, triggerWithQuote]
    })

    // 1. Fresh member (cursor=0) receives both the trigger quote AND the referenced file artifact in memory.
    const promptDefault = turnPrompt(room, room.members[0]!, triggerWithQuote)
    expect(promptDefault).toContain('[Reference: Quoted SLA clause #42]')
    expect(promptDefault).toContain('EXPLICIT_TRIGGER_QUOTE_TOKEN_77412')
    expect(room.memory?.artifacts.some((a) => a.ref.includes('fixture-protocol.ts'))).toBe(true)

    // 2. When a trigger falls outside recentWindow (e.g., cursor=0, recentWindow=2, trigger is older message #0),
    //    turnPrompt injects the missedBrief/missedTrigger WITH its references attached.
    const promptWithOlderBrief = turnPrompt(
      { ...base, messages: [...base.messages, ...laterMessages] },
      base.members[0]!,
      base.messages[0],
      { recentWindow: 2 }
    )
    expect(promptWithOlderBrief).toContain('EXACTLY_ONCE_DELIVERY_TOKEN_9471')
    expect(promptWithOlderBrief).toContain('[Reference: @file src/shared/fixture-protocol.ts]')

    // 3. Under compact budget cap, assembled prompt strictly respects maxChars and preserves opening @mention routing.
    const compactPrompt = turnPrompt(room, room.members[0]!, triggerWithQuote, {
      maxChars: 1_600,
      maxMessageChars: 240,
      recentWindow: 4,
      memoryMaxChars: 400
    })
    expect(compactPrompt.length).toBeLessThanOrEqual(1_600)
    expect(compactPrompt).toContain('@AlphaBot')
  })

  it('guards queued outbox edit/delete: allows mutation while queued/paused, blocks while sending', () => {
    const store = createTempOutboxStore()
    const target = {
      kind: 'room-member' as const,
      roomId: 'syn-room-edit',
      memberBotId: THREE_BOT_SPECS[0]!.botId,
      accountId: THREE_BOT_SPECS[0]!.accountId
    }

    const queued = store.enqueue({
      id: 'out-edit-1',
      target,
      text: 'Original queued follow-up text',
      roomTriggerId: 'syn-post-0'
    })
    expect(queued.status).toBe('queued')

    // Edit while queued succeeds and updates content cleanly.
    const edited = store.update('out-edit-1', 'Edited queued follow-up text [v2]')
    expect(edited.text).toBe('Edited queued follow-up text [v2]')
    expect(store.findItem('out-edit-1')?.item.text).toBe('Edited queued follow-up text [v2]')

    // Claim moves item to `sending`; both edit and delete MUST be rejected to prevent mid-flight race corruption.
    const claimed = store.claim('out-edit-1')
    expect(claimed?.status).toBe('sending')
    expect(() => store.update('out-edit-1', 'Illegal mid-flight edit')).toThrow(
      /Cannot edit a follow-up while it is sending/i
    )
    expect(() => store.delete('out-edit-1')).toThrow(
      /Cannot delete a follow-up while it is sending/i
    )

    // Requeue restores edit/delete capability; deleting the last item prunes the empty queue.
    store.release('out-edit-1', { outcome: 'requeue' })
    expect(store.delete('out-edit-1')).toBe(true)
    expect(store.snapshot().queues).toEqual([])
  })

  it('pins current protocol gap: in-place transcript edit is invisible to incremental advanceRoomMemory until rebuildRoomMemory', () => {
    const originalRoom = makeThreeBotRoom({ withSessionIds: true })
    const msgToEdit: RoomMessage = {
      id: 'syn-editable-1',
      author: 'User',
      text: 'Constraint: OLD_CONSTRAINT_BEFORE_EDIT_1111',
      createdAt: 1_700_000_001_000
    }
    const afterAdd = advanceRoomMemory({
      ...originalRoom,
      messages: [...originalRoom.messages, msgToEdit]
    })
    expect(afterAdd.memory?.coveredCount).toBe(afterAdd.messages.length)
    expect(
      afterAdd.memory?.decisions.some((d) => d.text.includes('OLD_CONSTRAINT_BEFORE_EDIT_1111'))
    ).toBe(true)

    // Simulate an in-place message edit (same array length, same message id, updated text).
    const mutatedRoom: CollabRoom = {
      ...afterAdd,
      messages: afterAdd.messages.map((m) =>
        m.id === msgToEdit.id
          ? { ...m, text: 'Constraint: NEW_CONSTRAINT_AFTER_EDIT_2222' }
          : m
      )
    }

    // FACT (Gap pinned for Stage 2): advanceRoomMemory short-circuits because coveredCount === messages.length,
    // leaving stale pre-edit text inside room.memory.decisions/digest!
    const afterIncremental = advanceRoomMemory(mutatedRoom)
    expect(
      afterIncremental.memory?.decisions.some((d) =>
        d.text.includes('OLD_CONSTRAINT_BEFORE_EDIT_1111')
      )
    ).toBe(true)
    expect(
      afterIncremental.memory?.decisions.some((d) =>
        d.text.includes('NEW_CONSTRAINT_AFTER_EDIT_2222')
      )
    ).toBe(false)

    // Verified mitigation: rebuildRoomMemory deterministically replaces stale memory with edited content.
    const rebuilt = rebuildRoomMemory(mutatedRoom)
    expect(
      rebuilt.memory?.decisions.some((d) => d.text.includes('OLD_CONSTRAINT_BEFORE_EDIT_1111'))
    ).toBe(false)
    expect(
      rebuilt.memory?.decisions.some((d) => d.text.includes('NEW_CONSTRAINT_AFTER_EDIT_2222'))
    ).toBe(true)
  })

  it('pins current protocol gap: message deletion shifts numeric cursors & leaks deleted text in advanceRoomMemory unless rebuilt', () => {
    const base = makeThreeBotRoom({ withSessionIds: false })
    const retractedSecret = 'RETRACTED_SENSITIVE_SNIPPET_998877'
    const messages: RoomMessage[] = [
      ...base.messages,
      {
        id: 'syn-msg-to-delete',
        author: 'User',
        text: `Constraint: ${retractedSecret}`,
        references: [SYNTHETIC_QUOTE_REFERENCES[1]!],
        createdAt: 1_700_000_001_000
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `syn-after-delete-${i}`,
        author: THREE_BOT_SPECS[i % 3]!.name,
        authorBotId: THREE_BOT_SPECS[i % 3]!.botId,
        text: `Post-retraction message #${i}`,
        createdAt: 1_700_000_002_000 + i * 1_000
      }))
    ]
    const beforeDelete = advanceRoomMemory({
      ...base,
      messages,
      members: base.members.map((m) => ({ ...m, cursor: messages.length }))
    })

    // Delete `syn-msg-to-delete` from `messages` array.
    const afterSplice: CollabRoom = {
      ...beforeDelete,
      messages: beforeDelete.messages.filter((m) => m.id !== 'syn-msg-to-delete')
    }

    // FACT 1 (Cursor drift gap): numeric array-index cursor now exceeds messages.length!
    expect(afterSplice.members[0]!.cursor).toBeGreaterThan(afterSplice.messages.length)

    // FACT 2 (Memory retraction leak gap): `advanceRoomMemory` treats `messages.length < coveredCount`
    // as shard front-trimming (`roomMemory.ts:965`) and RETAINS the deleted message's decision/digest!
    const incrementalAfterDelete = advanceRoomMemory(afterSplice)
    const leakedPrompt = turnPrompt(
      incrementalAfterDelete,
      { ...incrementalAfterDelete.members[0]!, cursor: 0 },
      incrementalAfterDelete.messages.at(-1)
    )
    expect(leakedPrompt).toContain(retractedSecret)

    // Verified mitigation required in Stage 2 delete handler: rebuildRoomMemory purges deleted body completely.
    const purgedRoom = rebuildRoomMemory(afterSplice)
    const cleanPrompt = turnPrompt(
      purgedRoom,
      { ...purgedRoom.members[0]!, cursor: 0 },
      purgedRoom.messages.at(-1)
    )
    expect(cleanPrompt).not.toContain(retractedSecret)
    expect(JSON.stringify(purgedRoom.memory ?? {})).not.toContain(retractedSecret)
  })
})
