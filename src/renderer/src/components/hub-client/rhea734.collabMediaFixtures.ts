/**
 * Synthetic fixtures for RHEA-734 (Stage 3 Multimodal Friend Collab UI).
 *
 * Strictly derived 1:1 from:
 * - `docs/architecture/fixtures/rhea-731/manifest.json`
 * - `docs/architecture/rhea-731-test-vectors.json`
 * - `docs/architecture/rhea-731-multimodal-friend-collab-contract.md`
 *
 * ZERO real user images, chats, or credentials.
 */

import type {
  CollabMediaRefSummary,
  FriendCollabRun,
  FriendCollabThread,
  RelayMediaCapabilities
} from '@shared/hub/friendCollab'
import type { BotRouteTuple } from '@shared/hub/types'
import type { CollabAttachmentCandidate } from '@/components/hub-client/CollabMediaAttachments'

export const RHEA734_HUB_ID = 'hub_rhea734_mock'
export const RHEA734_ACCOUNT_ID = 'acct_qa_synthetic'
export const RHEA734_CONV_DM = 'conv_01960000-0000-7000-8000-000000000734'
export const RHEA734_CONV_BACKING = 'conv_01960000-0000-7000-8000-000000000799'

export const RHEA734_ROUTE_GEMINI_A: BotRouteTuple = {
  hubId: RHEA734_HUB_ID,
  providerId: 'gemini',
  accountId: RHEA734_ACCOUNT_ID,
  botId: 'bot_gemini_a'
}

export const RHEA734_ROUTE_GEMINI_B: BotRouteTuple = {
  hubId: RHEA734_HUB_ID,
  providerId: 'gemini',
  accountId: RHEA734_ACCOUNT_ID,
  botId: 'bot_gemini_b'
}

export const RHEA734_ROUTE_QWEN_B: BotRouteTuple = {
  hubId: RHEA734_HUB_ID,
  providerId: 'qwen',
  accountId: RHEA734_ACCOUNT_ID,
  botId: 'bot_qwen_b'
}

export const RHEA734_ROUTE_MUSE_RELAY: BotRouteTuple = {
  hubId: RHEA734_HUB_ID,
  providerId: 'meta-muse',
  accountId: RHEA734_ACCOUNT_ID,
  botId: 'bot_muse_mac'
}

export const RHEA734_ROUTE_DS_BOT: BotRouteTuple = {
  hubId: RHEA734_HUB_ID,
  providerId: 'ds-bot',
  accountId: RHEA734_ACCOUNT_ID,
  botId: 'bot_ds_gw'
}

export const SYNTHETIC_MEDIA_REFS: Record<
  'bicolorPng' | 'geometricPng' | 'syntheticPdf' | 'syntheticTxt' | 'syntheticWav' | 'generatedArtifactPng',
  CollabMediaRefSummary
> = {
  bicolorPng: {
    attachmentId: 'att_1111111111111111',
    kind: 'attachment',
    name: 'bicolor-red-blue-64x32.png',
    mimeType: 'image/png',
    sizeBytes: 112,
    sha256: '83f20a60df6384d38b71f39824dcb661c3239eb861ac3bd328e6bc80ecb81365',
    width: 64,
    height: 32,
    deliveryMode: 'inline_ephemeral'
  },
  geometricPng: {
    attachmentId: 'att_2222222222222222',
    kind: 'attachment',
    name: 'geometric-shapes-96x64.png',
    mimeType: 'image/png',
    sizeBytes: 250,
    sha256: '0ce6d61ce0c9ac2a9c4753bf8702710ed3ac5ca8db1c39fce59533c1ad1997f2',
    width: 96,
    height: 64,
    deliveryMode: 'inline_ephemeral'
  },
  syntheticPdf: {
    attachmentId: 'att_3333333333333333',
    kind: 'attachment',
    name: 'synthetic-doc-rhea-731.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 726,
    sha256: 'db157531e121412750ae87e1bebcfacc527d3e65d8f580192ace1508c7904262',
    deliveryMode: 'inline_ephemeral'
  },
  syntheticTxt: {
    attachmentId: 'att_4444444444444444',
    kind: 'attachment',
    name: 'synthetic-note-rhea-731.txt',
    mimeType: 'text/plain',
    sizeBytes: 134,
    sha256: 'b1ca2a41093591a9a02f1671fb99a448b6b5b15ad9f878a55eb906dcbca23f13',
    deliveryMode: 'inline_ephemeral'
  },
  syntheticWav: {
    attachmentId: 'att_5555555555555555',
    kind: 'attachment',
    name: 'synthetic-tone-rhea-731.wav',
    mimeType: 'audio/wav',
    sizeBytes: 1024,
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    deliveryMode: 'inline_ephemeral'
  },
  generatedArtifactPng: {
    attachmentId: 'att_aaaa1111aaaa1111',
    artifactId: 'art_aaaa1111aaaa1111',
    kind: 'artifact',
    name: 'generated-geometric-preview.png',
    mimeType: 'image/png',
    sizeBytes: 250,
    sha256: '0ce6d61ce0c9ac2a9c4753bf8702710ed3ac5ca8db1c39fce59533c1ad1997f2',
    width: 96,
    height: 64,
    producedByRouteKey: `${RHEA734_HUB_ID}::gemini::${RHEA734_ACCOUNT_ID}::bot_gemini_b`
  }
}

