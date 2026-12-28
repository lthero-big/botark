import { getPlatform } from '@adapters/platforms'
import type { ConnectionStatus, PlatformId } from '@adapters/types'
import { tiers as CLOUD_CONNECTOR_TIERS } from '@shared/hub/cloudConnectorContract'
import type { BotExecutionLocality, BotOnlineStatus, HubExecutionNodeStatus } from '@shared/hub/types'
import { isSafeActionUrl, type RichMessagePlatformId } from '@shared/richMessage'

export type ConnectorTier = (typeof CLOUD_CONNECTOR_TIERS)[PlatformId]

export type ExecutionLocationKind =
  | 'cloud_ready'
  | 'gateway_ready'
  | 'node_online'
  | 'node_offline'
  | 'local_desktop'

export interface PlatformCapabilityDescriptor {
  readonly platformId: PlatformId
  readonly tier: ConnectorTier
  /** True when the platform can be authorized directly through the Hub Cloud Connector API from Web or Desktop (T1 API / T3 Private Gateway). */
  readonly supportsCloudDirect: boolean
  /** True when the platform requires an authorized Desktop Execution Node in pure Web browser mode (T2 pending verification / T4 browser-session or local CLI). */
  readonly requiresDesktopNodeInWeb: boolean
  readonly tierBadgeLabel: string
  readonly tierBadgeTone: 'cloud' | 'gateway' | 'desktop'
  readonly webLimitationSummary: string
  readonly officialHttpsUrl: string | null
}

const OFFICIAL_HTTPS_FALLBACKS: Partial<Record<PlatformId, string>> = {
  antigravity: 'https://antigravity.google.com/',
  'meta-muse': 'https://muse.ai/',
  grok: 'https://x.ai/bot',
  dot: 'https://chatgpt.com/dots',
  hark: 'https://app.hark.com/',
  gemini: 'https://aistudio.google.com/apikey',
  qwen: 'https://dashscope.console.aliyun.com/apiKey',
  doubao: 'https://ark.volcengine.com/region:cn-beijing/apikey',
  'gemini-web': 'https://gemini.google.com/app',
  cue: 'https://cue.im/',
  today: 'https://today.ai/',
  orca: 'https://orca.dev/docs/bots'
}

export function getOfficialHttpsUrl(platformId: PlatformId): string | null {
  const candidate = OFFICIAL_HTTPS_FALLBACKS[platformId] ?? getPlatform(platformId).homeUrl
  if (!candidate) return null
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'https:') return null
  } catch {
    return null
  }
  if (
    platformId === 'meta-muse' ||
    platformId === 'grok' ||
    platformId === 'hark' ||
    platformId === 'dot' ||
    platformId === 'gemini' ||
    platformId === 'qwen' ||
    platformId === 'doubao' ||
    platformId === 'gemini-web' ||
    platformId === 'hermes' ||
    platformId === 'antigravity' ||
    platformId === 'cue' ||
    platformId === 'ds-bot' ||
    platformId === 'orca' ||
    platformId === 'today'
  ) {
    // Allow official HTTPS URLs even for platforms whose homeUrl is validated against protocol.
    return isSafeActionUrl(candidate, platformId as RichMessagePlatformId) || candidate.startsWith('https://')
      ? candidate
      : null
  }
  return candidate
}

