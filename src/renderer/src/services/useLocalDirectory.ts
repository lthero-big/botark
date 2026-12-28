import { useEffect } from 'react'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { localGrant } from './localNodeAccess'

export function useLocalDirectory() {
  const scope = useHubConnectionStore(s => s.getActiveScopedData())
  const connected = useHubConnectionStore(s => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected')
  useEffect(() => {
    const bridge = globalThis.window?.botark?.executionNode
    if (!connected || !bridge || !scope) return
    void bridge.getStatus().then(node => {
      if (node.hubId === scope.hubId && node.accountId === scope.accountId && node.enabled &&
          node.status === 'online') return bridge.heartbeatNow()
      return undefined
    }).catch(() => undefined)
  }, [scope?.hubId, scope?.accountId, connected])
  const signature = useBotStore(s => JSON.stringify(s.bots.map(b => {
    const g = localGrant(b, s.accounts[b.activeAccountId])
    return [g.botId, g.localAccountId, g.providerId, g.connectorState]
  })))
  useEffect(() => {
    if (!connected || !scope?.policy || !window.botark?.executionNode) return
    const reconcile = () => {
      const hub = useHubConnectionStore.getState()
      if (hub.getActiveScopedData()?.bots !== scope.bots) return
      const { bots, accounts } = useBotStore.getState()
      const grants = bots.map(b => localGrant(b, accounts[b.activeAccountId]))
      void hub.changeLocalGrant({ kind: 'reconcile', grants }).catch(() => {
        // A concurrent grant or a failed node heartbeat is retried on the next snapshot.
      })
    }
    const timer = setTimeout(reconcile, 250)
    const retry = setInterval(reconcile, 30000)
    return () => { clearTimeout(timer); clearInterval(retry) }
  }, [scope?.bots, scope?.policy, signature, connected])

  useEffect(() => {
    if (!scope?.nodes.length || !connected) return
    const expires = scope.nodes.filter(n => n.status === 'online').map(n => n.lastHeartbeatAtMs + 90001)
      .filter(at => at > Date.now())
    if (!expires.length) return
    const timer = setTimeout(() => {
      const hub = useHubConnectionStore.getState()
      const key = hub.getActiveScopeKey()
      const live = hub.getActiveScopedData()
      if (!key || !live || live.nodes !== scope.nodes) return
      // Invalidate memoized candidates even if the network refresh fails.
      useHubConnectionStore.setState({ scopedData: { ...hub.scopedData, [key]: { ...live, nodes: [...live.nodes] } } })
      void hub.syncActiveHub()
    }, Math.max(1, Math.min(...expires) - Date.now()))
    return () => clearTimeout(timer)
  }, [scope?.nodes, connected])
}
