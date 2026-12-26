import { testDoc, clickNode, findAll } from './_stage4aTestDom'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  detectSensitiveContent,
  estimateReadingMetrics,
  extractMarkdownHeadings,
  isAuthorizedMediaSource,
  resolveLongMessageDisplayState
} from '@/lib/longMessageReading'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import type { Bot, ChatMessage } from '@/types'
import { MediaPreview } from './MediaPreview'
import { MessageBubble } from './MessageBubble'

const LONG_NEWS_ARTICLE = [
  '# 每日科技与 AI 晨报（脱敏样例 · 2026-12-26）',
  '',
  '本篇晨报汇总过去 24 小时全球 AI 基础设施、终端协作与开放协议关键进展，所有账号与内部链接均已脱敏。',
  '',
  '## 一、核心要闻速览',
  '',
  '1. **跨设备统一入口成为多 Agent 协作标配**：桌面端与移动端正从“局域网镜像”演进为独立 Hub + 增量事件同步架构，确保桌面离线时云端 Agent 仍可直接响应。',
  '2. **长文内联阅读体验回归主流**：长新闻、研究摘要与代码评审默认在对话流内完整展开，减少强行跳转侧栏画布带来的阅读割裂感。',
  '',
  '## 二、关键指标与对比',
  '',
  '| 维度 | 旧版默认折叠卡片 | 新版内联全文阅读（可选 Canvas） |',
  '| :--- | :--- | :--- |',
  '| 默认展示 | 340px 截断 + 强推右侧画布 | 聊天流内完整内联展开，Canvas 按需点击 |',
  '| 标题导航 | 无 | 2 个及以上标题自动提供可折叠目录跳转 |',
  '| 安全门禁 | 外链图片直出 | 未授权外链拦截，疑似私钥/令牌默认保护折叠 |',
  '',
  '## 三、协议示例片段',
  '',
  '```ts',
  'export interface BotRouteTuple {',
  '  hubId: string',
  '  providerId: string',
  '  accountId: string',
  '  botId: string',
  '}',
  '```',
  '',
  '## 四、后续观察要点',
  '',
  '针对多账号重名 Bot（例如研发账号与个人账号同时拥有“每日新闻推荐”），前端展示层统一依据四元组稳定键区分来源、别名与隔离模式，杜绝按名称合并或误投递。' +
    ' 同时保持旧版 v0.27.0 全部 Provider 面板、资料库、沙盒、任务与原生网页会话入口完整可用。'.repeat(6)
].join('\n')

function sampleBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot_news_1',
    name: '每日新闻推荐',
    emoji: '📰',
    description: 'Daily tech digest',
    platformId: 'grok',
    groupId: 'grp_default',
    accountIds: ['acc_grok_1'],
    activeAccountId: 'acc_grok_1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function sampleMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg_long_1',
    botId: 'bot_news_1',
    accountId: 'acc_grok_1',
    role: 'bot',
    text: LONG_NEWS_ARTICLE,
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

let activeRoots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(element: ReactElement) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(element)
  })
  const entry = { root, container }
  activeRoots.push(entry)
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount()
      })
      container.parentNode?.removeChild(container)
      activeRoots = activeRoots.filter((item) => item !== entry)
    }
  }
}

