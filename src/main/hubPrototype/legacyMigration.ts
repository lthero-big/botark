/**
 * Read-only, non-destructive Legacy Migration Dry-Run Importer (RHEA-614).
 *
 * Maps synthetic snapshots shaped like BotArk's current fragmented stores:
 *   1. `botStore` (`bothub-workspace-v1` -> `ChatMessage[]`)
 *   2. `roomStore` (`botark-collaboration-rooms` -> `CollabRoom[]` with fragile array-index `cursor`)
 *   3. `outboxStore` (`outbox.json` -> `OutboxItem[]`)
 * into the standalone Hub's unified `conversation` + `event` log.
 *
 * Guarantees:
 * - Never touches real `localStorage` or production disk files.
 * - Deterministic idempotency keys (`legacy:dm:...`, `legacy:room:...`) so re-runs produce 0 duplicates.
 * - Redacts detected secrets before import and logs audit warnings rather than leaking raw credentials.
 * - Translates legacy room `members[].cursor` (array index) into stable `conversationSeq` watermarks.
 */
import type { HubStore } from './eventStore.ts'
import { redactSecretsInText } from './secretGuard.ts'

export interface LegacyDmBotInput {
  botId: string
  name: string
  platformId: string
  accountId: string
  messages: ReadonlyArray<{
    id: string
    role: 'user' | 'bot'
    text: string
    createdAt: number
    replyToId?: string
  }>
}

export interface LegacyRoomInput {
  id: string
  title: string
  members: ReadonlyArray<{
    botId: string
    name: string
    platform: string
    accountId: string
    /** Legacy 0-based index into `messages[]` (fragile under front-trim compaction). */
    cursor: number
  }>
  messages: ReadonlyArray<{
    id: string
    author: string
    authorBotId?: string
    text: string
    createdAt?: number
  }>
}

export interface LegacyMigrationInput {
  ownerId: string
  migrationDeviceId: string
  dmBots?: readonly LegacyDmBotInput[]
  rooms?: readonly LegacyRoomInput[]
}

export interface LegacyCursorTranslation {
  conversationId: string
  participantId: string
  legacyIndexCursor: number
  translatedSeq: number
}

export interface LegacyMigrationReport {
  importedConversations: number
  reusedConversations: number
  importedMessages: number
  skippedDuplicateMessages: number
  redactedSecretCount: number
  cursorTranslations: LegacyCursorTranslation[]
  warnings: string[]
}

export function importLegacySnapshotDryRun(
  store: HubStore,
  input: LegacyMigrationInput
): LegacyMigrationReport {
  const report: LegacyMigrationReport = {
    importedConversations: 0,
    reusedConversations: 0,
    importedMessages: 0,
    skippedDuplicateMessages: 0,
    redactedSecretCount: 0,
    cursorTranslations: [],
    warnings: []
  }

  const ownerCtx = { actorId: input.ownerId, deviceId: input.migrationDeviceId }

  // 1. Migrate legacy DM bots as 2-party unified conversations (`kind: 'dm'`).
  for (const bot of input.dmBots ?? []) {
    const conversationId = `legacy_dm_${bot.botId}`
    const convResult = store.createConversation(ownerCtx, {
      conversationId,
      kind: 'dm',
      title: bot.name,
      participants: [
        { participantId: input.ownerId, kind: 'human', role: 'owner', displayName: input.ownerId },
        {
          participantId: bot.botId,
          kind: 'bot',
          role: 'bot',
          displayName: bot.name,
          platformId: bot.platformId,
          accountId: bot.accountId
        }
      ],
      idempotencyKey: `legacy:conv:dm:${bot.botId}`
    })
    if (convResult.deduplicated) report.reusedConversations += 1
    else report.importedConversations += 1

    const legacyIdToHubMsgId = new Map<string, string>()
    for (const msg of bot.messages) {
      if (!msg.text.trim()) {
        report.warnings.push(`Skipped empty DM message ${bot.botId}/${msg.id}`)
        continue
      }
      const sanitized = redactSecretsInText(msg.text)
      if (sanitized.findings.length > 0) {
        report.redactedSecretCount += sanitized.findings.length
        report.warnings.push(
          `Redacted ${sanitized.findings.length} secret(s) in legacy DM ${bot.botId}/${msg.id}`
        )
      }
      const actorId = msg.role === 'user' ? input.ownerId : bot.botId
      const replyToMessageId = msg.replyToId ? legacyIdToHubMsgId.get(msg.replyToId) : undefined
      const postResult = store.postMessage(
        { actorId, deviceId: input.migrationDeviceId },
        {
          conversationId,
          text: sanitized.text,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          idempotencyKey: `legacy:dm:${bot.botId}:${msg.id}`
        }
      )
      legacyIdToHubMsgId.set(msg.id, postResult.data.messageId)
      if (postResult.deduplicated) report.skippedDuplicateMessages += 1
      else report.importedMessages += 1
    }
  }

  // 2. Migrate legacy CollabRooms as unified `group` conversations + translate array cursors to `seq`.
  for (const room of input.rooms ?? []) {
    const conversationId = `legacy_room_${room.id}`
    const convResult = store.createConversation(ownerCtx, {
      conversationId,
      kind: 'group',
      title: room.title,
      participants: [
        { participantId: input.ownerId, kind: 'human', role: 'owner', displayName: input.ownerId },
        ...room.members.map((m) => ({
          participantId: m.botId,
          kind: 'bot' as const,
          role: 'bot' as const,
          displayName: m.name,
          platformId: m.platform,
          accountId: m.accountId
        }))
      ],
      idempotencyKey: `legacy:conv:room:${room.id}`
    })
    if (convResult.deduplicated) report.reusedConversations += 1
    else report.importedConversations += 1

    const indexToSeq: number[] = []
    for (let i = 0; i < room.messages.length; i++) {
      const msg = room.messages[i]!
      if (!msg.text.trim()) {
        indexToSeq.push(indexToSeq[indexToSeq.length - 1] ?? 1)
        report.warnings.push(`Skipped empty room message ${room.id}/${msg.id}`)
        continue
      }
      const sanitized = redactSecretsInText(msg.text)
      if (sanitized.findings.length > 0) {
        report.redactedSecretCount += sanitized.findings.length
        report.warnings.push(
          `Redacted ${sanitized.findings.length} secret(s) in legacy room ${room.id}/${msg.id}`
        )
      }
      const actorId =
        msg.authorBotId && room.members.some((m) => m.botId === msg.authorBotId)
          ? msg.authorBotId
          : input.ownerId
      const postResult = store.postMessage(
        { actorId, deviceId: input.migrationDeviceId },
        {
          conversationId,
          text: sanitized.text,
          idempotencyKey: `legacy:room:${room.id}:${msg.id}`
        }
      )
      indexToSeq.push(postResult.data.seq)
      if (postResult.deduplicated) report.skippedDuplicateMessages += 1
      else report.importedMessages += 1
    }

    // Translate fragile array-index cursor (`members[].cursor`) to monotonic `conversationSeq`.
    for (const member of room.members) {
      const clampedIndex = Math.max(0, Math.min(member.cursor, indexToSeq.length))
      const translatedSeq = clampedIndex === 0 ? 1 : (indexToSeq[clampedIndex - 1] ?? 1)
      store.ackCursor(
        { actorId: member.botId, deviceId: input.migrationDeviceId },
        { conversationId, lastAckedSeq: translatedSeq, lastReadSeq: translatedSeq }
      )
      report.cursorTranslations.push({
        conversationId,
        participantId: member.botId,
        legacyIndexCursor: member.cursor,
        translatedSeq
      })
    }
  }

  return report
}
