import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { DesktopServerProfilesBridge, DesktopSocketCommand, DesktopSocketEvent } from '@shared/desktopServerBridge'
import { desktopLiveSocket } from './desktopLiveSocket'

test('desktop realtime subscribes before opening, ignores stale events and detaches on close', async () => {
  const commands: DesktopSocketCommand[] = []
  const listeners = new Set<(e: DesktopSocketEvent) => void>()
  const bridge: Pick<DesktopServerProfilesBridge, 'socket' | 'onSocketEvent'> = {
    socket: async (cmd) => { commands.push(cmd); return true },
    onSocketEvent: callback => {
      listeners.add(callback)
      return () => listeners.delete(callback)
    }
  }
  const socket = desktopLiveSocket(bridge as DesktopServerProfilesBridge, 'handle', 'conv', 'cursor')
  assert.deepEqual(commands, [{ action: 'open', id: 'handle', conversationId: 'conv', afterCursor: 'cursor' }])
  const messages: string[] = []
  socket.onmessage = event => messages.push(event.data)
  const [receive] = listeners
  receive({ id: 'old', data: 'old' })
  assert.equal(socket.readyState, WebSocket.CONNECTING)
  receive({ id: 'handle', data: 'ready' })
  assert.equal(socket.readyState, WebSocket.OPEN)
  socket.close()
  receive({ id: 'handle', data: 'late' })
  assert.equal(socket.readyState, WebSocket.CLOSED)
  assert.deepEqual(messages, ['ready'])
  assert.equal(listeners.size, 0)
  assert.deepEqual(commands[1], { action: 'close', id: 'handle' })
})