export const SYNTHETIC_SELECTOR_CANDIDATES: readonly CollabAttachmentCandidate[] = [
  {
    attachmentId: 'att_1111111111111111',
    name: 'bicolor-red-blue-64x32.png',
    mimeType: 'image/png',
    sizeBytes: 112,
    width: 64,
    height: 32,
    sourceMessageId: 'msg_turn_1',
    status: 'bound'
  },
  {
    attachmentId: 'att_3333333333333333',
    name: 'synthetic-doc-rhea-731.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 726,
    sourceMessageId: 'msg_turn_1',
    status: 'bound'
  },
  {
    attachmentId: 'att_4444444444444444',
    name: 'synthetic-note-rhea-731.txt',
    mimeType: 'text/plain',
    sizeBytes: 134,
    sourceMessageId: 'msg_turn_1',
    status: 'bound'
  },
  {
    attachmentId: 'att_5555555555555555',
    name: 'synthetic-tone-rhea-731.wav',
    mimeType: 'audio/wav',
    sizeBytes: 1024,
    sourceMessageId: 'msg_turn_1',
    status: 'bound'
  }
]

export const RESERVED_UNALLOWED_CANDIDATES: readonly CollabAttachmentCandidate[] = [
  {
    attachmentId: 'att_6666111111111111',
    name: 'synthetic-spec.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 4096,
    status: 'staged'
  },
  {
    attachmentId: 'att_6666222222222222',
    name: 'synthetic-clip.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 65536,
    status: 'staged'
  },
  {
    attachmentId: 'att_6666333333333333',
    name: 'synthetic-bundle.zip',
    mimeType: 'application/zip',
    sizeBytes: 8192,
    status: 'staged'
  },
  {
    attachmentId: 'att_6666444444444444',
    name: 'unsafe-vector.svg',
    mimeType: 'image/svg+xml',
    sizeBytes: 256,
    status: 'staged'
  }
]

export const AUTHORIZED_RELAY_CAPABILITIES: RelayMediaCapabilities = {
  version: 1,
  supportsInboundAttachments: true,
  allowedInboundMimes: ['image/png', 'image/jpeg'],
  maxInboundBytesPerFile: 10 * 1024 * 1024,
  maxInboundFilesPerRun: 4,
  supportsOutboundArtifacts: true,
  allowedOutboundMimes: ['image/png'],
  maxOutboundBytesPerFile: 10 * 1024 * 1024,
  maxOutboundArtifactsPerRun: 2
}

export function makeSyntheticThread(
  overrides: Partial<FriendCollabThread> = {}
): FriendCollabThread {
  return {
    collabThreadId: 'cth_01960000-0000-7000-8000-000000000734',
    tenantId: 'tenant_qa',
    hubId: RHEA734_HUB_ID,
    collabScopeKey: 'a'.repeat(64),
    sourceConversationId: RHEA734_CONV_DM,
    backingConversationId: RHEA734_CONV_BACKING,
    callerRoute: RHEA734_ROUTE_GEMINI_A,
    callerRouteKey: `${RHEA734_HUB_ID}::gemini::${RHEA734_ACCOUNT_ID}::bot_gemini_a`,
    callerDisplayName: 'Gemini A',
    targetRoute: RHEA734_ROUTE_GEMINI_B,
    targetRouteKey: `${RHEA734_HUB_ID}::gemini::${RHEA734_ACCOUNT_ID}::bot_gemini_b`,
    targetDisplayName: 'Gemini B',
    targetAccountAlias: '独立 QA 账号',
    topicKey: 'multimodal_qa',
    topicLabel: '多模态协作复验',
    permissionBoundaryHash: 'b'.repeat(64),
    status: 'active',
    turnCount: 1,
    memoryVersion: 1,
    lastRunId: 'fcr_01960000-0000-7000-8000-000000000734',
    createdByActorId: 'usr_qa_synthetic',
    createdAtMs: 1_766_845_000_000,
    updatedAtMs: 1_766_845_010_000,
    ...overrides
  }
}

