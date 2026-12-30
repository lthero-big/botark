/**
 * Strict static whitelist of sanitized failure reasons for Desktop Local Execution Node
 * direct DM / group relay jobs.
 *
 * Security boundary:
 * - Only fixed static codes from `RELAY_FAILURE_REASON_CODES` may be sent in `complete.errorMessage`
 *   or rendered in UI recovery guidance.
 * - Free-form upstream errors, stack traces, file paths, internal IDs, cookies, tokens, and
 *   message content are NEVER transmitted or displayed.
 */

export const RELAY_FAILURE_REASON_CODES = [
  'PROVIDER_AUTH_EXPIRED',
  'GROK_ISOLATED_SESSION_UNAVAILABLE',
  'RELAY_SESSION_NOT_OWNED',
  'PROVIDER_GATEWAY_NOT_READY',
  'LOCAL_BINDING_MISSING',
  'GROK_AGENT_UNRESOLVED',
  'PROVIDER_EMPTY_REPLY',
  'PROVIDER_TURN_FAILED',
  'RELAY_SECRET_BLOCKED',
  'NODE_EXECUTION_FAILED',
  'MAIN_SESSION_NOT_AUTHORIZED',
  'MAIN_SESSION_AUTOMATION_FORBIDDEN',
  'MAIN_SESSION_AGENT_MISMATCH',
  'MAIN_SESSION_SHARED_SCOPE_FORBIDDEN',
  'MAIN_SESSION_AUTH_REVOKED',
  'MAIN_SESSION_BUSY',
  'MAIN_SESSION_SEND_STATUS_UNKNOWN'
] as const

export type RelayFailureReasonCode = (typeof RELAY_FAILURE_REASON_CODES)[number]

const RELAY_FAILURE_REASON_SET = new Set<string>(RELAY_FAILURE_REASON_CODES)

export function sanitizeRelayFailureReason(value: unknown): RelayFailureReasonCode | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return RELAY_FAILURE_REASON_SET.has(trimmed) ? (trimmed as RelayFailureReasonCode) : undefined
}

export interface FormattedRelayErrorCopy {
  readonly title: string
  readonly badge: string
  readonly toastAction: string
}

export function formatDirectDmRelayError(input: {
  readonly state?: string
  readonly errorCode?: string
  readonly errorMessage?: string
}): FormattedRelayErrorCopy {
  if (input.state === 'timeout' || input.errorCode === 'UPSTREAM_TIMEOUT') {
    return {
      title: '本轮生成已超时',
      badge: '超时',
      toastAction: '本轮生成已超时，请重试'
    }
  }

  const whitelistedReason =
    sanitizeRelayFailureReason(input.errorMessage) ?? sanitizeRelayFailureReason(input.errorCode)

  if (
    input.state === 'auth_expired' ||
    input.errorCode === 'PROVIDER_AUTH_EXPIRED' ||
    whitelistedReason === 'PROVIDER_AUTH_EXPIRED'
  ) {
    return {
      title: '平台登录已过期，请在桌面端重新登录',
      badge: '需重登',
      toastAction: '平台登录已过期，请在桌面端重新登录'
    }
  }

  switch (whitelistedReason) {
    case 'GROK_ISOLATED_SESSION_UNAVAILABLE':
      return {
        title: '未能创建独立的 Grok 隔离会话，请在桌面端确认登录与会话状态后重试',
        badge: '会话异常',
        toastAction: '未能创建独立的 Grok 隔离会话，请在桌面端检查后重试'
      }
    case 'RELAY_SESSION_NOT_OWNED':
      return {
        title: '本机没有此会话的续聊记录，为保护原有对话已停止发送；目前无法在此会话中自动恢复',
        badge: '会话不匹配',
        toastAction: '本机没有此会话的续聊记录，为保护原有对话已停止发送'
      }
    case 'PROVIDER_GATEWAY_NOT_READY':
      return {
        title: '桌面端平台网关尚未就绪，请在桌面端打开并连接该账号后重试',
        badge: '未就绪',
        toastAction: '桌面端平台网关尚未就绪，请检查连接后重试'
      }
    case 'LOCAL_BINDING_MISSING':
    case 'GROK_AGENT_UNRESOLVED':
      return {
        title: '桌面端尚未完成该 Bot 的本地账号绑定，请在桌面端重新同步后再试',
        badge: '未绑定',
        toastAction: '桌面端尚未完成本地账号绑定，请重新同步后再试'
      }
    case 'PROVIDER_TURN_FAILED':
    case 'PROVIDER_EMPTY_REPLY':
      return {
        title: '目标平台未能返回有效回复，请稍后重试',
        badge: '回复异常',
        toastAction: '目标平台未能返回有效回复，请稍后重试'
      }
    case 'RELAY_SECRET_BLOCKED':
      return {
        title: '回复包含受保护的本机敏感信息，已被安全策略拦截',
        badge: '已拦截',
        toastAction: '回复触发敏感信息保护拦截，未回传'
      }
    case 'MAIN_SESSION_NOT_AUTHORIZED':
      return {
        title: '该 Bot 尚未开启主会话跨端直聊授权，请在绑定桌面端逐 Bot 开启',
        badge: '未授权',
        toastAction: '请先在桌面端为该 Bot 开启主会话跨端直聊'
      }
    case 'MAIN_SESSION_AUTOMATION_FORBIDDEN':
      return {
        title: '主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发',
        badge: '禁止自动触发',
        toastAction: '主会话直聊仅支持本人规范私聊手动发送'
      }
    case 'MAIN_SESSION_AGENT_MISMATCH':
      return {
        title: '桌面端当前绑定的 Bot 身份与授权记录不一致，请重新确认后再开启',
        badge: '身份不匹配',
        toastAction: 'Bot 绑定已变更，请在桌面端重新确认授权'
      }
    case 'MAIN_SESSION_SHARED_SCOPE_FORBIDDEN':
      return {
        title: '主会话跨端直聊仅限本人私有（owner_only）Bot，共享工作区或多人会话禁止使用',
        badge: '共享受限',
        toastAction: '共享范围或含其他账号成员的会话禁止使用主会话直聊'
      }
    case 'MAIN_SESSION_AUTH_REVOKED':
      return {
        title: '该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止',
        badge: '已撤权',
        toastAction: '主会话跨端直聊授权已撤销，未继续发送'
      }
    case 'MAIN_SESSION_BUSY':
      return {
        title: '该 Grok Bot 官方主会话正忙于另一轮消息，未重复发送，请稍后重试',
        badge: '会话忙',
        toastAction: '该 Bot 主会话正忙，请稍后重试'
      }
    case 'MAIN_SESSION_SEND_STATUS_UNKNOWN':
      return {
        title: '桌面重启前该消息的投递状态不明，为避免重复发送已停止，请确认后手动重发',
        badge: '需确认重发',
        toastAction: '投递状态不明，已停止自动重发'
      }
    default:
      break
  }

  if (input.state === 'node_offline') {
    return {
      title: '本地执行节点已离线，请确认桌面端在线后重试',
      badge: '节点离线',
      toastAction: '所在本地执行节点已离线'
    }
  }

  return {
    title: '本轮执行未完成',
    badge: '异常',
    toastAction: '本轮回复未完成，请稍后重试'
  }
}
