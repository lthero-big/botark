import { focusChatMessage } from '@/components/chat/MessageList'
import { focusRoomMessage } from '@/rooms/roomFocus'
import { submitBrief } from '@/rooms/roomStore'
import { openLocalMessages } from '@/services/openLocalBot'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { useBotStore } from '@/store/botStore'
import { briefTargetSource, type BriefTarget } from './canvasView'

export interface CanvasSourceRef {
  botId?: string
  roomId?: string
  messageId?: string
}

export function openCanvasSource(source: CanvasSourceRef): void {
  // The canvas shows local rooms and local messages; a synced DM does not hold them.
  if (source.roomId) {
    useUnifiedSurfaceStore.getState().setActiveSurface('bot')
    useBotStore.getState().selectBot(source.roomId)
    if (useBotStore.getState().webSessionOpen) useBotStore.getState().closeWebSession()
  } else if (source.botId) openLocalMessages(source.botId)
  if (!source.messageId) return
  if (source.roomId) focusRoomMessage(source.roomId, source.messageId)
  else if (source.botId) focusChatMessage(source.botId, source.messageId)
}

export async function submitCanvasBrief(target: BriefTarget, input: string): Promise<void> {
  const text = input.trim()
  if (!text) return
  const pending = target.kind === 'room'
    ? submitBrief(target.id, text)
    : useBotStore.getState().sendMessage(target.id, text)
  openCanvasSource(briefTargetSource(target))
  await pending
}
