import type {
  HubConversationRelayJobRecord,
  HubMessageView
} from '@/services/hubClient'

export type RelayJobPurpose = 'direct_dm' | 'group_chat_relay' | 'auto_friend_collab'
export type RelayJobSessionKind = 'named' | 'main'
export type RelayJobCancellationOutcome =
  | 'queued_cancelled'
  | 'remote_interrupted'
  | 'local_wait_aborted'
  | 'revoked_cancelled'

export interface DirectDmRelayJobView {
  readonly jobId: string
  readonly conversationId: string
  readonly sourceMessageId?: string
  readonly replyMessageId?: string
  readonly targetRouteKey: string
  readonly targetDisplayName?: string
  readonly state: string
  readonly jobPurpose?: RelayJobPurpose
  readonly sessionKind?: RelayJobSessionKind
  readonly progressPhase?: string
  readonly progressPreview?: string
  readonly platformApprovalRef?: string
  readonly cancellationOutcome?: RelayJobCancellationOutcome
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly acceptedAtMs?: number
  readonly expiresAtMs?: number
  readonly deadlineAtMs?: number
  readonly createdAtMs: number
  readonly updatedAtMs?: number
  readonly completedAtMs?: number
  readonly promptPreview?: string
}

const ACTIVE_STATES = new Set([
  'queued',
  'claimed',
  'running',
  'streaming',
  'dispatching',
  'accepted_by_platform',
  'waiting_platform_approval'
])

const TERMINAL_ERROR_STATES = new Set([
  'failed',
  'timeout',
  'node_offline',
  'auth_expired'
])

const CANCELLED_STATES = new Set(['cancelled', 'revoked_cancelled'])

export const MAX_RETAINED_RELAY_JOBS_PER_CONV = 24
export const MAX_DISMISSED_RELAY_JOB_IDS_PER_CONV = 64

export function isRelayJobActiveState(state: string): boolean {
  return ACTIVE_STATES.has(state)
}

export function isRelayJobInFlightState(state: string): boolean {
  return state === 'queued_offline' || ACTIVE_STATES.has(state)
}

export function isRelayJobTerminalErrorState(state: string): boolean {
  return TERMINAL_ERROR_STATES.has(state)
}

export function isRelayJobCancelledState(state: string): boolean {
  return CANCELLED_STATES.has(state)
}

export function isRelayJobTerminalState(state: string): boolean {
  return state === 'completed' || TERMINAL_ERROR_STATES.has(state) || CANCELLED_STATES.has(state)
}

export function finitePositiveMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function isBotReplyHubMessage(msg: HubMessageView): boolean {
  if (msg.authorKind === 'bot') return true
  if (msg.authorRoute) return true
  const meta = msg.metadata
  if (!meta) return false
  if (typeof meta['sourceConnectorId'] === 'string' && meta['sourceConnectorId'].trim().length > 0) {
    return true
  }
  if (typeof meta['botId'] === 'string' && meta['botId'].trim().length > 0) {
    return true
  }
  const kind = meta['kind']
  return (
    kind === 'delegation_result' ||
    kind === 'delegation_request' ||
    kind === 'friend_dm_reply' ||
    kind === 'friend_dm_request' ||
    kind === 'parallel_delegation_batch'
  )
}

export function jobTerminalTimeMs(job: Pick<DirectDmRelayJobView, 'createdAtMs' | 'updatedAtMs' | 'completedAtMs'>): number {
  return job.completedAtMs ?? job.updatedAtMs ?? job.createdAtMs
}

export function compareRelayJobsChronologically(
  a: DirectDmRelayJobView,
  b: DirectDmRelayJobView,
  messageSeqById?: ReadonlyMap<string, number>
): number {
  if (messageSeqById) {
    const seqA = a.sourceMessageId ? messageSeqById.get(a.sourceMessageId) : undefined
    const seqB = b.sourceMessageId ? messageSeqById.get(b.sourceMessageId) : undefined
    if (seqA !== undefined && seqB !== undefined && seqA !== seqB) {
      return seqA - seqB
    }
  }
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs
  const updA = jobTerminalTimeMs(a)
  const updB = jobTerminalTimeMs(b)
  if (updA !== updB) return updA - updB
  return a.jobId.localeCompare(b.jobId)
}