export function makeSyntheticCollabRun(
  overrides: Partial<FriendCollabRun> = {}
): FriendCollabRun {
  return {
    runId: 'fcr_01960000-0000-7000-8000-000000000734',
    tenantId: 'tenant_qa',
    hubId: RHEA734_HUB_ID,
    collabThreadId: 'cth_01960000-0000-7000-8000-000000000734',
    collabScopeKey: 'a'.repeat(64),
    correlationId: 'corr_rhea734_01',
    sourceConversationId: RHEA734_CONV_DM,
    sourceMessageId: 'msg_dm_img_1',
    callerRoute: RHEA734_ROUTE_GEMINI_A,
    callerRouteKey: `${RHEA734_HUB_ID}::gemini::${RHEA734_ACCOUNT_ID}::bot_gemini_a`,
    callerDisplayName: 'Gemini A',
    targetRoute: RHEA734_ROUTE_GEMINI_B,
    targetRouteKey: `${RHEA734_HUB_ID}::gemini::${RHEA734_ACCOUNT_ID}::bot_gemini_b`,
    targetDisplayName: 'Gemini B',
    targetAccountAlias: '独立 QA 账号',
    initiatedByActorId: 'usr_qa_synthetic',
    topicKey: 'multimodal_qa',
    turnIndex: 1,
    state: 'completed',
    stageLabel: 'completed',
    idempotencyKey: 'idem_rhea734_01',
    dedupKey: 'c'.repeat(64),
    retryable: false,
    coreQuestion: '请识别此合成图左右两侧的颜色',
    replySummary: '左侧为纯红色 (#FF0000)，右侧为纯蓝色 (#0000FF)。',
    contextAudit: {
      modeUsed: 'stateless_collab_rebuilt',
      includedRunIds: [],
      memoryVersion: 1,
      recentTurnsIncluded: 0,
      estimatedTokens: 180,
      transmittedBytes: 640,
      droppedExcerptCount: 0,
      droppedArtifactCount: 0,
      redactedSecretCount: 0,
      includesFullUserDm: false
    },
    createdAtMs: 1_766_845_000_000,
    startedAtMs: 1_766_845_000_100,
    updatedAtMs: 1_766_845_001_500,
    completedAtMs: 1_766_845_001_500,
    ...overrides
  }
}

