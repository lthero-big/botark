/**
 * Desktop RichMessage <-> IPC / Adapter Action Bridge (Stage 4C / RHEA-634).
 *
 * Connects the shared `RichActionRouter` (`src/shared/richMessage/actionRouter.ts`)
 * to real BotArk desktop write-back channels:
 * - Meta Muse & Grok option chips -> `adapter.selectOptionWidget` (never forged as plain text)
 * - Grok structured forms / secret requests / messaging cards -> `bridge.grok.rpc`
 * - Meta Muse / Grok / Hermes / Cue / DS-Bot approvals -> `adapter.decideApproval`
 * - DS-Bot `request_secret` (`allow` / `fill` / `fillReference` / `cancel`) -> `useDsBotSecretsStore`
 * - Hark OAuth connect actions -> `bridge.hark.rpc` (`POST /connectors/link-sessions`)
 * - Unsupported actions & unknown cards -> safe fallback + isolated `WebSessionPane` / safe HTTPS link
 *
 * Delegation guard convergence note (RHEA-634 item 3):
 * `src/shared/botDelegation/` is reserved for PR #1 (not modified in Stage 4C to keep zero merge
 * conflicts). Once PR #1 merges, converge its guard helpers onto `src/shared/hub/delegationGuard.ts`
 * and `canCollaborateBetweenAccounts` / `buildBotRouteKey` in `src/shared/richMessage/actionRouter.ts`.
 */

import { adapterRegistry } from '@adapters/registry'
import type { PlatformId } from '@adapters/types'
import {
  isSafeActionUrl,
  type BotIdentityBadge,
  type InteractiveActionRequest,
  type NativeActionExecutor,
  type NativeDispatchReceipt,
  type NativeWebFallback,
  type RichMessageEnvelope
} from '@shared/richMessage'
import { getPlatformInspector } from '@/components/info/platformInspector'
import { getBridge } from '@/lib/bridge'
import type { ResolvedBotIdentity } from '@/lib/botIdentity'
import { useBotStore } from '@/store/botStore'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import type { Bot, ChatOptionWidget } from '@/types'

export function toBotIdentityBadge(
  bot: Pick<Bot, 'name'> | undefined,
  resolved: ResolvedBotIdentity | undefined
): BotIdentityBadge | undefined {
  if (!resolved) return undefined
  return {
    botDisplayName: bot?.name || resolved.routeTuple.botId,
    accountAlias: resolved.accountAlias,
    accountHandle: resolved.accountHandle,
    providerLabel: resolved.platformName,
    hubLabel: resolved.showHubBadge ? resolved.hubLabel : undefined,
    workspaceMode: resolved.collaborationMode,
    workspaceId: resolved.workspaceId,
    isDuplicateName: resolved.isDuplicateName
  }
}

export interface NativeFallbackOpenResult {
  readonly ok: boolean
  readonly mode?: 'in_app_partition' | 'popup_partition' | 'external_https'
  readonly url?: string
  readonly errorCode?: 'UNSAFE_CONTENT_BLOCKED'
  readonly errorMessage?: string
}

/**
 * Opens the authoritative native web/app session for a `RichMessageEnvelope` fallback.
 * Strictly enforces `isSafeActionUrl` so `javascript:`, `file:`, `data:`, `vbscript:`
 * are always blocked before reaching `WebSessionPane` or Electron shell bridges.
 */