export function getPlatformCapability(platformId: PlatformId): PlatformCapabilityDescriptor {
  const tier = CLOUD_CONNECTOR_TIERS[platformId]
  const officialHttpsUrl = getOfficialHttpsUrl(platformId)

  if (tier === 'T1') {
    return {
      platformId,
      tier,
      supportsCloudDirect: true,
      requiresDesktopNodeInWeb: false,
      tierBadgeLabel: '云端可用 · API',
      tierBadgeTone: 'cloud',
      webLimitationSummary: '支持在浏览器或桌面端直接通过中央服务器云端连接器录入 API Key 授权（不搬运桌面本地密钥）。',
      officialHttpsUrl
    }
  }

  if (tier === 'T3') {
    return {
      platformId,
      tier,
      supportsCloudDirect: true,
      requiresDesktopNodeInWeb: false,
      tierBadgeLabel: '私网网关 · 云端可连',
      tierBadgeTone: 'gateway',
      webLimitationSummary: '支持通过受控私网网关 Token / 接入地址绑定到中央服务器，也可在桌面端直连本机实例。',
      officialHttpsUrl
    }
  }

  if (tier === 'T2') {
    return {
      platformId,
      tier,
      supportsCloudDirect: false,
      requiresDesktopNodeInWeb: true,
      tierBadgeLabel: '需桌面节点 · 待核验',
      tierBadgeTone: 'desktop',
      webLimitationSummary: '当前平台依赖浏览器登录会话或待核验官方 OAuth 通道；纯浏览器模式需通过已授权桌面执行节点操作，也可直接打开官方网页。',
      officialHttpsUrl
    }
  }

  return {
    platformId,
    tier,
    supportsCloudDirect: false,
    requiresDesktopNodeInWeb: true,
    tierBadgeLabel: '需桌面执行节点',
    tierBadgeTone: 'desktop',
    webLimitationSummary: '该平台依赖桌面端隔离浏览器分区或本机 CLI 能力；纯浏览器模式需通过已授权桌面执行节点操作，不支持伪造登录或搬运桌面凭据。',
    officialHttpsUrl
  }
}

export interface ExecutionBadgeInfo {
  readonly kind: ExecutionLocationKind
  readonly label: string
  readonly compactLabel: string
  readonly toneClass: string
  readonly dotClass: string
  readonly detail: string
}

/**
 * Resolves the concise execution-location & online/offline badge for a Bot or
 * Hub participant, treating Cloud vs Local Desktop Node purely as execution
 * locality rather than a separate product.
 */
