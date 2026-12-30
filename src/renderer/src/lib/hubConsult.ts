import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import type { HubMessageView } from '@/services/hubClient'
import { relayReady } from '@/lib/workspaceDirectory'

/** The Hub runs consultations itself (RHEA-885) when it advertises this. */
export const HUB_CONSULT_CAPABILITY = 'hub-consult-v1'
export const MAX_CONSULT_TARGETS = 4

const STAGES = [
  'awaiting_confirmation',
  'running',
  'completed',
  'failed',
  'declined',
  'expired',
  'not_sent'
] as const
export type HubConsultStage = (typeof STAGES)[number]

export interface HubConsultTarget {
  readonly routeKey: string
  readonly displayName: string
  readonly providerId: string
  readonly accountAlias: string
}

export interface HubConsultCardData {
  readonly stage: HubConsultStage
  readonly proposedBy?: string
  readonly targets: readonly HubConsultTarget[]
  readonly question: string
  readonly attachments: readonly string[]
  readonly approvalId?: string
  readonly expiresAtMs?: number
  /** Repeated in the confirmation, so that it applies to exactly this content. */
  readonly binding?: string
}

const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(record) : [])
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Only the Hub's own messages are cards, whatever metadata another message carries. */
export function parseHubConsultCard(
  msg: Pick<HubMessageView, 'authorId' | 'authorKind' | 'metadata'>
): HubConsultCardData | null {
  if (msg.authorId !== 'hub:consult' || msg.authorKind !== 'bot') return null
  const raw = record(msg.metadata?.['hubConsult'])
  const stage = STAGES.find((s) => s === raw['stage'])
  if (!stage) return null
  return {
    stage,
    proposedBy: text(raw['proposedBy']) || undefined,
    targets: list(raw['targets']).map((t) => ({
      routeKey: text(t['routeKey']),
      displayName: text(t['displayName']) || '未命名 Bot',
      providerId: text(t['providerId']),
      accountAlias: text(t['accountAlias'])
    })),
    question: text(raw['question']),
    attachments: list(raw['attachments']).map((a) => text(a['name']) || '附件'),
    approvalId: text(raw['approvalId']) || undefined,
    expiresAtMs: typeof raw['expiresAtMs'] === 'number' ? raw['expiresAtMs'] : undefined,
    binding: text(raw['binding']) || undefined
  }
}

/** Same rule as the Hub: a command is the very beginning of a message. */
export function isHubConsultCommand(value: string): boolean {
  return /^\s*\/(ask|compare)(?![\p{L}\p{N}_\-/])/iu.test(value)
}

/** Bots of the same account that the Hub can ask right now, other than the one in this chat. */
export function hubConsultCandidates(
  bots: readonly HubBotDirectoryItem[],
  nodes: readonly HubExecutionNodeStatus[],
  accountId: string,
  chatRouteKey: string | undefined
): HubBotDirectoryItem[] {
  return bots.filter(
    (b) => b.route.accountId === accountId && b.routeKey !== chatRouteKey && relayReady(b, nodes, true)
  )
}
