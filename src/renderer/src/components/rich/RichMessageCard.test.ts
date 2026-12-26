import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LONG_MESSAGE_POLICY,
  LongMessageReadingStore,
  mapApprovalToEnvelope,
  mapDsBotSecretRequestToEnvelope,
  mapLegacyWidgetToEnvelope
} from '@shared/richMessage'
import { LongMessageInlineView } from './LongMessageInlineView'
import { RichMessageCard } from './RichMessageCard'

const REALISTIC_LONG_NEWS_MARKDOWN = `# 每日科技与 AI 早报 · 2026-12-26

## 一、核心动态速览

今天重点关注跨端 Agent 协作架构与端侧安全治理：多家团队正在将长文阅读回归「聊天气泡内默认全文流式展开」，避免用户反复跳出对话流打断思路，同时保留可选的 Canvas 沉浸分栏能力。参考公开文档 [BotArk Architecture](https://botark.space/docs) 与恶意链接测试 [Click Trap](javascript:alert(1))。

## 二、多平台能力对比表

| Provider | 原生选项回传 | 原生审批回传 | 降级与逃生通道 |
| --- | --- | --- | --- |
| Meta Muse | widgets.state.set | egress.approval.decide | 应用内隔离 WebSessionPane |
| Grok Bot | answerMessagingCard / respondWidget | grokApprovalRpcRequest | 官方原生网页链接 |
| ChatGPT / Dot | 暂不支持（不伪造文本） | 暂不支持 | 应用内隔离 WebSessionPane |

## 三、架构代码片段

\`\`\`ts
export function routeKey(hubId: string, providerId: string, accountId: string, botId: string) {
  return \`\${hubId}::\${providerId}::\${accountId}::\${botId}\`
}
\`\`\`

- 列表项一：默认内联全文展开，不强制折叠到 340px。
- 列表项二：保留可选「在 Canvas 查看」入口与原生网页入口。
- 列表项三：支持全局或会话级折叠阈值与二次进入状态恢复。
`

