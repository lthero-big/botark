import { useState } from 'react'
import {
  ArrowUpLeft,
  ChevronDown,
  ChevronRight,
  GitBranch,
  MessageSquare,
  Send,
  X
} from 'lucide-react'
import { cn } from '@/lib/cn'
import type { ThreadBranchNode } from '../types'

interface ThreadBranchDrawerProps {
  open: boolean
  branchId: string | null
  nodes: ThreadBranchNode[]
  onClose: () => void
  onToggleCollapse: (nodeId: string) => void
  onAddReply: (parentId: string | null, stance: ThreadBranchNode['stance'], text: string) => void
  onSendConclusion: (nodeId: string) => void
}

const STANCE_META: Record<
  ThreadBranchNode['stance'],
  { label: string; badgeClass: string }
> = {
  proposal: { label: '提案', badgeClass: 'bg-accent-50 text-accent-700' },
  dissent: { label: '保留异议', badgeClass: 'bg-status-attention/15 text-status-attention-ink' },
  evidence: { label: '证据核验', badgeClass: 'bg-status-online/12 text-status-online-ink' },
  synthesis: { label: '收敛共识', badgeClass: 'bg-ink text-main' }
}

function getDepth(node: ThreadBranchNode, map: Map<string, ThreadBranchNode>): number {
  let depth = 0
  let cur: ThreadBranchNode | undefined = node
  while (cur?.parentId && depth < 4) {
    depth += 1
    cur = map.get(cur.parentId)
  }
  return depth
}

function isHiddenByCollapsedAncestor(
  node: ThreadBranchNode,
  map: Map<string, ThreadBranchNode>
): boolean {
  let cur: ThreadBranchNode | undefined = node
  let guard = 0
  while (cur?.parentId && guard < 8) {
    const parent = map.get(cur.parentId)
    if (parent?.collapsed) return true
    cur = parent
    guard += 1
  }
  return false
}

export function ThreadBranchDrawer({
  open,
  branchId,
  nodes,
  onClose,
  onToggleCollapse,
  onAddReply,
  onSendConclusion
}: ThreadBranchDrawerProps) {
  const [replyParentId, setReplyParentId] = useState<string | null>(null)
  const [stance, setStance] = useState<ThreadBranchNode['stance']>('dissent')
  const [draft, setDraft] = useState('')

  if (!open || !branchId) return null

  const byId = new Map(nodes.map((n) => [n.id, n]))
  const visibleNodes = nodes.filter((n) => !isHiddenByCollapsedAncestor(n, byId))
  const childCountById = new Map<string, number>()
  for (const n of nodes) {
    if (n.parentId) {
      childCountById.set(n.parentId, (childCountById.get(n.parentId) ?? 0) + 1)
    }
  }

  const handleSubmit = () => {
    if (!draft.trim()) return
    const targetParent = replyParentId ?? nodes[nodes.length - 1]?.id ?? null
    onAddReply(targetParent, stance, draft)
    setDraft('')
    setReplyParentId(null)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-end bg-[rgb(18_20_28/0.36)] sm:items-stretch"
      role="dialog"
      aria-modal="true"
      aria-label="Reddit 式树状讨论分支与异议保留"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex h-[84vh] w-full flex-col overflow-hidden rounded-t-[18px] border-t border-line bg-main shadow-dialog sm:h-full sm:max-w-[440px] sm:rounded-none sm:border-t-0 sm:border-l">
        <div className="flex justify-center pt-2.5 pb-1 sm:hidden" aria-hidden>
          <span className="h-[5px] w-[52px] rounded-full bg-line-strong" />
        </div>

        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-1.5 text-[15px] font-semibold text-ink">
              <GitBranch className="size-4 text-accent-600" aria-hidden />
              树状讨论分支（Reddit 对标）
            </h2>
            <p className="text-[11.5px] text-ink-muted">
              可折叠子树、保留反方异议，并一键提炼结论回传主话题
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭讨论分支"
            className="press-icon grid size-9 shrink-0 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-4">
          {visibleNodes.map((node) => {
            const depth = getDepth(node, byId)
            const childrenCount = childCountById.get(node.id) ?? 0
            const stanceInfo = STANCE_META[node.stance]
            return (
              <div
                key={node.id}
                style={{ marginLeft: `${depth * 14}px` }}
                className={cn(
                  'relative rounded-xl border border-line bg-canvas/60 p-3 text-[12.5px]',
                  depth > 0 && 'border-l-2 border-l-accent-500/60'
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-ink">{node.authorName}</span>
                    {node.authorPlatform && (
                      <span className="text-[10.5px] text-ink-muted">· {node.authorPlatform}</span>
                    )}
                    <span className={cn('rounded-full px-2 py-0.5 text-[10px] font-medium', stanceInfo.badgeClass)}>
                      {stanceInfo.label}
                    </span>
                  </div>
                  <span className="text-[11px] tabular-nums text-ink-muted">{node.timestamp}</span>
                </div>

                <p className="mt-1.5 leading-relaxed text-ink-secondary">{node.text}</p>

                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11.5px]">
                  {childrenCount > 0 && (
                    <button
                      type="button"
                      onClick={() => onToggleCollapse(node.id)}
                      className="press inline-flex min-h-[28px] items-center gap-1 rounded-md px-1.5 text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      {node.collapsed ? (
                        <>
                          <ChevronRight className="size-3.5" aria-hidden />
                          展开 {childrenCount} 条子回复
                        </>
                      ) : (
                        <>
                          <ChevronDown className="size-3.5" aria-hidden />
                          折叠子树
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setReplyParentId(node.id)}
                    className="press inline-flex min-h-[28px] items-center gap-1 rounded-md px-1.5 text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    <MessageSquare className="size-3" aria-hidden />
                    回复此节点
                  </button>

                  <button
                    type="button"
                    disabled={node.sentToMain}
                    onClick={() => onSendConclusion(node.id)}
                    className="press ml-auto inline-flex min-h-[28px] items-center gap-1 rounded-full border border-line bg-main px-2.5 text-[11px] font-medium text-accent-600 hover:bg-accent-50 disabled:opacity-45"
                  >
                    <ArrowUpLeft className="size-3" aria-hidden />
                    {node.sentToMain ? '已回传主话题' : '回传结论到主话题'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {/* Branch reply composer */}
        <div className="shrink-0 space-y-2 border-t border-line bg-surface p-3">
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
            <span className="text-ink-muted">立场标签：</span>
            {(['proposal', 'dissent', 'evidence', 'synthesis'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStance(st)}
                className={cn(
                  'press rounded-full px-2.5 py-0.5 text-[11px] font-medium',
                  stance === st
                    ? 'bg-ink text-main'
                    : 'border border-line bg-main text-ink-secondary hover:bg-hover'
                )}
              >
                {STANCE_META[st].label}
              </button>
            ))}
            {replyParentId && (
              <button
                type="button"
                onClick={() => setReplyParentId(null)}
                className="ml-auto text-[11px] text-accent-600 underline"
              >
                取消指定父节点
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  handleSubmit()
                }
              }}
              placeholder="补充分支意见或保留异议…"
              aria-label="在树状分支中回复"
              className="h-10 min-w-0 flex-1 rounded-xl border border-line bg-canvas px-3 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!draft.trim()}
              aria-label="发送分支回复"
              className="press grid size-10 shrink-0 place-items-center rounded-xl bg-accent-500 text-white hover:bg-accent-600 disabled:opacity-40"
            >
              <Send className="size-4" aria-hidden />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
