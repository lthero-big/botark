import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { Check, MessagesSquare, X } from 'lucide-react'
import { Menu, MenuContent, MenuLabel, MenuTrigger } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import { platformDisplayName } from '@/lib/conversationExport'
import { MAX_CONSULT_TARGETS } from '@/lib/hubConsult'
import type { HubBotDirectoryItem } from '@shared/hub/types'

export interface HubConsultPickerProps {
  readonly candidates: readonly HubBotDirectoryItem[]
  readonly selected: readonly string[]
  readonly onChange: (routeKeys: string[]) => void
  readonly disabled?: boolean
}

const toggle = (selected: readonly string[], key: string) =>
  selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key]

/** Picks the bots that get the next message instead of the bot of this chat. */
export function HubConsultPicker({ candidates, selected, onChange, disabled }: HubConsultPickerProps) {
  const full = selected.length >= MAX_CONSULT_TARGETS
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          data-testid="composer-consult-btn"
          disabled={disabled}
          aria-label="咨询其他 Bot"
          title="咨询其他 Bot"
          className={cn(
            'press-icon grid size-8 place-items-center rounded-xl hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40',
            selected.length > 0 ? 'text-accent-600' : 'text-ink-muted'
          )}
        >
          <MessagesSquare className="size-4" aria-hidden />
        </button>
      </MenuTrigger>
      <MenuContent side="top" align="start" className="max-h-80 w-72 max-w-[calc(100vw-24px)] overflow-y-auto">
        <MenuLabel>由 BotArk Hub 代为咨询，最多选 {MAX_CONSULT_TARGETS} 个</MenuLabel>
        {candidates.length === 0 && (
          <p className="px-2 py-1.5 text-[13px] text-ink-muted">目前没有可以咨询的 Bot。</p>
        )}
        {candidates.map((bot) => {
          const checked = selected.includes(bot.routeKey)
          return (
            <DropdownMenu.CheckboxItem
              key={bot.routeKey}
              checked={checked}
              disabled={!checked && full}
              data-testid={`consult-option-${bot.route.botId}`}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={() => onChange(toggle(selected, bot.routeKey))}
              className="flex min-h-9 cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-ink outline-none select-none data-[disabled]:opacity-35 data-[highlighted]:bg-hover"
            >
              <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
                {checked && <Check className="size-4 text-accent-600" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{bot.displayName}</span>
                <span className="block truncate text-[11.5px] text-ink-muted">
                  {platformDisplayName(bot.providerId)} · {bot.accountAlias}
                </span>
              </span>
            </DropdownMenu.CheckboxItem>
          )
        })}
      </MenuContent>
    </Menu>
  )
}

/** Says who gets the next message, and that the bot of this chat does not. */
export function HubConsultChips({
  candidates,
  selected,
  onChange,
  chatBotName
}: Omit<HubConsultPickerProps, 'disabled'> & { readonly chatBotName: string }) {
  if (selected.length === 0) return null
  return (
    <div data-testid="composer-consult-strip" className="mb-2 flex flex-wrap items-center gap-1.5 text-[12px]">
      <span className="text-ink-muted">咨询</span>
      {selected.map((key) => {
        const name = candidates.find((b) => b.routeKey === key)?.displayName ?? '已不可用'
        return (
          <span
            key={key}
            className="inline-flex min-h-7 max-w-full items-center gap-1 rounded-full border border-line bg-main pr-1 pl-2.5 text-ink"
          >
            <span className="truncate">{name}</span>
            <button
              type="button"
              aria-label={`不咨询 ${name}`}
              onClick={() => onChange(selected.filter((k) => k !== key))}
              className="grid size-6 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </span>
        )
      })}
      <span className="text-ink-muted">这条消息不会发给 {chatBotName}</span>
    </div>
  )
}