export function sortAndBoundRelayJobs(
  jobs: readonly DirectDmRelayJobView[],
  maxRetained = MAX_RETAINED_RELAY_JOBS_PER_CONV
): readonly DirectDmRelayJobView[] {
  const sorted = [...jobs].sort((a, b) => compareRelayJobsChronologically(a, b))
  if (sorted.length <= maxRetained) return sorted
  const inFlight = sorted.filter((j) => isRelayJobInFlightState(j.state))
  const terminal = sorted.filter((j) => !isRelayJobInFlightState(j.state))
  const keepTerminalCount = Math.max(0, maxRetained - inFlight.length)
  const keptTerminal = keepTerminalCount > 0 ? terminal.slice(-keepTerminalCount) : []
  return [...keptTerminal, ...inFlight].sort((a, b) =>
    compareRelayJobsChronologically(a, b)
  )
}

export function isTerminalJobSupersededBySuccess(
  job: DirectDmRelayJobView,
  allJobs: readonly DirectDmRelayJobView[],
  messages: readonly HubMessageView[]
): boolean {
  if (job.state === 'completed' || isRelayJobInFlightState(job.state)) return false
  const messageById = new Map<string, HubMessageView>()
  const botMessages: HubMessageView[] = []
  for (const m of messages) {
    messageById.set(m.messageId, m)
    if (m.status !== 'deleted' && isBotReplyHubMessage(m)) {
      botMessages.push(m)
    }
  }
  const srcMsg = job.sourceMessageId ? messageById.get(job.sourceMessageId) : undefined
  const jobEndMs = jobTerminalTimeMs(job)

  // 1. Check completed relay jobs by initiation order:
  //    - When both source messages are in the loaded window, require a strictly later source `seq`
  //      (or same source `seq` with non-earlier initiation & terminal time).
  //    - When source messages are missing or slid out of the window, compare job initiation time
  //      (`createdAtMs`) only — never `completedAtMs`, so a slow earlier job finishing late never
  //      hides a newer failed job.
  for (const other of allJobs) {
    if (other.jobId === job.jobId || other.state !== 'completed') continue
    const otherSrc = other.sourceMessageId ? messageById.get(other.sourceMessageId) : undefined
    const otherEndMs = jobTerminalTimeMs(other)
    if (srcMsg && otherSrc) {
      if (otherSrc.seq > srcMsg.seq) return true
      if (otherSrc.seq === srcMsg.seq && other.createdAtMs >= job.createdAtMs && otherEndMs >= jobEndMs) {
        return true
      }
      continue
    }
    if (other.createdAtMs > job.createdAtMs) return true
  }

  // 2. Check synced non-deleted bot reply messages strictly via explicit source linkage:
  //    Only hide `job` when BOTH `job`'s source message AND the reply's `replyToMessageId` target
  //    exist in the loaded window AND the reply's source message has strictly greater `seq`.
  //    When linkage is missing or either source message slid out of the loaded window, keep the
  //    failure visible instead of guessing by bot message timestamp.
  if (srcMsg) {
    for (const botMsg of botMessages) {
      if (!botMsg.replyToMessageId) continue
      const replySrc = messageById.get(botMsg.replyToMessageId)
      if (!replySrc) continue
      if (replySrc.seq > srcMsg.seq) return true
    }
  }

  return false
}

export function normalizeExpiredInFlightJob(
  job: DirectDmRelayJobView,
  nowMs: number
): DirectDmRelayJobView {
  if (!isRelayJobInFlightState(job.state)) return job
  const expiredAtMs =
    job.state === 'queued_offline'
      ? (job.expiresAtMs !== undefined && job.expiresAtMs <= nowMs
          ? job.expiresAtMs
          : job.deadlineAtMs !== undefined && job.deadlineAtMs <= nowMs
            ? job.deadlineAtMs
            : undefined)
      : (job.deadlineAtMs !== undefined && job.deadlineAtMs <= nowMs
          ? job.deadlineAtMs
          : job.expiresAtMs !== undefined && job.expiresAtMs <= nowMs
            ? job.expiresAtMs
            : undefined)
  if (expiredAtMs === undefined) return job
  return {
    ...job,
    state: 'timeout',
    errorCode:
      job.errorCode ??
      (job.state === 'queued_offline' ? 'OFFLINE_QUEUE_TTL_EXPIRED' : 'RELAY_JOB_EXPIRED'),
    progressPreview: undefined,
    completedAtMs: job.completedAtMs ?? expiredAtMs,
    updatedAtMs: Math.max(job.updatedAtMs ?? 0, expiredAtMs)
  }
}

