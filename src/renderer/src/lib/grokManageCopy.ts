import type { GrokListResult } from '@shared/grokLists'
import type { GrokManageCode, GrokManageResponse } from '@shared/grokManage'
import { desktopCopy } from './desktopCopy'

/** Why a list is not shown in full; undefined when it was read completely (or is really empty). */
export function grokListNotice(result: GrokListResult<unknown> | undefined): string | undefined {
  if (!result || result.state === 'empty') return undefined
  if (result.state === 'failed') return desktopCopy('读取失败，请稍后刷新重试', 'Couldn’t load this list. Refresh to try again.')
  if (result.state === 'format_unknown') return desktopCopy('平台返回的格式无法识别，内容未显示', 'Unrecognized response format. Nothing is shown.')
  return result.incomplete ? desktopCopy('列表不完整，部分内容未显示', 'This list is incomplete. Some items are not shown.') : undefined
}

function notSentReason(code: GrokManageCode): string {
  switch (code) {
    case 'writes_disabled':
      return desktopCopy('修改功能尚未开放', 'Changes are not enabled yet')
    case 'login_required':
      return desktopCopy('请重新登录 Grok 账号后再操作', 'Sign in to Grok again first')
    case 'account_changed':
      return desktopCopy('账号登录状态已变化', 'The account sign-in changed')
    case 'proxy_unresolved':
      return desktopCopy('无法确认代理设置，请检查代理', 'Couldn’t confirm the proxy settings')
    case 'value_changed':
      return desktopCopy('内容已在别处改动，请核对后重试', 'It was changed elsewhere. Review and try again')
    case 'target_locked':
      return desktopCopy('上一次修改的结果仍未确认', 'The previous change is still unconfirmed')
    case 'target_not_found':
    case 'target_ambiguous':
    case 'target_id_conflict':
    case 'target_state_unknown':
    case 'list_incomplete':
    case 'list_format_unknown':
      return desktopCopy('无法准确识别要修改的项目', 'Couldn’t identify exactly which item to change')
    case 'journal_unavailable':
    case 'journal_full':
      return desktopCopy('无法保存本机操作记录', 'Couldn’t save the local operation record')
    default:
      return desktopCopy('请检查网络后重试', 'Check your network and try again')
  }
}

/** Undefined for a plain success. */
export function grokManageNotice(response: GrokManageResponse): string | undefined {
  switch (response.outcome) {
    case 'not_sent':
      return desktopCopy('未发送：{0}', 'Not sent: {0}', [notSentReason(response.code)])
    case 'rejected':
      return response.code === 'platform_login_required'
        ? desktopCopy('Grok 要求重新登录，本次修改未生效', 'Grok requires you to sign in again. Nothing was changed.')
        : desktopCopy('Grok 拒绝了这次修改', 'Grok rejected this change.')
    case 'already_in_state':
      return desktopCopy('当前已是该状态，没有重复发送', 'Already in this state. Nothing was sent.')
    case 'unknown':
      return response.code === 'target_state_reached'
        ? desktopCopy('当前已是目标状态，但无法确认是否由本次修改产生', 'It is now in the requested state, but we can’t confirm this change caused it.')
        : desktopCopy('结果未知：请求可能已生效。系统不会自动重发，请稍后刷新核对', 'Result unknown: the change may have been applied. It won’t be resent. Refresh later to check.')
    default:
      return undefined
  }
}
