import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { Check, ChevronDown, Lock, Settings2, Users } from 'lucide-react'
import { AccountAvatar } from '@/components/ui/Avatar'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { STATUS_LABEL } from '@/components/ui/Status'
import { resolveAccountOptionIdentity } from '@/lib/botIdentity'
import { cn } from '@/lib/cn'
import { platformIcon } from '@/lib/platformIcons'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import type { Bot, BotAccount } from '@/types'
import { t } from '@/lib/i18n'

interface AccountSwitcherProps {
  bot: Bot
  accounts: BotAccount[]
  onSelect: (accountId: string) => void
  onManage: () => void
}

/** Chooses which of the bot's accounts sends the next message, keyed by 4-tuple `(hubId, providerId, accountId, botId)`. */
export function AccountSwitcher({ bot, accounts, onSelect, onManage }: AccountSwitcherProps) {
  useDesktopLocale()
  const identityEntries = useAccountIdentityStore((s) => s.entries)
  const active = accounts.find((a) => a.id === bot.activeAccountId)
  if (!active) return null

  const activeIdentity = resolveAccountOptionIdentity(bot, active, accounts, identityEntries)
  const activePlatformIcon = platformIcon(active.platformId)

  return (
    <Menu>
      <MenuTrigger
        data-testid="account-switcher-trigger"
        data-route-key={activeIdentity.routeKey}
        className={cn(
          'no-drag press flex h-8 max-w-64 items-center gap-1.5 rounded-full border border-line/80 bg-surface pr-2 pl-1.5',
          'hover:bg-hover data-[state=open]:bg-hover'
        )}
        aria-label={`Sending as ${activeIdentity.accountAlias} (${activeIdentity.platformName}${activeIdentity.showHubBadge ? ` · ${activeIdentity.hubLabel}` : ''}). Switch account`}
      >
        <span className="relative shrink-0">
          <AccountAvatar name={activeIdentity.accountAlias} size="xs" status={active.status} />
          {(active.unread ?? 0) > 0 && (
            <span className="absolute -top-1 -right-1 size-2 rounded-full bg-accent-600" />
          )}
        </span>
        {activePlatformIcon && (
          <img
            src={activePlatformIcon}
            alt=""
            aria-hidden
            draggable={false}
            className="size-3.5 shrink-0 rounded-[3px] object-cover ring-1 ring-line"
          />
        )}
        <span className="truncate text-[12.5px] font-medium text-ink">{activeIdentity.accountAlias}</span>
        {activeIdentity.showHubBadge && (
          <span className="hidden shrink-0 rounded bg-sunken px-1 py-0.2 font-mono text-[10px] text-ink-muted sm:inline">
            {activeIdentity.hubLabel}
          </span>
        )}
        <ChevronDown className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
      </MenuTrigger>
      <MenuContent align="end" className="w-76">
        <MenuLabel>{t('Send as')}</MenuLabel>
        {accounts.map((account) => {
          const opt = resolveAccountOptionIdentity(bot, account, accounts, identityEntries)
          const pIcon = platformIcon(account.platformId)
          const isShared = opt.collaborationMode === 'shared_workspace'
          return (
            <MenuItem
              key={opt.routeKey}
              data-route-key={opt.routeKey}
              onSelect={() => onSelect(account.id)}
            >
              <span className="relative shrink-0">
                <AccountAvatar name={opt.accountAlias} size="sm" status={account.status} />
                {(account.unread ?? 0) > 0 && (
                  <span className="absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-accent-600 px-1 text-[9px] font-semibold text-white">
                    {account.unread}
                  </span>
                )}
              </span>
              <span className="min-w-0 flex-1" title={`${opt.accountAlias} · ${STATUS_LABEL[account.status]} · ${opt.routeKey}`}>
                <span className="flex items-center gap-1.5">
                  {pIcon && (
                    <img
                      src={pIcon}
                      alt=""
                      aria-hidden
                      draggable={false}
                      className="size-3.5 shrink-0 rounded-[3px] object-cover"
                    />
                  )}
                  <span className="truncate text-[13px] font-medium text-ink">{opt.accountAlias}</span>
                </span>
                <span className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-ink-muted">
                  {opt.accountHandle && opt.accountHandle !== opt.accountAlias && (
                    <span className="truncate font-mono">{opt.accountHandle}</span>
                  )}
                  {opt.showHubBadge && (
                    <span className="rounded bg-sunken px-1 py-0.2 font-mono text-[10px] text-ink-secondary">
                      {opt.hubLabel}
                    </span>
                  )}
                  <span
                    className={cn(
                      'inline-flex items-center gap-0.5 rounded px-1 py-0.2 text-[10px]',
                      isShared
                        ? 'bg-accent-50 text-accent-600'
                        : 'bg-sunken text-ink-muted'
                    )}
                  >
                    {isShared ? <Users className="size-2.5" aria-hidden /> : <Lock className="size-2.5" aria-hidden />}
                    {isShared
                      ? desktopCopy('共享协作空间', 'Shared workspace')
                      : desktopCopy('隔离账号', 'Isolated')}
                  </span>
                </span>
              </span>
              {account.id === bot.activeAccountId && <Check className="shrink-0 !text-accent-600" aria-label={t('Active')} />}
            </MenuItem>
          )
        })}
        <MenuSeparator />
        <MenuItem onSelect={onManage}>
          <Settings2 aria-hidden />
          {t('Manage accounts')}
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}