export interface MergeRelayJobEventResult {
  readonly jobs: readonly DirectDmRelayJobView[]
  readonly accepted: boolean
  readonly stateChanged: boolean
  readonly job: DirectDmRelayJobView
}

/**
 * Merge an incoming `group_relay.job_updated` WS event into a conversation's relay job list.
 * - Uses authoritative event/job timestamps (`payload.createdAtMs`, `payload.updatedAtMs`,
 *   `payload.completedAtMs`, `eventOccurredAtMs`) instead of receive time.
 * - Never lets an older/replayed event overwrite a newer state or regress a terminal job
 *   back into an in-flight state.
 * - Keeps chronological ordering by real `createdAtMs`.
 */
export function mergeRelayJobFromWsEvent(params: {
  readonly existingJobs: readonly DirectDmRelayJobView[]
  readonly conversationId: string
  readonly jobId: string
  readonly state: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly eventOccurredAtMs?: number
  readonly nowMs?: number
}): MergeRelayJobEventResult {
  const { existingJobs, conversationId, jobId, state, payload } = params
  const nowMs = params.nowMs ?? Date.now()
  const prevJob = existingJobs.find((j) => j.jobId === jobId)

  const eventOccurredAtMs = finitePositiveMs(params.eventOccurredAtMs)
  const payloadCreatedAtMs = finitePositiveMs(payload['createdAtMs'])
  const payloadUpdatedAtMs = finitePositiveMs(payload['updatedAtMs'])
  const payloadCompletedAtMs = finitePositiveMs(payload['completedAtMs'])
  const payloadDeadlineAtMs = finitePositiveMs(payload['deadlineAtMs'])
  const payloadExpiresAtMs = finitePositiveMs(payload['expiresAtMs'])
  const payloadAcceptedAtMs = finitePositiveMs(payload['acceptedAtMs'])

  const incomingUpdatedAtMs = payloadUpdatedAtMs ?? payloadCompletedAtMs ?? eventOccurredAtMs

  if (prevJob) {
    const prevTerminal = isRelayJobTerminalState(prevJob.state)
    const incomingTerminal = isRelayJobTerminalState(state)

    // Guard 1: A terminal job must never regress to an active/queued state due to replay or out-of-order WS frames.
    if (prevTerminal && !incomingTerminal) {
      return { jobs: existingJobs, accepted: false, stateChanged: false, job: prevJob }
    }

    // Guard 2: Stale event with older real timestamp must not overwrite a newer job state.
    const prevUpdated = prevJob.updatedAtMs ?? prevJob.completedAtMs ?? prevJob.createdAtMs
    if (incomingUpdatedAtMs !== undefined && incomingUpdatedAtMs < prevUpdated) {
      return { jobs: existingJobs, accepted: false, stateChanged: false, job: prevJob }
    }

    // Guard 3: Never regress `completed` to another terminal state with the same timestamp.
    if (
      prevJob.state === 'completed' &&
      state !== 'completed' &&
      (incomingUpdatedAtMs === undefined || incomingUpdatedAtMs <= prevUpdated)
    ) {
      return { jobs: existingJobs, accepted: false, stateChanged: false, job: prevJob }
    }
  }

  const createdAtMs =
    payloadCreatedAtMs ??
    (prevJob?.createdAtMs !== undefined
      ? eventOccurredAtMs !== undefined
        ? Math.min(prevJob.createdAtMs, eventOccurredAtMs)
        : prevJob.createdAtMs
      : eventOccurredAtMs ?? nowMs)
  const updatedAtMs = Math.max(
    createdAtMs,
    incomingUpdatedAtMs ?? prevJob?.updatedAtMs ?? createdAtMs
  )
  const incomingTerminal = isRelayJobTerminalState(state)
  const completedAtMs = incomingTerminal
    ? (payloadCompletedAtMs ?? prevJob?.completedAtMs ?? eventOccurredAtMs ?? updatedAtMs)
    : prevJob?.completedAtMs

  const targetRouteKey =
    typeof payload['targetRouteKey'] === 'string' && payload['targetRouteKey']
      ? payload['targetRouteKey']
      : prevJob?.targetRouteKey ?? ''
  const targetDisplayName =
    typeof payload['targetDisplayName'] === 'string'
      ? payload['targetDisplayName']
      : prevJob?.targetDisplayName

  const nextJob: DirectDmRelayJobView = {
    jobId,
    conversationId,
    sourceMessageId:
      typeof payload['sourceMessageId'] === 'string'
        ? payload['sourceMessageId']
        : prevJob?.sourceMessageId,
    replyMessageId:
      typeof payload['replyMessageId'] === 'string'
        ? payload['replyMessageId']
        : prevJob?.replyMessageId,
    targetRouteKey,
    targetDisplayName,
    state,
    jobPurpose:
      payload['jobPurpose'] === 'direct_dm' ||
      payload['jobPurpose'] === 'group_chat_relay' ||
      payload['jobPurpose'] === 'auto_friend_collab'
        ? payload['jobPurpose']
        : prevJob?.jobPurpose,
    sessionKind:
      payload['sessionKind'] === 'main' || payload['sessionKind'] === 'named'
        ? payload['sessionKind']
        : prevJob?.sessionKind,
    progressPhase:
      typeof payload['progressPhase'] === 'string'
        ? payload['progressPhase']
        : prevJob?.progressPhase,
    progressPreview: incomingTerminal
      ? undefined
      : typeof payload['progressPreview'] === 'string'
        ? payload['progressPreview']
        : prevJob?.progressPreview,
    platformApprovalRef:
      typeof payload['platformApprovalRef'] === 'string'
        ? payload['platformApprovalRef']
        : prevJob?.platformApprovalRef,
    cancellationOutcome:
      typeof payload['cancellationOutcome'] === 'string'
        ? (payload['cancellationOutcome'] as RelayJobCancellationOutcome)
        : prevJob?.cancellationOutcome,
    errorCode:
      typeof payload['errorCode'] === 'string' ? payload['errorCode'] : prevJob?.errorCode,
    errorMessage:
      typeof payload['errorMessage'] === 'string'
        ? payload['errorMessage']
        : prevJob?.errorMessage,
    acceptedAtMs: payloadAcceptedAtMs ?? prevJob?.acceptedAtMs,
    expiresAtMs: payloadExpiresAtMs ?? prevJob?.expiresAtMs,
    deadlineAtMs: payloadDeadlineAtMs ?? prevJob?.deadlineAtMs,
    createdAtMs,
    updatedAtMs,
    completedAtMs,
    promptPreview: prevJob?.promptPreview
  }

  const nextList = prevJob
    ? existingJobs.map((j) => (j.jobId === jobId ? nextJob : j))
    : [...existingJobs, nextJob]

  return {
    jobs: sortAndBoundRelayJobs(nextList),
    accepted: true,
    stateChanged: !prevJob || prevJob.state !== nextJob.state,
    job: nextJob
  }
}