export const SYNTHETIC_RUN_SCENARIOS = {
  zeroAttachments: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_zero_att',
    forwardedAttachmentCount: 0,
    mediaDeliveryStatus: 'none',
    coreQuestion: '纯文本协作问题（0 附件）'
  }),
  legacyNoMediaFields: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_legacy_run',
    coreQuestion: '旧版 Rust Hub 返回（不含多模态可选字段）'
  }),
  singleImageDirect: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_single_png',
    forwardedAttachmentCount: 1,
    forwardedAttachments: [SYNTHETIC_MEDIA_REFS.bicolorPng],
    mediaDeliveryStatus: 'forwarded',
    contextAudit: {
      modeUsed: 'stateless_collab_rebuilt',
      includedRunIds: [],
      memoryVersion: 1,
      recentTurnsIncluded: 0,
      estimatedTokens: 240,
      transmittedBytes: 112,
      droppedExcerptCount: 0,
      droppedArtifactCount: 0,
      redactedSecretCount: 0,
      includesFullUserDm: false,
      forwardedAttachmentIds: ['att_1111111111111111'],
      forwardedAttachmentCount: 1,
      forwardedAttachmentBytes: 112,
      zeroCopyBlobReused: true
    }
  }),
  multiImageDirect: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_multi_png',
    forwardedAttachmentCount: 2,
    forwardedAttachments: [
      SYNTHETIC_MEDIA_REFS.bicolorPng,
      SYNTHETIC_MEDIA_REFS.geometricPng
    ],
    mediaDeliveryStatus: 'forwarded',
    coreQuestion: '请分别说明两张图中的颜色和几何图形'
  }),
  pdfAndTextAndAudioDirect: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_mixed_media',
    forwardedAttachmentCount: 3,
    forwardedAttachments: [
      SYNTHETIC_MEDIA_REFS.syntheticPdf,
      SYNTHETIC_MEDIA_REFS.syntheticTxt,
      SYNTHETIC_MEDIA_REFS.syntheticWav
    ],
    mediaDeliveryStatus: 'forwarded',
    coreQuestion: '请读取 PDF、文本标记与音频波形摘要'
  }),
  localRelayScopedReadWithArtifact: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_relay_scoped',
    targetRoute: RHEA734_ROUTE_MUSE_RELAY,
    targetRouteKey: `${RHEA734_HUB_ID}::meta-muse::${RHEA734_ACCOUNT_ID}::bot_muse_mac`,
    targetDisplayName: 'Meta Muse (Mac)',
    forwardedAttachmentCount: 1,
    forwardedAttachments: [
      {
        ...SYNTHETIC_MEDIA_REFS.bicolorPng,
        deliveryMode: 'scoped_relay_grant'
      }
    ],
    outputArtifactCount: 1,
    outputArtifacts: [SYNTHETIC_MEDIA_REFS.generatedArtifactPng],
    mediaDeliveryStatus: 'forwarded_scoped_read',
    contextAudit: {
      modeUsed: 'stateful_collab_delta',
      includedRunIds: [],
      memoryVersion: 2,
      recentTurnsIncluded: 1,
      estimatedTokens: 310,
      transmittedBytes: 362,
      droppedExcerptCount: 0,
      droppedArtifactCount: 0,
      redactedSecretCount: 0,
      includesFullUserDm: false,
      forwardedAttachmentIds: ['att_1111111111111111'],
      forwardedAttachmentCount: 1,
      forwardedAttachmentBytes: 112,
      outputArtifactIds: ['art_aaaa1111aaaa1111'],
      outputArtifactCount: 1,
      zeroCopyBlobReused: true
    }
  }),
  unsupportedTargetPdfToQwen: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_unsupported_pdf',
    targetRoute: RHEA734_ROUTE_QWEN_B,
    targetRouteKey: `${RHEA734_HUB_ID}::qwen::${RHEA734_ACCOUNT_ID}::bot_qwen_b`,
    targetDisplayName: 'Qwen B',
    state: 'failed',
    stageLabel: 'failed',
    retryable: false,
    errorCode: 'PROVIDER_UNSUPPORTED_ATTACHMENT',
    errorMessage: '目标提供方 Qwen 不支持 application/pdf 附件，已诚实拒绝，未静默丢弃。',
    forwardedAttachmentCount: 1,
    forwardedAttachments: [SYNTHETIC_MEDIA_REFS.syntheticPdf],
    mediaDeliveryStatus: 'unsupported_target',
    unsupportedMediaReason: 'Qwen 当前仅支持图片与 <=96 KiB UTF-8 文本，不支持 application/pdf',
    replySummary: undefined
  }),
  relayUnsupported: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_relay_unsupported',
    targetRoute: RHEA734_ROUTE_MUSE_RELAY,
    targetRouteKey: `${RHEA734_HUB_ID}::meta-muse::${RHEA734_ACCOUNT_ID}::bot_muse_mac`,
    targetDisplayName: 'Meta Muse (Mac)',
    state: 'failed',
    stageLabel: 'failed',
    retryable: false,
    errorCode: 'RELAY_MEDIA_CAPABILITY_UNSUPPORTED',
    forwardedAttachmentCount: 1,
    mediaDeliveryStatus: 'relay_unsupported',
    unsupportedMediaReason: '本地执行节点未声明或未授权入站媒体能力（默认拒绝）',
    replySummary: undefined
  }),
  sourceDeletedShredded: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_source_deleted',
    state: 'failed',
    stageLabel: 'failed',
    retryable: false,
    errorCode: 'ATTACHMENT_SHREDDED',
    forwardedAttachmentCount: 1,
    outputArtifactCount: 1,
    outputArtifacts: [SYNTHETIC_MEDIA_REFS.generatedArtifactPng],
    mediaDeliveryStatus: 'source_deleted',
    unsupportedMediaReason: '源附件已被撤回并物理粉碎（ATTACHMENT_SHREDDED），无法继续读取或重试',
    replySummary: undefined
  }),
  permissionDeniedRevoked: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_denied_revoked',
    state: 'revoked_cancelled',
    stageLabel: 'revoked_cancelled',
    retryable: false,
    errorCode: 'COLLAB_PERMISSION_REVOKED',
    mediaDeliveryStatus: 'denied',
    unsupportedMediaReason: '好友授权已撤销或跨账号隔离拦截（COLLAB_PERMISSION_REVOKED）',
    replySummary: undefined
  }),
  activeInFlightWithAttachments: makeSyntheticCollabRun({
    runId: 'fcr_rhea734_active_2img',
    state: 'waiting_reply',
    stageLabel: 'waiting_reply',
    forwardedAttachmentCount: 2,
    forwardedAttachments: [
      SYNTHETIC_MEDIA_REFS.bicolorPng,
      SYNTHETIC_MEDIA_REFS.geometricPng
    ],
    mediaDeliveryStatus: 'forwarded',
    replySummary: undefined,
    completedAtMs: undefined
  })
} as const
