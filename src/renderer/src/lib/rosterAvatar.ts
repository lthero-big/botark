import type { Bot } from '@/types'

interface RosterAvatar {
  readonly avatarShape?: string
  readonly avatarColor?: string
}

/**
 * Apply an avatar from a platform roster (Grok, DS Bot) without replacing one the user chose.
 *
 * Bots saved before `avatarLocked` existed have no marker. The first roster that arrives settles it:
 * an avatar that differs from what the platform supplies was the user's choice.
 *
 * @param shown The agent whose avatar the Bot shows now, when it is about to switch to `agent`; `null` if unknown.
 */
export function rosterAvatarPatch(
  bot: Pick<Bot, 'avatarShape' | 'avatarColor' | 'avatarLocked'>,
  agent: RosterAvatar,
  shown: RosterAvatar | null = agent
): Pick<Bot, 'avatarShape' | 'avatarColor' | 'avatarLocked'> {
  if (bot.avatarLocked) return {}
  if (bot.avatarLocked === undefined && (bot.avatarShape || bot.avatarColor)) {
    if (!shown) return {}
    const chosen =
      (bot.avatarShape && bot.avatarShape !== shown.avatarShape) ||
      (bot.avatarColor && bot.avatarColor !== shown.avatarColor)
    if (chosen) return { avatarLocked: true }
  }
  return {
    ...(agent.avatarShape ? { avatarShape: agent.avatarShape } : {}),
    ...(agent.avatarColor ? { avatarColor: agent.avatarColor } : {}),
    avatarLocked: false
  }
}