/**
 * Reconcile a conversation's cached relay jobs against the authoritative response from
 * `GET /api/hub/v1/conversations/{conversationId}/relay-jobs`.
 * - Caller MUST only invoke this when the HTTP request succeeded with a valid `jobs` array;
 *   on request failure or malformed payload, keep local state untouched.
 * - Preserves newer live WS/local updates that arrived while the GET request was in flight
 *   (per-item version/timestamp comparison, terminal monotonicity, and preserving jobs touched
 *   during the request even when absent from an older server snapshot).
 * - Never writes locally inferred client-clock timeout back into cached state (display-only
 *   timeout normalization happens in `selectVisibleDirectDmRelayJobs`), so subsequent server
 *   running/completed events can always recover.
 */
export function reconcileRelayJobsWithServer(params: {
  readonly existingJobs: readonly DirectDmRelayJobView[]
  readonly serverJobs: readonly HubConversationRelayJobRecord[]
  readonly conversationId: string
  readonly touchedJobIdsDuringRequest?: ReadonlySet<string>
  readonly nowMs?: number
}): readonly DirectDmRelayJobView[] {
  const { existingJobs, serverJobs, conversationId, touchedJobIdsDuringRequest } = params
  const nowMs = params.nowMs ?? Date.now()
  const existingById = new Map(existingJobs.map((j) => [j.jobId, j]))
  const seenServerIds = new Set<string>()

  const reconciled: DirectDmRelayJobView[] = []
  for (const record of serverJobs) {
    if (!record.jobId || !record.state) continue
    seenServerIds.add(record.jobId)
    const local = existingById.get(record.jobId)
    const serverCreatedAtMs = finitePositiveMs(record.createdAtMs)
    const createdAtMs = serverCreatedAtMs ?? local?.createdAtMs ?? nowMs
    const serverUpdatedAtMs =
      finitePositiveMs(record.updatedAtMs) ?? finitePositiveMs(record.completedAtMs)
    const updatedAtMs = serverUpdatedAtMs ?? local?.updatedAtMs ?? createdAtMs
    const serverIsTerminal = isRelayJobTerminalState(record.state)
    const completedAtMs = serverIsTerminal
      ? (finitePositiveMs(record.completedAtMs) ?? local?.completedAtMs ?? updatedAtMs)
      : undefined
    const serverJob: DirectDmRelayJobView = {
      jobId: record.jobId,
      conversationId: record.conversationId ?? conversationId,
      sourceMessageId: record.sourceMessageId ?? local?.sourceMessageId,
      replyMessageId: record.replyMessageId ?? local?.replyMessageId,
      targetRouteKey: record.targetRouteKey ?? local?.targetRouteKey ?? '',
      targetDisplayName: record.targetDisplayName ?? local?.targetDisplayName,
      state: record.state,
      jobPurpose: record.jobPurpose ?? local?.jobPurpose,
      sessionKind: record.sessionKind ?? local?.sessionKind,
      progressPhase: serverIsTerminal ? undefined : local?.progressPhase,
      progressPreview: serverIsTerminal ? undefined : local?.progressPreview,
      platformApprovalRef: record.platformApprovalRef ?? local?.platformApprovalRef,
      cancellationOutcome: record.cancellationOutcome ?? local?.cancellationOutcome,
      errorCode: record.errorCode ?? local?.errorCode,
      errorMessage: record.errorMessage ?? local?.errorMessage,
      acceptedAtMs: finitePositiveMs(record.acceptedAtMs) ?? local?.acceptedAtMs,
      expiresAtMs: finitePositiveMs(record.expiresAtMs) ?? local?.expiresAtMs,
      deadlineAtMs: finitePositiveMs(record.deadlineAtMs) ?? local?.deadlineAtMs,
      createdAtMs,
      updatedAtMs,
      completedAtMs,
      promptPreview: local?.promptPreview
    }

    if (local) {
      const localIsTerminal = isRelayJobTerminalState(local.state)
      const localVersionMs = local.updatedAtMs ?? local.completedAtMs ?? local.createdAtMs
      const serverVersionMs = serverUpdatedAtMs ?? serverCreatedAtMs ?? 0
      const keepLocal =
        // Never regress a known terminal job back into an in-flight state from an older GET snapshot.
        (localIsTerminal && !serverIsTerminal) ||
        // Never let an older snapshot overwrite a newer live state (e.g. WS update during GET).
        (serverVersionMs > 0 && localVersionMs > serverVersionMs && (localIsTerminal || !serverIsTerminal)) ||
        // If touched live during the request and the server snapshot omitted timestamps while still non-terminal, keep local.
        (Boolean(touchedJobIdsDuringRequest?.has(local.jobId)) && !serverIsTerminal && serverVersionMs === 0) ||
        // Never overwrite `completed` with another terminal state at an older or equal timestamp.
        (local.state === 'completed' &&
          serverJob.state !== 'completed' &&
          (serverVersionMs === 0 || serverVersionMs <= localVersionMs))

      if (keepLocal) {
        reconciled.push({
          ...local,
          createdAtMs: serverCreatedAtMs !== undefined ? Math.min(local.createdAtMs, serverCreatedAtMs) : local.createdAtMs,
          sourceMessageId: local.sourceMessageId ?? serverJob.sourceMessageId,
          replyMessageId: local.replyMessageId ?? serverJob.replyMessageId,
          targetRouteKey: local.targetRouteKey || serverJob.targetRouteKey,
          targetDisplayName: local.targetDisplayName ?? serverJob.targetDisplayName,
          deadlineAtMs: local.deadlineAtMs ?? serverJob.deadlineAtMs,
          expiresAtMs: local.expiresAtMs ?? serverJob.expiresAtMs
        })
        continue
      }
    }

    reconciled.push(serverJob)
  }

  // Preserve any job created or updated via live WS / local send / cancel while the GET was in flight
  // even if the older server snapshot did not include it yet.
  if (touchedJobIdsDuringRequest && touchedJobIdsDuringRequest.size > 0) {
    for (const local of existingJobs) {
      if (!seenServerIds.has(local.jobId) && touchedJobIdsDuringRequest.has(local.jobId)) {
        reconciled.push(local)
      }
    }
  }

  return sortAndBoundRelayJobs(reconciled)
}

