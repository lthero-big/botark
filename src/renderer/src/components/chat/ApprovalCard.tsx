import { useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval, MuseApprovalOption } from '@adapters/types'
import {
  isUploadApproval
} from '@shared/museApprovals'
import {
  mapApprovalToEnvelope,
  type RichMessagePlatformId
} from '@shared/richMessage'
import { resolveBotIdentity } from '@/lib/botIdentity'
import { t } from '@/lib/i18n'
import { toBotIdentityBadge } from '@/services/desktopRichActionBridge'
import { DEFAULT_LOCAL_HUB_ID, useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { DesktopRichCardHost } from './DesktopRichCardHost'

export function formatApprovalOptionLabel(
  approval: MuseApproval,
  option: MuseApprovalOption,
  serviceName?: string
): string {
  if (option.label) return option.label
  switch (option.kind) {
    case 'allow_once':
      return t('Allow once')
    case 'allow_session':
      return t('Allow for this task')
    case 'allow_always': {
      switch (option.scope) {
        case 'connector_all_actions':
          return serviceName
            ? t('Always allow all {service} actions', { service: serviceName })
            : t('Always allow all connector actions')
        case 'entity':
          return t('Always allow for this item')
        case 'recipient':
          return t('Always allow this recipient')
        case 'destination':
          return t('Always allow this destination')
        case 'destination_domain':
          return isUploadApproval(approval)
            ? t('Always allow uploads to this site')
            : t('Always allow this site')
        default:
          if (approval.host) {
            return isUploadApproval(approval)
              ? t('Always allow uploads to this site')
              : t('Always allow this site')
          }
          return t('Always allow')
      }
    }
    case 'deny_always':
      return t('Always deny')
    case 'deny':
      return t('Deny')
    default:
      return option.kind
  }
}

export function formatApprovalTitle(approval: MuseApproval): string {
  if (approval.hasExplicitTitle) return approval.title
  if (approval.host) return t('Allow Muse to share information with {host}?', { host: approval.host })
  return approval.title
}

/** Pending platform permission requests for the bot's active account, rendered via unified RichMessageCard + RichActionRouter. */
export type ApprovalCapablePlatformId =
  | 'meta-muse'
  | 'grok'
  | 'hermes'
  | 'cue'
  | 'ds-bot'
  | 'antigravity'

interface ChatApprovalsProps {
  botId?: string
  accountId: string
  platformId?: ApprovalCapablePlatformId
  agentId?: string
}

export const ChatApprovals = memo(function ChatApprovals({
  botId,
  accountId,
  platformId = 'meta-muse',
  agentId
}: ChatApprovalsProps) {
  return (
    <AccountApprovals
      key={JSON.stringify([botId, accountId, platformId])}
      botId={botId}
      accountId={accountId}
      platformId={platformId}
      agentId={agentId}
    />
  )
})

function AccountApprovals({
  botId,
  accountId,
  platformId,
  agentId
}: ChatApprovalsProps & { platformId: NonNullable<ChatApprovalsProps['platformId']> }) {
  useDesktopLocale()
  const active = useBotStore((s) => {
    const account = s.accounts[accountId]
    return account?.platformId === platformId && account.status !== 'offline'
  })
  const allBots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const identityEntries = useAccountIdentityStore((s) => s.entries)
  const [pending, setPending] = useState<MuseApproval[]>([])
  const currentPending = useRef<MuseApproval[]>([])

  useEffect(() => {
    const adapter = adapterRegistry.get(platformId)
    if (!adapter) return
    let live = true
    let revision = 0
    const publish = (list: MuseApproval[]) => {
      if (!live) return
      currentPending.current = list
      setPending(list)
    }
    if (!active) {
      publish([])
      return
    }
    const unsub = adapter.subscribe((event) => {
      if (event.type === 'approvals' && event.accountId === accountId) {
        revision += 1
        publish(event.pending)
      }
    })
    const pull = () => {
      const request = ++revision
      void adapter.listApprovals?.(accountId).then((list) => {
        if (request === revision) publish(list)
      }).catch(() => {})
    }
    pull()

    // Official Muse client polls egress.approvals (5s staleTime) so background
    // browser/connector tasks that request approval after a turn ends still surface.
    let timer: ReturnType<typeof setInterval> | undefined
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) pull()
    }
    if (platformId === 'meta-muse') {
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        pull()
      }, 5000)
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility)
      }
    }
    return () => {
      live = false
      unsub()
      if (timer) clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [accountId, platformId, active])

  const visiblePending =
    platformId === 'grok' && agentId
      ? pending.filter((a) => {
          const rawAgent =
            a.raw && typeof a.raw === 'object'
              ? String((a.raw as Record<string, unknown>)['agentId'] ?? '')
              : ''
          return !rawAgent || rawAgent === agentId
        })
      : pending

  const resolvedBot = useMemo(
    () =>
      (botId ? allBots.find((b) => b.id === botId) : undefined) ??
      allBots.find((b) => b.platformId === platformId && b.activeAccountId === accountId),
    [allBots, botId, platformId, accountId]
  )
  const resolvedIdentity = useMemo(
    () =>
      resolvedBot
        ? resolveBotIdentity(resolvedBot, allBots, allAccounts, identityEntries, accountId)
        : undefined,
    [resolvedBot, allBots, allAccounts, identityEntries, accountId]
  )
  const envelopes = useMemo(() => {
    if (!visiblePending.length) return []
    const effectiveBotId = resolvedBot?.id ?? botId ?? `${platformId}:${accountId}`
    const hubId = resolvedIdentity?.hubId ?? DEFAULT_LOCAL_HUB_ID
    const botIdentity = toBotIdentityBadge(resolvedBot, resolvedIdentity)
    return visiblePending.map((approval) =>
      mapApprovalToEnvelope(approval, {
        hubId,
        accountId,
        botId: effectiveBotId,
        platformId: platformId as RichMessagePlatformId,
        conversationId: effectiveBotId,
        sessionId: resolvedBot?.activeSessionId,
        messageId: `approval_${approval.id}`,
        botIdentity
      })
    )
  }, [visiblePending, resolvedBot, botId, platformId, accountId, resolvedIdentity])

  if (!active || !envelopes.length) return null
  return (
    <div className="mx-auto mb-2 flex w-full max-w-[720px] flex-col gap-2 px-4" data-chat-approvals>
      {envelopes.map((envelope) => (
        <DesktopRichCardHost key={envelope.envelopeId} envelope={envelope} />
      ))}
    </div>
  )
}
