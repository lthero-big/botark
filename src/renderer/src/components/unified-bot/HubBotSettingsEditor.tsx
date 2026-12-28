import { useState } from 'react'
import { BotAvatar } from '@/components/ui/Avatar'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { Button } from '@/components/ui/Button'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import {
  getHubBotAppearance,
  getSavedHubBotAppearance,
  setHubBotAppearance,
  useHubBotAppearanceVersion
} from '@/lib/hubBotAppearance'
import { botNameFits, isActiveHubScope, saveHubBotSettings, type BotCharacter, type OpenedBotSettings, type SaveBotSettingsResult } from '@/services/botSettingsSync'
import { BOT_USER_FIELDS_CAPABILITY } from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { Bot } from '@/types'
import type { PlatformId } from '@adapters/types'
import type { HubBotDirectoryItem } from '@shared/hub/types'

/** Shown only when the connected Hub keeps older desktops from changing the name back. */
export function useCanRenameHubBots(): boolean {
  return useHubConnectionStore(
    (s) => s.getActiveProfile()?.capabilities?.includes(BOT_USER_FIELDS_CAPABILITY) === true
  )
}

export function saveErrorText(result: Extract<SaveBotSettingsResult, { status: 'error' }>): string {
  switch (result.reason) {
    case 'offline':
      return desktopCopy('未连接服务器，暂时不能保存。', 'Not connected to the server. Changes can’t be saved right now.')
    case 'missing':
      return desktopCopy('这个 Bot 已不在同步列表中。', 'This Bot is no longer synced.')
    case 'too_long':
      return desktopCopy('名称不能为空，最长约 40 个汉字。', 'Enter a name of up to 120 bytes.')
    case 'unsupported':
      return desktopCopy('服务器升级后才能在这里改名。', 'Update the server to rename Bots here.')
    case 'unconfirmed':
      return desktopCopy('服务器没有确认这次修改，请刷新后再试。', 'The server didn’t confirm this change. Refresh and try again.')
    case 'failed':
      return result.message ?? desktopCopy('保存失败，请稍后重试。', 'Couldn’t save. Try again later.')
  }
}

const localPhotoNote = () => desktopCopy('图片仅保存在此设备。', 'Pictures stay on this device.')

/** A `Bot` shaped view of a Hub Bot for the shared avatar dialog. */
function editorBot(bot: HubBotDirectoryItem, avatar: string | undefined, character: Partial<BotCharacter> | undefined): Bot {
  return {
    id: bot.routeKey, name: bot.displayName, emoji: '', description: '', platformId: bot.providerId as PlatformId,
    groupId: '', accountIds: [], activeAccountId: '', memory: [], notes: '', createdAt: 0, unread: 0,
    avatar, avatarShape: character?.shape, avatarColor: character?.color
  }
}

