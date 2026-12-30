import { MarkdownText } from '@/components/chat/MarkdownText'
import {
  CollabMediaDetailsSection,
  type FetchCollabMediaBlobFn
} from '@/components/hub-client/CollabMediaAttachments'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import type { HubConsultation } from '@/lib/hubConsultation'
import type { FriendCollabRun } from '@shared/hub/friendCollab'

export interface HubConsultationSourceProps {
  readonly messageId: string
  readonly consultation: HubConsultation
  readonly runsById: ReadonlyMap<string, FriendCollabRun>
  readonly onFetchMediaBlob?: FetchCollabMediaBlobFn
}

/** Says that the Hub, not the replying bot, asked the other bots. Originals stay folded. */
export function HubConsultationSource({
  messageId,
  consultation,
  runsById,
  onFetchMediaBlob
}: HubConsultationSourceProps) {
  const { contacted, items } = consultation
  const answered = items.filter((item) => item.answered)
  const missed = items.filter((item) => !item.answered)

  return (
    <div className="w-full max-w-[560px]" data-testid={`hub-consultation-${messageId}`}>
      <CollapsibleSection
        id={`hub-consultation:${messageId}`}
        variant="inline"
        defaultOpen={false}
        keepMounted={false}
        headerTestId={`hub-consultation-toggle-${messageId}`}
        title={
          <span className="block whitespace-normal break-words font-normal">
            {contacted ? '由 BotArk Hub 代为咨询' : 'BotArk Hub 未发出咨询'}
            {answered.length > 0 && ` · 来源：${answered.map((item) => item.name).join('、')}`}
            {missed.length > 0 && (
              <span className="text-status-attention-ink">
                {' · '}
                {missed.map((item) => `${item.name} ${item.label}`).join('、')}
              </span>
            )}
          </span>
        }
        bodyClassName="divide-y divide-line/70 text-[12.5px]"
      >
        {items.map((item) => {
          const run = item.collabRunId ? runsById.get(item.collabRunId) : undefined
          return (
            <div key={item.key} className="space-y-1 py-2 first:pt-0 last:pb-0">
              <p className="break-words text-[11.5px] text-ink-muted">
                {item.name} · {item.label}
              </p>
              {item.detail && <p className="break-words text-ink-secondary">{item.detail}</p>}
              {item.reply && (
                <div className="min-w-0 break-words text-ink">
                  <MarkdownText text={item.reply} />
                </div>
              )}
              {run && (
                <CollabMediaDetailsSection
                  run={run}
                  onFetchMediaBlob={onFetchMediaBlob}
                  testIdPrefix="hub-consultation-media"
                />
              )}
            </div>
          )
        })}
      </CollapsibleSection>
    </div>
  )
}
