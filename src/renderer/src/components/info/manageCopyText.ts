import { desktopCopy } from '@/lib/desktopCopy'
import type { ManageCopyView } from '@/services/manageCopyViewer'
import { usePrefsStore } from '@/store/prefsStore'
import type { ManageDataType } from '@shared/manageSync'

export interface ManageMessage {
  readonly tone: 'info' | 'warning'
  readonly text: string
  readonly retry?: boolean
}

export const manageTypeLabel = (type: ManageDataType): string =>
  type === 'tasks' ? desktopCopy('任务', 'Tasks') : desktopCopy('自动化', 'Automations')

export function manageTime(atMs: number): string {
  const { locale } = usePrefsStore.getState()
  return new Date(atMs).toLocaleString(locale === 'zh' ? 'zh-CN' : locale, {
    month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  })
}

/** Why there is nothing to show at all, or undefined if the sections speak for themselves. */
export function manageAccessMessage(view: ManageCopyView): ManageMessage | undefined {
  const { access, node } = view
  if (access === 'granted') return undefined
  if (access === 'loading') return { tone: 'info', text: desktopCopy('正在加载…', 'Loading…') }
  if (access === 'awaiting_confirmation') {
    return { tone: 'warning', text: desktopCopy(
      '服务器刚重启，等待管理员确认后恢复显示。聊天不受影响。',
      'The server just restarted. This returns once an administrator confirms. Chat is not affected.') }
  }
  if (access === 'locked') {
    return { tone: 'warning', text: desktopCopy(
      '服务器恢复过数据。请在 Mac 上重新登录并确认授权。',
      'The server was restored from a backup. Sign in again on the Mac and confirm the permission.') }
  }
  if (access === 'unconfirmed') {
    return { tone: 'warning', retry: true, text: desktopCopy(
      '暂时连不上服务器，无法确认这台设备是否仍被允许，内容已隐藏。连上后会自动恢复。',
      'The server cannot be reached to confirm that this device is still allowed, so the content is hidden. It returns once connected.') }
  }
  if (access === 'unavailable') {
    return { tone: 'info', text: desktopCopy('这台服务器没有开启此功能。', 'This server does not offer this feature.') }
  }
  if (node && node.platform !== 'mac') {
    return { tone: 'info', text: desktopCopy(
      '目前只支持在 Mac 上运行的 Bot。', 'Only bots that run on a Mac are supported for now.') }
  }
  if (node && !node.macLogin) {
    return { tone: 'warning', text: desktopCopy(
      '请在 Mac 上重新登录 BotArk，然后再开启。这台 Mac 的登录记录来自旧版本。',
      'Sign in to BotArk again on the Mac, then turn this on. Its login was recorded by an older version.') }
  }
  if (node?.supported === false) {
    return { tone: 'warning', text: desktopCopy(
      '请更新 Mac 上的 BotArk 后使用。', 'Update BotArk on the Mac to use this.') }
  }
  if (access === 'not_granted') {
    return { tone: 'info', text: desktopCopy(
      '这台设备还没有获得允许，请在 Mac 上开启。', 'This device is not allowed yet. Turn it on from the Mac.') }
  }
  return { tone: 'info', text: desktopCopy(
    '还没有开启。请在 Mac 上打开这个 Bot 的详情，选择允许查看的设备。',
    'Not turned on. On the Mac, open the details of this bot and choose which devices may look.') }
}

/** The line above a list. */
export function manageSectionMessage(view: ManageCopyView, type: ManageDataType): ManageMessage {
  const section = view.sections[type]
  const online = view.node?.online === true
  const time = section?.updatedAtMs === undefined ? undefined : manageTime(section.updatedAtMs)
  if (view.node && !view.node.macLogin) {
    return { tone: 'warning', text: desktopCopy(
      '请在 Mac 上重新登录 BotArk，之后才会继续更新。', 'Sign in to BotArk again on the Mac to receive updates.') }
  }
  if (section?.unreadable) {
    return { tone: 'warning', text: section.content
      ? desktopCopy('新内容的格式无法识别，下面是之前的内容。请刷新网页。', 'The new content has an unknown format. Showing what was here before. Reload the page.')
      : desktopCopy('内容的格式无法识别，请刷新网页。', 'The content has an unknown format. Reload the page.') }
  }
  if (section?.refreshing && online) {
    return { tone: 'info', text: time
      ? desktopCopy('正在更新', 'Updating')
      : desktopCopy('正在从 Mac 读取…', 'Reading from the Mac…') }
  }
  if (section?.failure && online) {
    const why = section.failure === 'login_required'
      ? desktopCopy('Mac 上的 Grok 需要重新登录。', 'Grok needs a new sign-in on the Mac. ')
      : section.failure === 'format_unknown'
        ? desktopCopy('Grok 返回的内容无法识别。', 'Grok answered in an unknown format. ')
        : section.failure === 'withheld'
          ? desktopCopy('新内容里疑似有密钥，没有上传。', 'The new content seems to contain a secret and was not uploaded. ')
          : ''
    return { tone: 'warning', retry: true, text: why + (time
      ? desktopCopy('更新失败，下面是 {0} 的内容。', 'Update failed. Showing the content from {0}.', [time])
      : desktopCopy('更新失败，还没有可以显示的内容。', 'Update failed. There is nothing to show yet.')) }
  }
  if (!online) {
    return time
      ? { tone: 'warning', text: desktopCopy(
          'Mac 离线 · 最后更新 {0}。可以查看，暂时不能修改。', 'Mac offline · last updated {0}. You can look but not change anything.', [time]) }
      : { tone: 'info', text: desktopCopy(
          '还没有同步过。打开 Mac 上的 BotArk 后会显示。', 'Nothing synced yet. It appears once BotArk is open on the Mac.') }
  }
  return time
    ? { tone: 'info', text: desktopCopy('最后更新 {0} · 仅供查看', 'Last updated {0} · view only', [time]) }
    : { tone: 'info', retry: true, text: desktopCopy('还没有同步过。', 'Nothing synced yet.') }
}