/** Edit the name and built-in avatar of the user's own desktop Bot from another client. */
export function HubBotSettingsEditor({
  hubBot,
  connected,
  onClose
}: {
  readonly hubBot: HubBotDirectoryItem
  readonly connected: boolean
  readonly onClose: (saved: boolean) => void
}) {
  useDesktopLocale()
  useHubBotAppearanceVersion()
  const scopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const canRename = useCanRenameHubBots()
  const [opened, setOpened] = useState<OpenedBotSettings>(hubBot)
  const [name, setName] = useState(hubBot.displayName)
  const [character, setCharacter] = useState<BotCharacter>()
  /** A picked picture, or `null` to stop using the saved one. Applied on save, on this device only. */
  const [pictureDraft, setPictureDraft] = useState<string | null>()
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<HubBotDirectoryItem>()

  const shown = getHubBotAppearance(scopeKey, hubBot.routeKey)
  const saved = getSavedHubBotAppearance(scopeKey, hubBot.routeKey)
  const current: Partial<BotCharacter> = character ?? { shape: shown?.avatarShape, color: shown?.avatarColor }
  const browserAvatar =
    saved?.avatarShape && saved.avatarColor &&
    (saved.avatarShape !== current.shape || saved.avatarColor !== current.color)
      ? { shape: saved.avatarShape, color: saved.avatarColor }
      : undefined
  const trimmed = name.trim()
  const nameChanged = canRename && trimmed !== opened.displayName.trim()
  const nameValid = !nameChanged || (trimmed.length > 0 && botNameFits(trimmed))
  const picture = character ? undefined : pictureDraft === undefined ? shown?.avatar : (pictureDraft ?? undefined)

  const savePicture = () => {
    if (scopeKey && isActiveHubScope(scopeKey) && !character && pictureDraft !== undefined) {
      setHubBotAppearance(scopeKey, hubBot.routeKey, pictureDraft ? { avatar: pictureDraft } : { clearAvatar: true })
    }
  }

  const save = async () => {
    if (!nameChanged && !character) {
      savePicture()
      onClose(false)
      return
    }
    setBusy(true)
    setError('')
    const result = await saveHubBotSettings({
      routeKey: hubBot.routeKey,
      opened,
      ...(nameChanged ? { name: trimmed } : {}),
      ...(character ? { character } : {})
    })
    setBusy(false)
    if (result.status === 'saved') {
      if (character && scopeKey && isActiveHubScope(scopeKey)) {
        setHubBotAppearance(scopeKey, hubBot.routeKey, {
          clearAvatar: true, avatarShape: character.shape, avatarColor: character.color
        })
      }
      savePicture()
      onClose(true)
    } else if (result.status === 'conflict') setConflict(result.current)
    else setError(saveErrorText(result))
  }

  return (
    <form
      data-testid="hub-bot-settings-editor"
      className="flex flex-col gap-3 rounded-xl border border-line bg-canvas/70 p-3 text-[12px]"
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy && connected && nameValid && !conflict) void save()
      }}
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          data-testid="hub-bot-edit-avatar"
          aria-label={desktopCopy('更换头像', 'Change avatar')}
          title={desktopCopy('更换头像', 'Change avatar')}
          onClick={() => setAvatarOpen(true)}
          className="press-icon shrink-0 rounded-full"
        >
          <BotAvatar
            emoji=""
            seed={hubBot.routeKey}
            avatar={picture}
            avatarShape={current.shape}
            avatarColor={current.color}
            platformId={hubBot.providerId as PlatformId}
            size="md"
          />
        </button>
        {canRename ? (
          <input
            data-testid="hub-bot-edit-name"
            aria-label={desktopCopy('Bot 名称', 'Bot name')}
            aria-invalid={!nameValid}
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 text-[13px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-500/60"
          />
        ) : (
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{hubBot.displayName}</span>
        )}
      </div>

      {!nameValid && (
        <p role="alert" className="text-status-error-ink">{saveErrorText({ status: 'error', reason: 'too_long' })}</p>
      )}

      {conflict ? (
        <div role="alert" data-testid="hub-bot-save-conflict" className="flex flex-col gap-2 text-ink-secondary">
          <p>
            {nameChanged && conflict.displayName.trim() !== opened.displayName.trim()
              ? desktopCopy('保存前，另一台设备已把名称改为「{0}」。', 'Another device changed the name to “{0}” before you saved.', [conflict.displayName])
              : desktopCopy('保存前，另一台设备已更换头像。', 'Another device changed the avatar before you saved.')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => onClose(false)}>
              {desktopCopy('保留对方的修改', 'Keep the other change')}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setOpened(conflict)
                setConflict(undefined)
              }}
            >
              {desktopCopy('继续编辑我的', 'Continue with mine')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            data-testid="hub-bot-save"
            disabled={busy || !connected || !nameValid}
          >
            {busy ? desktopCopy('正在保存…', 'Saving…') : desktopCopy('保存', 'Save')}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => onClose(false)}>
            {desktopCopy('取消', 'Cancel')}
          </Button>
        </div>
      )}

      {error && <p role="alert" className="text-status-error-ink">{error}</p>}
      <p className="text-[11.5px] text-ink-muted">
        {connected
          ? desktopCopy('Mac 需开启跨端同步才会更新。', 'Your Mac updates only when cross-device sync is on.')
          : saveErrorText({ status: 'error', reason: 'offline' })}
      </p>

      <BotAvatarEditorDialog
        bot={editorBot(hubBot, picture, current)}
        open={avatarOpen}
        onOpenChange={setAvatarOpen}
        onSaveAvatar={(avatar) => {
          setCharacter(undefined)
          setPictureDraft(avatar ?? null)
        }}
        onSaveCharacter={setCharacter}
        photoNote={localPhotoNote()}
        footer={browserAvatar && (
          <Button size="sm" className="mt-3 w-full" onClick={() => setCharacter(browserAvatar)}>
            {desktopCopy('改用此浏览器原来的头像', 'Use the avatar saved in this browser')}
          </Button>
        )}
      />
    </form>
  )
}
