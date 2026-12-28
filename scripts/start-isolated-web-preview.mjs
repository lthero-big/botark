#!/usr/bin/env node
/**
 * Safe Isolated Local Dual-Hub Preview Launcher (Web-First P0 · RHEA-648).
 *
 * Security & isolation guarantees:
 * - Strictly binds loopback `127.0.0.1` ONLY (default ports `18741` and `18742`);
 *   refuses any non-loopback host binding.
 * - Sets `process.umask(0o077)`, stores encrypted 3-store data inside an ephemeral
 *   `0o700` temp directory with per-run AES-256-GCM keys, and destroys it on exit.
 * - Uses 100% synthetic, redacted test data (NEVER logs into real accounts).
 *
 * Usage:
 *   Terminal 1: node scripts/start-isolated-web-preview.mjs
 *   Terminal 2: npm run dev:web
 *   Browser:    http://127.0.0.1:5174
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HubStore } from '../src/main/hubPrototype/eventStore.ts'
import { StandaloneHubServer } from '../src/main/hubPrototype/httpServer.ts'
import { generateMasterKeyBase64Url } from '../src/main/hubPrototype/security.ts'

const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_PORT_A = 18741
const DEFAULT_PORT_B = 18742
const PAIRING_TTL_MS = 4 * 60 * 60 * 1000 // 4 hours for local interactive testing

const FULL_DEVICE_SCOPES = [
  'sync:read',
  'sync:write',
  'device:manage',
  'tool:invoke',
  'attachment:read'
]

function makeRedactedLongArticle() {
  return [
    '## 每日架构与模型动态简报（脱敏合成长文）',
    '',
    '本文用于验证 BotArk Web 共享客户端的长文默认内联展开、章节大纲定位、文内关键词搜索、可选 Canvas 分栏阅读以及外链媒体默认拦截能力。所有数据均为本地合成与脱敏样例。',
    '',
    '### 1. 增量同步与多 Hub 隔离实测指标',
    '',
    '在双账号并发与多服务器切换场景下，按 `(hubId, accountId)` 严格分桶后，客户端本地游标、离线待发队列与短期会话凭据均保持完全隔离：',
    '',
    '| 指标维度 | 旧版全量转发 | Hub 增量游标 + 4 元组路由 | 收益说明 |',
    '| --- | --- | --- | --- |',
    '| 10 轮群聊输入负载 | 48,200 chars | 6,410 chars | 减少重复上下文拼接 86.7% |',
    '| 同名 Bot 路由歧义率 | 存在按名称误投风险 | 0%（强制 4 元组校验） | 杜绝跨账号错发 |',
    '| 设备撤权 WS 断流时延 | 依赖轮询超时 | < 30ms（主动推送 4401） | 立即清退活跃流 |',
    '| 离线节点提示准确性 | 静默超时 | 显式 503 EXECUTION_NODE_OFFLINE | 可排队或改派云端 |',
    '',
    '### 2. 浏览器原生 WebSocket 鉴权握手示例',
    '',
    '浏览器原生 `WebSocket` API 无法自定义 `Authorization` 请求头，且协议严格禁止在 URL Query 传递令牌（RFC 6750 §2.3）。正式 Web 客户端通过一次性短期 Ticket 经由 `Sec-WebSocket-Protocol` 子协议完成鉴权：',
    '',
    '```ts',
    'const ticketRes = await authedFetch(`${baseUrl}/api/hub/v1/ws/tickets`, { method: "POST" })',
    'const ws = new WebSocket(wsUrl, ["botark-hub-v1", `botark-ticket.${ticketRes.ticket}`])',
    'ws.onmessage = (event) => {',
    '  const frame = JSON.parse(event.data)',
    '  if (frame.type === "session.revoked") handleImmediateRevocation(frame)',
    '}',
    '```',
    '',
    '### 3. 隐私边界与外链媒体默认拦截',
    '',
    '任何来自外部域名的图片或附件链接默认保持拦截状态，不会在渲染阶段自动发起第三方网络请求，防止像素追踪与 IP 泄漏。下方外链图表需经用户显式点击「信任并展开」后才可见元信息：',
    '',
    '![脱敏同步时延对比图表](https://cdn.example.invalid/botark-redacted-latency-trend.png)',
    '',
    '### 4. 下一步演进建议',
    '',
    '- 浏览器完成 Web-First 交互、视觉与安全验收后，将同一套 `src/renderer/src/` 前端打包进 Windows 桌面与移动端视图。',
    '- 保留现有 `src/shared/hub/types.ts` 与 `/api/hub/v1/*` 协议契约不变，后续平滑切换到正式 Rust Hub 后端。',
    '- 桌面本地执行节点仅暴露显式授权能力，离线时云端 Bot 仍保持随时可用。'
  ].join('\n')
}

function makeRichCardMessage(envelope) {
  return `\`\`\`botark-rich\n${JSON.stringify(envelope, null, 2)}\n\`\`\``
}

function seedHubA(store) {
  const hubId = 'hub-work-a'
  const tenantId = 'tenant-work-a'

  const workCtx = {
    tenantId,
    accountId: 'work',
    actorId: 'user-work',
    deviceId: 'seed-dev-work'
  }
  const homeCtx = {
    tenantId,
    accountId: 'home',
    actorId: 'user-home',
    deviceId: 'seed-dev-home'
  }

  // 1. Put both `work` and `home` accounts into `shared_workspace` initially
  store.setAccountCollaborationPolicy(workCtx, {
    accountId: 'work',
    accountAlias: '工作账号 work',
    providerId: 'grok',
    workspaceMode: 'shared_workspace',
    workspaceId: 'ws-boardroom-alpha',
    revision: 'rev-seed-work-1',
    idempotencyKey: 'seed-policy-work-1'
  })
  store.setAccountCollaborationPolicy(homeCtx, {
    accountId: 'home',
    accountAlias: '家庭账号 home',
    providerId: 'grok',
    workspaceMode: 'shared_workspace',
    workspaceId: 'ws-boardroom-alpha',
    revision: 'rev-seed-home-1',
    idempotencyKey: 'seed-policy-home-1'
  })

  // 2. Register dual same-name Grok bots ("每日新闻推荐") + cloud bots + offline desktop local-node bot
  const grokWorkRoute = {
    hubId,
    providerId: 'grok',
    accountId: 'work',
    botId: 'bot-grok-daily-news'
  }
  const grokHomeRoute = {
    hubId,
    providerId: 'grok',
    accountId: 'home',
    botId: 'bot-grok-daily-news'
  }
  const dotWorkRoute = {
    hubId,
    providerId: 'dot',
    accountId: 'work',
    botId: 'bot-dot-architect'
  }
  const museWorkRoute = {
    hubId,
    providerId: 'meta-muse',
    accountId: 'work',
    botId: 'bot-muse-design'
  }
  const desktopHermesRoute = {
    hubId,
    providerId: 'hermes',
    accountId: 'work',
    botId: 'bot-desktop-hermes'
  }

  store.registerBot(workCtx, {
    providerId: 'grok',
    botId: 'bot-grok-daily-news',
    displayName: '每日新闻推荐',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['search', 'analysis'],
    acceptsDelegation: true
  })
  store.registerBot(homeCtx, {
    providerId: 'grok',
    botId: 'bot-grok-daily-news',
    displayName: '每日新闻推荐',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['search', 'analysis'],
    acceptsDelegation: true
  })
  store.registerBot(workCtx, {
    providerId: 'dot',
    botId: 'bot-dot-architect',
    displayName: 'Dot 架构助手',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['coding', 'analysis'],
    acceptsDelegation: true
  })
  store.registerBot(workCtx, {
    providerId: 'meta-muse',
    botId: 'bot-muse-design',
    displayName: 'Muse 设计伙伴',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['design', 'analysis'],
    acceptsDelegation: true
  })
  store.registerBot(workCtx, {
    providerId: 'hermes',
    botId: 'bot-desktop-hermes',
    displayName: '本地 Hermes 执行节点',
    locality: 'desktop_local_node',
    executionNodeId: 'node-desktop-win',
    onlineStatus: 'offline',
    capabilities: ['execution', 'coding'],
    acceptsDelegation: true
  })

  // 3. Report offline Windows Desktop execution node
  store.reportExecutionNodeStatus(workCtx, {
    nodeId: 'node-desktop-win',
    displayName: 'Desktop',
    platform: 'windows',
    status: 'offline',
    exposedBotKeys: [`${hubId}::hermes::work::bot-desktop-hermes`],
    offlineReason: 'Windows 桌面执行节点（Desktop）当前离线或休眠，云端 Bot 仍可正常收发'
  })

  // 4. Conversation 1: Work DM with Grok "每日新闻推荐" (long article + rich interactive card + unsupported fallback)
  store.createConversation(workCtx, {
    conversationId: 'conv_dm_work_news',
    kind: 'dm',
    title: '每日新闻推荐 · 工作账号',
    participants: [
      { participantId: 'user-work', kind: 'human', role: 'owner', displayName: 'Lthero (工作)' },
      {
        participantId: 'bot-grok-work-news',
        kind: 'bot',
        role: 'bot',
        displayName: '每日新闻推荐',
        platformId: 'grok',
        accountId: 'work',
        accountAlias: '工作账号 work',
        route: grokWorkRoute
      }
    ],
    idempotencyKey: 'seed-conv-dm-work-news'
  })

  store.postMessage(workCtx, {
    conversationId: 'conv_dm_work_news',
    text: makeRedactedLongArticle(),
    idempotencyKey: 'seed-msg-long-article'
  })

  store.postMessage(workCtx, {
    conversationId: 'conv_dm_work_news',
    text: makeRichCardMessage({
      schemaVersion: '1.0',
      envelopeId: 'env_grok_news_topic_01',
      hubId,
      providerId: 'grok',
      accountId: 'work',
      botId: 'bot-grok-daily-news',
      platformId: 'grok',
      conversationId: 'conv_dm_work_news',
      messageId: 'seed_rich_grok_choice',
      version: 1,
      state: 'active',
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      botIdentity: {
        botDisplayName: '每日新闻推荐',
        accountAlias: '工作账号 work',
        accountHandle: '@work_grok',
        providerLabel: 'Grok',
        hubLabel: 'Hub A · Work',
        workspaceMode: 'shared_workspace',
        workspaceId: 'ws-boardroom-alpha',
        isDuplicateName: true
      },
      rawPayloadRef: {
        provider: 'grok',
        nativeKind: 'option_widget',
        nativeWidgetId: 'w_news_focus_01'
      },
      nativeFallback: {
        url: 'https://grok.com/c/redacted-daily-news',
        label: '在 Grok 原生网页打开',
        openMode: 'external_https',
        reason: '查看原平台完整对话与订阅设置'
      },
      component: {
        kind: 'choice_single',
        title: '明日重点追踪主题（Grok 富交互卡片）',
        prompt: '选择一项后将通过真实 Hub 接口回传你的决策并锁定卡片状态，不会静默伪造纯文本：',
        dispatchMode: 'native_rpc',
        nativeRpcOp: 'selectOptionWidget',
        allowCustomInput: true,
        customInputPlaceholder: '输入自定义关注主题…',
        options: [
          {
            optionId: 'opt_hub_arch',
            label: '独立 Hub 与跨端增量同步',
            description: '聚焦协议演进、WS 断流恢复与 Rust 后端规划'
          },
          {
            optionId: 'opt_multi_bot',
            label: '多 Bot 委派与 4 元组路由隔离',
            description: '追踪双账号同名消歧与权限边界最佳实践'
          },
          {
            optionId: 'opt_web_ux',
            label: 'Luna 视觉系统与长文阅读体验',
            description: '收集桌面与 375px 移动端体验反馈'
          }
        ]
      }
    }),
    idempotencyKey: 'seed-msg-rich-choice'
  })

  store.postMessage(workCtx, {
    conversationId: 'conv_dm_work_news',
    text: makeRichCardMessage({
      schemaVersion: '1.0',
      envelopeId: 'env_claude_fallback_01',
      hubId,
      providerId: 'claude',
      accountId: 'work',
      botId: 'bot-claude-research',
      platformId: 'claude',
      conversationId: 'conv_dm_work_news',
      messageId: 'seed_rich_claude_fallback',
      version: 1,
      state: 'active',
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      botIdentity: {
        botDisplayName: 'Claude 调研助手',
        accountAlias: '工作账号 work',
        providerLabel: 'Claude（未接入原生写回）',
        hubLabel: 'Hub A · Work',
        workspaceMode: 'shared_workspace',
        workspaceId: 'ws-boardroom-alpha'
      },
      rawPayloadRef: {
        provider: 'claude',
        nativeKind: 'artifact_interactive_form'
      },
      nativeFallback: {
        url: 'https://claude.ai/chats',
        label: '前往 Claude 原生网页继续操作',
        openMode: 'external_https',
        reason: '当前平台未开放原生交互写回通道，已严格禁止伪造普通消息'
      },
      fallbackMode: 'safe_card_with_native_link',
      fallbackReason: '未接入 Claude 原生写回 RPC，拒绝降级为纯文本伪造点击',
      component: {
        kind: 'session_handoff',
        cardType: 'web_approval',
        title: '不支持原生写回平台的诚实降级卡片',
        subtitle: '该交互组件依赖 Claude 原生会话控件。为防止冒充原平台操作，BotArk 提供受控 HTTPS 原生网页跳转入口。',
        statusLabel: '仅支持原生网页操作',
        dispatchMode: 'native_web_handoff',
        actionLabel: '前往 Claude 原生网页继续操作'
      }
    }),
    idempotencyKey: 'seed-msg-rich-fallback'
  })

  // 5. Conversation 2: Shared Workspace Boardroom Group with dual same-name Grok bots + Dot + Desktop node
  store.createConversation(workCtx, {
    conversationId: 'conv_group_boardroom',
    kind: 'group',
    title: 'AI 董事会 · 产品架构评审',
    participants: [
      { participantId: 'user-work', kind: 'human', role: 'owner', displayName: 'Lthero (工作)' },
      { participantId: 'user-home', kind: 'human', role: 'member', displayName: 'Lthero (家庭)' },
      {
        participantId: 'bot-grok-work-news',
        kind: 'bot',
        role: 'bot',
        displayName: '每日新闻推荐',
        platformId: 'grok',
        accountId: 'work',
        accountAlias: '工作账号 work',
        route: grokWorkRoute
      },
      {
        participantId: 'bot-grok-home-news',
        kind: 'bot',
        role: 'bot',
        displayName: '每日新闻推荐',
        platformId: 'grok',
        accountId: 'home',
        accountAlias: '家庭账号 home',
        route: grokHomeRoute
      },
      {
        participantId: 'bot-dot-architect',
        kind: 'bot',
        role: 'bot',
        displayName: 'Dot 架构助手',
        platformId: 'dot',
        accountId: 'work',
        accountAlias: '工作账号 work',
        route: dotWorkRoute
      },
      {
        participantId: 'bot-desktop-hermes',
        kind: 'bot',
        role: 'bot',
        displayName: '本地 Hermes 执行节点',
        platformId: 'hermes',
        accountId: 'work',
        accountAlias: '工作账号 work',
        route: desktopHermesRoute
      }
    ],
    idempotencyKey: 'seed-conv-group-boardroom'
  })

  store.postMessage(workCtx, {
    conversationId: 'conv_group_boardroom',
    text: '【议题启动】请分别对比「工作账号 work」与「家庭账号 home」下的「每日新闻推荐」信号源，并确认桌面执行节点离线时云端 Bot 路由不受影响。',
    mentions: [grokWorkRoute, grokHomeRoute],
    idempotencyKey: 'seed-group-msg-1'
  })

  store.postMessage(workCtx, {
    conversationId: 'conv_group_boardroom',
    text: makeRichCardMessage({
      schemaVersion: '1.0',
      envelopeId: 'env_boardroom_approval_01',
      hubId,
      providerId: 'dot',
      accountId: 'work',
      botId: 'bot-dot-architect',
      platformId: 'dot',
      conversationId: 'conv_group_boardroom',
      messageId: 'seed_rich_approval',
      version: 1,
      state: 'active',
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      botIdentity: {
        botDisplayName: 'Dot 架构助手',
        accountAlias: '工作账号 work',
        providerLabel: 'Dot',
        hubLabel: 'Hub A · Work',
        workspaceMode: 'shared_workspace',
        workspaceId: 'ws-boardroom-alpha'
      },
      rawPayloadRef: {
        provider: 'dot',
        nativeKind: 'approval_request',
        nativeApprovalId: 'apr_web_first_01'
      },
      nativeFallback: {
        url: 'https://botark.space/docs/hub-protocol',
        label: '查看协议文档',
        openMode: 'external_https',
        reason: '查看独立 Hub 审批契约说明'
      },
      component: {
        kind: 'approval',
        approvalId: 'apr_web_first_01',
        approvalType: 'tool_permission',
        title: '审批：允许将本次董事会结论归档至 Hub A 决策记录',
        description: '此操作具有外部可见副作用，需人工二次确认后再回传至原账号原会话。',
        dispatchMode: 'native_rpc',
        facts: [
          { key: '目标服务器', value: 'Hub A (hub-work-a)' },
          { key: '授权账号', value: '工作账号 work' },
          { key: '隐私检查', value: '已脱敏，不含私聊历史与凭据' }
        ],
        options: [
          {
            optionId: 'apr_allow_once',
            decision: 'allow_once',
            label: '批准归档',
            riskLevel: 'external_side_effect',
            requiresConfirmation: true
          },
          {
            optionId: 'apr_deny',
            decision: 'deny',
            label: '暂缓执行',
            riskLevel: 'safe',
            requiresConfirmation: false
          }
        ]
      }
    }),
    idempotencyKey: 'seed-group-msg-approval'
  })

  // 6. Conversation 3: Direct chat with offline local Desktop execution node
  store.createConversation(workCtx, {
    conversationId: 'conv_dm_desktop_node',
    kind: 'dm',
    title: '本地 Hermes 执行节点 (Desktop)',
    participants: [
      { participantId: 'user-work', kind: 'human', role: 'owner', displayName: 'Lthero (工作)' },
      {
        participantId: 'bot-desktop-hermes',
        kind: 'bot',
        role: 'bot',
        displayName: '本地 Hermes 执行节点',
        platformId: 'hermes',
        accountId: 'work',
        accountAlias: '工作账号 work',
        route: desktopHermesRoute
      }
    ],
    idempotencyKey: 'seed-conv-dm-desktop-node'
  })

  store.postMessage(workCtx, {
    conversationId: 'conv_dm_desktop_node',
    text: '当前绑定节点：Windows 桌面执行节点（Desktop · 状态：离线）。点击「派发至本地节点」或直接发送指令，将真实命中服务端 503 EXECUTION_NODE_OFFLINE 响应并提示排队或改派云端 Bot。',
    idempotencyKey: 'seed-desktop-node-msg-1'
  })

  // 7. Conversation 4: Home account private DM (strictly invisible to work account!)
  store.createConversation(homeCtx, {
    conversationId: 'conv_dm_home_private',
    kind: 'dm',
    title: '每日新闻推荐 · 家庭私聊',
    participants: [
      { participantId: 'user-home', kind: 'human', role: 'owner', displayName: 'Lthero (家庭)' },
      {
        participantId: 'bot-grok-home-news',
        kind: 'bot',
        role: 'bot',
        displayName: '每日新闻推荐',
        platformId: 'grok',
        accountId: 'home',
        accountAlias: '家庭账号 home',
        route: grokHomeRoute
      }
    ],
    idempotencyKey: 'seed-conv-dm-home-private'
  })

  store.postMessage(homeCtx, {
    conversationId: 'conv_dm_home_private',
    text: '[家庭账号私聊隔离实证] 仅家庭账号 home 可见此私聊内容，即使处于共享协作空间也不向工作账号 work 泄漏。',
    idempotencyKey: 'seed-home-dm-msg-1'
  })

  // 8. Issue one-time pairing codes for work (x2 for revoke/re-pair test) and home
  const workChallenge1 = store.issuePairingChallenge({
    tenantId,
    accountId: 'work',
    ownerId: 'user-work',
    allowedScopes: FULL_DEVICE_SCOPES,
    ttlMs: PAIRING_TTL_MS
  })
  const workChallenge2 = store.issuePairingChallenge({
    tenantId,
    accountId: 'work',
    ownerId: 'user-work',
    allowedScopes: FULL_DEVICE_SCOPES,
    ttlMs: PAIRING_TTL_MS
  })
  const homeChallenge = store.issuePairingChallenge({
    tenantId,
    accountId: 'home',
    ownerId: 'user-home',
    allowedScopes: FULL_DEVICE_SCOPES,
    ttlMs: PAIRING_TTL_MS
  })

  return {
    hubId,
    tenantId,
    pairingTokens: {
      work: workChallenge1.pairingToken,
      workBackup: workChallenge2.pairingToken,
      home: homeChallenge.pairingToken
    }
  }
}

function seedHubB(store) {
  const hubId = 'hub-home-b'
  const tenantId = 'tenant-home-b'
  const homeCtx = {
    tenantId,
    accountId: 'home',
    actorId: 'user-home',
    deviceId: 'seed-dev-hub-b'
  }

  store.setAccountCollaborationPolicy(homeCtx, {
    accountId: 'home',
    accountAlias: '家庭独立账号 home',
    providerId: 'meta-muse',
    workspaceMode: 'isolated_account',
    revision: 'rev-seed-hub-b-1',
    idempotencyKey: 'seed-policy-hub-b-1'
  })

  const museHomeRoute = {
    hubId,
    providerId: 'meta-muse',
    accountId: 'home',
    botId: 'bot-muse-home'
  }

  store.registerBot(homeCtx, {
    providerId: 'meta-muse',
    botId: 'bot-muse-home',
    displayName: 'Muse 家庭助手',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['design', 'analysis'],
    acceptsDelegation: true
  })

  // Deliberately reuse `conv_group_boardroom` ID to prove zero cross-Hub cache/cursor leakage!
  store.createConversation(homeCtx, {
    conversationId: 'conv_group_boardroom',
    kind: 'group',
    title: 'Hub B · 家庭独立空间',
    participants: [
      { participantId: 'user-home', kind: 'human', role: 'owner', displayName: 'Lthero (Hub B)' },
      {
        participantId: 'bot-muse-home',
        kind: 'bot',
        role: 'bot',
        displayName: 'Muse 家庭助手',
        platformId: 'meta-muse',
        accountId: 'home',
        accountAlias: '家庭独立账号 home',
        route: museHomeRoute
      }
    ],
    idempotencyKey: 'seed-hub-b-conv-shared-id'
  })

  store.postMessage(homeCtx, {
    conversationId: 'conv_group_boardroom',
    text: '[Hub B 隔离实证] 此会话复用相同 conversationId（conv_group_boardroom），但数据完全独立于 Hub A，绝不串号或泄漏工作账号消息。',
    idempotencyKey: 'seed-hub-b-msg-1'
  })

  store.createConversation(homeCtx, {
    conversationId: 'conv_dm_hub_b_muse',
    kind: 'dm',
    title: 'Muse 家庭助手 · Hub B 私聊',
    participants: [
      { participantId: 'user-home', kind: 'human', role: 'owner', displayName: 'Lthero (Hub B)' },
      {
        participantId: 'bot-muse-home',
        kind: 'bot',
        role: 'bot',
        displayName: 'Muse 家庭助手',
        platformId: 'meta-muse',
        accountId: 'home',
        accountAlias: '家庭独立账号 home',
        route: museHomeRoute
      }
    ],
    idempotencyKey: 'seed-hub-b-dm'
  })

  store.postMessage(homeCtx, {
    conversationId: 'conv_dm_hub_b_muse',
    text: '欢迎连接到独立服务器 Hub B（127.0.0.1:18742）。你的本地凭据、未发队列与游标已按 (hub-home-b, home) 严格分桶隔离。',
    idempotencyKey: 'seed-hub-b-dm-msg-1'
  })

  const homeChallenge1 = store.issuePairingChallenge({
    tenantId,
    accountId: 'home',
    ownerId: 'user-home',
    allowedScopes: FULL_DEVICE_SCOPES,
    ttlMs: PAIRING_TTL_MS
  })
  const homeChallenge2 = store.issuePairingChallenge({
    tenantId,
    accountId: 'home',
    ownerId: 'user-home',
    allowedScopes: FULL_DEVICE_SCOPES,
    ttlMs: PAIRING_TTL_MS
  })

  return {
    hubId,
    tenantId,
    pairingTokens: {
      home: homeChallenge1.pairingToken,
      homeBackup: homeChallenge2.pairingToken
    }
  }
}

export async function startIsolatedWebPreview(options = {}) {
  const host = options.host ?? LOOPBACK_HOST
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`Refusing non-loopback preview bind host "${host}". Only loopback 127.0.0.1 is allowed.`)
  }
  const portA = options.portA ?? DEFAULT_PORT_A
  const portB = options.portB ?? DEFAULT_PORT_B
  const allowedOrigins = options.allowedOrigins ?? []

  if (typeof process.umask === 'function') {
    process.umask(0o077)
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'botark-web-preview-'))
  try {
    chmodSync(tempRoot, 0o700)
  } catch {
    /* best effort on non-POSIX */
  }

  const keyA = generateMasterKeyBase64Url()
  const keyB = generateMasterKeyBase64Url()

  const storeA = new HubStore({
    hubId: 'hub-work-a',
    storageDir: join(tempRoot, 'hub-a'),
    encryptionKeyBase64Url: keyA
  })
  const storeB = new HubStore({
    hubId: 'hub-home-b',
    storageDir: join(tempRoot, 'hub-b'),
    encryptionKeyBase64Url: keyB
  })

  const seededA = seedHubA(storeA)
  const seededB = seedHubB(storeB)

  const serverA = new StandaloneHubServer({
    store: storeA,
    hubId: 'hub-work-a',
    bootstrapToken: `boot-preview-a-${generateMasterKeyBase64Url().slice(0, 12)}`,
    host: LOOPBACK_HOST,
    port: portA,
    allowedOrigins,
    rateLimit: { maxRequests: 600, windowMs: 60_000 },
    preAuthRateLimit: { maxRequests: 1200, windowMs: 60_000 }
  })
  const serverB = new StandaloneHubServer({
    store: storeB,
    hubId: 'hub-home-b',
    bootstrapToken: `boot-preview-b-${generateMasterKeyBase64Url().slice(0, 12)}`,
    host: LOOPBACK_HOST,
    port: portB,
    allowedOrigins,
    rateLimit: { maxRequests: 600, windowMs: 60_000 },
    preAuthRateLimit: { maxRequests: 1200, windowMs: 60_000 }
  })

  const infoA = await serverA.start()
  const infoB = await serverB.start()

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await Promise.allSettled([serverA.stop(), serverB.stop()])
    try {
      rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      /* ignore cleanup race */
    }
  }

  return {
    tempRoot,
    hubA: {
      hubId: seededA.hubId,
      baseUrl: infoA.baseUrl,
      wsUrl: infoA.wsUrl,
      pairingTokens: seededA.pairingTokens,
      server: serverA,
      store: storeA
    },
    hubB: {
      hubId: seededB.hubId,
      baseUrl: infoB.baseUrl,
      wsUrl: infoB.wsUrl,
      pairingTokens: seededB.pairingTokens,
      server: serverB,
      store: storeB
    },
    stop
  }
}

