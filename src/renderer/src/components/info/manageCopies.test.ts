import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ManageCopyView, ManageCopyViewer } from '@/services/manageCopyViewer'
import { SharingView } from '@/components/grok/GrokSharingSection'
import { usePrefsStore } from '@/store/prefsStore'
import type { ManageShareState } from '@shared/manageSync'
import { ManageCopyDetail, ManageNavRows, ManageTabs } from './ManageCopies'

const originalLocale = usePrefsStore.getState().locale
beforeEach(() => usePrefsStore.setState({ locale: 'zh' }))
afterEach(() => usePrefsStore.setState({ locale: originalLocale }))

const AT = new Date(2026, 11, 31, 14, 20).getTime()
const node = { nodeId: 'n', platform: 'mac', online: true, macLogin: true, supported: true }
const content = { v: 1 as const, items: [{ title: '浇花', done: false }] }
const section = { content, updatedAtMs: AT, refreshing: false }
const viewer = {} as ManageCopyViewer

const detail = (view: ManageCopyView, onBack?: () => void): string =>
  renderToStaticMarkup(createElement(ManageCopyDetail, { view, viewer, type: 'tasks', onBack }))
const granted = (extra: object, online = true): ManageCopyView =>
  ({ access: 'granted', node: { ...node, online }, sections: { tasks: { ...section, ...extra } } })

describe('states of the page', () => {
  it.each<[string, ManageCopyView, string, boolean]>([
    ['loading', { access: 'loading', sections: {} }, '正在加载', false],
    ['updating', granted({ refreshing: true }), '正在更新', true],
    ['offline with a copy', granted({}, false), 'Mac 离线 · 最后更新 12月31日 14:20。可以查看，暂时不能修改。', true],
    ['offline before a request was answered', granted({ refreshing: true }, false), 'Mac 离线 · 最后更新 12月31日 14:20。可以查看，暂时不能修改。', true],
    ['offline without a copy', { access: 'granted', node: { ...node, online: false }, sections: { tasks: { refreshing: false } } }, '还没有同步过。打开 Mac 上的 BotArk 后会显示。', false],
    ['read failed', granted({ failure: 'read_failed' }), '更新失败，下面是 12月31日 14:20 的内容。', true],
    ['held back for a suspected secret', granted({ failure: 'withheld' }), '新内容里疑似有密钥，没有上传。更新失败，下面是 12月31日 14:20 的内容。', true],
    ['not allowed', { access: 'not_granted', node, sections: {} }, '这台设备还没有获得允许，请在 Mac 上开启。', false],
    ['not turned on', { access: 'not_shared', node, sections: {} }, '还没有开启', false],
    ['another system', { access: 'not_shared', node: { ...node, platform: 'windows', macLogin: false }, sections: {} }, '目前只支持在 Mac 上运行的 Bot', false],
    ['locked', { access: 'locked', sections: {} }, '服务器恢复过数据。请在 Mac 上重新登录并确认授权。', false],
    ['awaiting the operator', { access: 'awaiting_confirmation', sections: {} }, '服务器刚重启，等待管理员确认后恢复显示。聊天不受影响。', false],
    ['old Mac version', { access: 'not_shared', node: { ...node, supported: false }, sections: {} }, '请更新 Mac 上的 BotArk 后使用。', false],
    ['Mac recorded as linux', { access: 'not_shared', node: { ...node, macLogin: false }, sections: {} }, '请在 Mac 上重新登录 BotArk', false],
    ['no confirmation', { access: 'unconfirmed', sections: {} }, '内容已隐藏', false]
  ])('%s', (_name, view, text, shown) => {
    const html = detail(view)
    expect(html).toContain(text)
    expect(html.includes('浇花')).toBe(shown)
    expect(html).not.toContain('暂无任务')
  })

  it('says "empty" only for a list that was read and is empty', () => {
    expect(detail(granted({ content: { v: 1, items: [] } }))).toContain('暂无任务')
  })

  it('offers stopping to an allowed device and to one that is not, but no way to change entries', () => {
    expect(detail(granted({}))).toContain('停用并清除副本')
    expect(detail({ access: 'not_granted', node, sections: {} })).toContain('停用并清除副本')
    expect(detail({ access: 'locked', sections: {} })).not.toContain('停用并清除副本')
    expect(detail(granted({})).match(/<button/g)).toHaveLength(1)
  })

  it('has targets of at least 44 pixels', () => {
    const none = (): void => undefined
    const buttons = [
      renderToStaticMarkup(createElement(ManageTabs, { tab: 'tasks', onChange: none })),
      renderToStaticMarkup(createElement(ManageNavRows, { view: granted({}), onOpen: none })),
      detail(granted({ failure: 'read_failed' }), none)
    ].join('').match(/<button[^>]*>/g)!
    expect(buttons).toHaveLength(8)
    for (const button of buttons) expect(button).toMatch(/\bh-11\b|\bmin-h-1[12]\b/)
  })
})

describe('sharing on the Mac', () => {
  const none = (): void => undefined
  const html = (state: Partial<ManageShareState>): string => renderToStaticMarkup(createElement(SharingView, {
    state: { shared: false, grantees: [], pendingRevocation: false, ...state }, busy: false, onChoose: none, onStop: none
  }))

  it('is off by default', () => {
    expect(html({})).toContain('未开启')
    expect(html({})).not.toContain('停用并清除副本')
  })
  it('asks a Mac recorded as linux to log in again', () => {
    expect(html({ block: 'relogin' })).toContain('请在 Mac 上重新登录 BotArk')
    expect(html({ block: 'relogin' })).toMatch(/<button[^>]*disabled=""/)
  })
  it('asks to choose again after a change that was cut off, and keeps stopping possible without the server', () => {
    const shown = html({ shared: true, incomplete: true, grantees: [] })
    expect(shown).toContain('已允许 0 台设备')
    expect(shown).toContain('上次更改设备没有完成')
    expect(shown).toContain('更改设备…')
    expect(html({ shared: true, block: 'unavailable' })).toContain('已暂停同步')
    expect(html({ shared: true, block: 'unavailable' })).toContain('停用并清除副本')
  })
  it('says that a withdrawal has not reached the server yet', () => {
    expect(html({ pendingRevocation: true })).toContain('在那之前其他设备仍可能看到')
  })
})