describe('RichMessageCard desktop & 375/390px mobile rendering (RHEA-631)', () => {
  it('renders AC-8A duplicate-name multi-account Grok bots with distinct 4-tuple route keys, aliases, workspace mode, and Hub tags', () => {
    const envA = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'news_opt',
        widgetSource: 'grok-card',
        options: ['深度解读', '只看摘要']
      },
      {
        hubId: 'hub_prod',
        accountId: 'acc_grok_a',
        botId: 'bot_news_a',
        platformId: 'grok',
        conversationId: 'conv_news',
        messageId: 'msg_1',
        botIdentity: {
          botDisplayName: '每日新闻推荐',
          accountAlias: '工作号 A',
          accountHandle: '@work_a',
          providerLabel: 'Grok Bot',
          hubLabel: 'Prod Hub',
          workspaceMode: 'shared_workspace',
          workspaceId: 'ws_team',
          isDuplicateName: true
        }
      }
    )

    const envB = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'news_opt',
        widgetSource: 'grok-card',
        options: ['深度解读', '只看摘要']
      },
      {
        hubId: 'hub_prod',
        accountId: 'acc_grok_b',
        botId: 'bot_news_b',
        platformId: 'grok',
        conversationId: 'conv_news',
        messageId: 'msg_1',
        botIdentity: {
          botDisplayName: '每日新闻推荐',
          accountAlias: '个人隔离号 B',
          accountHandle: '@private_b',
          providerLabel: 'Grok Bot',
          hubLabel: 'Prod Hub',
          workspaceMode: 'isolated_account',
          isDuplicateName: true
        }
      }
    )

    const htmlA = renderToStaticMarkup(
      createElement(RichMessageCard, { envelope: envA, viewport: 'desktop' })
    )
    const htmlB = renderToStaticMarkup(
      createElement(RichMessageCard, { envelope: envB, viewport: 'mobile' })
    )

    expect(htmlA).toContain('data-route-key="hub_prod::grok::acc_grok_a::bot_news_a"')
    expect(htmlA).toContain('工作号 A')
    expect(htmlA).toContain('共享协作空间')
    expect(htmlA).toContain('Hub: Prod Hub')
    expect(htmlA).toContain('深度解读')

    expect(htmlB).toContain('data-route-key="hub_prod::grok::acc_grok_b::bot_news_b"')
    expect(htmlB).toContain('个人隔离号 B')
    expect(htmlB).toContain('隔离账号')
    // 375/390px mobile touch target sizing
    expect(htmlB).toContain('data-viewport="mobile"')
    expect(htmlB).toContain('min-h-[44px]')
  })

  it('renders approval, secret form, session handoff, and safe unknown degradation with one-click native link', () => {
    const approvalEnv = mapApprovalToEnvelope(
      {
        id: 'apr_1',
        status: 'pending',
        title: 'Allow Muse to connect to github.com?',
        host: 'github.com',
        decisionOptionDetails: [
          { kind: 'allow_once', label: '仅本次允许' },
          { kind: 'allow_always', label: '始终允许', scope: 'destination_domain' },
          { kind: 'deny', label: '拒绝' }
        ]
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_muse',
        botId: 'bot_muse',
        platformId: 'meta-muse',
        conversationId: 'conv_1',
        messageId: 'msg_a'
      }
    )

    const approvalHtml = renderToStaticMarkup(
      createElement(RichMessageCard, { envelope: approvalEnv, viewport: 'mobile' })
    )
    expect(approvalHtml).toContain('role="alertdialog"')
    expect(approvalHtml).toContain('Allow Muse to connect to github.com?')
    expect(approvalHtml).toContain('仅本次允许')
    expect(approvalHtml).toContain('始终允许')
    expect(approvalHtml).toContain('data-open-native-session')

    const secretEnv = mapDsBotSecretRequestToEnvelope(
      {
        id: 'sec_2',
        name: 'GITHUB_TOKEN',
        botName: 'Deploy Bot',
        purpose: 'Create PR comment',
        kind: 'fill',
        delivery: 'vault',
        status: 'pending'
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_ds',
        botId: 'bot_ds',
        platformId: 'ds-bot',
        conversationId: 'conv_ds',
        messageId: 'msg_ds'
      }
    )
    const secretHtml = renderToStaticMarkup(createElement(RichMessageCard, { envelope: secretEnv }))
    expect(secretHtml).toContain('type="password"')
    expect(secretHtml).toContain('GITHUB_TOKEN')
    expect(secretHtml).toContain('Secret Vault')

    const unknownEnv = mapLegacyWidgetToEnvelope(
      {
        kind: 'private_chatgpt_canvas_v3',
        widgetId: 'unk_1',
        title: 'Unsupported Canvas'
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_dot',
        botId: 'bot_dot',
        platformId: 'dot',
        conversationId: 'conv_dot',
        messageId: 'msg_dot'
      }
    )
    const unknownHtml = renderToStaticMarkup(createElement(RichMessageCard, { envelope: unknownEnv }))
    expect(unknownHtml).toContain('data-rich-fallback="safe_card_with_native_link"')
    expect(unknownHtml).toContain('private_chatgpt_canvas_v3')
    expect(unknownHtml).toContain('在应用内打开原生会话')
  })

  it('renders offline_pending draft controls (edit/revoke), responded summary, and expired state cleanly', () => {
    const base = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'opt_state',
        options: ['确认方案', '重新评估']
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_m',
        botId: 'bot_m',
        platformId: 'meta-muse',
        conversationId: 'conv_1',
        messageId: 'msg_1'
      }
    )

    const offlineHtml = renderToStaticMarkup(
      createElement(RichMessageCard, {
        envelope: { ...base, state: 'offline_pending', selectedSummary: '确认方案' },
        pendingDraftId: 'draft_1',
        onEditOfflineDraft: vi.fn(),
        onRevokeOfflineDraft: vi.fn()
      })
    )
    expect(offlineHtml).toContain('data-offline-draft-bar')
    expect(offlineHtml).toContain('离线待发送：确认方案')
    expect(offlineHtml).toContain('编辑')
    expect(offlineHtml).toContain('撤销未发项')

    const respondedHtml = renderToStaticMarkup(
      createElement(RichMessageCard, {
        envelope: {
          ...base,
          state: 'responded',
          selectedSummary: '确认方案',
          respondedByDeviceId: 'ios_16_pro'
        }
      })
    )
    expect(respondedHtml).toContain('已同步回传：确认方案')
    expect(respondedHtml).toContain('ios_16_pro')

    const expiredHtml = renderToStaticMarkup(
      createElement(RichMessageCard, {
        envelope: { ...base, state: 'expired' }
      })
    )
    expect(expiredHtml).toContain('data-rich-state="expired"')
    expect(expiredHtml).toContain('已过期')
  })

  it('blocks unsanitized javascript: URLs in artifact items and nativeFallback at the UI layer', () => {
    const dirtyEnv = {
      schemaVersion: '1.0' as const,
      envelopeId: 'rm_dirty_url',
      hubId: 'hub_1',
      providerId: 'meta-muse' as const,
      accountId: 'acc_m',
      botId: 'bot_m',
      platformId: 'meta-muse' as const,
      conversationId: 'conv_1',
      messageId: 'msg_dirty',
      version: 1,
      state: 'active' as const,
      createdAtMs: 1,
      updatedAtMs: 1,
      rawPayloadRef: { provider: 'meta-muse' as const, nativeKind: 'shopping_results' },
      nativeFallback: {
        url: 'javascript:alert(99)',
        label: '恶意原生跳转',
        openMode: 'external_https' as const,
        reason: 'test'
      },
      component: {
        kind: 'artifact_card' as const,
        artifactKind: 'shopping_readonly' as const,
        title: 'Untrusted Card',
        dispatchMode: 'display_only' as const,
        items: [
          { itemId: 'i1', title: 'Evil Link', url: 'javascript:alert(1)' },
          { itemId: 'i2', title: 'Safe Link', url: 'https://botark.space/safe' }
        ]
      }
    }

    const html = renderToStaticMarkup(createElement(RichMessageCard, { envelope: dirtyEnv }))
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('data-blocked-unsafe-url')
    expect(html).toContain('data-blocked-unsafe-native-fallback')
    expect(html).toContain('href="https://botark.space/safe"')
  })
})

