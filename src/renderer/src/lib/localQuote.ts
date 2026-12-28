import type { ChatMessage } from '@/types'
import { isOfflineOrTemporaryMessage } from '@shared/hub/messagePermalink'
export function canSelectMessage(m: ChatMessage) {
  return (
    !isOfflineOrTemporaryMessage({ messageId: m.id, seq: 1, deliveryState: m.delivery }) &&
    m.delivery !== 'superseded'
  )
}
// Local messages have no Hub revision. Detect changes before trusting an occurrence index.
export function localRevision(text: string) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  return hash >>> 0 || 1
}
export function localSource(messages: readonly ChatMessage[] | undefined, reply: ChatMessage) {
  if (!reply.replyToId) return
  return messages?.find(
    (m) =>
      m.accountId === reply.accountId &&
      m.agentId === reply.agentId &&
      (reply.quoteSourceId
        ? m.id === reply.quoteSourceId
        : m.id.replace(/^grok_(u_)?/, '') === reply.replyToId)
  )
}
