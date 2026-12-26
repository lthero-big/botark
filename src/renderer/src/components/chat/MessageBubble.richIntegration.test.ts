import { testDoc, clickNode, findAll } from './_stage4aTestDom'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval, PlatformAdapter } from '@adapters/types'
import {
  RICH_MESSAGE_SCHEMA_VERSION,
  mapDsBotSecretRequestToEnvelope,
  mapLegacyWidgetToEnvelope,
  type RichMessageEnvelope
} from '@shared/richMessage'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import { useRichActionStore } from '@/store/richActionStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { ChatApprovals } from './ApprovalCard'
import { MessageBubble } from './MessageBubble'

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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot_muse_1',
    name: 'Muse Assistant',
    emoji: '✨',
    description: '',
    platformId: 'meta-muse',
    groupId: 'grp_1',
    accountIds: ['acc_muse_1'],
    activeAccountId: 'acc_muse_1',
    activeSessionId: 'sess_muse_1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function makeAccount(overrides: Partial<BotAccount> = {}): BotAccount {
  return {
    id: 'acc_muse_1',
    platformId: 'meta-muse',
    displayName: 'Muse Main',
    handle: '@muse-main',
    status: 'online',
    ...overrides
  }
}

describe('Stage 4C desktop main chat RichMessageCard & RichActionRouter integration', () => {
  const originalLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'zh' })
    useReadingPrefsStore.getState().resetReadingPrefs()
    useAccountIdentityStore.getState().resetAccountIdentities()
    useRichActionStore.getState().reset()
    useDsBotSecretsStore.setState({
      byAccount: {},
      inFlightByRequest: {},
      errorByRequest: {}
    })
    useBotStore.setState({
      bots: [makeBot()],
      selectedBotId: 'bot_muse_1',
      accounts: { acc_muse_1: makeAccount() },
      messages: {},
      webSessionOpen: false,
      webSessionTargetUrl: null,
      activeDocument: null,
      chatActionErrors: {}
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
    useRichActionStore.getState().reset()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('wires Meta Muse option widgets to real selectOptionWidget RPC with idempotency and VERSION_CONFLICT enforcement', async () => {
    const selectOptionWidget = vi.fn(async () => undefined)
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'meta-muse',
      selectOptionWidget
    } as unknown as PlatformAdapter)

    const bot = makeBot()
    const msg: ChatMessage = {
      id: 'msg_muse_opt',
      botId: bot.id,
      accountId: bot.activeAccountId,
      role: 'bot',
      text: '请选择下一步执行方案：',
      createdAt: 1_700_000_000_000,
      widgets: [
        {
          kind: 'option',
          widgetId: 'w_plan_1',
          options: ['深度评审', '直接生成摘要'],
          optionValues: ['deep_review', 'summary_only'],
          buttonStyle: 'dotted_lines',
          baseVersion: 1
        }
      ]
    }
    useBotStore.setState({ messages: { [bot.id]: [msg] } })

    const { container } = mount(
      createElement(MessageBubble, {
        bot,
        message: msg,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    await flushMicrotasks()

    const optBtn = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('深度评审')
    )[0]
    expect(optBtn).toBeDefined()

    await act(async () => {
      clickNode(optBtn!)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(selectOptionWidget).toHaveBeenCalledTimes(1)
    expect(selectOptionWidget).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc_muse_1',
        hostMessageId: 'msg_muse_opt',
        selectedText: '深度评审',
        optionIndex: 0
      })
    )
    expect(container.textContent).toContain('已同步回传：深度评审')

    // Idempotency: re-sending exact same idempotencyKey returns duplicate_idempotent without calling RPC again
    const idemRes = await useRichActionStore.getState().dispatchAction({
      schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
      idempotencyKey: 'rm_meta-muse_w_plan_1:choice_deep_review:v1',
      actionId: 'choice_deep_review',
      envelopeId: 'rm_meta-muse_w_plan_1',
      hubId: 'local-desktop',
      providerId: 'meta-muse',
      accountId: 'acc_muse_1',
      botId: 'bot_muse_1',
      platformId: 'meta-muse',
      conversationId: 'bot_muse_1',
      sessionId: 'sess_muse_1',
      messageId: 'msg_muse_opt',
      expectedVersion: 1,
      deviceId: 'desktop_renderer',
      requestedAtMs: Date.now(),
      payload: {
        kind: 'choice_select',
        optionId: 'deep_review',
        optionIndex: 0,
        selectedText: '深度评审'
      }
    })
    expect(idemRes.status).toBe('duplicate_idempotent')
    expect(selectOptionWidget).toHaveBeenCalledTimes(1)

    // Optimistic concurrency (VERSION_CONFLICT) on a fresh active envelope when expectedVersion mismatches
    const envConflict = mapLegacyWidgetToEnvelope(
      { kind: 'option', widgetId: 'w_conflict', options: ['A', 'B'], cardVersion: 2 },
      {
        hubId: 'local-desktop',
        accountId: 'acc_muse_1',
        botId: 'bot_muse_1',
        platformId: 'meta-muse',
        conversationId: 'bot_muse_1',
        messageId: 'msg_conflict'
      }
    )
    useRichActionStore.getState().ensureEnvelope(envConflict)
    const conflictRes = await useRichActionStore.getState().dispatchAction({
      schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
      idempotencyKey: 'conflict_key_1',
      actionId: 'choice_A',
      envelopeId: envConflict.envelopeId,
      hubId: envConflict.hubId,
      providerId: 'meta-muse',
      accountId: 'acc_muse_1',
      botId: 'bot_muse_1',
      platformId: 'meta-muse',
      conversationId: 'bot_muse_1',
      messageId: 'msg_conflict',
      expectedVersion: 1, // stale! actual version is 2
      deviceId: 'desktop_renderer',
      requestedAtMs: Date.now(),
      payload: { kind: 'choice_select', optionId: 'A', optionIndex: 0, selectedText: 'A' }
    })
    expect(conflictRes.ok).toBe(false)
    expect(conflictRes.errorCode).toBe('VERSION_CONFLICT')
  })

  it('queues offline actions safely with edit, revoke, and reconnect flush without calling RPC while offline', async () => {
    const selectOptionWidget = vi.fn(async () => undefined)
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'meta-muse',
      selectOptionWidget
    } as unknown as PlatformAdapter)

    const bot = makeBot()
    useBotStore.setState({
      bots: [bot],
      accounts: { acc_muse_1: makeAccount({ status: 'offline' }) }
    })
    useRichActionStore.getState().setNetworkStatusOverride('offline')

    const msg: ChatMessage = {
      id: 'msg_offline_1',
      botId: bot.id,
      accountId: bot.activeAccountId,
      role: 'bot',
      text: '离线交互测试：',
      createdAt: 1_700_000_000_000,
      widgets: [
        {
          kind: 'option',
          widgetId: 'w_off_1',
          options: ['方案甲', '方案乙'],
          optionValues: ['opt_a', 'opt_b'],
          buttonStyle: 'dotted_lines',
          baseVersion: 1
        }
      ]
    }
    const { container } = mount(
      createElement(MessageBubble, { bot, message: msg, isFirstInRun: true, isLastInRun: true })
    )
    await flushMicrotasks()

    const optA = findAll(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('方案甲'))[0]!
    await act(async () => {
      clickNode(optA)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(selectOptionWidget).not.toHaveBeenCalled()
    expect(findAll(container, (n) => n.getAttribute('data-offline-draft-bar') !== null)).toHaveLength(1)
    expect(container.textContent).toContain('离线待发送：方案甲')

    // Edit offline pending choice via store
    const scopeCtx = {
      authorizedHubId: 'local-desktop',
      authorizedAccountId: 'acc_muse_1',
      authorizedProviderId: 'meta-muse' as const,
      authorizedBotId: 'bot_muse_1'
    }
    const drafts = useRichActionStore.getState().listOfflineForScope({
      hubId: 'local-desktop',
      accountId: 'acc_muse_1',
      providerId: 'meta-muse',
      botId: 'bot_muse_1'
    })
    expect(drafts).toHaveLength(1)
    const editRes = useRichActionStore.getState().editOfflineDraft(
      drafts[0]!.draftId,
      { payload: { kind: 'choice_select', optionId: 'opt_b', optionIndex: 1, selectedText: '方案乙' } },
      scopeCtx
    )
    expect(editRes.ok).toBe(true)
    await flushMicrotasks()
    expect(container.textContent).toContain('离线待发送：方案乙')

    // Revoke offline draft -> card returns to active
    const revokeBtn = findAll(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('撤销未发项'))[0]!
    await act(async () => {
      clickNode(revokeBtn)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(findAll(container, (n) => n.getAttribute('data-offline-draft-bar') !== null)).toHaveLength(0)

    // Re-queue and flush when online
    const optB = findAll(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('方案乙'))[0]!
    await act(async () => {
      clickNode(optB)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(selectOptionWidget).not.toHaveBeenCalled()

    useRichActionStore.getState().setNetworkStatusOverride('online')
    const flushed = await useRichActionStore.getState().flushOfflineForScope({
      ...scopeCtx,
      networkStatus: 'online'
    })
    expect(flushed).toHaveLength(1)
    expect(flushed[0]?.result.ok).toBe(true)
    expect(selectOptionWidget).toHaveBeenCalledTimes(1)
    expect(selectOptionWidget).toHaveBeenCalledWith(expect.objectContaining({ selectedText: '方案乙' }))
  })

  it('enforces sensitive confirmation gate and real RPC write-back for Grok secret forms and DS-Bot secret allow/fill', async () => {
    const grokRpc = vi.fn(async () => ({ ok: true, data: {} }))
    vi.stubGlobal('window', {
      ...window,
      electron: { grok: { rpc: grokRpc } }
    })

    const grokBot = makeBot({
      id: 'bot_grok_1',
      name: 'Grok Ops',
      platformId: 'grok',
      accountIds: ['acc_grok_1'],
      activeAccountId: 'acc_grok_1',
      selectedAgentId: 'ag_ops'
    })
    useBotStore.setState({
      bots: [grokBot],
      selectedBotId: grokBot.id,
      accounts: { acc_grok_1: makeAccount({ id: 'acc_grok_1', platformId: 'grok' }) }
    })

    const msg: ChatMessage = {
      id: 'msg_grok_secret',
      botId: grokBot.id,
      accountId: 'acc_grok_1',
      role: 'bot',
      text: '请提供临时 API Token：',
      createdAt: 1_700_000_000_000,
      richWidgets: [
        {
          kind: 'grok_form',
          widgetId: 'gf_secret_1',
          formKind: 'secret-request',
          entryId: 'entry_sec_99',
          title: 'Deploy Token',
          fields: [{ id: 'token', label: 'API Token', secret: true, required: true }]
        }
      ]
    }
    const { container } = mount(
      createElement(MessageBubble, { bot: grokBot, message: msg, isFirstInRun: true, isLastInRun: true })
    )
    await flushMicrotasks()

    // Dispatching without confirmationAccepted MUST return CONFIRMATION_REQUIRED and NOT call grok.rpc
    const envelopeId = 'rm_grok_gf_secret_1'
    const unconfirmed = await useRichActionStore.getState().dispatchAction({
      schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
      idempotencyKey: 'secret_no_confirm',
      actionId: 'form_entry_sec_99',
      envelopeId,
      hubId: 'local-desktop',
      providerId: 'grok',
      accountId: 'acc_grok_1',
      botId: grokBot.id,
      platformId: 'grok',
      conversationId: grokBot.id,
      messageId: msg.id,
      expectedVersion: 1,
      deviceId: 'desktop_renderer',
      requestedAtMs: Date.now(),
      payload: { kind: 'form_submit', formId: 'entry_sec_99', values: { token: 'sk-topsecret-value-1234' } }
    })
    expect(unconfirmed.status).toBe('confirmation_required')
    expect(grokRpc).not.toHaveBeenCalled()

    // With confirmationAccepted: calls real grok.rpc('submitSecret') and redacts secret from summary
    const confirmed = await useRichActionStore.getState().dispatchAction({
      schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
      idempotencyKey: 'secret_confirmed',
      actionId: 'form_entry_sec_99',
      envelopeId,
      hubId: 'local-desktop',
      providerId: 'grok',
      accountId: 'acc_grok_1',
      botId: grokBot.id,
      platformId: 'grok',
      conversationId: grokBot.id,
      messageId: msg.id,
      expectedVersion: 1,
      deviceId: 'desktop_renderer',
      requestedAtMs: Date.now(),
      confirmationAccepted: true,
      payload: { kind: 'form_submit', formId: 'entry_sec_99', values: { token: 'sk-topsecret-value-1234' } }
    })
    expect(confirmed.ok).toBe(true)
    expect(grokRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc_grok_1',
        op: 'submitSecret',
        entryId: 'entry_sec_99',
        value: 'sk-topsecret-value-1234'
      })
    )
    expect(confirmed.selectedSummary).not.toContain('sk-topsecret-value-1234')
    expect(container.textContent).toContain('凭据已脱敏')

    // DS-Bot secret allow + fill via unified RichMessageEnvelope
    const emptySnapshot = {
      accountId: 'acc_ds_1',
      supported: true,
      locked: false,
      readOnly: false,
      secretShellMode: 'env' as const,
      secrets: [],
      requests: [],
      updatedAtMs: 1
    }
    const dsAllowSpy = vi
      .spyOn(useDsBotSecretsStore.getState(), 'allow')
      .mockResolvedValue({ ok: true, status: 'allowed', snapshot: emptySnapshot })
    const dsFillSpy = vi
      .spyOn(useDsBotSecretsStore.getState(), 'fill')
      .mockResolvedValue({ ok: true, status: 'saved', snapshot: emptySnapshot })
    const dsAllowEnv = mapDsBotSecretRequestToEnvelope(
      {
        id: 'ds_req_allow',
        name: 'GH_PAT',
        botName: 'Release Bot',
        kind: 'allow',
        delivery: 'vault',
        status: 'pending'
      },
      {
        hubId: 'local-desktop',
        accountId: 'acc_ds_1',
        botId: 'bot_ds_1',
        platformId: 'ds-bot',
        conversationId: 'bot_ds_1',
        messageId: 'msg_ds_1'
      }
    )
    useRichActionStore.getState().ensureEnvelope(dsAllowEnv)
    const dsAllowRes = await useRichActionStore.getState().dispatchAction({
      schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
      idempotencyKey: 'ds_allow_1',
      actionId: 'approval_allow',
      envelopeId: dsAllowEnv.envelopeId,
      hubId: 'local-desktop',
      providerId: 'ds-bot',
      accountId: 'acc_ds_1',
      botId: 'bot_ds_1',
      platformId: 'ds-bot',
      conversationId: 'bot_ds_1',
      messageId: 'msg_ds_1',
      expectedVersion: 1,
      deviceId: 'desktop_renderer',
      requestedAtMs: Date.now(),
      confirmationAccepted: true,
      payload: { kind: 'approval_decide', approvalId: 'ds_req_allow', optionId: 'allow', decision: 'allow_once' }
    })
    expect(dsAllowRes.ok).toBe(true)
    expect(dsAllowSpy).toHaveBeenCalledWith('acc_ds_1', 'ds_req_allow')

    const dsFillEnv = mapDsBotSecretRequestToEnvelope(
      {
        id: 'ds_req_fill',
        name: 'NPM_TOKEN',
        botName: 'Release Bot',
        kind: 'fill',
        delivery: 'vault',
        status: 'pending'
      },
      {
        hubId: 'local-desktop',
        accountId: 'acc_ds_1',
        botId: 'bot_ds_1',
        platformId: 'ds-bot',
        conversationId: 'bot_ds_1',
        messageId: 'msg_ds_2'
      }
    )
    useRichActionStore.getState().ensureEnvelope(dsFillEnv)
    const dsFillRes = await useRichActionStore.getState().dispatchAction({
      schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
      idempotencyKey: 'ds_fill_1',
      actionId: 'form_ds_req_fill',
      envelopeId: dsFillEnv.envelopeId,
      hubId: 'local-desktop',
      providerId: 'ds-bot',
      accountId: 'acc_ds_1',
      botId: 'bot_ds_1',
      platformId: 'ds-bot',
      conversationId: 'bot_ds_1',
      messageId: 'msg_ds_2',
      expectedVersion: 1,
      deviceId: 'desktop_renderer',
      requestedAtMs: Date.now(),
      confirmationAccepted: true,
      payload: {
        kind: 'form_submit',
        formId: 'ds_req_fill',
        values: { NPM_TOKEN: 'npm_secret_987654' },
        saveToVault: true
      }
    })
    expect(dsFillRes.ok).toBe(true)
    expect(dsFillSpy).toHaveBeenCalledWith('acc_ds_1', 'ds_req_fill', 'npm_secret_987654', 'all')
  })

  it('wires ChatApprovals through RichMessageCard with secondary confirmation for allow_always and native fallback for Antigravity', async () => {
    const decideApproval = vi.fn(async () => undefined)
    const museApproval: MuseApproval = {
      id: 'apr_muse_1',
      status: 'pending',
      title: 'Allow Muse to connect to github.com?',
      host: 'github.com',
      decisionOptionDetails: [
        { kind: 'allow_once', label: '仅本次允许' },
        { kind: 'allow_always', label: '始终允许', scope: 'destination_domain' },
        { kind: 'deny', label: '拒绝' }
      ]
    }
    vi.spyOn(adapterRegistry, 'get').mockImplementation((pid) => {
      if (pid === 'meta-muse') {
        return {
          id: 'meta-muse',
          subscribe: () => () => undefined,
          listApprovals: async () => [museApproval],
          decideApproval
        } as unknown as PlatformAdapter
      }
      if (pid === 'antigravity') {
        return {
          id: 'antigravity',
          subscribe: () => () => undefined,
          listApprovals: async () => [{ id: 'apr_ag_1', status: 'pending', title: 'Approve step in Antigravity Web' }]
        } as unknown as PlatformAdapter
      }
      return undefined
    })

    const view = mount(
      createElement(ChatApprovals, { botId: 'bot_muse_1', accountId: 'acc_muse_1', platformId: 'meta-muse' })
    )
    await flushMicrotasks()

    expect(view.container.textContent).toContain('Allow Muse to connect to github.com?')
    const alwaysBtn = findAll(
      view.container,
      (n) => n.tagName === 'BUTTON' && n.textContent === '始终允许'
    )[0]!
    expect(alwaysBtn).toBeDefined()

    // First click opens confirmation gate (does NOT call decideApproval yet)
    await act(async () => {
      clickNode(alwaysBtn)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(decideApproval).not.toHaveBeenCalled()
    expect(findAll(view.container, (n) => n.getAttribute('data-confirmation-gate') !== null)).toHaveLength(1)

    // Secondary confirm executes real adapter.decideApproval
    const confirmBtn = findAll(
      view.container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('二次确认：始终允许')
    )[0]!
    await act(async () => {
      clickNode(confirmBtn)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(decideApproval).toHaveBeenCalledWith('acc_muse_1', 'apr_muse_1', 'allow_always', {
      scope: 'destination_domain',
      opensUrl: undefined
    })

    // Antigravity approval has no native decideApproval -> honest fallback + WebSessionPane link
    const agBot = makeBot({
      id: 'bot_ag_1',
      name: 'Antigravity',
      platformId: 'antigravity',
      accountIds: ['acc_ag_1'],
      activeAccountId: 'acc_ag_1'
    })
    useBotStore.setState({
      bots: [makeBot(), agBot],
      selectedBotId: agBot.id,
      accounts: {
        acc_muse_1: makeAccount(),
        acc_ag_1: makeAccount({ id: 'acc_ag_1', platformId: 'antigravity' })
      }
    })
    const agView = mount(
      createElement(ChatApprovals, { botId: agBot.id, accountId: 'acc_ag_1', platformId: 'antigravity' })
    )
    await flushMicrotasks()
    expect(agView.container.textContent).toContain('未提供原生审批写回 RPC')
    const nativeBtn = findAll(agView.container, (n) => n.getAttribute('data-open-native-session') !== null)[0]!
    await act(async () => {
      clickNode(nativeBtn)
    })
    expect(useBotStore.getState().webSessionOpen).toBe(true)
    expect(useBotStore.getState().webSessionTargetUrl).toBe('https://antigravity.google.com')
  })

  it('never forges plain text on unsupported platforms (Dot) or unknown cards, opens WebSessionPane fallback, and blocks javascript:/file: URLs', async () => {
    const sendMessageSpy = vi.spyOn(useBotStore.getState(), 'sendMessage')
    const dotBot = makeBot({
      id: 'bot_dot_1',
      name: 'Dot',
      platformId: 'dot',
      accountIds: ['acc_dot_1'],
      activeAccountId: 'acc_dot_1'
    })
    useBotStore.setState({
      bots: [dotBot],
      selectedBotId: dotBot.id,
      accounts: { acc_dot_1: makeAccount({ id: 'acc_dot_1', platformId: 'dot' }) }
    })

    const unsafeEnvelope: RichMessageEnvelope = {
      schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
      envelopeId: 'rm_unsafe_url_test',
      hubId: 'local-desktop',
      providerId: 'dot',
      accountId: 'acc_dot_1',
      botId: dotBot.id,
      platformId: 'dot',
      conversationId: dotBot.id,
      messageId: 'msg_dot_mixed',
      version: 1,
      state: 'active',
      createdAtMs: 1,
      updatedAtMs: 1,
      rawPayloadRef: { provider: 'dot', nativeKind: 'artifact_card' },
      nativeFallback: {
        url: 'file:///etc/passwd',
        label: '恶意本地文件跳转',
        openMode: 'in_app_partition',
        reason: 'unsafe test'
      },
      component: {
        kind: 'artifact_card',
        artifactKind: 'shopping_readonly',
        title: 'URL 白名单拦截验证',
        dispatchMode: 'display_only',
        items: [
          { itemId: 'bad_js', title: 'JS 协议注入', url: 'javascript:alert(1)' },
          { itemId: 'bad_file', title: 'File 协议注入', url: 'file:///etc/passwd' },
          { itemId: 'good_https', title: '官方安全链接', url: 'https://chatgpt.com/dots' }
        ]
      }
    }

    const msg: ChatMessage = {
      id: 'msg_dot_mixed',
      botId: dotBot.id,
      accountId: 'acc_dot_1',
      role: 'bot',
      text: '以下包含不支持原生回传的选项与未知卡片：',
      createdAt: 1_700_000_000_000,
      widgets: [
        {
          kind: 'option',
          widgetId: 'dot_opt_1',
          options: ['展开详情', '继续追问'],
          buttonStyle: 'dotted_lines',
          baseVersion: 1
        }
      ],
      richWidgets: [
        {
          kind: 'experimental_canvas_v9',
          widgetId: 'unk_canvas_9',
          title: 'Experimental Canvas Widget'
        } as unknown as NonNullable<ChatMessage['richWidgets']>[number]
      ],
      richEnvelopes: [unsafeEnvelope]
    }

    const { container } = mount(
      createElement(MessageBubble, { bot: dotBot, message: msg, isFirstInRun: true, isLastInRun: true })
    )
    await flushMicrotasks()

    // Unknown widget degraded safely with native fallback link
    expect(findAll(container, (n) => n.getAttribute('data-rich-fallback') === 'safe_card_with_native_link')).toHaveLength(1)
    expect(container.textContent).toContain('experimental_canvas_v9')

    // Unsafe javascript: and file: URLs blocked (zero dangerous hrefs!)
    const allLinks = findAll(container, (n) => n.tagName === 'A')
    expect(allLinks.every((a) => a.getAttribute('href')?.startsWith('https://'))).toBe(true)
    expect(findAll(container, (n) => n.getAttribute('data-blocked-unsafe-url') !== null).length).toBeGreaterThanOrEqual(2)
    expect(findAll(container, (n) => n.getAttribute('data-blocked-unsafe-native-fallback') !== null)).toHaveLength(1)

    // Direct openNativeSession with javascript: / file: is blocked by desktopRichActionBridge
    const blockedJs = useRichActionStore.getState().openNativeSession(
      { url: 'javascript:alert(1)', label: 'bad', openMode: 'in_app_partition', reason: 'test' },
      unsafeEnvelope
    )
    expect(blockedJs.ok).toBe(false)
    expect(blockedJs.errorCode).toBe('UNSAFE_CONTENT_BLOCKED')
    expect(useBotStore.getState().webSessionOpen).toBe(false)

    // Clicking Dot option chip MUST NOT forge plain text via sendMessage; instead opens WebSessionPane!
    const dotOptBtn = findAll(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('展开详情'))[0]!
    await act(async () => {
      clickNode(dotOptBtn)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(sendMessageSpy).not.toHaveBeenCalled()
    expect(useBotStore.getState().webSessionOpen).toBe(true)
    expect(useBotStore.getState().webSessionTargetUrl).toBe('https://chatgpt.com/dots')
  })
})
