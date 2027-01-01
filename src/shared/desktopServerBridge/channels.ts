/** `remove` deleted the logins but could not write the list of servers. Shown to the user as it is. */
export const SERVER_NOT_REMOVED =
  '登录信息已从这台电脑删除，但服务器没能从列表中移除。请检查磁盘空间后再删除一次。'

export const DESKTOP_SERVER_PROFILE_CHANNELS = {
  list: 'desktop-server:profiles:list',
  getActive: 'desktop-server:profiles:get-active',
  upsert: 'desktop-server:profiles:upsert',
  remove: 'desktop-server:profiles:remove',
  setActive: 'desktop-server:profiles:set-active',
  testConnection: 'desktop-server:profiles:test-connection',
  saveSession: 'desktop-server:profiles:save-session',
  getSessionStatus: 'desktop-server:profiles:get-session-status',
  clearSession: 'desktop-server:profiles:clear-session',
  deleteEndedLogin: 'desktop-server:profiles:delete-ended-login',
  proxyRequest: 'desktop-server:profiles:proxy-request',
  refreshSession: 'desktop-server:profiles:refresh-session',
  socket: 'desktop-server:profiles:socket',
  socketEvent: 'desktop-server:profiles:socket-event',
  issueWsTicket: 'desktop-server:profiles:issue-ws-ticket',
  abortScope: 'desktop-server:profiles:abort-scope',
  getStorageHealth: 'desktop-server:profiles:storage-health',
  getLegacyLanMigration: 'desktop-server:profiles:legacy-lan-migration',
  dismissLegacyLanMigration: 'desktop-server:profiles:dismiss-legacy-lan-migration',
  disableLegacyLanSync: 'desktop-server:profiles:disable-legacy-lan-sync',
  changed: 'desktop-server:profiles:changed'
} as const

export const DESKTOP_EXECUTION_NODE_CHANNELS = {
  getStatus: 'desktop-server:node:get-status',
  configure: 'desktop-server:node:configure',
  heartbeatNow: 'desktop-server:node:heartbeat-now',
  wakeRelayNow: 'desktop-server:node:wake-relay-now',
  setOffline: 'desktop-server:node:set-offline',
  statusChanged: 'desktop-server:node:status-changed',
  listMainSessionGrants: 'desktop-server:node:list-main-session-grants',
  beginMainSessionGrant: 'desktop-server:node:begin-main-session-grant',
  confirmMainSessionGrant: 'desktop-server:node:confirm-main-session-grant',
  revokeMainSessionGrant: 'desktop-server:node:revoke-main-session-grant',
  reconcileMainSessionGrants: 'desktop-server:node:reconcile-main-session-grants'
} as const

export const DESKTOP_NETWORK_POLICY_CHANNELS = {
  getPolicySnapshot: 'desktop-server:network:policy-snapshot'
} as const