export function openNativeSessionFromFallback(
  fallback: NativeWebFallback,
  envelope: Pick<RichMessageEnvelope, 'platformId' | 'accountId' | 'botId'>,
  overrideUrl?: string
): NativeFallbackOpenResult {
  const targetUrl = overrideUrl ?? fallback.url
  if (!isSafeActionUrl(targetUrl, envelope.platformId)) {
    return {
      ok: false,
      errorCode: 'UNSAFE_CONTENT_BLOCKED',
      errorMessage: '已拦截不安全的原生会话链接协议（仅允许受控 https:// 或本地受信网关）'
    }
  }

  const botState = useBotStore.getState()
  const bot = botState.bots.find((b) => b.id === envelope.botId)
  const platformId = (bot?.platformId ?? envelope.platformId) as PlatformId
  const supportsInAppWeb =
    platformId !== ('claude' as PlatformId) &&
    getPlatformInspector(platformId).supportsWebSession

  if (fallback.openMode === 'in_app_partition' && supportsInAppWeb) {
    if (bot && botState.selectedBotId !== bot.id) {
      botState.selectBot(bot.id)
    }
    botState.openWebSessionAt(targetUrl)
    return { ok: true, mode: 'in_app_partition', url: targetUrl }
  }

  const bridge = getBridge()
  if (bridge?.webViews?.openInPartition) {
    void bridge.webViews.openInPartition({
      accountId: envelope.accountId,
      url: targetUrl,
      title: fallback.label
    })
    return { ok: true, mode: 'popup_partition', url: targetUrl }
  }

  if (bridge?.muse?.openHttps) {
    void bridge.muse.openHttps(targetUrl)
    return { ok: true, mode: 'external_https', url: targetUrl }
  }

  // Fallback for non-Electron browser / test environments where WebSessionPane is supported
  if (supportsInAppWeb) {
    botState.openWebSessionAt(targetUrl)
    return { ok: true, mode: 'in_app_partition', url: targetUrl }
  }

  return { ok: true, mode: 'external_https', url: targetUrl }
}

interface OptionCapableAdapter {
  selectOptionWidget?: (args: {
    accountId: string
    conversationId: string
    hostMessageId: string
    widget: ChatOptionWidget
    selectedText: string
    optionIndex: number
    agentId?: string
    sessionId?: string
  }) => Promise<void>
}

function findMatchingOptionWidget(
  botId: string,
  messageId: string,
  envelope: RichMessageEnvelope
): ChatOptionWidget | undefined {
  const list = useBotStore.getState().messages[botId] ?? []
  const msg = list.find((m) => m.id === messageId)
  if (!msg?.widgets?.length) return undefined
  const nativeWidgetId = envelope.rawPayloadRef.nativeWidgetId
  return (
    msg.widgets.find((w) => nativeWidgetId && w.widgetId === nativeWidgetId) ??
    msg.widgets[0]
  )
}

function markOptionWidgetSelectedInStore(
  botId: string,
  messageId: string,
  widgetId: string | undefined,
  selectedText: string
): void {
  if (!widgetId) return
  useBotStore.setState((s) => {
    const msgs = s.messages[botId]
    if (!msgs) return s
    let changed = false
    const next = msgs.map((m) => {
      if (m.id !== messageId || !m.widgets) return m
      const nextWidgets = m.widgets.map((w) => {
        if (w.widgetId !== widgetId) return w
        changed = true
        return { ...w, selectedText }
      })
      return changed ? { ...m, widgets: nextWidgets } : m
    })
    return changed ? { messages: { ...s.messages, [botId]: next } } : s
  })
}

/**
 * Creates the real desktop `NativeActionExecutor` injected into `RichActionRouter`.
 * Every branch executes a verified native IPC/adapter call — NEVER synthesizes plain chat text.
 */
