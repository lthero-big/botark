import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useEffect, useRef } from 'react'
import { getPlatform } from '@adapters/platforms'
import { AlertCircle, ArrowLeft, ExternalLink, Globe, RotateCw } from 'lucide-react'
import { ArkShieldVaultSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useWebSessionView } from '@/hooks/useWebSessionView'
import { getBridge } from '@/lib/bridge'
import { getOfficialHttpsUrl } from '@/lib/platformCapabilities'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import { t } from '@/lib/i18n'

interface WebSessionPaneProps {
  bot: Bot
  account: BotAccount
}

/**
 * Region covered by the native WebContentsView for the bot's active account,
 * with a top in-app navigation bar so users can jump into Cloud Browser /
 * Cloud Computer / Secure Vault cards and return to native chat in one click.
 */
export function WebSessionPane({ bot, account }: WebSessionPaneProps) {
  useDesktopLocale()
  const containerRef = useRef<HTMLDivElement>(null)
  const platform = getPlatform(bot.platformId)
  const targetUrl = useBotStore((s) => s.webSessionTargetUrl)
  const closeWebSession = useBotStore((s) => s.closeWebSession)
  const activeUrl = targetUrl || platform.homeUrl
  const safeExternalUrl = getOfficialHttpsUrl(bot.platformId)
  const viewId = `${bot.id}::${account.id}`

  const state = useWebSessionView({
    botId: bot.id,
    accountId: account.id,
    url: activeUrl,
    label: `${platform.name} · ${account.displayName}`,
    containerRef
  })
  const connectAccount = useBotStore((s) => s.connectAccount)

  // While the user interacts or logs in inside WebSessionPane, periodically probe account status
  // when offline/error so the header capsule & sidebar status dot immediately update to online.
  useEffect(() => {
    if (state.status !== 'ready' || bot.platformId === 'gemini' || bot.platformId === 'qwen' || bot.platformId === 'doubao') return
    if (account.status !== 'offline' && account.status !== 'error') return
    void connectAccount(account.id)
    const timer = setInterval(() => {
      const latest = useBotStore.getState().accounts[account.id]
      if (!latest || (latest.status !== 'offline' && latest.status !== 'error')) {
        clearInterval(timer)
        return
      }
      if (!latest.pending) {
        void useBotStore.getState().connectAccount(account.id)
      }
    }, 3500)
    return () => clearInterval(timer)
  }, [state.status, account.id, account.status, bot.platformId, connectAccount])

  const reloadView = () => {
    void getBridge()?.webViews?.navigate?.(viewId).then(() => connectAccount(account.id)).catch(() => undefined)
  }

  const openPopupWindow = () => {
    if (!activeUrl) return
    void getBridge()?.webViews?.openInPartition?.({
      accountId: account.id,
      url: activeUrl,
      title: `${platform.name} · ${account.displayName}`
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Sleek In-App Partition Control Strip (never covered by WebContentsView) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-main px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button size="sm" variant="secondary" onClick={closeWebSession} className="h-7 px-2.5 text-[12px]">
            <ArrowLeft className="size-3.5" />{desktopCopy("返回原生对话", "Back to conversation")}</Button>
          <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-surface px-2.5 py-0.5 text-[11.5px] text-ink-secondary ring-1 ring-line/60">
            <ArkShieldVaultSvg className="size-3 text-status-online" />
            <span className="truncate">{desktopCopy("独立隔离会话 · ", "Isolated session · ")}{platform.name}
            </span>
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton size="sm" label={desktopCopy("刷新原生页面", "Refresh native page")} onClick={reloadView}>
            <RotateCw className="size-3.5" />
          </IconButton>
          <IconButton size="sm" label={desktopCopy("在应用内独立安全窗口打开", "Open in a separate secure window")} onClick={openPopupWindow}>
            <ExternalLink className="size-3.5" />
          </IconButton>
        </div>
      </div>

      <div ref={containerRef} className="relative flex min-h-0 flex-1 items-center justify-center">
        <div className="flex max-w-sm animate-veil-in flex-col items-center gap-2 px-6 text-center text-[13px] text-ink-muted">
          {state.status === 'unsupported' && (
            <div className="flex flex-col items-center gap-3 rounded-2xl border border-line bg-surface p-6 shadow-soft">
              <Globe className="size-6 text-accent-600" aria-hidden />
              <div className="space-y-1">
                <p className="text-[14px] font-semibold text-ink">
                  {desktopCopy('官方原生网页会话', 'Official native web session')} · {platform.name}
                </p>
                <p className="text-[12px] leading-relaxed text-ink-secondary">
                  {desktopCopy(
                    '嵌入式隔离浏览窗口由桌面端提供；在浏览器中可直接打开官方受控 HTTPS 页面，原有对话与右侧详情保持不变。',
                    'Embedded isolated web views run in the desktop app. In a browser you can open the official HTTPS page directly.'
                  )}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {safeExternalUrl && (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => window.open(safeExternalUrl, '_blank', 'noopener,noreferrer')}
                  >
                    <ExternalLink className="size-3.5" aria-hidden />
                    {desktopCopy('打开官方网页会话', 'Open official web page')}
                  </Button>
                )}
                <Button size="sm" variant="secondary" onClick={closeWebSession}>
                  <ArrowLeft className="size-3.5" aria-hidden />
                  {desktopCopy('返回对话', 'Back to conversation')}
                </Button>
              </div>
            </div>
          )}
          {state.status === 'loading' && (
            <p className="shimmer-text">{t('Opening {name}…', { name: platform.name })}</p>
          )}
          {state.status === 'error' && (
            <p className="flex items-center gap-2 text-status-error">
              <AlertCircle className="size-4" aria-hidden /> {state.message}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
