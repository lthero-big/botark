import { Button } from '@/components/ui/Button'
import { formatSessionGroupName } from '@/components/settings/settingsTabs'
import { desktopCopy } from '@/lib/desktopCopy'
import { t } from '@/lib/i18n'
import { receivingGroup, removeBotGroup, type BotGroupsView } from '@/services/botGroups'

/** Says how many Bots move, and where to. */
export function groupDeletionText(view: BotGroupsView, groupId: string, count: number): string {
  const target = formatSessionGroupName(receivingGroup(view, groupId)?.name)
  return count > 0
    ? desktopCopy('其中 {0} 个 Bot 会移到「{1}」', '{0} bots will move to “{1}”', [count, target])
    : desktopCopy('这个分组里没有 Bot', 'This group has no bots')
}

export function GroupDeleteConfirm({ view, groupId, count, onDone }: {
  view: BotGroupsView
  groupId: string
  count: number
  onDone: () => void
}) {
  return (
    <div role="alert" data-testid={`group-delete-confirm-${groupId}`} className="flex w-full items-center justify-between gap-2 text-[12px] text-ink-secondary">
      <span className="min-w-0 break-words">{groupDeletionText(view, groupId, count)}</span>
      <span className="flex shrink-0 items-center gap-1">
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>{desktopCopy('取消', 'Cancel')}</Button>
        <Button
          size="sm"
          variant="danger"
          type="button"
          onClick={() => {
            onDone()
            void removeBotGroup(groupId)
          }}
        >
          {t('Delete section')}
        </Button>
      </span>
    </div>
  )
}