export function createDesktopNativeActionExecutor(): NativeActionExecutor {
  return async (
    envelope: RichMessageEnvelope,
    request: InteractiveActionRequest
  ): Promise<NativeDispatchReceipt> => {
    const botState = useBotStore.getState()
    const bot = botState.bots.find((b) => b.id === request.botId)
    const platformId = request.platformId
    const accountId = request.accountId
    const agentId = bot?.selectedAgentId ?? ''
    const sessionId = request.sessionId ?? bot?.activeSessionId ?? ''

    const payload = request.payload
    switch (payload.kind) {
      case 'choice_select': {
        if (platformId === 'claude') {
          return { accepted: false, errorMessage: 'Claude 适配器暂未接入，不支持原生选项回传' }
        }
        const adapter = adapterRegistry.get(platformId) as OptionCapableAdapter | undefined
        if (!adapter?.selectOptionWidget) {
          return {
            accepted: false,
            errorMessage: `${platformId} 未暴露原生 selectOptionWidget 回调（已拒绝降级为纯文本发送）`
          }
        }
        const existingWidget = findMatchingOptionWidget(request.botId, request.messageId, envelope)
        const fallbackWidget: ChatOptionWidget = existingWidget ?? {
          kind: 'option',
          widgetId: envelope.rawPayloadRef.nativeWidgetId ?? envelope.envelopeId,
          entryId: envelope.rawPayloadRef.nativeEntryId,
          cardVersion: envelope.rawPayloadRef.nativeCardVersion ?? envelope.version,
          options:
            envelope.component.kind === 'choice_single'
              ? envelope.component.options.map((o) => o.label)
              : [payload.selectedText],
          optionValues:
            envelope.component.kind === 'choice_single'
              ? envelope.component.options.map((o) => o.value ?? o.optionId)
              : [payload.optionId],
          buttonStyle: 'dotted_lines',
          baseVersion: envelope.version
        }
        await adapter.selectOptionWidget({
          accountId,
          conversationId: request.conversationId,
          hostMessageId: request.messageId,
          widget: fallbackWidget,
          selectedText: payload.selectedText,
          optionIndex: payload.optionIndex,
          ...(agentId ? { agentId } : {}),
          ...(sessionId ? { sessionId } : {})
        })
        markOptionWidgetSelectedInStore(
          request.botId,
          request.messageId,
          existingWidget?.widgetId,
          payload.selectedText
        )
        return {
          accepted: true,
          summary: payload.selectedText
        }
      }

      case 'multi_choice_select': {
        return {
          accepted: false,
          errorMessage: `${platformId} 暂未暴露原生多选写回 RPC，请使用原生会话操作`
        }
      }

      case 'approval_decide': {
        if (
          envelope.component.kind === 'approval' &&
          envelope.component.approvalType === 'dsbot_secret_allow' &&
          platformId === 'ds-bot'
        ) {
          const secretsStore = useDsBotSecretsStore.getState()
          if (payload.decision === 'deny' || payload.decision === 'deny_always') {
            const res = await secretsStore.cancel(accountId, payload.approvalId)
            return res.ok
              ? { accepted: true, summary: '已取消密钥使用请求' }
              : { accepted: false, errorMessage: res.message ?? 'DS-Bot 取消密钥请求失败' }
          }
          const res = await secretsStore.allow(accountId, payload.approvalId)
          return res.ok
            ? { accepted: true, summary: '已授权使用密钥' }
            : { accepted: false, errorMessage: res.message ?? 'DS-Bot 授权密钥失败' }
        }

        if (platformId === 'claude') {
          return { accepted: false, errorMessage: 'Claude 适配器暂未接入，不支持原生审批回传' }
        }
        const adapter = adapterRegistry.get(platformId)
        if (!adapter?.decideApproval) {
          return {
            accepted: false,
            errorMessage: `${platformId} 未暴露原生 decideApproval 回调，请前往原生会话确认`
          }
        }
        const matchedOpt =
          envelope.component.kind === 'approval'
            ? envelope.component.options.find((o) => o.optionId === payload.optionId)
            : undefined
        await adapter.decideApproval(
          accountId,
          payload.approvalId,
          payload.decision,
          {
            scope: payload.scope ?? matchedOpt?.scope,
            opensUrl: matchedOpt?.opensUrl
          }
        )
        return {
          accepted: true,
          summary: matchedOpt?.label ?? payload.decision
        }
      }

      case 'form_submit': {
        if (envelope.component.kind !== 'form') {
          return { accepted: false, errorMessage: 'Form component mismatch' }
        }
        const formComp = envelope.component
        if (formComp.formKind === 'dsbot_secret' && platformId === 'ds-bot') {
          const firstField = formComp.fields[0]
          const rawVal = (firstField ? payload.values[firstField.fieldId] : '') ?? ''
          const secretsStore = useDsBotSecretsStore.getState()
          const scope = payload.saveToVault ? 'all' : 'bot'
          const res = rawVal.trim().startsWith('op://')
            ? await secretsStore.fillReference(accountId, formComp.formId, rawVal.trim(), scope)
            : await secretsStore.fill(accountId, formComp.formId, rawVal, scope)
          return res.ok
            ? { accepted: true, summary: `${formComp.title}（已安全提交，凭据已脱敏）` }
            : { accepted: false, errorMessage: res.message ?? 'DS-Bot 密钥写入失败' }
        }

        if (platformId === 'grok') {
          const grok = getBridge()?.grok
          if (!grok?.rpc) {
            return { accepted: false, errorMessage: 'Grok IPC 不可用，无法执行原生表单回传' }
          }
          let res: { ok: boolean; message?: string }
          if (formComp.formKind === 'messaging_card') {
            res = await grok.rpc({
              accountId,
              op: 'answerMessagingCard',
              cardId: formComp.formId,
              version: envelope.rawPayloadRef.nativeCardVersion ?? envelope.version,
              answer: 'SUBMIT',
              values: { ...payload.values }
            })
          } else if (formComp.formKind === 'secret_request') {
            const firstField = formComp.fields[0]
            const secretValue = (firstField ? payload.values[firstField.fieldId] : '') ?? ''
            res = await grok.rpc({
              accountId,
              op: 'submitSecret',
              agentId,
              entryId: formComp.formId,
              value: secretValue,
              sessionId
            })
          } else {
            res = await grok.rpc({
              accountId,
              op: 'submitUserForm',
              agentId,
              entryId: formComp.formId,
              values: { ...payload.values },
              saveToVault: Boolean(payload.saveToVault),
              sessionId
            })
          }
          if (!res.ok) {
            return { accepted: false, errorMessage: res.message || 'Grok 原生表单回传失败' }
          }
          const hasSecret =
            formComp.riskLevel === 'secret_credential' ||
            formComp.fields.some((f) => f.secret)
          return {
            accepted: true,
            summary: hasSecret ? `${formComp.title}（已安全提交，凭据已脱敏）` : `${formComp.title}（已提交）`
          }
        }

        return {
          accepted: false,
          errorMessage: `${platformId} 未暴露原生表单写回通道，请打开官方原生会话填写`
        }
      }

      case 'button_click': {
        if (envelope.component.kind !== 'action_buttons') {
          return { accepted: false, errorMessage: 'Action button component mismatch' }
        }
        const btn = envelope.component.buttons.find((b) => b.actionId === payload.buttonActionId)
        if (!btn) {
          return { accepted: false, errorMessage: 'Action button not found' }
        }
        const harkProvider = btn.commandRef?.startsWith('hark:connect:')
          ? btn.commandRef.slice('hark:connect:'.length).trim()
          : undefined

        if (platformId === 'hark' && harkProvider) {
          const hark = getBridge()?.hark
          if (hark?.rpc) {
            const res = await hark.rpc({
              accountId,
              op: 'call',
              method: 'POST',
              path: '/connectors/link-sessions',
              body: {
                provider: harkProvider,
                returnUrl: 'https://app.hark.com/settings/connected-accounts',
                origin: 'chat'
              }
            })
            if (res.ok && res.data && typeof res.data === 'object') {
              const data = res.data as Record<string, unknown>
              const startUrl = String(data['startUrl'] ?? data['url'] ?? data['authUrl'] ?? '')
              if (isSafeActionUrl(startUrl, 'hark')) {
                openNativeSessionFromFallback(
                  { ...envelope.nativeFallback, url: startUrl, openMode: 'external_https' },
                  envelope,
                  startUrl
                )
                return { accepted: true, summary: `已打开 ${btn.label} 授权页` }
              }
            }
          }
          const fallbackConnectUrl = 'https://app.hark.com/settings/connected-accounts'
          openNativeSessionFromFallback(
            { ...envelope.nativeFallback, url: fallbackConnectUrl, openMode: 'external_https' },
            envelope,
            fallbackConnectUrl
          )
          return { accepted: true, summary: `已跳转 Hark 连接管理页 (${btn.label})` }
        }

        return {
          accepted: false,
          errorMessage: '该按钮无原生回传 RPC，已拦截纯文本伪造，请使用原生会话操作'
        }
      }

      case 'open_native_session': {
        const opened = openNativeSessionFromFallback(
          envelope.nativeFallback,
          envelope,
          payload.targetUrl
        )
        return opened.ok
          ? { accepted: true, summary: envelope.nativeFallback.label }
          : { accepted: false, errorMessage: opened.errorMessage }
      }
    }
  }
}
