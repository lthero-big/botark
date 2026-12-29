import { useMemo } from 'react'
import type { HubAuthParams } from './hubClient'
import type { HubServerProfile, PairedAccountSession } from '@/store/hubConnectionStore'
import { desktopCopy } from '@/lib/desktopCopy'

type Profile = Pick<HubServerProfile, 'hubId' | 'connectionState'>

export function hubSessionLabel(profile: Profile | null, signedIn: boolean, wsStatus: string) {
  if (!profile?.hubId) return desktopCopy('仅本机模式', 'Local-only mode')
  if (profile.connectionState === 'revoked' || wsStatus === 'revoked')
    return desktopCopy('授权已失效，需重新登录', 'Authorization expired. Sign in again.')
  if (!signedIn) return desktopCopy('仅本机模式', 'Local-only mode')
  if (profile.connectionState === 'reauth_required')
    return desktopCopy('需要重新登录', 'Sign in again')
  if (wsStatus === 'reconnecting') return desktopCopy('服务器重连中', 'Reconnecting to server')
  if (profile.connectionState !== 'connected')
    return desktopCopy('连接暂时中断', 'Connection interrupted')
  return null
}

export function useStableHubAuth(
  profile: HubServerProfile | null,
  session: PairedAccountSession | null,
  override?: HubAuthParams | null
): HubAuthParams | null {
  const source = override !== undefined ? override : profile && session ? {
    endpointUrl: profile.endpointUrl,
    accessToken: session.accessToken,
    clockOffsetMs: profile.clockOffsetMs,
    hubId: profile.hubId ?? undefined,
    accountId: session.accountId
  } : null
  const { endpointUrl, accessToken, clockOffsetMs, hubId, accountId } = source ?? {}
  return useMemo(() => endpointUrl && accessToken !== undefined && clockOffsetMs !== undefined
    ? { endpointUrl, accessToken, clockOffsetMs, hubId, accountId }
    : null, [endpointUrl, accessToken, clockOffsetMs, hubId, accountId])
}
