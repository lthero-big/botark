import {
  MANAGE_DATA_TYPES,
  parseManageContent,
  type ManageContent,
  type ManageDataType,
  type ManageReadState
} from '@shared/manageSync'
import type {
  ManageCopyRow,
  ManageNodeView,
  ManageNotice,
  ManageRefreshState,
  ManageScopeRef,
  ManageStatusView
} from './manageClient'

/** Without a confirmed permission for this long the content is removed from the page. */
export const CONFIRM_LIMIT_MS = 60_000
export const RECHECK_MS = 25_000
/** Newer content is asked for when the last look of the Mac is older than this. */
const STALE_MS = 60_000
const PENDING_RECHECK_MS = 3_000
/** A request nobody has answered with newer content is repeated after this, then ever later. */
export const ASK_AGAIN_MS = 60_000
export const MAX_ASK_AGAIN_MS = 10 * 60_000

export type ManageAccess =
  | 'loading'
  | 'granted'
  /** The Hub does not offer it, or it is switched off there. */
  | 'unavailable'
  | 'not_shared'
  | 'not_granted'
  | 'awaiting_confirmation'
  | 'locked'
  /** No contact for too long; the content was removed. */
  | 'unconfirmed'

export interface ManageSectionView {
  readonly content?: ManageContent
  /** There is a copy, written by a newer version than this page understands. */
  readonly unreadable?: boolean
  readonly updatedAtMs?: number
  readonly refreshing: boolean
  readonly failure?: Exclude<ManageReadState, 'ok'>
}

export interface ManageCopyView {
  readonly access: ManageAccess
  readonly node?: ManageNodeView
  readonly sections: Readonly<Partial<Record<ManageDataType, ManageSectionView>>>
}

export interface ManageCopyApi {
  status(): Promise<ManageStatusView>
  copies(): Promise<readonly ManageCopyRow[]>
  sharedScopes(): Promise<readonly ManageScopeRef[]>
  read(scope: ManageScopeRef): Promise<string>
  refresh(scope: ManageScopeRef): Promise<ManageRefreshState>
  disable(bot: string): Promise<void>
}

export interface ManageCopyViewerOptions {
  readonly bot: string
  readonly nodeId?: string
  readonly api: ManageCopyApi
  readonly now?: () => number
}

/** The last request for newer content of one list. */
interface Asked {
  readonly scope: string
  /** The copy that was too old then. Once there is a newer one, the request is done for this visit. */
  readonly checkedAtMs: number
  readonly tries: number
  readonly againAt: number
}

const EMPTY: ManageCopyView = { access: 'loading', sections: {} }

const statusOf = (error: unknown): number => {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : 0
}

/**
 * Holds the shared copies of one bot while its page is open. Memory only: nothing here may reach
 * localStorage, IndexedDB or a persisted store.
 */
export class ManageCopyViewer {
  private view: ManageCopyView = EMPTY
  private readonly listeners = new Set<() => void>()
  private readonly now: () => number
  private readonly held = new Map<ManageDataType, { version: string; section: ManageSectionView }>()
  private readonly asked = new Map<ManageDataType, Asked>()
  private generation = 0
  private confirmedAt = 0
  private running = false
  private again = false
  private forced?: ManageDataType
  private started = false
  private timer?: ReturnType<typeof setTimeout>
  private expiry?: ReturnType<typeof setTimeout>

  constructor(private readonly options: ManageCopyViewerOptions) {
    this.now = options.now ?? Date.now
  }

  readonly getView = (): ManageCopyView => this.view
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  start(): void {
    this.started = true
    void this.check()
  }

  /** Leaves nothing behind. */
  stop(): void {
    this.started = false
    clearTimeout(this.timer)
    this.clear(EMPTY)
  }

  notice(notice: ManageNotice): void {
    // The notice does not say what was withdrawn. Whatever is still allowed comes right back.
    if (notice === 'manage.revoked') this.clear(EMPTY)
    void this.check()
  }

  /** The page became visible again. Its timers may have slept. */
  resume(): void {
    this.expire()
    this.asked.clear()
    void this.check()
  }

  retry(type: ManageDataType): void {
    this.forced = type
    void this.check()
  }

  async disable(): Promise<void> {
    await this.options.api.disable(this.options.bot)
    this.clear({ ...this.view, access: 'not_shared', sections: {} })
    void this.check()
  }

  private set(view: ManageCopyView): void {
    this.view = view
    for (const listener of this.listeners) listener()
  }

  /** Also makes every answer that is still on its way worthless. */
  private clear(view: ManageCopyView): void {
    this.generation++
    this.confirmedAt = 0
    this.held.clear()
    this.asked.clear()
    clearTimeout(this.expiry)
    this.set(view)
  }

  private expire(): void {
    if (this.confirmedAt && this.now() - this.confirmedAt >= CONFIRM_LIMIT_MS) {
      this.clear({ ...this.view, access: 'unconfirmed', sections: {} })
    }
  }

  private confirm(at: number): void {
    this.confirmedAt = at
    clearTimeout(this.expiry)
    this.expiry = setTimeout(() => this.expire(), Math.max(0, at + CONFIRM_LIMIT_MS - this.now()))
  }