describe('AC-8B: LongMessageInlineView default full inline expansion, optional Canvas & privacy/media safety', () => {
  it('expands full long Markdown news inline by default alongside rich cards, blocks unsafe links & unauthorized external images, and keeps optional Canvas button', () => {
    const route = {
      hubId: 'hub_prod',
      providerId: 'grok' as const,
      accountId: 'acc_grok_a',
      botId: 'bot_news_a'
    }
    const richCard = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'follow_up_1',
        widgetSource: 'grok-card',
        options: ['展开第二条财报', '生成执行待办']
      },
      {
        hubId: route.hubId,
        accountId: route.accountId,
        botId: route.botId,
        platformId: route.providerId,
        conversationId: 'conv_news',
        messageId: 'msg_long_1'
      }
    )

    const html = renderToStaticMarkup(
      createElement(LongMessageInlineView, {
        route,
        conversationId: 'conv_news',
        messageId: 'msg_long_1',
        markdown: REALISTIC_LONG_NEWS_MARKDOWN,
        viewport: 'mobile',
        policy: DEFAULT_LONG_MESSAGE_POLICY,
        botIdentity: {
          botDisplayName: '每日新闻推荐',
          accountAlias: '工作号 A',
          providerLabel: 'Grok Bot',
          workspaceMode: 'shared_workspace',
          isDuplicateName: true
        },
        externalAttachments: [
          {
            id: 'att_ext_1',
            name: 'remote-banner.png',
            url: 'https://cdn.example.com/banner.png',
            kind: 'image',
            sizeLabel: '420 KB',
            authorized: false
          }
        ],
        richEnvelopes: [richCard],
        onOpenCanvas: vi.fn()
      })
    )

    // Default FULL inline expansion (NOT collapsed to 340px)
    expect(html).toContain('data-expanded="true"')
    expect(html).toContain('data-full-inline-body')
    expect(html).not.toContain('data-collapsed-preview')
    // Full structured content rendered inline: headings, table, code block, list
    expect(html).toContain('每日科技与 AI 早报')
    expect(html).toContain('<table')
    expect(html).toContain('widgets.state.set')
    expect(html).toContain('export function routeKey')
    // Safe https link allowed; javascript: link stripped to inert span
    expect(html).toContain('href="https://botark.space/docs"')
    expect(html).not.toContain('javascript:alert(1)')
    // Unauthorized external media NOT auto-loaded
    expect(html).toContain('data-external-attachment="att_ext_1"')
    expect(html).toContain('data-auto-loaded="false"')
    expect(html).toContain('默认不自动加载未授权外部附件/图片')
    // Optional Canvas button retained (never forced, never deleted)
    expect(html).toContain('data-optional-canvas-btn')
    expect(html).toContain('在 Canvas 查看')
    // Coexisting rich interactive card rendered cleanly below
    expect(html).toContain('data-coexisting-rich-cards')
    expect(html).toContain('展开第二条财报')
  })

  it('respects privacy shield and persisted threshold/anchor state across re-entry', () => {
    const store = new LongMessageReadingStore()
    const route = {
      hubId: 'hub_prod',
      providerId: 'meta-muse' as const,
      accountId: 'acc_muse_1',
      botId: 'bot_muse_1'
    }
    store.setConversationPolicy(route, 'conv_p', {
      mode: 'threshold',
      autoCollapseThresholdChars: 200
    })
    store.saveScrollAnchor(route, 'conv_p', 'msg_p1', { scrollAnchorId: 'sec-2-二多平台能力对比表' })

    const collapsedHtml = renderToStaticMarkup(
      createElement(LongMessageInlineView, {
        route,
        conversationId: 'conv_p',
        messageId: 'msg_p1',
        markdown: REALISTIC_LONG_NEWS_MARKDOWN,
        readingStore: store
      })
    )
    expect(collapsedHtml).toContain('data-expanded="false"')
    expect(collapsedHtml).toContain('data-collapsed-preview')
    expect(collapsedHtml).toContain('data-scroll-anchor="sec-2-二多平台能力对比表"')

    // Private content shielded by default until explicit user reveal
    const privateHtml = renderToStaticMarkup(
      createElement(LongMessageInlineView, {
        route,
        conversationId: 'conv_p',
        messageId: 'msg_priv',
        markdown: 'Confidential billing statement',
        containsPrivateContent: true,
        readingStore: store
      })
    )
    expect(privateHtml).toContain('data-privacy-shield')
    expect(privateHtml).not.toContain('Confidential billing statement')
  })

  it('renders real <img> / <a> ONLY when external media is explicitly authorized, and highlights ALL search matches in one paragraph', () => {
    const route = {
      hubId: 'hub_prod',
      providerId: 'grok' as const,
      accountId: 'acc_grok_a',
      botId: 'bot_news_a'
    }
    const repeatedParagraph =
      'BotArk 支持跨端阅读；在 BotArk 聊天流中，BotArk 默认全文展开长消息。'

    // 1. Default policy: external image NOT rendered even if `authorized: true` unless policy/user allows
    const defaultHtml = renderToStaticMarkup(
      createElement(LongMessageInlineView, {
        route,
        conversationId: 'conv_m',
        messageId: 'msg_m1',
        markdown: repeatedParagraph,
        initialSearchQuery: 'BotArk',
        externalAttachments: [
          {
            id: 'img_1',
            name: 'chart.png',
            url: 'https://cdn.example.com/chart.png',
            kind: 'image',
            authorized: true
          }
        ]
      })
    )
    expect(defaultHtml).toContain('data-auto-loaded="false"')
    expect(defaultHtml).not.toContain('<img ')
    // All 3 occurrences of "BotArk" highlighted in the same paragraph!
    const markCount = (defaultHtml.match(/data-search-hit/g) ?? []).length
    expect(markCount).toBe(3)
    expect(defaultHtml).toContain('3 处匹配')

    // 2. Explicitly authorized policy: renders controlled <img> with lazy + no-referrer and safe file <a>
    const authorizedHtml = renderToStaticMarkup(
      createElement(LongMessageInlineView, {
        route,
        conversationId: 'conv_m',
        messageId: 'msg_m2',
        markdown: repeatedParagraph,
        policy: { ...DEFAULT_LONG_MESSAGE_POLICY, autoLoadAuthorizedExternalMedia: true },
        externalAttachments: [
          {
            id: 'img_2',
            name: 'chart.png',
            url: 'https://cdn.example.com/chart.png',
            kind: 'image',
            authorized: true
          },
          {
            id: 'file_2',
            name: 'report.pdf',
            url: 'https://cdn.example.com/report.pdf',
            kind: 'file',
            authorized: true
          }
        ]
      })
    )
    expect(authorizedHtml).toContain('data-auto-loaded="true"')
    expect(authorizedHtml).toContain('data-authorized-external-image')
    expect(authorizedHtml).toContain('src="https://cdn.example.com/chart.png"')
    expect(authorizedHtml).toContain('loading="lazy"')
    expect(authorizedHtml).toContain('referrerPolicy="no-referrer"')
    expect(authorizedHtml).toContain('data-authorized-external-file')
    expect(authorizedHtml).toContain('href="https://cdn.example.com/report.pdf"')
  })
})
