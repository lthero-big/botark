import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BoardroomPrototypeApp } from './BoardroomPrototypeApp'
import { createInitialBoardroomState } from './mockData'
import { selectConversation, setMobileTab } from './boardroomStore'

describe('BoardroomPrototypeApp render & accessibility smoke checks', () => {
  it('renders mandatory prototype disclaimer banner, unified inbox, and accessible mobile nav landmarks', () => {
    const html = renderToStaticMarkup(createElement(BoardroomPrototypeApp, {}))
    expect(html).toContain('RHEA-616 原型')
    expect(html).toContain('虚拟合成数据（未接入真实模型或网络）')
    expect(html).toContain('aria-label="统一会话列表"')
    expect(html).toContain('aria-label="移动端主导航"')
    expect(html).toContain('BotArk 移动端与 Hub 董事会')
    expect(html).toContain('Dot · 主力助理')
    expect(html).toContain('Hub-Alpha')
  })

  it('renders mobile chat view with Telegram pinned banner, Forum Topics, quote jump, branch button, and Multica card', () => {
    const state = selectConversation(createInitialBoardroomState(), 'conv-boardroom-hub')
    const html = renderToStaticMarkup(
      createElement(BoardroomPrototypeApp, {
        initialState: state,
        initialPreviewMode: 'mobile-frame'
      })
    )
    expect(html).toContain('置顶消息')
    expect(html).toContain('#移动端体验')
    expect(html).toContain('#离线与同步边界')
    expect(html).toContain('查看树状分支')
    expect(html).toContain('审阅决策稿 v2')
    expect(html).toContain('RHEA-612')
    expect(html).toContain('前往 Multica')
  })

  it('renders Dot DM with parallel DelegationCard and explicit Gemini approval gate', () => {
    const state = selectConversation(createInitialBoardroomState(), 'conv-dm-dot')
    const html = renderToStaticMarkup(
      createElement(BoardroomPrototypeApp, {
        initialState: state,
        initialPreviewMode: 'mobile-frame'
      })
    )
    expect(html).toContain('跨 Bot 独立委派 · Dot 发起')
    expect(html).toContain('req_9821_parallel')
    expect(html).toContain('发送前需人工审批确认')
    expect(html).toContain('批准发送（最小授权）')
  })

  it('renders Bot Friends Directory with same-name account disambiguation and switch roles', () => {
    const state = setMobileTab(createInitialBoardroomState(), 'contacts')
    const html = renderToStaticMarkup(
      createElement(BoardroomPrototypeApp, {
        initialState: state,
        initialPreviewMode: 'mobile-frame'
      })
    )
    expect(html).toContain('Bot 好友通讯录')
    expect(html).toContain('@grok-main (研究号)')
    expect(html).toContain('@grok-sandbox (备用号)')
    expect(html).toContain('role="switch"')
  })

  it('renders Progress hub, open Decision Brief sheet, Thread Branch drawer, and Continuity sheet cleanly', () => {
    const base = createInitialBoardroomState()
    const html = renderToStaticMarkup(
      createElement(BoardroomPrototypeApp, {
        initialState: {
          ...base,
          activeBranchId: 'branch-mobile-nav',
          activeDecisionBriefId: 'brief-mobile-hub-v2',
          handoffSheetOpen: true
        },
        initialTheme: 'dark'
      })
    )
    expect(html).toContain('树状讨论分支（Reddit 对标）')
    expect(html).toContain('董事会决策稿（单一需求源）')
    expect(html).toContain('确认隐私边界')
    expect(html).toContain('Hub 切换 · 更新安全 · 跨端衔接')
    expect(html).toContain('Hub-Alpha · 自建主域')
    expect(html).toContain('Hub-Beta · 隔离测试域')
  })
})