describe('AC-8B long-message default inline expansion, preferences, and security gates', () => {
  const originalLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'zh' })
    useReadingPrefsStore.getState().resetReadingPrefs()
    useAccountIdentityStore.getState().resetAccountIdentities()
    useBotStore.setState({
      bots: [sampleBot()],
      accounts: {
        acc_grok_1: {
          id: 'acc_grok_1',
          platformId: 'grok',
          displayName: 'Grok Work',
          handle: '@work-grok',
          status: 'online'
        }
      },
      activeDocument: null
    })
  })

  afterEach(() => {
    for (const entry of activeRoots) {
      act(() => {
        entry.root.unmount()
      })
      entry.container.parentNode?.removeChild(entry.container)
    }
    activeRoots = []
    usePrefsStore.setState({ locale: originalLocale })
    useReadingPrefsStore.getState().resetReadingPrefs()
  })

  it('expands long markdown articles inline by default, shows headings TOC, and opens Canvas only on explicit click', () => {
    const metrics = estimateReadingMetrics(LONG_NEWS_ARTICLE)
    expect(metrics.isLongStructured).toBe(true)
    expect(extractMarkdownHeadings(LONG_NEWS_ARTICLE).length).toBeGreaterThanOrEqual(4)

    const { container } = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage(),
        isFirstInRun: true,
        isLastInRun: true
      })
    )

    const card = findAll(container, (n) => n.getAttribute('data-long-message-state') !== null)[0]
    expect(card?.getAttribute('data-long-message-state')).toBe('expanded')
    expect(card?.getAttribute('data-long-message-reason')).toBe('default_inline')
    expect(container.textContent).toContain('每日科技与 AI 晨报')
    expect(container.textContent).toContain('目录 (5)')
    expect(findAll(container, (n) => n.getAttribute('data-heading-anchor') !== null).length).toBeGreaterThanOrEqual(4)
    expect(useBotStore.getState().activeDocument).toBeNull()

    // Click optional Canvas button — only then does activeDocument open
    const canvasBtn = findAll(container, (n) => n.getAttribute('data-action') === 'open-optional-canvas')[0]
    expect(canvasBtn).toBeDefined()
    act(() => {
      clickNode(canvasBtn)
    })
    expect(useBotStore.getState().activeDocument?.title).toContain('每日科技与 AI 晨报')
  })

  it('respects global auto-collapse, streaming override, conversation prefs, and persists manual toggle across conversation re-entry', () => {
    useReadingPrefsStore.getState().setGlobalPrefs({ autoCollapseEnabled: true, autoCollapseThreshold: 600 })

    // 1. Global auto-collapse collapses long article
    const view1 = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage(),
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const card1 = findAll(view1.container, (n) => n.getAttribute('data-long-message-state') !== null)[0]
    expect(card1?.getAttribute('data-long-message-state')).toBe('collapsed')
    expect(card1?.getAttribute('data-long-message-reason')).toBe('global_auto_collapse')
    expect(view1.container.textContent).toContain('展开完整长文')
    view1.unmount()

    // 2. Streaming replies stay expanded even when global auto-collapse is on
    const viewStream = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage(),
        isFirstInRun: true,
        isLastInRun: true,
        isStreaming: true
      })
    )
    const cardStream = findAll(viewStream.container, (n) => n.getAttribute('data-long-message-state') !== null)[0]
    expect(cardStream?.getAttribute('data-long-message-state')).toBe('expanded')
    expect(cardStream?.getAttribute('data-long-message-reason')).toBe('streaming')
    viewStream.unmount()

    // 3. Conversation-level preference overrides global auto-collapse + applies reading width & font size
    useReadingPrefsStore.getState().setConversationPref('bot_news_1', {
      mode: 'always_expand',
      fontSize: 'large',
      readingWidth: 'wide'
    })
    const viewConv = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage(),
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const cardConv = findAll(viewConv.container, (n) => n.getAttribute('data-long-message-state') !== null)[0]
    expect(cardConv?.getAttribute('data-long-message-state')).toBe('expanded')
    expect(cardConv?.getAttribute('class')).toContain('max-w-[960px]')

    // 4. User manually clicks Collapse, leaves conversation (unmount), and re-enters (fresh mount)
    const toggleBtn = findAll(viewConv.container, (n) => n.getAttribute('data-action') === 'toggle-long-message')[0]
    act(() => {
      clickNode(toggleBtn)
    })
    expect(
      findAll(viewConv.container, (n) => n.getAttribute('data-long-message-state') !== null)[0]?.getAttribute('data-long-message-state')
    ).toBe('collapsed')
    viewConv.unmount()

    // Re-enter conversation — state must still be collapsed!
    const viewReenter = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage(),
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const cardReenter = findAll(viewReenter.container, (n) => n.getAttribute('data-long-message-state') !== null)[0]
    expect(cardReenter?.getAttribute('data-long-message-state')).toBe('collapsed')
    expect(cardReenter?.getAttribute('data-long-message-reason')).toBe('manual_collapsed')
  })

  it('guards sensitive credential payloads by defaulting to collapsed shield until manually confirmed', () => {
    const sensitiveDoc = [
      '# 调试配置快照',
      '',
      '以下为导出片段：',
      '```',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAnFakeSensitivePayload0123456789',
      '-----END RSA PRIVATE KEY-----',
      '```',
      '补充说明：'.repeat(80)
    ].join('\n')

    expect(detectSensitiveContent(sensitiveDoc).hasSensitive).toBe(true)
    const resolved = resolveLongMessageDisplayState({
      text: sensitiveDoc,
      globalPrefs: useReadingPrefsStore.getState().global
    })
    expect(resolved.expanded).toBe(false)
    expect(resolved.reason).toBe('sensitive_guard')

    const { container } = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage({ id: 'msg_secret_1', text: sensitiveDoc }),
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    expect(findAll(container, (n) => n.getAttribute('data-sensitive-guard') === 'true')).toHaveLength(1)
    expect(container.textContent).not.toContain('MIIEowIBAAKCAQEAnFakeSensitivePayload0123456789')

    // Explicit user click confirms expansion
    const confirmBtn = findAll(container, (n) => n.getAttribute('data-action') === 'confirm-sensitive-expand')[0]
    act(() => {
      clickNode(confirmBtn)
    })
    expect(findAll(container, (n) => n.getAttribute('data-sensitive-warning') === 'expanded')).toHaveLength(1)
    expect(container.textContent).toContain('MIIEowIBAAKCAQEAnFakeSensitivePayload0123456789')
  })

  it('blocks unauthorized external media auto-loading in Markdown and MediaPreview until explicitly authorized', () => {
    expect(isAuthorizedMediaSource('https://tracker.untrusted.example/pixel.png')).toBe(false)
    expect(isAuthorizedMediaSource('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isAuthorizedMediaSource('workspace/report/chart.png')).toBe(true)
    expect(isAuthorizedMediaSource('https://muse.ai/fs/raw/workspace/a.png')).toBe(true)

    const mdView = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage({
          id: 'msg_ext_img',
          text: '查看外链配图：![外部图片](https://tracker.untrusted.example/banner.png)'
        }),
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    expect(findAll(mdView.container, (n) => n.getAttribute('data-external-media-gate') === 'blocked')).toHaveLength(1)
    expect(findAll(mdView.container, (n) => n.tagName === 'IMG')).toHaveLength(0)

    const mediaView = mount(
      createElement(MediaPreview, {
        accountId: 'acc_grok_1',
        parts: [
          {
            kind: 'image',
            path: 'https://tracker.untrusted.example/photo.jpg',
            name: 'photo.jpg',
            mimeType: 'image/jpeg'
          },
          {
            kind: 'file',
            path: 'https://tracker.untrusted.example/demo.mp4',
            name: 'demo.mp4',
            mimeType: 'video/mp4'
          }
        ]
      })
    )
    expect(findAll(mediaView.container, (n) => n.getAttribute('data-external-media-gate') === 'blocked')).toHaveLength(2)
    expect(findAll(mediaView.container, (n) => n.tagName === 'IMG' || n.tagName === 'VIDEO')).toHaveLength(0)
  })

  it('renders embedded markdown rich widgets expanded inline by default with optional Canvas', () => {
    const { container } = mount(
      createElement(MessageBubble, {
        bot: sampleBot(),
        message: sampleMessage({
          id: 'msg_widget_md',
          text: '已生成今日研报：',
          richWidgets: [
            {
              kind: 'markdown',
              widgetId: 'w_md_1',
              title: 'AI 周报摘要',
              markdown: LONG_NEWS_ARTICLE
            }
          ]
        }),
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const widget = findAll(container, (n) => n.getAttribute('data-markdown-widget-state') !== null)[0]
    expect(widget?.getAttribute('data-markdown-widget-state')).toBe('expanded')
    expect(container.textContent).toContain('画布查看')
  })
})