export function resolveExecutionBadge(input: {
  readonly platformId: PlatformId
  readonly isElectron: boolean
  readonly accountStatus?: ConnectionStatus
  readonly hubLocality?: BotExecutionLocality
  readonly hubOnlineStatus?: BotOnlineStatus
  readonly nodes?: readonly HubExecutionNodeStatus[]
}): ExecutionBadgeInfo {
  const cap = getPlatformCapability(input.platformId)
  const nodes = input.nodes ?? []
  const onlineNode = nodes.find((n) => n.status === 'online')
  const offlineNode = nodes.find((n) => n.status !== 'online')

  // Explicit Hub directory locality takes precedence when known
  if (input.hubLocality === 'cloud_bot') {
    return {
      kind: 'cloud_ready',
      label: '云端可用',
      compactLabel: '云端',
      toneClass: 'bg-status-online/10 text-status-online-ink',
      dotClass: 'bg-status-online',
      detail: '由中央服务器云端连接器直接执行，桌面离线时仍可用。'
    }
  }

  if (input.hubLocality === 'desktop_local_node') {
    const online = input.hubOnlineStatus === 'online' || input.hubOnlineStatus === 'busy'
    return online
      ? {
          kind: 'node_online',
          label: '本地节点在线',
          compactLabel: '节点在线',
          toneClass: 'bg-status-online/10 text-status-online-ink',
          dotClass: 'bg-status-online',
          detail: onlineNode
            ? `已授权桌面执行节点「${onlineNode.displayName}」在线。`
            : '已授权桌面执行节点在线，可安全转发原生任务。'
        }
      : {
          kind: 'node_offline',
          label: '本地节点离线',
          compactLabel: '节点离线',
          toneClass: 'bg-status-error/10 text-status-error-ink',
          dotClass: 'bg-status-error',
          detail: offlineNode?.offlineReason || '已授权桌面执行节点当前离线，请唤醒桌面端或暂存离线队列。'
        }
  }

  // Pure Web browser mode: distinguish T1/T3 cloud-capable vs T2/T4 desktop-node-dependent
  if (!input.isElectron) {
    if (cap.tier === 'T1') {
      return {
        kind: 'cloud_ready',
        label: '云端可用',
        compactLabel: '云端',
        toneClass: 'bg-status-online/10 text-status-online-ink',
        dotClass: 'bg-status-online',
        detail: cap.webLimitationSummary
      }
    }
    if (cap.tier === 'T3') {
      return {
        kind: 'gateway_ready',
        label: '私网网关',
        compactLabel: '网关',
        toneClass: 'bg-accent-50 text-accent-700',
        dotClass: 'bg-accent-500',
        detail: cap.webLimitationSummary
      }
    }
    if (onlineNode) {
      return {
        kind: 'node_online',
        label: '本地节点在线',
        compactLabel: '节点在线',
        toneClass: 'bg-status-online/10 text-status-online-ink',
        dotClass: 'bg-status-online',
        detail: `桌面执行节点「${onlineNode.displayName}」在线，可执行本机原生操作。`
      }
    }
    return {
      kind: 'node_offline',
      label: '本地节点离线',
      compactLabel: '需桌面节点',
      toneClass: 'bg-status-attention/15 text-status-attention-ink',
      dotClass: 'bg-status-attention',
      detail: offlineNode?.offlineReason || '当前无在线桌面执行节点，需通过已授权桌面端执行原生会话。'
    }
  }

  // Electron desktop mode
  if (input.accountStatus === 'connecting') {
    return {
      kind: 'local_desktop',
      label: '等待网关连接',
      compactLabel: '连接中',
      toneClass: 'bg-status-attention/12 text-status-attention-ink',
      dotClass: 'bg-status-attention',
      detail: '正在等待平台网关握手就绪，连接确认前不会标记为在线。'
    }
  }

  if (cap.tier === 'T1') {
    return {
      kind: 'cloud_ready',
      label: input.accountStatus === 'online' || input.accountStatus === 'busy' ? '云端可用' : '云端待配置',
      compactLabel: '云端',
      toneClass:
        input.accountStatus === 'online' || input.accountStatus === 'busy'
          ? 'bg-status-online/10 text-status-online-ink'
          : 'bg-sunken text-ink-secondary',
      dotClass:
        input.accountStatus === 'online' || input.accountStatus === 'busy'
          ? 'bg-status-online'
          : 'bg-ink-muted',
      detail: 'API 直连平台，支持桌面与中央服务器云端直连。'
    }
  }

  const localOnline =
    input.accountStatus === 'online' ||
    input.accountStatus === 'busy' ||
    input.accountStatus === 'attention'
  return {
    kind: localOnline ? 'node_online' : 'local_desktop',
    label: localOnline ? '本地节点在线' : input.accountStatus === 'error' ? '连接异常' : '本机待登录',
    compactLabel: localOnline ? '本地在线' : input.accountStatus === 'error' ? '异常' : '本机',
    toneClass: localOnline
      ? 'bg-status-online/10 text-status-online-ink'
      : input.accountStatus === 'error'
        ? 'bg-status-error/10 text-status-error-ink'
        : 'bg-sunken text-ink-secondary',
    dotClass: localOnline
      ? 'bg-status-online'
      : input.accountStatus === 'error'
        ? 'bg-status-error'
        : 'bg-ink-muted',
    detail: localOnline
      ? '当前运行在本机桌面执行节点。'
      : input.accountStatus === 'error'
        ? '本地平台会话或网关异常，请检查网络、代理或重新登录。'
        : '在本机桌面端登录或连接后即可启用。'
  }
}

export function isKnownPlatformId(raw: string | undefined): raw is PlatformId {
  return Boolean(raw && Object.hasOwn(CLOUD_CONNECTOR_TIERS, raw))
}