  private async check(): Promise<void> {
    if (!this.started) return
    if (this.running) {
      this.again = true
      return
    }
    this.running = true
    clearTimeout(this.timer)
    try {
      await this.look(this.generation)
    } catch (error) {
      const status = statusOf(error)
      // Refused is an answer. Anything else says nothing about the permission.
      if (status === 401 || status === 403) this.clear({ ...this.view, access: 'not_granted', sections: {} })
      else if (!this.confirmedAt && this.view.access === 'loading') this.set({ ...this.view, access: 'unconfirmed' })
    } finally {
      this.running = false
      if (this.started) {
        if (this.again) {
          this.again = false
          void this.check()
        } else {
          const pending = Object.values(this.view.sections).some((section) => section.refreshing)
          this.timer = setTimeout(() => void this.check(), pending ? PENDING_RECHECK_MS : RECHECK_MS)
        }
      }
    }
  }

  private async look(generation: number): Promise<void> {
    const { api, bot, nodeId } = this.options
    const gone = (): boolean => generation !== this.generation || !this.started
    const askedAt = this.now()
    const status = await api.status().catch((error: unknown) => {
      if (statusOf(error) === 404) return undefined
      throw error
    })
    if (gone()) return
    if (!status) {
      this.clear({ access: 'unavailable', sections: {} })
      return
    }
    if (!status.open) {
      const awaiting = status.code === 'manage_awaiting_confirmation'
      this.clear({ access: awaiting ? 'awaiting_confirmation' : 'locked', sections: {} })
      return
    }
    const rows = (await api.copies()).filter((row) => row.scope.bot === bot)
    if (gone()) return
    const node = status.nodes.find((n) => n.nodeId === (rows[0]?.scope.nodeId ?? nodeId))
    if (rows.length === 0) {
      const shared = (await api.sharedScopes()).some((scope) => scope.bot === bot)
      if (gone()) return
      this.clear({ access: shared ? 'not_granted' : 'not_shared', node, sections: {} })
      return
    }

    for (const type of [...this.held.keys()]) {
      if (!rows.some((row) => row.scope.dataType === type && row.copy)) this.held.delete(type)
    }
    this.confirm(askedAt)
    this.show(rows, node)

    for (const row of rows) {
      const type = row.scope.dataType
      if (!row.copy || !MANAGE_DATA_TYPES.includes(type)) continue
      const version = `${row.copy.snapshotSeq}:${row.copy.sha256}`
      if (this.held.get(type)?.version === version) continue
      const content = parseManageContent(type, await api.read(row.scope))
      if (gone()) return
      const before = this.held.get(type)?.section.content
      this.held.set(type, {
        version,
        section: content
          ? { content, refreshing: false }
          : { ...(before ? { content: before } : {}), unreadable: true, refreshing: false }
      })
      this.show(rows, node)
    }

    const force = this.forced
    this.forced = undefined
    const requested = new Set<ManageDataType>()
    for (const row of rows) {
      const type = row.scope.dataType
      const checkedAtMs = row.copy?.checkedAtMs ?? 0
      const scope = JSON.stringify([row.scope.nodeId, row.scope.platformAccount, row.scope.bot])
      const last = this.asked.get(type)
      const known = last?.scope === scope ? last : undefined
      if (type !== force) {
        if (this.now() - checkedAtMs <= STALE_MS || !node?.online || row.refresh.pending) continue
        // Answered once per visit is enough: the Mac reports later changes by itself. Without an
        // answer, for example because the Hub was restarted, it is asked again, ever more rarely.
        if (known && (checkedAtMs > known.checkedAtMs || this.now() < known.againAt)) continue
      }
      const state = await api.refresh(row.scope).catch((error: unknown) => {
        if ([401, 403].includes(statusOf(error))) throw error
        return undefined
      })
      if (gone()) return
      const tries = known?.tries ?? 0
      // A request that never arrived is repeated with the next regular look, but not forever.
      const wait = (state ? ASK_AGAIN_MS : RECHECK_MS) * 2 ** Math.min(tries, 10)
      this.asked.set(type, {
        scope, checkedAtMs, tries: tries + 1, againAt: this.now() + Math.min(wait, MAX_ASK_AGAIN_MS)
      })
      if (state === 'requested' || state === 'pending') requested.add(type)
    }
    if (requested.size) this.show(rows, node, requested)
  }

  private show(
    rows: readonly ManageCopyRow[], node: ManageNodeView | undefined, requested: ReadonlySet<ManageDataType> = new Set()
  ): void {
    const sections: Partial<Record<ManageDataType, ManageSectionView>> = {}
    for (const { scope: { dataType }, copy, refresh } of rows) {
      const refreshing = refresh.pending || requested.has(dataType)
      sections[dataType] = {
        ...this.held.get(dataType)?.section,
        ...(copy ? { updatedAtMs: copy.checkedAtMs } : {}),
        refreshing,
        ...(refresh.failure && !refreshing ? { failure: refresh.failure } : {})
      }
    }
    this.set({ access: 'granted', node, sections })
  }
}
