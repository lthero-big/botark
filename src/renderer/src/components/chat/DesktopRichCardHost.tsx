import { memo, useEffect, useMemo, useState } from 'react'
import {
  buildBotRouteKey,
  type InteractiveActionPayload,
  type InteractiveActionRequest,
  type NativeWebFallback,
  type RichMessageEnvelope
} from '@shared/richMessage'
import { RichMessageCard } from '@/components/rich/RichMessageCard'
import { Button } from '@/components/ui/Button'
import { richEnvelopeScopeKey, useRichActionStore } from '@/store/richActionStore'
import type { NativeDocumentTarget } from './NativeDocumentDialog'

export interface DesktopRichCardHostProps {
  readonly envelope: RichMessageEnvelope
  readonly viewport?: 'desktop' | 'mobile'
  readonly deviceId?: string
  readonly onOpenDoc?: (target: NativeDocumentTarget) => void
  readonly className?: string
}

/**
 * Connects `RichMessageCard` to the desktop `useRichActionStore` (`RichActionRouter`),
 * handling envelope registration, real native RPC write-back, idempotency,
 * `VERSION_CONFLICT`, sensitive confirmation, offline edit/revoke, and safe
 * native-web fallback (`WebSessionPane`).
 */
export const DesktopRichCardHost = memo(function DesktopRichCardHost({
  envelope,
  viewport = 'desktop',
  deviceId = 'desktop_renderer',
  onOpenDoc,
  className
}: DesktopRichCardHostProps) {
  const scopeKey = useMemo(
    () => richEnvelopeScopeKey(envelope, envelope.envelopeId),
    [envelope]
  )
  const ensureEnvelope = useRichActionStore((s) => s.ensureEnvelope)
  const dispatchAction = useRichActionStore((s) => s.dispatchAction)
  const editOfflineDraft = useRichActionStore((s) => s.editOfflineDraft)
  const revokeOfflineDraft = useRichActionStore((s) => s.revokeOfflineDraft)
  const openNativeSession = useRichActionStore((s) => s.openNativeSession)

  const liveEnvelope = useRichActionStore((s) => s.envelopes[scopeKey]) ?? envelope
  const pendingDraftId = useRichActionStore((s) => s.pendingDraftIds[scopeKey])
  const errorMessage = useRichActionStore((s) => s.errors[scopeKey])

  const [editingDraftId, setEditingDraftId] = useState<string | null>(null)
  const [editOptionId, setEditOptionId] = useState<string>('')
  const [editCustomText, setEditCustomText] = useState<string>('')
  const [editError, setEditError] = useState<string | null>(null)

  useEffect(() => {
    ensureEnvelope(envelope)
  }, [ensureEnvelope, envelope])

  const scopeContext = useMemo(
    () => ({
      authorizedHubId: liveEnvelope.hubId,
      authorizedAccountId: liveEnvelope.accountId,
      authorizedProviderId: liveEnvelope.providerId,
      authorizedBotId: liveEnvelope.botId
    }),
    [liveEnvelope.hubId, liveEnvelope.accountId, liveEnvelope.providerId, liveEnvelope.botId]
  )

  const handleDispatch = async (request: InteractiveActionRequest) => {
    await dispatchAction(request, scopeContext)
  }

  const handleOpenNative = (fallback: NativeWebFallback, currentEnv: RichMessageEnvelope) => {
    openNativeSession(fallback, currentEnv)
  }

  const handleOpenInCanvas =
    onOpenDoc && liveEnvelope.component.kind === 'artifact_card'
      ? (currentEnv: RichMessageEnvelope) => {
          if (currentEnv.component.kind !== 'artifact_card') return
          onOpenDoc({
            accountId: currentEnv.accountId,
            title: currentEnv.component.title,
            markdown: currentEnv.component.summary,
            path: currentEnv.component.documentPath,
            mimeType: 'text/markdown'
          })
        }
      : undefined

  const handleStartEditOffline = (draftId: string, currentEnv: RichMessageEnvelope) => {
    setEditError(null)
    setEditingDraftId(draftId)
    if (currentEnv.component.kind === 'choice_single') {
      const firstOpt = currentEnv.component.options[0]
      setEditOptionId(firstOpt?.optionId ?? '')
      setEditCustomText(currentEnv.selectedSummary ?? firstOpt?.label ?? '')
    } else if (currentEnv.component.kind === 'approval') {
      const firstOpt = currentEnv.component.options[0]
      setEditOptionId(firstOpt?.optionId ?? '')
      setEditCustomText('')
    } else {
      setEditOptionId('')
      setEditCustomText(currentEnv.selectedSummary ?? '')
    }
  }

  const handleCommitEditOffline = () => {
    if (!editingDraftId) return
    const comp = liveEnvelope.component
    let payload: InteractiveActionPayload | null = null

    if (comp.kind === 'choice_single') {
      const idx = comp.options.findIndex((o) => o.optionId === editOptionId)
      const opt = idx >= 0 ? comp.options[idx] : undefined
      if (opt) {
        payload = {
          kind: 'choice_select',
          optionId: opt.optionId,
          optionIndex: idx,
          selectedText: opt.label
        }
      } else if (comp.allowCustomInput && editCustomText.trim()) {
        payload = {
          kind: 'choice_select',
          optionId: 'custom',
          optionIndex: -1,
          selectedText: editCustomText.trim(),
          isCustomInput: true
        }
      }
    } else if (comp.kind === 'approval') {
      const opt = comp.options.find((o) => o.optionId === editOptionId)
      if (opt) {
        payload = {
          kind: 'approval_decide',
          approvalId: comp.approvalId,
          optionId: opt.optionId,
          decision: opt.decision,
          scope: opt.scope
        }
      }
    }

    if (!payload) {
      // Fallback: revoke back to active so user can edit full form/selection cleanly
      revokeOfflineDraft(editingDraftId, scopeContext)
      setEditingDraftId(null)
      return
    }

    const res = editOfflineDraft(editingDraftId, { payload }, scopeContext)
    if (!res.ok) {
      setEditError(res.errorMessage ?? '更新离线待发操作失败')
      return
    }
    setEditingDraftId(null)
    setEditError(null)
  }

  const handleRevokeOffline = (draftId: string) => {
    revokeOfflineDraft(draftId, scopeContext)
    if (editingDraftId === draftId) setEditingDraftId(null)
  }

  return (
    <div
      data-desktop-rich-card-host={liveEnvelope.envelopeId}
      data-route-key={buildBotRouteKey(liveEnvelope)}
      className="flex w-full flex-col gap-1.5"
    >
      <RichMessageCard
        envelope={liveEnvelope}
        viewport={viewport}
        deviceId={deviceId}
        pendingDraftId={pendingDraftId}
        errorMessage={errorMessage ?? editError ?? undefined}
        onDispatchAction={handleDispatch}
        onOpenNativeSession={handleOpenNative}
        onOpenInCanvas={handleOpenInCanvas}
        onEditOfflineDraft={pendingDraftId ? handleStartEditOffline : undefined}
        onRevokeOfflineDraft={pendingDraftId ? handleRevokeOffline : undefined}
        className={className}
      />

      {editingDraftId &&
        liveEnvelope.state === 'offline_pending' &&
        (liveEnvelope.component.kind === 'choice_single' || liveEnvelope.component.kind === 'approval') && (
          <div
            data-offline-draft-editor={editingDraftId}
            className="flex max-w-[680px] flex-wrap items-center gap-2 rounded-xl border border-line-strong bg-surface px-3 py-2 text-[12px] shadow-soft"
          >
            <span className="font-medium text-ink-secondary">修改离线待发选择：</span>
            <select
              aria-label="修改离线待发选项"
              value={editOptionId}
              onChange={(e) => setEditOptionId(e.target.value)}
              className="min-h-[30px] rounded-lg border border-line-strong bg-main px-2 text-[12px] text-ink outline-none focus:border-accent-600"
            >
              {liveEnvelope.component.options.map((opt) => (
                <option key={opt.optionId} value={opt.optionId}>
                  {opt.label}
                </option>
              ))}
            </select>
            <Button size="sm" variant="primary" onClick={handleCommitEditOffline}>
              保存待发
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditingDraftId(null)}>
              取消
            </Button>
          </div>
        )}
    </div>
  )
})
