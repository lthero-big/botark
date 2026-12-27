import type { DesktopServerProfilesBridge, DesktopSocketCommand } from '@shared/desktopServerBridge'

type LiveSocket = Pick<WebSocket, 'readyState' | 'send' | 'close'> & {
  onmessage: ((event: { data: string }) => void) | null
  onerror: (() => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
}

export function desktopLiveSocket(
  bridge: DesktopServerProfilesBridge,
  id: string,
  conversationId?: string,
  afterCursor?: string
): LiveSocket {
  if (!bridge.socket || !bridge.onSocketEvent) throw new Error('Desktop socket bridge unavailable')
  const invoke = bridge.socket
  let closed = false
  let state: WebSocket['readyState'] = WebSocket.CONNECTING
  const socket: LiveSocket = {
    get readyState() { return state },
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      if (!closed && typeof data === 'string') dispatch({ id, action: 'send', data })
    },
    close() {
      if (closed) return
      dispose()
      void invoke({ id, action: 'close' }).catch(() => undefined)
    }
  }
  const unsubscribe = bridge.onSocketEvent(event => {
    if (closed || event.id !== id) return
    if ('code' in event) {
      dispose()
      socket.onclose?.({ code: event.code, reason: '' })
    } else {
      state = WebSocket.OPEN
      socket.onmessage?.({ data: event.data })
    }
  })

  function dispose() {
    closed = true
    state = WebSocket.CLOSED
    unsubscribe()
  }

  function dispatch(command: DesktopSocketCommand) {
    void invoke(command).catch(() => false).then(ok => {
      if (ok || closed) return
      socket.close()
      socket.onerror?.()
      socket.onclose?.({ code: 1006, reason: '' })
    })
  }
  dispatch({ action: 'open', id, conversationId, afterCursor })
  return socket
}
