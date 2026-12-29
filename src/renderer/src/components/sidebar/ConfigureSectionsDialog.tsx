import { useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { formatSessionGroupName } from '@/components/settings/settingsTabs'
import { desktopCopy } from '@/lib/desktopCopy'
import { t } from '@/lib/i18n'
import { addBotGroup, renameBotGroup, useBotGroupCounts, useBotGroups } from '@/services/botGroups'
import { GroupDeleteConfirm } from './GroupDeleteConfirm'

/** Show localized built-in section names without changing stored values. */
function sectionDisplayName(name: string): string {
  return formatSessionGroupName(name)
}

interface ConfigureSectionsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * Section editor (Grok "Configure sections" chrome). Changes reach the account's other devices when
 * cross-device sync is on.
 */
export function ConfigureSectionsDialog({ open, onOpenChange }: ConfigureSectionsDialogProps) {
  const view = useBotGroups()
  const { groups } = view
  const counts = useBotGroupCounts(view)
  const [confirming, setConfirming] = useState<string | null>(null)
  // Only names being typed; otherwise the row shows the current name, also after a change elsewhere.
  const [drafts, setDrafts] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!open) return
    setDrafts({})
    setConfirming(null)
  }, [open])

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('Configure sections')}
      description={view.target
        ? desktopCopy('分组会同步到这个账号的其他设备', 'Sections sync to your other devices')
        : desktopCopy('分组只保存在这台设备上', 'Sections are saved on this device only')}
      showDescription
      className="max-w-[380px]"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => void addBotGroup()}
          >
            <Plus className="size-3.5" aria-hidden />
            {t('New section')}
          </Button>
          <Button type="button" onClick={() => onOpenChange(false)}>
            {t('Done')}
          </Button>
        </div>
      }
    >
      <ul className="flex flex-col gap-2">
        {groups.map((group) => {
          const count = counts.get(group.id) ?? 0
          const only = groups.length <= 1
          if (confirming === group.id && !only) {
            return (
              <li key={group.id} className="rounded-xl border border-line bg-surface px-2.5 py-2">
                <GroupDeleteConfirm view={view} groupId={group.id} count={count} onDone={() => setConfirming(null)} />
              </li>
            )
          }
          return (
            <li key={group.id} className="flex items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-2">
              <input
                value={drafts[group.id] ?? sectionDisplayName(group.name)}
                aria-label={t('Section name for {name}', { name: sectionDisplayName(group.name) })}
                maxLength={40}
                onChange={(event) => setDrafts((d) => ({ ...d, [group.id]: event.target.value }))}
                onBlur={() => {
                  const shown = sectionDisplayName(group.name)
                  const next = (drafts[group.id] ?? shown).trim()
                  if (next && next !== shown) void renameBotGroup(group.id, next)
                  setDrafts(({ [group.id]: _done, ...rest }) => rest)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter') event.currentTarget.blur()
                }}
                className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none"
              />
              <span className="shrink-0 text-[12px] tabular-nums text-ink-muted">{count}</span>
              <IconButton
                label={only ? t('Keep at least one section') : count > 0 ? t('Bots move to another section') : t('Delete section')}
                disabled={only}
                onClick={() => setConfirming(group.id)}
              >
                <Trash2 />
              </IconButton>
            </li>
          )
        })}
      </ul>
    </Dialog>
  )
}
