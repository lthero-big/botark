import { describe, it, expect } from 'vitest'
import { createQuoteTextSelector } from '@shared/hub/quoteSelection'
import type { ResolvedMessageReferenceItem } from '@shared/hub/types'
import { isSelection, quotePreview, withSelection } from './quotePreview'
import { localRevision, localSource, canSelectMessage } from './localQuote'
import type { ChatMessage } from '@/types'
import { toolbarPosition } from './selectionToolbarPosition'
const ref = { sourceHubId: 'hub', sourceConversationId: 'conv', sourceMessageId: 'msg' }
const q = createQuoteTextSelector('中文'.repeat(2000), 0, 4000, 1)!
describe('RHEA-781 precise references', () => {
  it('preserves the full wire fragment and de-duplicates pasted links', () => {
    expect(isSelection(ref)).toBe(false)
    const precise = { ...ref, selection: q }
    expect(withSelection([ref], precise)).toEqual([precise])
    expect(q.exact.length).toBe(4000)
  })
  it.each(['source_edited_unmatched', 'source_deleted', 'unavailable', 'cross_hub', undefined])(
    'ignores stale previews on %s',
    (selectionStatus) => {
      const item = {
        status: 'resolved',
        ref: { ...ref, selection: q },
        preview: { selectionStatus, resolvedSelection: q, textPreview: q.exact }
      } as ResolvedMessageReferenceItem
      expect(quotePreview(item).text).not.toContain('中文')
      expect(quotePreview(item).selection).toBeUndefined()
      expect(!!quotePreview(item).jump).toBe(selectionStatus === 'source_edited_unmatched')
    }
  )
  it.each(['exact', 'exact_after_edit'])('uses only resolvedSelection on %s', (selectionStatus) => {
    expect(
      quotePreview({
        status: 'resolved',
        preview: { selectionStatus, resolvedSelection: q }
      } as ResolvedMessageReferenceItem).text
    ).toBe(q.exact)
  })
  it('rejects local temporary messages and isolates accounts', () => {
    const m = { accountId: 'a', id: 'grok_u_id', text: 'abc' } as ChatMessage
    const reply = { ...m, replyToId: 'id' }
    expect(localSource([m], reply)).toBe(m)
    expect(localSource([m], { ...reply, accountId: 'b' })).toBeUndefined()
    expect(localRevision('abc')).not.toBe(localRevision('abd'))
    expect(canSelectMessage({ ...m, delivery: 'sending' })).toBe(false)
    expect(canSelectMessage({ ...m, delivery: 'failed' })).toBe(false)
  })
  it('clamps both edges on a 390px viewport, switches sides or hides without overlap', () => {
    const bounds = { top: 40, bottom: 690, left: 0, right: 390 }
    const r = { top: 42, bottom: 70, left: 1, right: 18 }
    expect(toolbarPosition(r, bounds, 120, 44)).toEqual({ left: 8, top: 78 })
    expect(
      toolbarPosition({ top: 620, bottom: 650, left: 360, right: 380 }, bounds, 120, 44)
    ).toEqual({ left: 262, top: 568 })
    expect(toolbarPosition({ ...r, bottom: 685 }, bounds, 120, 44)).toBeNull()
  })
})
import { vi } from 'vitest'
import { postHubMessage, resolveSelection } from '@/services/hubClient'
it('sends exact reference plus parent id and resolves two selections of one source independently', async () => {
  const auth = {
    hubId: 'hub',
    endpointUrl: 'https://example.test',
    accessToken: 'test',
    clockOffsetMs: 0
  }
  const references = [{ ...ref, selection: q }]
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body))
    return Response.json({
      results: data.references.map((ref: unknown) => ({ ref, status: 'unavailable' }))
    })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    await postHubMessage(auth, 'conv', { text: 'reply', references, replyToMessageId: 'msg' })
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({
      replyToMessageId: 'msg',
      references
    })
    const two = { ...ref, selection: createQuoteTextSelector('other', 0, 5, 1)! }
    const result = await Promise.all([
      resolveSelection(auth, references[0]),
      resolveSelection(auth, two)
    ])
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(result.map((item) => item?.ref.selection)).toEqual([q, two.selection])
  } finally {
    vi.unstubAllGlobals()
  }
})
