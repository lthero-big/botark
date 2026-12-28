import { useEffect, useMemo, useState } from 'react'
import type { HubMessageReference, ResolvedMessageReferenceItem } from '@shared/hub/types'
import { resolveSelection, type HubAuthParams } from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { quotePreview } from '@/lib/quotePreview'
import { UnifiedQuoteBlock } from '../chat/unified/UnifiedMessagePrimitives'

export function SelectionReference({
  reference,
  auth,
  mine,
  jump,
  switchHub
}: {
  reference: HubMessageReference
  auth: HubAuthParams | null
  mine: boolean
  jump: (r: HubMessageReference) => void
  switchHub?: () => void
}) {
  const { sourceConversationId, sourceMessageId, selectionStatus: status } = reference
  const source = useHubConnectionStore((s) =>
    s
      .getActiveScopedData()
      ?.messagesByConversationId[sourceConversationId]?.find((m) => m.messageId === sourceMessageId)
  )
  const members = useHubConnectionStore(
    (s) => s.getActiveScopedData()?.conversationsById[sourceConversationId]?.participants
  )
  const [epoch, refresh] = useState(0)
  const request = useMemo(
    () => ({ reference, auth }),
    [reference, auth, source?.version, source?.status, members, epoch]
  )
  const [result, set] = useState<{ request: typeof request; item?: ResolvedMessageReferenceItem }>()
  const allowed =
    auth &&
    auth.hubId === reference.sourceHubId &&
    reference.selection?.exact &&
    (status === 'exact' || status === 'exact_after_edit') &&
    source?.status !== 'deleted'
  useEffect(() => {
    if (!allowed || !auth) return
    let live = true
    void resolveSelection(auth, reference).then((item) => {
      if (live) set({ request, item })
    })
    function invalidate() {
      refresh((n) => n + 1)
    }
    window.addEventListener('focus', invalidate)
    return () => {
      live = false
      window.removeEventListener('focus', invalidate)
    }
  }, [request, allowed, auth, reference])
  if (!allowed) {
    const cross = status === 'cross_hub'
    const text = cross
      ? '需切换已配对 Hub'
      : status === 'source_deleted' || source?.status === 'deleted'
        ? '原消息已撤回或删除'
        : status === 'source_edited_unmatched'
          ? '原消息已编辑，无法定位原选区'
          : '原消息不可访问'
    return (
      <UnifiedQuoteBlock
        mine={mine}
        preview={text}
        onJump={
          cross
            ? switchHub
            : status === 'source_edited_unmatched' && source?.status !== 'deleted'
              ? () => jump({ ...reference, resolvedSelection: null })
              : undefined
        }
      />
    )
  }
  if (result?.request !== request) return <div aria-busy="true" className="h-6" />
  const view = quotePreview(result.item)
  return (
    <UnifiedQuoteBlock
      mine={mine}
      preview={view.text}
      onJump={
        view.jump ? () => jump({ ...reference, resolvedSelection: view.selection }) : undefined
      }
    />
  )
}
