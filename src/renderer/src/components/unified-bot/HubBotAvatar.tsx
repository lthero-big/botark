import type { ComponentProps } from 'react'
import { BotAvatar } from '@/components/ui/Avatar'
import { getHubBotAppearance, useHubBotAppearanceVersion } from '@/lib/hubBotAppearance'
import { useHubConnectionStore } from '@/store/hubConnectionStore'

/** The avatar the current account uses for a Hub Bot. `seed` is its route key, or a fallback when that is unknown. */
export function HubBotAvatar(props: Omit<ComponentProps<typeof BotAvatar>, 'avatar' | 'avatarShape' | 'avatarColor'>) {
  useHubBotAppearanceVersion()
  const scopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const look = getHubBotAppearance(scopeKey, props.seed)
  return <BotAvatar {...props} avatar={look?.avatar} avatarShape={look?.avatarShape} avatarColor={look?.avatarColor} />
}
