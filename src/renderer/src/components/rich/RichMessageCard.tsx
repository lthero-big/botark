import { memo, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  Globe,
  KeyRound,
  Monitor,
  Pencil,
  ShieldAlert,
  Undo2
} from 'lucide-react'
import {
  RICH_MESSAGE_SCHEMA_VERSION,
  buildBotRouteKey,
  isSafeActionUrl,
  type InteractiveActionPayload,
  type InteractiveActionRequest,
  type NativeWebFallback,
  type RichMessageEnvelope
} from '@shared/richMessage'
import { ArkShieldVaultSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { BotIdentityHeader, type BotIdentityHeaderDensity } from './BotIdentityHeader'

export interface RichMessageCardProps {
  readonly envelope: RichMessageEnvelope
  readonly viewport?: 'desktop' | 'mobile'
  readonly density?: BotIdentityHeaderDensity
  readonly deviceId?: string
  readonly pendingDraftId?: string
  readonly errorMessage?: string
  readonly onDispatchAction?: (request: InteractiveActionRequest) => void | Promise<void>
  readonly onOpenNativeSession?: (fallback: NativeWebFallback, envelope: RichMessageEnvelope) => void
  readonly onOpenInCanvas?: (envelope: RichMessageEnvelope) => void
  readonly onEditOfflineDraft?: (draftId: string, envelope: RichMessageEnvelope) => void
  readonly onRevokeOfflineDraft?: (draftId: string, envelope: RichMessageEnvelope) => void
  readonly className?: string
}

interface PendingConfirmState {
  readonly label: string
  readonly prompt: string
  readonly actionId: string
  readonly payload: InteractiveActionPayload
}

function buildRequest(
  envelope: RichMessageEnvelope,
  deviceId: string,
  actionId: string,
  payload: InteractiveActionPayload,
  confirmationAccepted?: boolean
): InteractiveActionRequest {
  const nowMs = Date.now()
  return {
    schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
    idempotencyKey: `${envelope.envelopeId}:${actionId}:v${envelope.version}`,
    actionId,
    envelopeId: envelope.envelopeId,
    hubId: envelope.hubId,
    providerId: envelope.providerId,
    accountId: envelope.accountId,
    botId: envelope.botId,
    platformId: envelope.platformId,
    conversationId: envelope.conversationId,
    sessionId: envelope.sessionId,
    messageId: envelope.messageId,
    expectedVersion: envelope.version,
    deviceId,
    requestedAtMs: nowMs,
    ...(confirmationAccepted ? { confirmationAccepted: true } : {}),
    payload
  }
}

/**
 * Cross-provider, desktop + 375/390px mobile clickable RichMessageCard.
 *
 * Reuses BotArk's Sand Light semantic tokens (`bg-surface`, `border-line-strong`,
 * `bg-accent-600`, `status-*-ink`, `shadow-card`), enforces strict 4-tuple routing,
 * never forges unsupported clicks into plain text, gates sensitive actions with
 * inline confirmation, supports offline edit/revoke, and preserves one-click native web handoff.
 */
export const RichMessageCard = memo(function RichMessageCard(props: RichMessageCardProps) {
  const scopeInstanceKey = `${buildBotRouteKey(props.envelope)}::${props.envelope.envelopeId}::${props.envelope.messageId}`
  return <RichMessageCardInner key={scopeInstanceKey} {...props} />
})

function RichMessageCardInner({
  envelope,
  viewport = 'desktop',
  density = 'inspector',
  deviceId = 'desktop_renderer',
  pendingDraftId,
  errorMessage,
  onDispatchAction,
  onOpenNativeSession,
  onOpenInCanvas,
  onEditOfflineDraft,
  onRevokeOfflineDraft,
  className
}: RichMessageCardProps) {
  const isMobile = viewport === 'mobile'
  const routeKey = buildBotRouteKey(envelope)
  const isLocked =
    envelope.state === 'responded' ||
    envelope.state === 'expired' ||
    envelope.state === 'disabled' ||
    envelope.state === 'submitting'
  const isOfflinePending = envelope.state === 'offline_pending'

  const [selectedMulti, setSelectedMulti] = useState<string[]>(() =>
    envelope.component.kind === 'choice_multi' && envelope.component.selectedOptionIds
      ? [...envelope.component.selectedOptionIds]
      : []
  )
  const [customInputOpen, setCustomInputOpen] = useState(false)
  const [customText, setCustomText] = useState('')
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmState | null>(null)
  const [formValues, setFormValues] = useState<Record<string, string>>(() => {
    if (envelope.component.kind !== 'form') return {}
    const init: Record<string, string> = {}
    for (const f of envelope.component.fields) {
      init[f.fieldId] = f.options?.[0]?.id ?? ''
    }
    return init
  })
  const [saveToVault, setSaveToVault] = useState(
    envelope.component.kind === 'form' && Boolean(envelope.component.supportsSaveToVault)
  )
  const [localError, setLocalError] = useState<string | null>(null)

  const touchBtnCls = isMobile ? 'min-h-[44px] px-4 text-[13.5px]' : 'min-h-[34px] px-3 text-[12.5px]'

  const triggerAction = (
    actionId: string,
    payload: InteractiveActionPayload,
    opts?: { requiresConfirmation?: boolean; confirmLabel?: string; confirmPrompt?: string }
  ) => {
    if (isLocked || isOfflinePending) return
    setLocalError(null)
    if (opts?.requiresConfirmation) {
      setPendingConfirm({
        actionId,
        payload,
        label: opts.confirmLabel ?? '确认执行',
        prompt: opts.confirmPrompt ?? '该操作具有敏感权限或外部副作用，请二次确认后再回传至原账号原会话。'
      })
      return
    }
    void onDispatchAction?.(buildRequest(envelope, deviceId, actionId, payload))
  }

  const confirmPendingAction = () => {
    if (!pendingConfirm) return
    const current = pendingConfirm
    setPendingConfirm(null)
    void onDispatchAction?.(buildRequest(envelope, deviceId, current.actionId, current.payload, true))
  }

  const safeNativeFallbackUrl = isSafeActionUrl(envelope.nativeFallback.url, envelope.platformId)

  const openNative = () => {
    if (!safeNativeFallbackUrl) {
      setLocalError('已拦截不安全的原生会话链接协议')
      return
    }
    onOpenNativeSession?.(envelope.nativeFallback, envelope)
  }

  const c = envelope.component
  const isApproval = c.kind === 'approval'

  const renderBody = () => {
    switch (c.kind) {
      case 'choice_single': {
        const isNativeRpc = c.dispatchMode === 'native_rpc'
        return (
          <div className="mt-2.5 flex flex-col gap-2">
            {c.title && <p className="text-[13.5px] font-semibold text-ink">{c.title}</p>}
            {c.prompt && <p className="text-[12.5px] leading-5 text-ink-secondary">{c.prompt}</p>}
            <div className="flex flex-wrap gap-2" role="group" aria-label={c.title ?? '单选建议'}>
              {c.options.map((opt, idx) => {
                const isSelected =
                  envelope.selectedSummary === opt.label || c.selectedOptionId === opt.optionId
                return (
                  <button
                    key={opt.optionId}
                    type="button"
                    aria-pressed={isSelected}
                    disabled={isLocked || isOfflinePending || opt.disabled}
                    onClick={() => {
                      if (!isNativeRpc) {
                        openNative()
                        return
                      }
                      triggerAction(
                        `choice_${opt.optionId}`,
                        {
                          kind: 'choice_select',
                          optionId: opt.optionId,
                          optionIndex: idx,
                          selectedText: opt.label
                        },
                        { requiresConfirmation: c.requiresConfirmation }
                      )
                    }}
                    className={cn(
                      'inline-flex items-center justify-center gap-1.5 rounded-full border font-medium transition-colors',
                      touchBtnCls,
                      isSelected
                        ? 'border-accent-600 bg-accent-50 text-accent-700 ring-1 ring-accent-500/40'
                        : isNativeRpc
                          ? 'border-line-strong bg-main text-ink hover:bg-hover'
                          : 'border-dashed border-line-strong bg-sunken/50 text-ink-secondary hover:bg-hover',
                      (isLocked || isOfflinePending || opt.disabled) && !isSelected && 'opacity-50'
                    )}
                  >
                    {isSelected && <Check className="size-3.5 shrink-0" aria-hidden />}
                    <span>{opt.label}</span>
                  </button>
                )
              })}
              {c.allowCustomInput && isNativeRpc && !isLocked && !isOfflinePending && (
                <button
                  type="button"
                  onClick={() => setCustomInputOpen((v) => !v)}
                  className={cn(
                    'inline-flex items-center justify-center rounded-full border border-dashed border-line-strong bg-surface text-ink-secondary hover:bg-hover',
                    touchBtnCls
                  )}
                >
                  自定义…
                </button>
              )}
            </div>

            {customInputOpen && isNativeRpc && !isLocked && !isOfflinePending && (
              <form
                className="flex flex-col gap-2 sm:flex-row"
                onSubmit={(e) => {
                  e.preventDefault()
                  const trimmed = customText.trim()
                  if (!trimmed) return
                  triggerAction('choice_custom', {
                    kind: 'choice_select',
                    optionId: 'custom',
                    optionIndex: -1,
                    selectedText: trimmed,
                    isCustomInput: true
                  })
                  setCustomText('')
                  setCustomInputOpen(false)
                }}
              >
                <input
                  type="text"
                  value={customText}
                  onChange={(e) => setCustomText(e.target.value)}
                  placeholder={c.customInputPlaceholder ?? '输入自定义回复'}
                  className="min-h-[40px] flex-1 rounded-full border border-line-strong bg-main px-3.5 text-[13px] text-ink outline-none focus:border-accent-600"
                />
                <Button type="submit" variant="primary" size="sm" className={touchBtnCls}>
                  原生提交
                </Button>
              </form>
            )}

            {!isNativeRpc && (
              <p className="text-[11.5px] text-ink-muted">
                {envelope.fallbackReason ?? '该平台不提供原生选项写回接口，BotArk 不会将点击伪装为纯文本发送。'}
              </p>
            )}
          </div>
        )
      }

      case 'choice_multi': {
        const isNativeRpc = c.dispatchMode === 'native_rpc'
        const toggleOption = (id: string) => {
          if (isLocked || isOfflinePending) return
          setSelectedMulti((prev) =>
            prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
          )
        }
        return (
          <div className="mt-2.5 flex flex-col gap-2">
            {c.title && <p className="text-[13.5px] font-semibold text-ink">{c.title}</p>}
            {c.prompt && <p className="text-[12.5px] leading-5 text-ink-secondary">{c.prompt}</p>}
            <div className="flex flex-wrap gap-2" role="group" aria-label={c.title ?? '多选建议'}>
              {c.options.map((opt) => {
                const picked = selectedMulti.includes(opt.optionId)
                return (
                  <button
                    key={opt.optionId}
                    type="button"
                    aria-pressed={picked}
                    disabled={isLocked || isOfflinePending || opt.disabled || !isNativeRpc}
                    onClick={() => toggleOption(opt.optionId)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-xl border font-medium transition-colors',
                      touchBtnCls,
                      picked
                        ? 'border-accent-600 bg-accent-50 text-accent-700'
                        : 'border-line-strong bg-main text-ink hover:bg-hover',
                      (!isNativeRpc || isLocked || isOfflinePending) && 'opacity-60'
                    )}
                  >
                    {picked && <Check className="size-3.5 shrink-0" aria-hidden />}
                    <span>{opt.label}</span>
                  </button>
                )
              })}
            </div>
            {isNativeRpc && !isLocked && !isOfflinePending && (
              <div className="flex justify-end">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={selectedMulti.length === 0}
                  className={cn(touchBtnCls, isMobile && 'w-full')}
                  onClick={() =>
                    triggerAction(
                      'choice_multi_submit',
                      { kind: 'multi_choice_select', optionIds: selectedMulti },
                      { requiresConfirmation: c.requiresConfirmation }
                    )
                  }
                >
                  提交已选（{selectedMulti.length}）
                </Button>
              </div>
            )}
            {!isNativeRpc && (
              <p className="text-[11.5px] text-ink-muted">
                {envelope.fallbackReason ?? '该多选卡片需在官方原生会话完成提交。'}
              </p>
            )}
          </div>
        )
      }

      case 'action_buttons': {
        return (
          <div className="mt-2.5 flex flex-col gap-2">
            {c.title && <p className="text-[13.5px] font-semibold text-ink">{c.title}</p>}
            {c.body && <p className="text-[13px] leading-5 text-ink-secondary">{c.body}</p>}
            <div className={cn('flex flex-wrap gap-2', isMobile && 'flex-col')}>
              {c.buttons.map((btn) => {
                const canDispatch =
                  btn.dispatchMode === 'native_rpc' || btn.dispatchMode === 'native_oauth_link'
                return (
                  <Button
                    key={btn.actionId}
                    size="sm"
                    variant={btn.style === 'primary' ? 'primary' : btn.style === 'danger' ? 'danger' : 'secondary'}
                    disabled={isLocked || isOfflinePending || btn.disabled}
                    className={cn(touchBtnCls, isMobile && 'w-full')}
                    onClick={() => {
                      if (!canDispatch) {
                        openNative()
                        return
                      }
                      triggerAction(
                        btn.actionId,
                        { kind: 'button_click', buttonActionId: btn.actionId },
                        {
                          requiresConfirmation:
                            btn.requiresConfirmation ||
                            btn.riskLevel === 'external_side_effect' ||
                            btn.riskLevel === 'secret_credential',
                          confirmLabel: btn.label,
                          confirmPrompt: btn.confirmationPrompt
                        }
                      )
                    }}
                  >
                    <span>{btn.label}</span>
                    {btn.dispatchMode === 'native_oauth_link' && (
                      <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                    )}
                  </Button>
                )
              })}
            </div>
          </div>
        )
      }

      case 'approval': {
        const isNativeRpc = c.dispatchMode === 'native_rpc'
        return (
          <div className="mt-2.5 flex flex-col gap-2.5">
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-status-attention/12 text-status-attention-ink">
                <ArkShieldVaultSvg className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] leading-5 font-semibold text-ink">{c.title}</p>
                {c.description && (
                  <p className="mt-0.5 text-[12.5px] leading-5 text-ink-secondary">{c.description}</p>
                )}
                {c.facts && c.facts.length > 0 && (
                  <>
                    <button
                      type="button"
                      aria-expanded={detailsOpen}
                      onClick={() => setDetailsOpen((v) => !v)}
                      className="mt-1 inline-flex items-center gap-1 text-[12px] text-ink-muted hover:text-ink"
                    >
                      {detailsOpen ? '收起审批详情' : '展开审批详情'}
                      <ChevronDown
                        className={cn('size-3.5 transition-transform', detailsOpen && 'rotate-180')}
                        aria-hidden
                      />
                    </button>
                    {detailsOpen && (
                      <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-xl bg-sunken px-3 py-2 text-[12px]">
                        {c.facts.map((f) => (
                          <div key={f.key} className="contents">
                            <dt className="text-ink-muted">{f.key}</dt>
                            <dd className="min-w-0 break-all text-ink">{f.value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </>
                )}
              </div>
            </div>

            {isNativeRpc ? (
              <div className={cn('flex flex-wrap justify-end gap-2', isMobile && 'flex-col')}>
                {c.options.map((opt, idx) => (
                  <Button
                    key={opt.optionId}
                    size="sm"
                    variant={
                      idx === 0 && opt.decision !== 'deny' && opt.decision !== 'deny_always'
                        ? 'primary'
                        : 'secondary'
                    }
                    disabled={isLocked || isOfflinePending}
                    className={cn(touchBtnCls, isMobile && 'w-full')}
                    onClick={() =>
                      triggerAction(
                        `approval_${opt.optionId}`,
                        {
                          kind: 'approval_decide',
                          approvalId: c.approvalId,
                          optionId: opt.optionId,
                          decision: opt.decision,
                          scope: opt.scope
                        },
                        {
                          requiresConfirmation:
                            opt.requiresConfirmation ||
                            opt.decision === 'allow_always' ||
                            opt.decision === 'deny_always',
                          confirmLabel: opt.label,
                          confirmPrompt: `「${opt.label}」会影响后续自动授权范围（${c.host ?? c.serviceName ?? '当前服务'}），确认继续？`
                        }
                      )
                    }
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            ) : (
              <p className="rounded-xl bg-sunken/70 px-3 py-2 text-[12px] text-ink-secondary">
                {envelope.fallbackReason ?? '该平台暂未暴露原生审批回传接口，请点击下方按钮前往官方原生会话确认。'}
              </p>
            )}
          </div>
        )
      }

      case 'form': {
        const isNativeRpc = c.dispatchMode === 'native_rpc'
        const handleFormSubmit = (e: FormEvent) => {
          e.preventDefault()
          if (isLocked || isOfflinePending || !isNativeRpc) return
          for (const field of c.fields) {
            if (field.required && !(formValues[field.fieldId] ?? '').trim()) {
              setLocalError(`请填写必填项：${field.label}`)
              return
            }
          }
          triggerAction(
            `form_${c.formId}`,
            {
              kind: 'form_submit',
              formId: c.formId,
              values: formValues,
              saveToVault: c.supportsSaveToVault ? saveToVault : undefined
            },
            {
              requiresConfirmation: c.requiresConfirmation,
              confirmLabel: c.submitLabel ?? '提交表单',
              confirmPrompt:
                c.riskLevel === 'secret_credential'
                  ? '即将向原 Bot 原账号安全提交凭据（不会在跨端摘要中回显明文），确认提交？'
                  : '确认将表单内容回传至原 Bot 原会话？'
            }
          )
        }

        return (
          <form onSubmit={handleFormSubmit} className="mt-2.5 flex flex-col gap-2.5">
            <div className="flex items-start gap-2">
              <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
                <KeyRound className="size-3.5" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[13.5px] font-semibold text-ink">{c.title}</p>
                {c.subtitle && <p className="mt-0.5 text-[12px] text-ink-muted">{c.subtitle}</p>}
              </div>
            </div>

            {c.fields.map((field) => (
              <label key={field.fieldId} className="flex flex-col gap-1 text-[12px]">
                <span className="font-medium text-ink-secondary">
                  {field.label}
                  {field.required && <span className="ml-0.5 text-status-error">*</span>}
                </span>
                {field.fieldType === 'select' && field.options?.length ? (
                  <select
                    disabled={isLocked || isOfflinePending || !isNativeRpc}
                    value={formValues[field.fieldId] ?? field.options[0]?.id ?? ''}
                    onChange={(e) =>
                      setFormValues((prev) => ({ ...prev, [field.fieldId]: e.target.value }))
                    }
                    className="min-h-[38px] rounded-xl border border-line-strong bg-main px-2.5 text-[13px] text-ink outline-none focus:border-accent-600 disabled:opacity-60"
                  >
                    {field.options.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : field.fieldType === 'textarea' ? (
                  <textarea
                    rows={3}
                    disabled={isLocked || isOfflinePending || !isNativeRpc}
                    value={formValues[field.fieldId] ?? ''}
                    placeholder={field.placeholder}
                    onChange={(e) =>
                      setFormValues((prev) => ({ ...prev, [field.fieldId]: e.target.value }))
                    }
                    className="rounded-xl border border-line-strong bg-main px-3 py-2 text-[13px] text-ink outline-none focus:border-accent-600 disabled:opacity-60"
                  />
                ) : (
                  <input
                    type={field.secret || field.fieldType === 'secret' ? 'password' : 'text'}
                    autoComplete="off"
                    disabled={isLocked || isOfflinePending || !isNativeRpc}
                    value={formValues[field.fieldId] ?? ''}
                    placeholder={field.placeholder}
                    onChange={(e) =>
                      setFormValues((prev) => ({ ...prev, [field.fieldId]: e.target.value }))
                    }
                    className="min-h-[38px] rounded-xl border border-line-strong bg-main px-3 text-[13px] text-ink outline-none focus:border-accent-600 disabled:opacity-60"
                  />
                )}
              </label>
            ))}

            {c.supportsSaveToVault && !isLocked && (
              <label className="flex items-center gap-2 rounded-xl bg-sunken/50 px-2.5 py-2 text-[12px] text-ink-secondary">
                <input
                  type="checkbox"
                  checked={saveToVault}
                  onChange={(e) => setSaveToVault(e.target.checked)}
                />
                <span>存入本地安全凭据库（Secret Vault）</span>
              </label>
            )}

            {isNativeRpc && !isLocked && !isOfflinePending && (
              <div className="flex justify-end">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  className={cn(touchBtnCls, isMobile && 'w-full')}
                >
                  {c.submitLabel ?? '原生回传提交'}
                </Button>
              </div>
            )}
          </form>
        )
      }

      case 'artifact_card': {
        return (
          <div className="mt-2.5 flex flex-col gap-2">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600">
                  <FileText className="size-4" aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="truncate text-[13.5px] font-semibold text-ink">{c.title}</p>
                  {c.readOnlyNotice && (
                    <p className="text-[11.5px] text-ink-muted">{c.readOnlyNotice}</p>
                  )}
                </div>
              </div>
              {onOpenInCanvas && (
                <Button
                  size="sm"
                  variant="secondary"
                  className={touchBtnCls}
                  onClick={() => onOpenInCanvas(envelope)}
                >
                  在 Canvas 查看
                </Button>
              )}
            </div>
            {c.summary && (
              <p className="rounded-xl bg-sunken/50 px-3 py-2 text-[12.5px] leading-5 text-ink-secondary">
                {c.summary}
              </p>
            )}
            {c.items && c.items.length > 0 && (
              <ul className="divide-y divide-line rounded-xl border border-line/80 bg-main px-3">
                {c.items.map((item) => (
                  <li
                    key={item.itemId}
                    className="flex items-center justify-between gap-2 py-2 text-[12.5px]"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">{item.title}</p>
                      {item.subtitle && (
                        <p className="truncate text-[11.5px] text-ink-muted">{item.subtitle}</p>
                      )}
                    </div>
                    {item.url ? (
                      isSafeActionUrl(item.url, envelope.platformId) ? (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="shrink-0 text-[11.5px] font-medium text-accent-600 hover:underline"
                        >
                          打开链接
                        </a>
                      ) : (
                        <span
                          data-blocked-unsafe-url
                          className="shrink-0 rounded bg-sunken px-1.5 py-0.5 text-[11px] text-ink-muted"
                        >
                          已拦截不安全链接
                        </span>
                      )
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      }

      case 'session_handoff': {
        return (
          <div className="mt-2.5 flex flex-col gap-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600">
                  {c.cardType === 'vault' ? (
                    <ArkShieldVaultSvg className="size-4" />
                  ) : c.cardType === 'computer' ? (
                    <Monitor className="size-4" aria-hidden />
                  ) : (
                    <Globe className="size-4" aria-hidden />
                  )}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-[13.5px] font-semibold text-ink">{c.title}</p>
                  {c.subtitle && <p className="truncate text-[11.5px] text-ink-muted">{c.subtitle}</p>}
                </div>
              </div>
              {c.statusLabel && (
                <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] text-ink-secondary">
                  {c.statusLabel}
                </span>
              )}
            </div>
            <Button
              variant="secondary"
              size="sm"
              className={cn(touchBtnCls, 'w-full')}
              onClick={openNative}
            >
              <ExternalLink className="size-3.5" aria-hidden />
              {c.actionLabel}
            </Button>
          </div>
        )
      }

      case 'unknown': {
        return (
          <div
            data-rich-fallback="safe_card_with_native_link"
            className="mt-2.5 flex flex-col gap-2 rounded-xl border border-dashed border-line-strong bg-sunken/55 p-3"
          >
            <div className="flex items-start gap-2">
              <ShieldAlert className="mt-0.5 size-4 shrink-0 text-status-attention-ink" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-semibold text-ink">{c.title}</p>
                <p className="mt-0.5 text-[12px] leading-5 text-ink-secondary">{c.summary}</p>
                <p className="mt-1 font-mono text-[11px] text-ink-muted">
                  nativeKind: {envelope.rawPayloadRef.nativeKind}
                </p>
              </div>
            </div>
          </div>
        )
      }
    }
  }

  return (
    <section
      role={isApproval ? 'alertdialog' : 'region'}
      aria-label={`富交互卡片 ${envelope.envelopeId}`}
      data-rich-envelope-id={envelope.envelopeId}
      data-rich-kind={c.kind}
      data-rich-state={envelope.state}
      data-route-key={routeKey}
      data-viewport={viewport}
      className={cn(
        'w-full overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-card',
        isMobile ? 'max-w-full p-3' : 'max-w-[680px] p-3.5',
        className
      )}
    >
      <BotIdentityHeader
        route={envelope}
        identity={envelope.botIdentity}
        state={envelope.state}
        viewport={viewport}
        density={density}
      />

      {renderBody()}

      {/* Inline secondary confirmation bar for sensitive / external-side-effect actions */}
      {pendingConfirm && (
        <div
          role="alert"
          data-confirmation-gate
          className="mt-3 flex flex-col gap-2 rounded-xl border border-status-attention/40 bg-status-attention/8 p-3 text-[12.5px]"
        >
          <div className="flex items-start gap-2 text-status-attention-ink">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <p className="leading-5">{pendingConfirm.prompt}</p>
          </div>
          <div className={cn('flex justify-end gap-2', isMobile && 'flex-col')}>
            <Button
              size="sm"
              variant="secondary"
              className={cn(touchBtnCls, isMobile && 'w-full')}
              onClick={() => setPendingConfirm(null)}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              className={cn(touchBtnCls, isMobile && 'w-full')}
              onClick={confirmPendingAction}
            >
              二次确认：{pendingConfirm.label}
            </Button>
          </div>
        </div>
      )}

      {/* Offline pending draft edit & revoke bar */}
      {isOfflinePending && (
        <div
          data-offline-draft-bar
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-attention/30 bg-status-attention/8 px-3 py-2 text-[12px]"
        >
          <span className="min-w-0 flex-1 text-status-attention-ink">
            离线待发送：{envelope.selectedSummary ?? '已暂存操作'}
          </span>
          {pendingDraftId && (
            <div className="flex items-center gap-1.5">
              {onEditOfflineDraft && (
                <Button
                  size="sm"
                  variant="secondary"
                  className={touchBtnCls}
                  onClick={() => onEditOfflineDraft(pendingDraftId, envelope)}
                >
                  <Pencil className="size-3.5" aria-hidden />
                  编辑
                </Button>
              )}
              {onRevokeOfflineDraft && (
                <Button
                  size="sm"
                  variant="danger"
                  className={touchBtnCls}
                  onClick={() => onRevokeOfflineDraft(pendingDraftId, envelope)}
                >
                  <Undo2 className="size-3.5" aria-hidden />
                  撤销未发项
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Responded summary */}
      {envelope.state === 'responded' && envelope.selectedSummary && (
        <p
          role="status"
          className="mt-2.5 rounded-xl bg-status-online/8 px-3 py-1.5 text-[12px] text-status-online-ink"
        >
          已同步回传：{envelope.selectedSummary}
          {envelope.respondedByDeviceId ? ` · 设备 ${envelope.respondedByDeviceId}` : ''}
        </p>
      )}

      {(localError || errorMessage) && (
        <p role="alert" className="mt-2 text-[12px] text-status-error-ink">
          {localError ?? errorMessage}
        </p>
      )}

      {/* Always-reachable one-click native session footer */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-[11.5px] text-ink-muted">
        <span className="min-w-0 truncate">
          {envelope.fallbackMode === 'safe_card_with_native_link'
            ? '安全降级 · 保留官方原生入口'
            : `v${envelope.version} · ${envelope.platformId}`}
        </span>
        {safeNativeFallbackUrl ? (
          <button
            type="button"
            data-open-native-session
            onClick={openNative}
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-full border border-line-strong bg-main px-2.5 py-1 font-medium text-ink hover:bg-hover',
              isMobile && 'min-h-[36px] px-3'
            )}
          >
            <ExternalLink className="size-3 shrink-0 text-accent-600" aria-hidden />
            <span>{envelope.nativeFallback.label}</span>
          </button>
        ) : (
          <span
            data-blocked-unsafe-native-fallback
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sunken px-2.5 py-1 text-[11px] text-ink-muted"
          >
            <ShieldAlert className="size-3 shrink-0" aria-hidden />
            <span>已拦截不安全原生链接</span>
          </span>
        )}
      </div>
    </section>
  )
}
