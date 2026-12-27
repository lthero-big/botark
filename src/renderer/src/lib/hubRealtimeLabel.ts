export function hubRealtimeLabel(status: string): string {
  switch (status) {
    case 'connected': return '实时同步'
    case 'connecting': return '连接中'
    case 'reconnecting': return '重连中'
    case 'disconnected': return '已断开'
    case 'revoked': return '授权已撤销'
    default: return '状态未知'
  }
}
