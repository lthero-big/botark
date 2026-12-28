import type { HubMessageReference, ResolvedMessageReferenceItem } from '@shared/hub/types'
export function isSelection(ref: HubMessageReference) {
  return Boolean(ref.selection || ref.selectionStatus || ref.resolvedSelection)
}
export function quotePreview(item?: ResolvedMessageReferenceItem) {
  if (item?.status === 'resolved') {
    const { selectionStatus, resolvedSelection } = item.preview
    if (
      (selectionStatus === 'exact' || selectionStatus === 'exact_after_edit') &&
      resolvedSelection?.exact
    )
      return { text: resolvedSelection.exact, selection: resolvedSelection, jump: true }
    if (selectionStatus === 'source_edited_unmatched')
      return { text: '原消息已编辑，无法定位原选区', jump: true }
  }
  const status = item?.status === 'resolved' ? item.preview.selectionStatus : item?.status
  if (status === 'deleted' || status === 'source_deleted') return { text: '原消息已撤回或删除' }
  if (status === 'cross_hub') return { text: '需切换已配对 Hub' }
  return { text: '原消息不可访问' }
}
export function withSelection(refs: readonly HubMessageReference[], quote: HubMessageReference) {
  return [
    quote,
    ...refs.filter(
      (r) =>
        r.sourceHubId !== quote.sourceHubId ||
        r.sourceConversationId !== quote.sourceConversationId ||
        r.sourceMessageId !== quote.sourceMessageId
    )
  ]
}