/**
 * Select which relay job cards to display at the bottom of a conversation timeline.
 * - Group chat (`convKind !== 'dm'`): preserves original behavior unchanged (all non-completed jobs).
 * - Direct DM (`convKind === 'dm'`):
 *   1. Completed jobs are never rendered as cards.
 *   2. Active / queued_offline jobs whose deadline/expiry has passed are converted to expired timeout
 *      so stale "正在生成" cards cannot remain stuck.
 *   3. In-flight jobs whose `sourceMessageId` already has a direct bot reply (`replyToMessageId`) are
 *      treated as completed so stale local cache clears immediately.
 *   4. Historical failures & cancelled jobs superseded by a subsequent successful reply/job are hidden.
 *   5. When no subsequent success exists, ONLY the single latest unresolved terminal job (failure or
 *      cancelled) is shown — and if that latest job was manually dismissed by the user, none of the
 *      older unresolved jobs resurface.
 */
export function selectVisibleDirectDmRelayJobs(params: {
  readonly convKind: 'dm' | 'group' | 'delegation'
  readonly jobs: readonly DirectDmRelayJobView[]
  readonly messages: readonly HubMessageView[]
  readonly dismissedJobIds?: readonly string[]
  readonly nowMs?: number
}): readonly DirectDmRelayJobView[] {
  const { convKind, jobs, messages, dismissedJobIds = [] } = params
  if (convKind !== 'dm') {
    return jobs.filter((j) => j.state !== 'completed')
  }
  if (jobs.length === 0) return []

  const nowMs = params.nowMs ?? Date.now()
  const dismissedSet = new Set(dismissedJobIds)
  const messageSeqById = new Map<string, number>()
  const repliedSourceMessageIds = new Set<string>()
  for (const m of messages) {
    messageSeqById.set(m.messageId, m.seq)
    if (m.status !== 'deleted' && isBotReplyHubMessage(m) && m.replyToMessageId) {
      repliedSourceMessageIds.add(m.replyToMessageId)
    }
  }

  const normalizedJobs = jobs.map((raw) => {
    const expiredNormalized = normalizeExpiredInFlightJob(raw, nowMs)
    if (
      isRelayJobInFlightState(expiredNormalized.state) &&
      expiredNormalized.sourceMessageId &&
      repliedSourceMessageIds.has(expiredNormalized.sourceMessageId)
    ) {
      return {
        ...expiredNormalized,
        state: 'completed',
        progressPreview: undefined,
        completedAtMs: expiredNormalized.completedAtMs ?? nowMs
      }
    }
    return expiredNormalized
  })

  const activeCards: DirectDmRelayJobView[] = []
  const unresolvedTerminalCandidates: DirectDmRelayJobView[] = []

  for (const job of normalizedJobs) {
    if (job.state === 'completed') continue
    if (isRelayJobInFlightState(job.state)) {
      activeCards.push(job)
      continue
    }
    if (isTerminalJobSupersededBySuccess(job, normalizedJobs, messages)) {
      continue
    }
    unresolvedTerminalCandidates.push(job)
  }

  if (unresolvedTerminalCandidates.length === 0) {
    return activeCards.sort((a, b) => compareRelayJobsChronologically(a, b, messageSeqById))
  }

  unresolvedTerminalCandidates.sort((a, b) =>
    compareRelayJobsChronologically(a, b, messageSeqById)
  )
  const latestUnresolved = unresolvedTerminalCandidates[unresolvedTerminalCandidates.length - 1]!
  const visibleTerminal = dismissedSet.has(latestUnresolved.jobId) ? [] : [latestUnresolved]

  return [...activeCards, ...visibleTerminal].sort((a, b) =>
    compareRelayJobsChronologically(a, b, messageSeqById)
  )
}
