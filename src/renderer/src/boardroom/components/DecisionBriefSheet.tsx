import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Edit3,
  FileText,
  Link2,
  Send,
  ShieldCheck,
  X
} from 'lucide-react'
import { cn } from '@/lib/cn'
import type { DecisionBriefState } from '../types'

interface DecisionBriefSheetProps {
  open: boolean
  brief: DecisionBriefState | null
  onClose: () => void
  onSelectVersion: (version: number) => void
  onTogglePrivacyConfirmed: (confirmed: boolean) => void
  onSaveDraft: (patch: {
    title: string
    goal: string
    scopeText: string
    acceptanceText: string
  }) => void
  onSubmitToMultica: () => void
  onJumpToCitation: (messageId: string) => void
}

export function DecisionBriefSheet({
  open,
  brief,
  onClose,
  onSelectVersion,
  onTogglePrivacyConfirmed,
  onSaveDraft,
  onSubmitToMultica,
  onJumpToCitation
}: DecisionBriefSheetProps) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [scopeText, setScopeText] = useState('')
  const [acceptanceText, setAcceptanceText] = useState('')

  const activeVer = brief
    ? brief.versions.find((v) => v.version === brief.activeVersion) ??
      brief.versions[brief.versions.length - 1]
    : undefined

  useEffect(() => {
    if (!activeVer) return
    setTitle(activeVer.title)
    setGoal(activeVer.goal)
    setScopeText(activeVer.scope.join('\n'))
    setAcceptanceText(activeVer.acceptanceCriteria.join('\n'))
    setEditing(false)
  }, [activeVer?.version, open])

  if (!open || !brief || !activeVer) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[rgb(18_20_28/0.36)] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="版本化决策稿与 Multica 提交审批"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-[560px] flex-col overflow-hidden rounded-t-[18px] border border-line bg-main shadow-dialog sm:rounded-2xl">
        <div className="flex justify-center pt-2.5 pb-1 sm:hidden" aria-hidden>
          <span className="h-[5px] w-[52px] rounded-full bg-line-strong" />
        </div>

        <header className="flex items-start justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <FileText className="size-4 text-accent-600" aria-hidden />
              <h2 className="text-[15px] font-semibold text-ink">董事会决策稿（单一需求源）</h2>
              <span className="rounded-full bg-accent-50 px-2 py-0.5 font-mono text-[10.5px] font-medium text-accent-700">
                v{activeVer.version}
              </span>
            </div>
            <p className="mt-0.5 text-[11.5px] text-ink-muted">
              修订于 {activeVer.updatedAt} · {activeVer.updatedBy} · 幂等键 {brief.idempotencyKey}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭决策稿"
            className="press-icon grid size-9 shrink-0 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden />
          </button>
        </header>

        {/* Version switcher + edit toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas/70 px-4 py-2">
          <div className="flex items-center gap-1.5" role="tablist" aria-label="决策稿版本切换">
            {brief.versions.map((ver) => (
              <button
                key={ver.version}
                type="button"
                role="tab"
                aria-selected={ver.version === activeVer.version}
                onClick={() => onSelectVersion(ver.version)}
                className={cn(
                  'press min-h-[28px] rounded-full px-2.5 font-mono text-[11.5px] font-medium',
                  ver.version === activeVer.version
                    ? 'bg-ink text-main'
                    : 'border border-line bg-main text-ink-secondary hover:bg-hover'
                )}
              >
                v{ver.version}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setEditing((v) => !v)}
            className="press inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-line bg-main px-2.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <Edit3 className="size-3.5" aria-hidden />
            {editing ? '取消编辑' : '编辑并生成新版本'}
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-[12.5px]">
          {editing ? (
            <div className="space-y-3">
              <label className="block">
                <span className="text-[11.5px] font-medium text-ink-secondary">决策标题</span>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-line bg-canvas px-2.5 text-[13px] text-ink"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] font-medium text-ink-secondary">核心目标</span>
                <textarea
                  rows={2}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-line bg-canvas p-2.5 text-[12.5px] text-ink"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] font-medium text-ink-secondary">范围（每行一条）</span>
                <textarea
                  rows={4}
                  value={scopeText}
                  onChange={(e) => setScopeText(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-line bg-canvas p-2.5 text-[12px] text-ink"
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] font-medium text-ink-secondary">验收标准（每行一条）</span>
                <textarea
                  rows={3}
                  value={acceptanceText}
                  onChange={(e) => setAcceptanceText(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-line bg-canvas p-2.5 text-[12px] text-ink"
                />
              </label>
              <button
                type="button"
                onClick={() => {
                  onSaveDraft({ title, goal, scopeText, acceptanceText })
                  setEditing(false)
                }}
                className="press inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-xl bg-ink px-4 text-[12.5px] font-medium text-main"
              >
                <CheckCircle2 className="size-4" aria-hidden />
                保存为 v{brief.versions[brief.versions.length - 1]!.version + 1}
              </button>
            </div>
          ) : (
            <>
              <div>
                <h3 className="text-[14px] font-semibold text-ink">{activeVer.title}</h3>
                <p className="mt-1 leading-relaxed text-ink-secondary">{activeVer.goal}</p>
              </div>

              <div className="rounded-xl border border-line bg-canvas/60 p-3">
                <p className="text-[11.5px] font-semibold text-ink">决定范围（Scope）</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12px] text-ink-secondary">
                  {activeVer.scope.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl border border-line bg-canvas/60 p-3">
                <p className="text-[11.5px] font-semibold text-ink">明确非目标（Non-goals）与约束</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12px] text-ink-secondary">
                  {activeVer.nonGoals.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                  {activeVer.constraints.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl border border-line bg-canvas/60 p-3">
                <p className="text-[11.5px] font-semibold text-ink">验收标准（Acceptance Criteria）</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12px] text-ink-secondary">
                  {activeVer.acceptanceCriteria.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                </ul>
              </div>

              {/* Preserved dissents */}
              <div className="rounded-xl border border-status-attention/35 bg-status-attention/10 p-3">
                <p className="flex items-center gap-1.5 text-[11.5px] font-semibold text-status-attention-ink">
                  <AlertTriangle className="size-3.5" aria-hidden />
                  保留的异议与风险（不静默抹平）
                </p>
                <ul className="mt-1.5 space-y-1.5 text-[12px] text-ink-secondary">
                  {activeVer.preservedDissents.map((d) => (
                    <li key={d.summary} className="flex items-start justify-between gap-2">
                      <span>
                        <strong className="text-ink">{d.authorName}：</strong>
                        {d.summary}
                      </span>
                      <button
                        type="button"
                        onClick={() => onJumpToCitation(d.citationMessageId)}
                        className="shrink-0 text-[11px] font-medium text-accent-600 underline"
                      >
                        溯源
                      </button>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Citations */}
              <div>
                <p className="mb-1.5 text-[11.5px] font-semibold text-ink">关键消息引用</p>
                <div className="space-y-1.5">
                  {activeVer.citations.map((cit) => (
                    <button
                      key={cit.messageId}
                      type="button"
                      onClick={() => onJumpToCitation(cit.messageId)}
                      className="press flex w-full items-start gap-2 rounded-lg border border-line bg-main px-2.5 py-2 text-left text-[11.5px] hover:bg-hover"
                    >
                      <Link2 className="mt-0.5 size-3.5 shrink-0 text-accent-600" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="font-medium text-ink">
                          {cit.authorName} · {cit.topicTitle}
                        </span>
                        <span className="mt-0.5 block truncate text-ink-muted">{cit.excerpt}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Explicit human approval + privacy gate */}
        <footer className="shrink-0 space-y-2.5 border-t border-line bg-surface p-4">
          <label className="flex items-start gap-2 text-[12px] text-ink-secondary">
            <input
              type="checkbox"
              checked={brief.privacyConfirmed}
              onChange={(e) => onTogglePrivacyConfirmed(e.target.checked)}
              data-testid="decision-privacy-checkbox"
              className="mt-0.5 size-4 accent-[var(--color-accent-500)]"
            />
            <span>
              确认隐私边界：仅将本版决策稿（v{activeVer.version}）提交至 Multica，<strong>不发送完整私聊历史或本地密钥</strong>。
            </span>
          </label>

          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted">
              <ShieldCheck className="size-3.5 text-status-online-ink" aria-hidden />
              {brief.submittedTaskId
                ? `已幂等关联 ${brief.submittedTaskId}`
                : '模拟审批提交（不触发真实 MCP）'}
            </span>
            <button
              type="button"
              onClick={onSubmitToMultica}
              data-testid="submit-decision-multica"
              disabled={!brief.privacyConfirmed}
              className="press inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-accent-500 px-4 text-[12.5px] font-medium text-white hover:bg-accent-600 disabled:opacity-40"
            >
              <Send className="size-3.5" aria-hidden />
              {brief.submittedTaskId ? `已关联 ${brief.submittedTaskId}` : '批准并提交至 Multica'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
