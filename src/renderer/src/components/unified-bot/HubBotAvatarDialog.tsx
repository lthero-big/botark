import { useRef, useState } from 'react'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { desktopCopy } from '@/lib/desktopCopy'
import { setHubBotAppearance } from '@/lib/hubBotAppearance'
import { findOwnLocalHubBot, isActiveHubScope, saveHubBotSettings, type BotCharacter } from '@/services/botSettingsSync'
import { showToast } from '@/store/toastStore'
import type { Bot } from '@/types'
import { saveErrorText } from './HubBotSettingsEditor'

/**
 * Sidebar avatar editor. A built-in avatar for the user's own desktop Bot is saved to the Hub once,
 * when the dialog closes; for any other Bot it stays in this client as before.
 */
export function HubBotAvatarDialog({
  bot,
  scopeKey,
  routeKey,
  onClose
}: {
  readonly bot: Bot
  readonly scopeKey: string
  readonly routeKey: string
  readonly onClose: () => void
}) {
  const [opened] = useState(() => findOwnLocalHubBot(routeKey))
  const [draft, setDraftState] = useState<BotCharacter>()
  // Picking a picture closes the dialog in the same event, before a re-render.
  const latestDraft = useRef<BotCharacter>(undefined)
  const setDraft = (next: BotCharacter | undefined) => {
    latestDraft.current = next
    setDraftState(next)
  }

  /** "Use animated Bot" was picked. The uploaded picture is dropped only once the edit is final. */
  const [pictureRemoved, setPictureRemovedState] = useState(false)
  const latestPictureRemoved = useRef(false)
  const setPictureRemoved = (next: boolean) => {
    latestPictureRemoved.current = next
    setPictureRemovedState(next)
  }

  const saveHere = ({ shape, color }: BotCharacter) =>
    setHubBotAppearance(scopeKey, routeKey, { clearAvatar: true, avatarShape: shape, avatarColor: color })

  const finish = async () => {
    onClose()
    const character = latestDraft.current
    if (!opened) return
    if (!character) {
      if (latestPictureRemoved.current) setHubBotAppearance(scopeKey, routeKey, { clearAvatar: true })
      return
    }
    const result = await saveHubBotSettings({ routeKey, opened, character })
    if (result.status === 'saved') {
      if (isActiveHubScope(scopeKey)) saveHere(character)
    } else {
      showToast('error', result.status === 'conflict'
        ? desktopCopy('另一台设备刚更换了头像，这次修改没有保存。', 'Another device just changed the avatar, so this change wasn’t saved.')
        : saveErrorText(result))
    }
  }

  return (
    <BotAvatarEditorDialog
      bot={draft ? { ...bot, avatar: undefined, avatarShape: draft.shape, avatarColor: draft.color } : pictureRemoved ? { ...bot, avatar: undefined } : bot}
      open
      onOpenChange={(open) => { if (!open) void finish() }}
      onSaveAvatar={(avatar) => {
        setDraft(undefined)
        if (opened && !avatar) {
          setPictureRemoved(true)
          return
        }
        setPictureRemoved(false)
        setHubBotAppearance(scopeKey, routeKey, avatar ? { avatar } : { clearAvatar: true })
      }}
      onSaveCharacter={(character) => (opened ? setDraft(character) : saveHere(character))}
      photoNote={desktopCopy('图片仅保存在此设备。', 'Pictures stay on this device.')}
    />
  )
}