function parseCliArgs(argv) {
  const out = { portA: DEFAULT_PORT_A, portB: DEFAULT_PORT_B, infoFile: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--port-a' && argv[i + 1]) {
      out.portA = Number(argv[++i])
    } else if (arg === '--port-b' && argv[i + 1]) {
      out.portB = Number(argv[++i])
    } else if (arg === '--info-file' && argv[i + 1]) {
      out.infoFile = resolve(argv[++i])
    } else if (arg === '--host' && argv[i + 1]) {
      const host = argv[++i]
      if (host !== '127.0.0.1') {
        throw new Error(`Refusing non-loopback --host "${host}". Only 127.0.0.1 is permitted.`)
      }
    }
  }
  return out
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2))
  const preview = await startIsolatedWebPreview({
    portA: args.portA,
    portB: args.portB
  })

  const summary = {
    webUrl: 'http://127.0.0.1:5174',
    tempRoot: preview.tempRoot,
    hubA: {
      hubId: preview.hubA.hubId,
      baseUrl: preview.hubA.baseUrl,
      wsUrl: preview.hubA.wsUrl,
      pairingTokens: preview.hubA.pairingTokens
    },
    hubB: {
      hubId: preview.hubB.hubId,
      baseUrl: preview.hubB.baseUrl,
      wsUrl: preview.hubB.wsUrl,
      pairingTokens: preview.hubB.pairingTokens
    }
  }

  if (args.infoFile) {
    writeFileSync(args.infoFile, JSON.stringify(summary, null, 2), { encoding: 'utf8', mode: 0o600 })
  }

  console.log('')
  console.log('========================================================================')
  console.log(' BotArk 安全隔离双 Hub 本地预览已启动（仅绑定 127.0.0.1，退出自动销毁数据）')
  console.log('========================================================================')
  console.log(`临时加密目录 (0700): ${preview.tempRoot}`)
  console.log('')
  console.log(`▶ Hub A (Work + 双账号共享协作空间 + 离线 Desktop 节点):`)
  console.log(`  地址:       ${preview.hubA.baseUrl}`)
  console.log(`  WebSocket:  ${preview.hubA.wsUrl}`)
  console.log(`  work 配对码: ${preview.hubA.pairingTokens.work}`)
  console.log(`  work 备用码: ${preview.hubA.pairingTokens.workBackup}`)
  console.log(`  home 配对码: ${preview.hubA.pairingTokens.home}`)
  console.log('')
  console.log(`▶ Hub B (Home 独立服务器 · 同 conversationId 零串号验证):`)
  console.log(`  地址:       ${preview.hubB.baseUrl}`)
  console.log(`  WebSocket:  ${preview.hubB.wsUrl}`)
  console.log(`  home 配对码: ${preview.hubB.pairingTokens.home}`)
  console.log(`  home 备用码: ${preview.hubB.pairingTokens.homeBackup}`)
  console.log('')
  console.log('▶ 另开终端启动正式 Web 客户端:')
  console.log('  npm run dev:web')
  console.log('  浏览器访问: http://127.0.0.1:5174')
  console.log('========================================================================')
  console.log('')

  const shutdown = async (signal) => {
    console.log(`\n收到 ${signal}，正在关闭双 Hub 并销毁临时加密目录…`)
    await preview.stop()
    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}
