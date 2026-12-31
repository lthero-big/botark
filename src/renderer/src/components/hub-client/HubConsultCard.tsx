import { useEffect, useState } from 'react'
import { MessagesSquare } from 'lucide-react'
import { MarkdownText } from '@/components/chat/MarkdownText'
import {
  CollabMediaDetailsSection,
  type FetchCollabMediaBlobFn
} from '@/components/hub-client/CollabMediaAttachments'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { platformDisplayName } from '@/lib/conversationExport'
import type { HubConsultation } from '@/lib/hubConsultation'
import type { HubConsultCardData, HubConsultStage, HubConsultTarget } from '@/lib/hubConsult'
import type { FriendCollabRun } from '@shared/hub/friendCollab'

const STAGE_LABEL: Record<HubConsultStage, string> = {
  awaiting_confirmation: '待你确认',
  running: '咨询中',
  completed: '已完成',
  failed: '没有结果',
  declined: '未发送',
  expired: '已过期',
  not_sent: '未发送'
}

export interface HubConsultCardProps {
  readonly messageId: string
  readonly card: HubConsultCardData
  /** What the Hub wrote for clients without this card. */
  readonly fallbackText: string
  readonly consultation: HubConsultation | undefined
  readonly runsById: ReadonlyMap<string, FriendCollabRun>
  readonly canDecide: boolean
  readonly onDecide: (decision: 'approved' | 'rejected') => Promise<boolean>
  readonly onFetchMediaBlob?: FetchCollabMediaBlobFn
}

function targetLine(t: HubConsultTarget): string {
  return [platformDisplayName(t.providerId), t.accountAlias].filter(Boolean).join(' · ')
}

/** A consultation that the Hub runs for the user. It never speaks for the bot of this chat. */
export function HubConsultCard({
  messageId,
  card,
  fallbackText,
  consultation,
  runsById,
  canDecide,
  onDecide,
  onFetchMediaBlob
}: HubConsultCardProps) {
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const { expiresAtMs } = card
  const waiting = card.stage === 'awaiting_confirmation'
  const expired = waiting && expiresAtMs !== undefined && expiresAtMs <= now
  const stage: HubConsultStage = expired ? 'expired' : card.stage

  useEffect(() => {
    if (!waiting || expiresAtMs === undefined) return
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, expiresAtMs - Date.now()) + 50)
    return () => clearTimeout(timer)
  }, [waiting, expiresAtMs])

  const decide = async (decision: 'approved' | 'rejected') => {
    if (busy) return
    setBusy(true)
    try {
      await onDecide(decision)
    } finally {
      setBusy(false)
    }
  }

  const open = stage === 'awaiting_confirmation'
  const names = card.targets.map((t) => t.displayName).join('、')
  const showsQuestion = card.question !== '' && !['declined', 'expired', 'not_sent'].includes(stage)

  return (
    <section
      aria-label="BotArk Hub 代为咨询"
      data-testid={`hub-consult-${messageId}`}
      data-consult-stage={stage}
      className="w-full max-w-[560px] overflow-hidden rounded-2xl border border-line bg-surface text-[13px] text-ink"
    >
      <header className="flex items-center gap-2 px-3.5 pt-3">
        <MessagesSquare className="size-4 shrink-0 text-ink-muted" aria-hidden />
        <p className="min-w-0 flex-1 truncate font-medium">BotArk Hub</p>
        <span
          role="status"
          className={cn(
            'shrink-0 text-[11.5px]',
            open || stage === 'failed' ? 'text-status-attention-ink' : 'text-ink-muted'
          )}
        >
          {STAGE_LABEL[stage]}
        </span>
      </header>

      <div className="space-y-2.5 px-3.5 pt-2 pb-3">
        {open && (
          <p className="text-ink-secondary">
            {card.proposedBy ?? '当前 Bot'} 建议咨询下面的 Bot，还没有发送。
          </p>
        )}
        {stage === 'running' && <p className="break-words text-ink-secondary">正在咨询 {names}…</p>}
        {open && (
          <ul className="space-y-1">
            {card.targets.map((t) => (
              <li key={t.routeKey} className="break-words">
                <span className="font-medium">{t.displayName}</span>
                <span className="ml-1.5 text-[12px] text-ink-muted">{targetLine(t)}</span>
              </li>
            ))}
          </ul>
        )}
        {showsQuestion && (
          <div className="rounded-xl bg-sunken px-3 py-2">
            <p className="text-[11.5px] text-ink-muted">{open ? '将发送的问题' : '问题'}</p>
            <p
              data-testid={`hub-consult-question-${messageId}`}
              className="max-h-60 overflow-y-auto break-words whitespace-pre-wrap"
            >
              {card.question}
            </p>
            {card.attachments.length > 0 && (
              <p className="mt-1 break-words text-[12px] text-ink-secondary">
                附件：{card.attachments.join('、')}
              </p>
            )}
          </div>
        )}
        {(stage === 'declined' || stage === 'expired' || stage === 'not_sent') && (
          <p className="break-words text-ink-secondary">
            {expired ? `确认已过期，没有咨询 ${names}。` : fallbackText}
          </p>
        )}
        {(stage === 'completed' || stage === 'failed') &&
          (consultation ? (
            <div className="divide-y divide-line/70">
              {consultation.items.map((item) => {
                const run = item.collabRunId ? runsById.get(item.collabRunId) : undefined
                return (
                  <div key={item.key} className="space-y-1 py-2.5 first:pt-0 last:pb-0">
                    <p className="break-words text-[12px] text-ink-muted">
                      <span className="font-medium text-ink-secondary">{item.name}</span> · {item.label}
                    </p>
                    {item.detail && <p className="break-words text-ink-secondary">{item.detail}</p>}
                    {item.reply && (
                      <div className="min-w-0 break-words">
                        <MarkdownText text={item.reply} />
                      </div>
                    )}
                    {run && (
                      <CollabMediaDetailsSection
                        run={run}
                        onFetchMediaBlob={onFetchMediaBlob}
                        testIdPrefix="hub-consult-media"
                      />
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="break-words text-ink-secondary">{fallbackText}</p>
          ))}
        {open && (
          <>
            <p className="text-[12px] text-ink-muted">只发送以上内容，不附带本聊天的其他消息。</p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                data-testid={`hub-consult-approve-${messageId}`}
                disabled={busy || !canDecide || !card.binding}
                onClick={() => void decide('approved')}
              >
                确认咨询
              </Button>
              <Button
                variant="secondary"
                data-testid={`hub-consult-reject-${messageId}`}
                disabled={busy || !canDecide}
                onClick={() => void decide('rejected')}
              >
                不发送
              </Button>
            </div>
          </>
        )}
      </div>
    </section>
  )
}
