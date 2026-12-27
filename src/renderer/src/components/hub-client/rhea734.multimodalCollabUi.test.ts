import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COLLAB_MEDIA_DELIVERY_MODES,
  COLLAB_MEDIA_DELIVERY_STATUSES,
  COLLAB_RUN_WS_ALLOWLIST_KEYS,
  type CollabRunUpdatedPayload,
  type FriendCollabRun
} from '@shared/hub/friendCollab'
import {
  CollabAttachmentSelector,
  COLLAB_MAX_ATTACHMENTS,
  evaluateCollabAttachmentTargetSupport,
  resolveCollabMediaPresentation,
  type CollabAttachmentCandidate
} from '@/components/hub-client/CollabMediaAttachments'
import {
  ActiveCollabRunsStrip,
  CollabHistoryDrawer,
  FriendCollabRunCard
} from '@/components/hub-client/FriendCollabUI'
import {
  clearHubComposerDraftsForTests,
  setHubComposerDraft
} from '@/components/hub-client/hubAttachmentDraft'
import {
  clearLunaChatDraftsForTests,
  clearLunaReadingPositionsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import { clearCollapsibleStateForTests } from '@/components/ui/CollapsibleSection'
import { LiveRunsOverviewPanel } from '@/components/workspace/LiveRunsOverviewPanel'
import { parseCollaborationProtocolMessage } from '@/lib/hubMessageParser'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  mergeCollabRunUpdate,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'
import { useDesktopLiveRunsStore } from '@/services/desktopLiveRunsSync'
import {
  AUTHORIZED_RELAY_CAPABILITIES,
  makeSyntheticCollabRun,
  makeSyntheticThread,
  RESERVED_UNALLOWED_CANDIDATES,
  RHEA734_ACCOUNT_ID,
  RHEA734_CONV_DM,
  RHEA734_HUB_ID,
  RHEA734_ROUTE_GEMINI_A,
  RHEA734_ROUTE_GEMINI_B,
  RHEA734_ROUTE_MUSE_RELAY,
  RHEA734_ROUTE_QWEN_B,
  SYNTHETIC_MEDIA_REFS,
  SYNTHETIC_RUN_SCENARIOS,
  SYNTHETIC_SELECTOR_CANDIDATES
} from './rhea734.collabMediaFixtures'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

let roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function invokeReactProp(node: unknown, propName: string, ...args: unknown[]) {
  const rec = node as Record<string, unknown>
  const propsKey = Object.keys(rec).find((k) => k.startsWith('__reactProps$'))
  if (!propsKey) throw new Error(`No __reactProps$ found on node for ${propName}`)
  const fn = (rec[propsKey] as Record<string, unknown>)[propName]
  if (typeof fn !== 'function') throw new Error(`Prop ${propName} is not a function`)
  return (fn as (...a: unknown[]) => unknown)(...args)
}

function mount(el: ReturnType<typeof createElement>) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return { root, container }
}

function seedHubScopeWithRuns(collabRuns: FriendCollabRun[]) {
  const profile: HubServerProfile = {
    id: 'srv_rhea734_mock',
    displayName: 'RHEA-734 Mock Hub',
    endpointUrl: 'http://127.0.0.1:41734',
    wsUrl: 'ws://127.0.0.1:41734/api/hub/v1/ws',
    hubId: RHEA734_HUB_ID,
    hubVersion: '0.28.0',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    compatibility: null,
    latencyMs: 2,
    serverTimeMs: Date.now(),
    clockOffsetMs: 0,
    tlsEnabled: false,
    userAuthEnabled: true,
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: Date.now(),
    accounts: [
      {
        accountId: RHEA734_ACCOUNT_ID,
        tenantId: 'tenant_qa',
        ownerId: 'usr_qa_synthetic',
        deviceId: 'dev_rhea734_mock',
        deviceName: 'Mock Web',
        deviceKeyFingerprint: 'fp_734',
        sessionId: 'sess_734',
        accessToken: 'tok_synthetic_rhea734',
        refreshToken: 'ref_synthetic_rhea734',
        accessExpiresAtMs: Date.now() + 3_600_000,
        refreshExpiresAtMs: Date.now() + 86_400_000,
        scopes: ['sync:read', 'sync:write', 'attachment:read'],
        pairedAtMs: Date.now(),
        authMode: 'user_password'
      }
    ]
  }
  const scopeKey = makeHubScopeKey(RHEA734_HUB_ID, RHEA734_ACCOUNT_ID)
  const baseScope = createEmptyScopedHubData(RHEA734_HUB_ID, RHEA734_ACCOUNT_ID)
  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: profile.id,
    activeAccountId: RHEA734_ACCOUNT_ID,
    scopedData: {
      [scopeKey]: {
        ...baseScope,
        collabSupported: true,
        collabRuns,
        collabThreads: [makeSyntheticThread()]
      }
    }
  })
  useDesktopLiveRunsStore.setState({ runs: [] })
}

describe('RHEA-734 Stage 3 Mock UI & Contract Parity (rhea-731-multimodal-collab-contract/v1)', () => {
  beforeEach(() => {
    clearCollapsibleStateForTests()
    clearHubComposerDraftsForTests()
    clearLunaChatDraftsForTests()
    clearLunaReadingPositionsForTests()
  })

  afterEach(() => {
    while (roots.length > 0) {
      const item = roots.pop()!
      act(() => item.root.unmount())
      if (item.container.parentNode) item.container.parentNode.removeChild(item.container)
    }
    vi.restoreAllMocks()
  })

  describe('1. Frozen Stage 1 contract & test-vector parity', () => {
    it('matches frozen WS allowlist keys, forbidden binary keys, and media status/mode enums in rhea-731-test-vectors.json', () => {
      const vectorsPath = resolve(
        process.cwd(),
        'docs/architecture/rhea-731-test-vectors.json'
      )
      const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as {
        positiveFlowVectors: Array<{
          id: string
          allowedNewWsKeys?: string[]
          forbiddenWsKeys?: string[]
          frozenMediaDeliveryStatuses?: string[]
          frozenMediaDeliveryModes?: string[]
        }>
      }
      const pos13 = vectors.positiveFlowVectors.find(
        (v) => v.id === 'pos_13_ws_allowlist_and_ui_preview_activity_card_honesty'
      )!
      expect(pos13).toBeTruthy()

      const allowlist = new Set<string>(COLLAB_RUN_WS_ALLOWLIST_KEYS)
      for (const k of pos13.allowedNewWsKeys ?? []) {
        expect(allowlist.has(k)).toBe(true)
      }
      for (const forbidden of pos13.forbiddenWsKeys ?? []) {
        expect(allowlist.has(forbidden)).toBe(false)
      }
      expect([...COLLAB_MEDIA_DELIVERY_STATUSES]).toEqual(pos13.frozenMediaDeliveryStatuses)
      expect([...COLLAB_MEDIA_DELIVERY_MODES]).toEqual(pos13.frozenMediaDeliveryModes)
    })

    it('merges WS scalar multimodal fields in mergeCollabRunUpdate while preserving REST detail arrays and backward compatibility', () => {
      const existing: FriendCollabRun[] = [SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments]
      const wsDelta: CollabRunUpdatedPayload = {
        runId: SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.runId,
        collabThreadId: SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.collabThreadId,
        collabScopeKey: SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.collabScopeKey,
        sourceConversationId: RHEA734_CONV_DM,
        sourceMessageId: 'msg_dm_img_1',
        callerRoute: RHEA734_ROUTE_GEMINI_A,
        callerDisplayName: 'Gemini A',
        targetRoute: RHEA734_ROUTE_GEMINI_B,
        targetDisplayName: 'Gemini B',
        topicKey: 'multimodal_qa',
        turnIndex: 1,
        state: 'completed',
        stageLabel: 'completed',
        isActive: false,
        retryable: false,
        forwardedAttachmentCount: 2,
        outputArtifactCount: 1,
        mediaDeliveryStatus: 'forwarded',
        updatedAtMs: SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.updatedAtMs + 1000,
        completedAtMs: SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.updatedAtMs + 1000
      }

      const merged = mergeCollabRunUpdate(existing, wsDelta, RHEA734_HUB_ID)
      expect(merged).toHaveLength(1)
      expect(merged[0]!.forwardedAttachmentCount).toBe(2)
      expect(merged[0]!.outputArtifactCount).toBe(1)
      expect(merged[0]!.mediaDeliveryStatus).toBe('forwarded')
      // REST-hydrated attachment details must NOT be wiped by lightweight WS delta
      expect(merged[0]!.forwardedAttachments).toHaveLength(2)

      // Legacy WS payload without multimodal fields degrades cleanly to 0 / none
      const legacyPayload: CollabRunUpdatedPayload = {
        runId: 'fcr_legacy_ws_01',
        collabThreadId: 'cth_legacy_01',
        collabScopeKey: 'a'.repeat(64),
        sourceConversationId: RHEA734_CONV_DM,
        sourceMessageId: 'msg_legacy_1',
        callerRoute: RHEA734_ROUTE_GEMINI_A,
        callerDisplayName: 'Gemini A',
        targetRoute: RHEA734_ROUTE_GEMINI_B,
        targetDisplayName: 'Gemini B',
        topicKey: 'default',
        turnIndex: 1,
        state: 'waiting_reply',
        stageLabel: 'waiting_reply',
        isActive: true,
        retryable: false,
        updatedAtMs: 1_766_845_100_000
      }
      const legacyMerged = mergeCollabRunUpdate([], legacyPayload, RHEA734_HUB_ID)
      const pres = resolveCollabMediaPresentation(legacyMerged[0]!)
      expect(pres.status).toBe('none')
      expect(pres.forwardedCount).toBe(0)
      expect(pres.badgeText).toBeNull()
    })
  })

  describe('2. ActiveCollabRunsStrip & FriendCollabRunCard four-state honest presentation', () => {
    it('omits attachment badges when forwardedAttachmentCount is 0 or legacy fields are missing (never fakes a count)', () => {
      const zeroView = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.zeroAttachments,
          defaultOpen: true
        })
      )
      expect(
        findByTestId(
          zeroView.container,
          `collab-run-card-media-badge-${SYNTHETIC_RUN_SCENARIOS.zeroAttachments.runId}`
        )
      ).toBeUndefined()
      expect(
        findByTestId(
          zeroView.container,
          `collab-run-card-media-section-${SYNTHETIC_RUN_SCENARIOS.zeroAttachments.runId}`
        )
      ).toBeUndefined()

      const legacyView = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.legacyNoMediaFields,
          defaultOpen: true
        })
      )
      expect(
        findByTestId(
          legacyView.container,
          `collab-run-card-media-badge-${SYNTHETIC_RUN_SCENARIOS.legacyNoMediaFields.runId}`
        )
      ).toBeUndefined()
    })

    it('shows direct-forwarded counts, desensitized summaries, unified media kinds (image/PDF/text/audio), and zero-copy badge', () => {
      // Single image + zero-copy audit
      const single = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.singleImageDirect,
          defaultOpen: true
        })
      )
      const singleBadge = findByTestId(
        single.container,
        `collab-run-card-media-badge-${SYNTHETIC_RUN_SCENARIOS.singleImageDirect.runId}`
      )!
      expect(singleBadge.textContent).toContain('含 1 个附件 · 已直传')
      expect(singleBadge.getAttribute('data-media-ui-group')).toBe('direct_forwarded')
      expect(
        findByTestId(
          single.container,
          `collab-run-card-media-zero-copy-${SYNTHETIC_RUN_SCENARIOS.singleImageDirect.runId}`
        )?.textContent
      ).toContain('零副本复用')

      // Multi-image order preserved
      const multi = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.multiImageDirect,
          defaultOpen: true
        })
      )
      const multiBadge = findByTestId(
        multi.container,
        `collab-run-card-media-badge-${SYNTHETIC_RUN_SCENARIOS.multiImageDirect.runId}`
      )!
      expect(multiBadge.textContent).toContain('含 2 个附件 · 已直传')
      const items = findAll(multi.container, (n) =>
        (n.getAttribute('data-testid') ?? '').startsWith('collab-run-card-media-forwarded-item-')
      )
      expect(items).toHaveLength(2)
      expect(items[0]!.textContent).toContain('bicolor-red-blue-64x32.png')
      expect(items[0]!.textContent).toContain('64×32')
      expect(items[1]!.textContent).toContain('geometric-shapes-96x64.png')
      expect(items[1]!.textContent).toContain('96×64')

      // Unified media types: PDF + UTF-8 text + Audio WAV
      const mixed = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.pdfAndTextAndAudioDirect,
          defaultOpen: true
        })
      )
      const mixedSection = findByTestId(
        mixed.container,
        `collab-run-card-media-forwarded-${SYNTHETIC_RUN_SCENARIOS.pdfAndTextAndAudioDirect.runId}`
      )!
      expect(mixedSection.textContent).toContain('synthetic-doc-rhea-731.pdf')
      expect(mixedSection.textContent).toContain('application/pdf')
      expect(mixedSection.textContent).toContain('synthetic-note-rhea-731.txt')
      expect(mixedSection.textContent).toContain('text/plain')
      expect(mixedSection.textContent).toContain('synthetic-tone-rhea-731.wav')
      expect(mixedSection.textContent).toContain('audio/wav')
    })

    it('distinguishes Local Relay scoped_on_demand reads and fetches returned artifacts strictly via authenticated callback (zero bare URLs/query tokens)', async () => {
      const run = SYNTHETIC_RUN_SCENARIOS.localRelayScopedReadWithArtifact
      const fakeObjectUrl = 'blob:http://127.0.0.1/mock-artifact-object'
      const createObjectUrlSpy = vi
        .spyOn(URL, 'createObjectURL')
        .mockReturnValue(fakeObjectUrl)
      const revokeObjectUrlSpy = vi
        .spyOn(URL, 'revokeObjectURL')
        .mockImplementation(() => {})

      const onFetchMediaBlob = vi.fn().mockResolvedValue({
        blob: new Blob(['synthetic-png-bytes'], { type: 'image/png' }),
        contentType: 'image/png'
      })

      const { container } = mount(
        createElement(FriendCollabRunCard, {
          run,
          defaultOpen: true,
          onFetchMediaBlob
        })
      )

      const badge = findByTestId(
        container,
        `collab-run-card-media-badge-${run.runId}`
      )!
      expect(badge.textContent).toContain('含 1 个附件 · 受控按需读取')
      expect(badge.getAttribute('data-media-ui-group')).toBe('scoped_on_demand')

      const artifactBadge = findByTestId(
        container,
        `collab-run-card-media-artifact-badge-${run.runId}`
      )!
      expect(artifactBadge.textContent).toContain('回传 1 个产物')

      // Security invariant: zero bare public <a href> or query token links rendered in DOM
      const anchors = findAll(container, (n) => n.tagName === 'A')
      for (const a of anchors) {
        const href = a.getAttribute('href') ?? ''
        expect(href).not.toContain('token=')
        expect(href).not.toContain('Bearer')
      }

      // Click authenticated preview button -> calls injected auth fetcher -> shows blob: preview
      const previewBtn = findByTestId(
        container,
        'collab-run-card-media-artifact-preview-art_aaaa1111aaaa1111'
      )!
      await act(async () => {
        clickNode(previewBtn)
      })

      expect(onFetchMediaBlob).toHaveBeenCalledWith({
        conversationId: RHEA734_CONV_DM,
        attachmentId: 'att_aaaa1111aaaa1111',
        artifactId: 'art_aaaa1111aaaa1111'
      })
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
      const previewBox = findByTestId(
        container,
        'collab-run-card-media-artifact-preview-box-art_aaaa1111aaaa1111'
      )!
      expect(previewBox).toBeTruthy()
      const img = findAll(previewBox, (n) => n.tagName === 'IMG')[0]!
      expect(img.getAttribute('src')).toBe(fakeObjectUrl)

      // Unmount revokes the temporary object URL cleanly
      const mounted = roots.pop()!
      act(() => mounted.root.unmount())
      if (mounted.container.parentNode) {
        mounted.container.parentNode.removeChild(mounted.container)
      }
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith(fakeObjectUrl)
    })

    it('surfaces an honest inline error if authenticated artifact download fails (e.g. ATTACHMENT_SHREDDED / 404)', async () => {
      const run = SYNTHETIC_RUN_SCENARIOS.localRelayScopedReadWithArtifact
      const onFetchMediaBlob = vi
        .fn()
        .mockRejectedValue(new Error('ATTACHMENT_SHREDDED: 源产物已被粉碎'))

      const { container } = mount(
        createElement(FriendCollabRunCard, {
          run,
          defaultOpen: true,
          onFetchMediaBlob
        })
      )

      const downloadBtn = findByTestId(
        container,
        'collab-run-card-media-artifact-download-art_aaaa1111aaaa1111'
      )!
      await act(async () => {
        clickNode(downloadBtn)
      })

      const errEl = findByTestId(
        container,
        'collab-run-card-media-artifact-error-art_aaaa1111aaaa1111'
      )!
      expect(errEl.getAttribute('role')).toBe('alert')
      expect(errEl.textContent).toContain('ATTACHMENT_SHREDDED')
    })

    it('honestly surfaces unsupported_target, relay_unsupported, source_deleted, and denied states without faking success', () => {
      // 1. unsupported_target (PDF -> Qwen)
      const pdfFail = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.unsupportedTargetPdfToQwen,
          defaultOpen: true,
          onRetryRun: vi.fn()
        })
      )
      const pdfAlert = findByTestId(
        pdfFail.container,
        `collab-run-card-media-alert-${SYNTHETIC_RUN_SCENARIOS.unsupportedTargetPdfToQwen.runId}`
      )!
      expect(pdfAlert.getAttribute('role')).toBe('alert')
      expect(pdfAlert.textContent).toContain('application/pdf')
      // Non-retryable media rejection must NOT show retry button
      expect(
        findByTestId(
          pdfFail.container,
          `collab-retry-btn-${SYNTHETIC_RUN_SCENARIOS.unsupportedTargetPdfToQwen.runId}`
        )
      ).toBeUndefined()

      // 2. relay_unsupported
      const relayFail = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.relayUnsupported,
          defaultOpen: true
        })
      )
      const relayBadge = findByTestId(
        relayFail.container,
        `collab-run-card-media-badge-${SYNTHETIC_RUN_SCENARIOS.relayUnsupported.runId}`
      )!
      expect(relayBadge.textContent).toContain('节点未授权媒体')
      expect(
        findByTestId(
          relayFail.container,
          `collab-run-card-media-alert-${SYNTHETIC_RUN_SCENARIOS.relayUnsupported.runId}`
        )?.textContent
      ).toContain('本地执行节点未声明或未授权入站媒体能力')

      // 3. source_deleted -> disables artifact download & shows restricted notice
      const onFetchMock = vi.fn()
      const deletedView = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.sourceDeletedShredded,
          defaultOpen: true,
          onFetchMediaBlob: onFetchMock
        })
      )
      expect(
        findByTestId(
          deletedView.container,
          `collab-run-card-media-badge-${SYNTHETIC_RUN_SCENARIOS.sourceDeletedShredded.runId}`
        )?.textContent
      ).toContain('源附件已删除')
      const restrictedNotice = findByTestId(
        deletedView.container,
        'collab-run-card-media-artifact-restricted-art_aaaa1111aaaa1111'
      )!
      expect(restrictedNotice.textContent).toContain('源权限已撤销或附件已删除')
      const disabledDownload = findByTestId(
        deletedView.container,
        'collab-run-card-media-artifact-download-art_aaaa1111aaaa1111'
      )!
      expect(disabledDownload.disabled).toBe(true)

      // 4. denied (revoked)
      const deniedView = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.permissionDeniedRevoked,
          defaultOpen: true
        })
      )
      expect(
        findByTestId(
          deniedView.container,
          `collab-run-card-media-badge-${SYNTHETIC_RUN_SCENARIOS.permissionDeniedRevoked.runId}`
        )?.textContent
      ).toContain('附件权限受限')

      // 5. Defensive anti-misleading guard: even if a malformed run claims state='completed'
      // while mediaDeliveryStatus='unsupported_target', UI must NEVER display '已完成'
      const misleadingRun = makeSyntheticCollabRun({
        runId: 'fcr_malformed_completed_unsupported',
        state: 'completed',
        stageLabel: 'completed',
        mediaDeliveryStatus: 'unsupported_target',
        unsupportedMediaReason: '目标不支持音频附件'
      })
      const guardedView = mount(
        createElement(FriendCollabRunCard, {
          run: misleadingRun,
          defaultOpen: false
        })
      )
      const toggleText =
        findByTestId(
          guardedView.container,
          `collab-run-card-toggle-${misleadingRun.runId}`
        )?.textContent ?? ''
      expect(toggleText).not.toContain('已完成')
      expect(toggleText).toContain('媒体未支持')
    })

    it('renders 390px narrow-viewport wrap-safe classes on ActiveCollabRunsStrip and FriendCollabRunCard', () => {
      const strip = mount(
        createElement(ActiveCollabRunsStrip, {
          runs: [SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments],
          now: SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.updatedAtMs + 500,
          onCancelRun: vi.fn().mockResolvedValue(undefined)
        })
      )
      const activeBadge = findByTestId(
        strip.container,
        `active-collab-media-badge-${SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.runId}`
      )!
      expect(activeBadge.textContent).toContain('含 2 个附件 · 已直传')
      const badgeCls = activeBadge.getAttribute('class') ?? ''
      expect(badgeCls).toContain('max-w-full')
      expect(badgeCls).toContain('whitespace-normal')
      expect(badgeCls).toContain('break-words')

      const card = mount(
        createElement(FriendCollabRunCard, {
          run: SYNTHETIC_RUN_SCENARIOS.localRelayScopedReadWithArtifact,
          defaultOpen: true
        })
      )
      const toggle = findByTestId(
        card.container,
        `collab-run-card-toggle-${SYNTHETIC_RUN_SCENARIOS.localRelayScopedReadWithArtifact.runId}`
      )!
      const titleSpans = findAll(toggle, (n) => n.tagName === 'SPAN')
        .map((s) => s.getAttribute('class') ?? '')
        .join(' ')
      expect(titleSpans).toContain('min-w-0 max-w-full')
      expect(titleSpans).toContain('break-words')
      expect(titleSpans).toContain('whitespace-normal')
    })
  })

  describe('3. Standalone CollabAttachmentSelector Mock UI (capability matrix & limits)', () => {
    it('evaluates provider capability matrix accurately: Gemini vs Qwen vs Local Relay vs DS-Bot & reserved formats', () => {
      // Gemini supports PNG, PDF, TXT, WAV
      for (const cand of SYNTHETIC_SELECTOR_CANDIDATES) {
        const res = evaluateCollabAttachmentTargetSupport({
          candidate: cand,
          targetProviderId: 'gemini'
        })
        expect(res.supported).toBe(true)
        expect(res.deliveryMode).toBe('inline_ephemeral')
      }

      // Qwen supports PNG & <=96KiB TXT, rejects PDF & WAV with PROVIDER_UNSUPPORTED_ATTACHMENT
      expect(
        evaluateCollabAttachmentTargetSupport({
          candidate: SYNTHETIC_SELECTOR_CANDIDATES[0]!, // PNG
          targetProviderId: 'qwen'
        }).supported
      ).toBe(true)
      expect(
        evaluateCollabAttachmentTargetSupport({
          candidate: SYNTHETIC_SELECTOR_CANDIDATES[2]!, // TXT
          targetProviderId: 'qwen'
        }).supported
      ).toBe(true)
      expect(
        evaluateCollabAttachmentTargetSupport({
          candidate: SYNTHETIC_SELECTOR_CANDIDATES[1]!, // PDF
          targetProviderId: 'qwen'
        })
      ).toMatchObject({ supported: false, errorCode: 'PROVIDER_UNSUPPORTED_ATTACHMENT' })
      expect(
        evaluateCollabAttachmentTargetSupport({
          candidate: SYNTHETIC_SELECTOR_CANDIDATES[3]!, // WAV
          targetProviderId: 'hermes'
        })
      ).toMatchObject({ supported: false, errorCode: 'PROVIDER_UNSUPPORTED_ATTACHMENT' })

      // Local Relay default-deny when relayMediaCapabilities omitted
      expect(
        evaluateCollabAttachmentTargetSupport({
          candidate: SYNTHETIC_SELECTOR_CANDIDATES[0]!,
          targetProviderId: 'meta-muse',
          relayMediaCapabilities: null
        })
      ).toMatchObject({ supported: false, errorCode: 'RELAY_MEDIA_CAPABILITY_UNSUPPORTED' })

      // Local Relay allowed when explicitly declared
      expect(
        evaluateCollabAttachmentTargetSupport({
          candidate: SYNTHETIC_SELECTOR_CANDIDATES[0]!,
          targetProviderId: 'meta-muse',
          relayMediaCapabilities: AUTHORIZED_RELAY_CAPABILITIES
        })
      ).toMatchObject({ supported: true, deliveryMode: 'scoped_relay_grant' })

      // DS-Bot rejected (no isolated session)
      expect(
        evaluateCollabAttachmentTargetSupport({
          candidate: SYNTHETIC_SELECTOR_CANDIDATES[0]!,
          targetProviderId: 'ds-bot'
        })
      ).toMatchObject({ supported: false, errorCode: 'TARGET_NO_ISOLATED_SESSION' })

      // Protocol-reserved Office/Video/Archive + SVG all rejected honestly
      for (const bad of RESERVED_UNALLOWED_CANDIDATES) {
        expect(
          evaluateCollabAttachmentTargetSupport({
            candidate: bad,
            targetProviderId: 'gemini'
          })
        ).toMatchObject({ supported: false, errorCode: 'UNSUPPORTED_MEDIA_TYPE' })
      }
    })

    it('lets user toggle compatible attachments, disables unsupported ones honestly, and enforces 10-file / 32MiB budget', () => {
      const onChange = vi.fn()
      const { container } = mount(
        createElement(CollabAttachmentSelector, {
          candidates: [
            ...SYNTHETIC_SELECTOR_CANDIDATES,
            ...RESERVED_UNALLOWED_CANDIDATES.slice(0, 1) // docx
          ],
          selectedAttachmentIds: ['att_1111111111111111'],
          targetDisplayName: 'Qwen B',
          targetProviderId: 'qwen',
          onSelectionChange: onChange
        })
      )

      // Shows honest unsupported notice for PDF + WAV + DOCX (3 unsupported for Qwen)
      const notice = findByTestId(container, 'collab-selector-unsupported-notice')!
      expect(notice.textContent).toContain('3 个附件当前目标不支持或已失效')

      // Clicking compatible TXT adds it to selection
      const txtBtn = findByTestId(container, 'collab-selector-item-att_4444444444444444')!
      expect(txtBtn.disabled).toBe(false)
      act(() => clickNode(txtBtn))
      expect(onChange).toHaveBeenCalledWith([
        'att_1111111111111111',
        'att_4444444444444444'
      ])

      // Incompatible PDF item is disabled and explains reason
      const pdfBtn = findByTestId(container, 'collab-selector-item-att_3333333333333333')!
      expect(pdfBtn.disabled).toBe(true)
      expect(pdfBtn.getAttribute('data-error-code')).toBe('PROVIDER_UNSUPPORTED_ATTACHMENT')
      expect(
        findByTestId(container, 'collab-selector-reason-att_3333333333333333')?.textContent
      ).toContain('application/pdf')

      // Budget enforcement (>10 items or >32 MiB triggers alert)
      const largeCandidates: CollabAttachmentCandidate[] = [
        {
          attachmentId: 'att_budget_11111111',
          name: 'large-a.png',
          mimeType: 'image/png',
          sizeBytes: 18 * 1024 * 1024,
          status: 'bound'
        },
        {
          attachmentId: 'att_budget_22222222',
          name: 'large-b.png',
          mimeType: 'image/png',
          sizeBytes: 18 * 1024 * 1024,
          status: 'bound'
        }
      ]
      const budgetView = mount(
        createElement(CollabAttachmentSelector, {
          candidates: largeCandidates,
          selectedAttachmentIds: ['att_budget_11111111'],
          targetDisplayName: 'Gemini B',
          targetProviderId: 'gemini',
          onSelectionChange: vi.fn()
        })
      )
      // Second 18MiB image would exceed 32MiB aggregate budget -> disabled!
      const secondLargeBtn = findByTestId(
        budgetView.container,
        'collab-selector-item-att_budget_22222222'
      )!
      expect(secondLargeBtn.disabled).toBe(true)
      expect(COLLAB_MAX_ATTACHMENTS).toBe(10)
    })
  })

  describe('4. LiveRunsOverviewPanel multimodal collab card integration', () => {
    it('renders forwarded attachment counts and delivery modes in LiveRunsOverviewPanel without breaking legacy runs', () => {
      const relayActiveRun = makeSyntheticCollabRun({
        runId: 'fcr_live_relay_active',
        targetRoute: RHEA734_ROUTE_MUSE_RELAY,
        targetRouteKey: `${RHEA734_HUB_ID}::meta-muse::${RHEA734_ACCOUNT_ID}::bot_muse_mac`,
        targetDisplayName: 'Meta Muse (Mac)',
        state: 'waiting_reply',
        stageLabel: 'waiting_reply',
        forwardedAttachmentCount: 1,
        forwardedAttachments: [
          {
            ...SYNTHETIC_MEDIA_REFS.bicolorPng,
            deliveryMode: 'scoped_relay_grant'
          }
        ],
        mediaDeliveryStatus: 'forwarded_scoped_read',
        completedAtMs: undefined
      })

      seedHubScopeWithRuns([
        SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments,
        relayActiveRun
      ])

      const { container } = mount(
        createElement(LiveRunsOverviewPanel, {
          sync: false,
          now: relayActiveRun.updatedAtMs + 1000
        })
      )

      const directBadge = findByTestId(
        container,
        `live-run-collab-media-badge-${SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.runId}`
      )!
      expect(directBadge.textContent).toContain('含 2 个附件 · 已直传')

      const relayBadge = findByTestId(
        container,
        `live-run-collab-media-badge-${relayActiveRun.runId}`
      )!
      expect(relayBadge.textContent).toContain('含 1 个附件 · 受控按需读取')
    })
  })

  describe('5. LunaChatPane real wiring (authenticated artifact fetch, CollabAttachmentSelector & parser)', () => {
    it('parses RHEA-735 multimodal collaboration metadata safely in hubMessageParser', () => {
      const parsed = parseCollaborationProtocolMessage('已向 Gemini B 咨询图片。', {
        kind: 'delegation_result',
        targetDisplayName: 'Gemini B',
        status: 'completed',
        forwardedAttachmentCount: 2,
        outputArtifactCount: 1,
        mediaDeliveryStatus: 'forwarded'
      })
      expect(parsed).toMatchObject({
        forwardedAttachmentCount: 2,
        outputArtifactCount: 1,
        mediaDeliveryStatus: 'forwarded'
      })

      const invalidStatus = parseCollaborationProtocolMessage('已拒绝。', {
        kind: 'delegation_result',
        targetDisplayName: 'Qwen B',
        status: 'failed',
        mediaDeliveryStatus: 'unknown_bogus_status',
        unsupportedMediaReason: '不支持 PDF'
      })
      expect(invalidStatus?.mediaDeliveryStatus).toBeUndefined()
      expect(invalidStatus?.unsupportedMediaReason).toBe('不支持 PDF')
    })

    it('wires authenticated fetchHubAttachmentBlob (Authorization header, zero query token) into FriendCollabRunCard inside LunaChatPane', async () => {
      const artifactRun = SYNTHETIC_RUN_SCENARIOS.localRelayScopedReadWithArtifact
      const scopeKey = makeHubScopeKey(RHEA734_HUB_ID, RHEA734_ACCOUNT_ID)
      seedHubScopeWithRuns([
        SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments,
        artifactRun
      ])
      useHubConnectionStore.setState((state) => ({
        scopedData: {
          ...state.scopedData,
          [scopeKey]: {
            ...state.scopedData[scopeKey]!,
            activeConversationId: RHEA734_CONV_DM,
            previews: [
              {
                conversationId: RHEA734_CONV_DM,
                kind: 'dm',
                surface: 'inbox',
                title: 'Gemini A',
                primaryBotRoute: RHEA734_ROUTE_GEMINI_A,
                lastVisibleSeq: 1,
                lastMessagePreview: '请分析这张图',
                lastActivityAtMs: 1_766_845_001_500,
                unreadCount: 0,
                pinned: false
              }
            ],
            conversationsById: {
              [RHEA734_CONV_DM]: {
                tenantId: 'tenant_qa',
                accountId: RHEA734_ACCOUNT_ID,
                conversationId: RHEA734_CONV_DM,
                kind: 'dm',
                surface: 'inbox',
                title: 'Gemini A',
                primaryBotRoute: RHEA734_ROUTE_GEMINI_A,
                createdBy: 'usr_qa_synthetic',
                createdAtMs: 1_766_845_000_000,
                updatedAtMs: 1_766_845_001_500,
                latestSeq: 1,
                participants: [
                  {
                    participantId: 'usr_qa_synthetic',
                    kind: 'human',
                    role: 'owner',
                    displayName: 'QA Synthetic',
                    joinedAtMs: 1_766_845_000_000
                  },
                  {
                    participantId: 'bot_gemini_a',
                    kind: 'bot',
                    role: 'bot',
                    displayName: 'Gemini A',
                    platformId: 'gemini',
                    accountId: RHEA734_ACCOUNT_ID,
                    route: RHEA734_ROUTE_GEMINI_A,
                    joinedAtMs: 1_766_845_000_000
                  }
                ]
              }
            },
            messagesByConversationId: {
              [RHEA734_CONV_DM]: [
                {
                  tenantId: 'tenant_qa',
                  messageId: 'msg_dm_img_1',
                  conversationId: RHEA734_CONV_DM,
                  seq: 1,
                  authorId: 'usr_qa_synthetic',
                  authorKind: 'human',
                  authorDeviceId: 'dev_rhea734_mock',
                  text: '让 Meta Muse 帮我看这张图并回传产物',
                  version: 1,
                  status: 'active',
                  createdAtMs: 1_766_845_000_000,
                  updatedAtMs: 1_766_845_000_000
                }
              ]
            },
            bots: [
              {
                tenantId: 'tenant_qa',
                route: RHEA734_ROUTE_GEMINI_A,
                routeKey: `${RHEA734_HUB_ID}::gemini::${RHEA734_ACCOUNT_ID}::bot_gemini_a`,
                displayName: 'Gemini A',
                providerId: 'gemini',
                accountAlias: 'QA',
                disambiguationLabel: 'Gemini A · QA',
                collaborationMode: 'shared_workspace',
                enabled: true,
                locality: 'cloud_bot',
                onlineStatus: 'online',
                capabilities: ['analysis'],
                acceptsDelegation: true
              },
              {
                tenantId: 'tenant_qa',
                route: RHEA734_ROUTE_QWEN_B,
                routeKey: `${RHEA734_HUB_ID}::qwen::${RHEA734_ACCOUNT_ID}::bot_qwen_b`,
                displayName: 'Qwen B',
                providerId: 'qwen',
                accountAlias: 'QA',
                disambiguationLabel: 'Qwen B · QA',
                collaborationMode: 'shared_workspace',
                enabled: true,
                locality: 'cloud_bot',
                onlineStatus: 'online',
                capabilities: ['analysis'],
                acceptsDelegation: true
              }
            ]
          }
        }
      }))

      const fakeObjectUrl = 'blob:http://127.0.0.1/luna-pane-artifact-preview'
      vi.spyOn(URL, 'createObjectURL').mockReturnValue(fakeObjectUrl)
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(new Blob(['synthetic-png'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' }
        })
      )

      const { container } = mount(createElement(LunaChatPane, { viewport: 'mobile' }))

      // ActiveCollabRunsStrip inside LunaChatPane shows honest forwarded count
      const stripBadge = findByTestId(
        container,
        `active-collab-media-badge-${SYNTHETIC_RUN_SCENARIOS.activeInFlightWithAttachments.runId}`
      )!
      expect(stripBadge.textContent).toContain('含 2 个附件 · 已直传')

      // Expand the terminal FriendCollabRunCard and click authenticated artifact preview
      const cardToggle = findByTestId(
        container,
        `collab-run-card-toggle-${artifactRun.runId}`
      )!
      act(() => clickNode(cardToggle))

      const previewBtn = findByTestId(
        container,
        'collab-run-card-media-artifact-preview-art_aaaa1111aaaa1111'
      )!
      await act(async () => {
        clickNode(previewBtn)
      })

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [fetchedUrl, fetchedInit] = fetchSpy.mock.calls[0]!
      expect(String(fetchedUrl)).toContain(
        `/api/hub/v1/conversations/${encodeURIComponent(RHEA734_CONV_DM)}/attachments/att_aaaa1111aaaa1111?download=1`
      )
      // Security redline: NEVER leak token in URL query string; MUST pass via Authorization header
      expect(String(fetchedUrl)).not.toContain('token=')
      expect(String(fetchedUrl)).not.toContain('tok_synthetic_rhea734')
      expect((fetchedInit?.headers as Record<string, string>)?.Authorization).toBe(
        'Bearer tok_synthetic_rhea734'
      )
    })

    it('wires CollabAttachmentSelector in LunaChatPane composer and forwards explicit authorizedAttachmentIds subset on send', async () => {
      const scopeKey = makeHubScopeKey(RHEA734_HUB_ID, RHEA734_ACCOUNT_ID)
      seedHubScopeWithRuns([])
      const sendMessageSpy = vi.fn().mockResolvedValue({ ok: true })
      useHubConnectionStore.setState((state) => ({
        sendMessage: sendMessageSpy,
        scopedData: {
          ...state.scopedData,
          [scopeKey]: {
            ...state.scopedData[scopeKey]!,
            activeConversationId: RHEA734_CONV_DM,
            previews: [
              {
                conversationId: RHEA734_CONV_DM,
                kind: 'dm',
                surface: 'inbox',
                title: 'Gemini A',
                primaryBotRoute: RHEA734_ROUTE_GEMINI_A,
                lastVisibleSeq: 1,
                lastMessagePreview: 'ready',
                lastActivityAtMs: 1_766_845_001_500,
                unreadCount: 0,
                pinned: false
              }
            ],
            conversationsById: {
              [RHEA734_CONV_DM]: {
                tenantId: 'tenant_qa',
                accountId: RHEA734_ACCOUNT_ID,
                conversationId: RHEA734_CONV_DM,
                kind: 'dm',
                surface: 'inbox',
                title: 'Gemini A',
                primaryBotRoute: RHEA734_ROUTE_GEMINI_A,
                createdBy: 'usr_qa_synthetic',
                createdAtMs: 1_766_845_000_000,
                updatedAtMs: 1_766_845_001_500,
                latestSeq: 1,
                participants: [
                  {
                    participantId: 'usr_qa_synthetic',
                    kind: 'human',
                    role: 'owner',
                    displayName: 'QA Synthetic',
                    joinedAtMs: 1_766_845_000_000
                  },
                  {
                    participantId: 'bot_gemini_a',
                    kind: 'bot',
                    role: 'bot',
                    displayName: 'Gemini A',
                    platformId: 'gemini',
                    accountId: RHEA734_ACCOUNT_ID,
                    route: RHEA734_ROUTE_GEMINI_A,
                    joinedAtMs: 1_766_845_000_000
                  }
                ]
              }
            },
            messagesByConversationId: { [RHEA734_CONV_DM]: [] },
            bots: [
              {
                tenantId: 'tenant_qa',
                route: RHEA734_ROUTE_GEMINI_A,
                routeKey: `${RHEA734_HUB_ID}::gemini::${RHEA734_ACCOUNT_ID}::bot_gemini_a`,
                displayName: 'Gemini A',
                providerId: 'gemini',
                accountAlias: 'QA',
                disambiguationLabel: 'Gemini A · QA',
                collaborationMode: 'shared_workspace',
                enabled: true,
                locality: 'cloud_bot',
                onlineStatus: 'online',
                capabilities: ['analysis'],
                acceptsDelegation: true
              },
              {
                tenantId: 'tenant_qa',
                route: RHEA734_ROUTE_QWEN_B,
                routeKey: `${RHEA734_HUB_ID}::qwen::${RHEA734_ACCOUNT_ID}::bot_qwen_b`,
                displayName: 'Qwen B',
                providerId: 'qwen',
                accountAlias: 'QA',
                disambiguationLabel: 'Qwen B · QA',
                collaborationMode: 'shared_workspace',
                enabled: true,
                locality: 'cloud_bot',
                onlineStatus: 'online',
                capabilities: ['analysis'],
                acceptsDelegation: true
              }
            ]
          }
        }
      }))

      // Seed composer draft with 2 ready attachments (PNG + PDF) for this conversation scope
      const draftKey = `${RHEA734_HUB_ID}::${RHEA734_ACCOUNT_ID}::${RHEA734_CONV_DM}`
      setHubComposerDraft(draftKey, {
        text: '请只把第一张图转给好友分析',
        attachments: [
          {
            localId: 'draft_png',
            idempotencyKey: 'idem_png',
            name: 'bicolor-red-blue-64x32.png',
            mimeType: 'image/png',
            sizeBytes: 112,
            width: 64,
            height: 32,
            status: 'ready',
            uploaded: {
              attachmentId: 'att_1111111111111111',
              tenantId: 'tenant_qa',
              accountId: RHEA734_ACCOUNT_ID,
              conversationId: RHEA734_CONV_DM,
              parentMessageId: '',
              name: 'bicolor-red-blue-64x32.png',
              mimeType: 'image/png',
              sniffedMimeType: 'image/png',
              sizeBytes: 112,
              sha256: SYNTHETIC_MEDIA_REFS.bicolorPng.sha256,
              status: 'staged',
              createdAtMs: 1_766_845_000_000,
              createdBy: 'usr_qa_synthetic'
            }
          },
          {
            localId: 'draft_pdf',
            idempotencyKey: 'idem_pdf',
            name: 'synthetic-doc-rhea-731.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 726,
            status: 'ready',
            uploaded: {
              attachmentId: 'att_3333333333333333',
              tenantId: 'tenant_qa',
              accountId: RHEA734_ACCOUNT_ID,
              conversationId: RHEA734_CONV_DM,
              parentMessageId: '',
              name: 'synthetic-doc-rhea-731.pdf',
              mimeType: 'application/pdf',
              sniffedMimeType: 'application/pdf',
              sizeBytes: 726,
              sha256: SYNTHETIC_MEDIA_REFS.syntheticPdf.sha256,
              status: 'staged',
              createdAtMs: 1_766_845_000_000,
              createdBy: 'usr_qa_synthetic'
            }
          }
        ]
      })

      const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

      const toggleBtn = findByTestId(container, 'composer-collab-att-toggle')!
      expect(toggleBtn.textContent).toContain('本轮协作附件授权：已选 2/2')
      act(() => clickNode(toggleBtn))

      // Uncheck the PDF attachment so only PNG is authorized for collaboration
      const pdfItem = findByTestId(
        container,
        'collab-selector-item-att_3333333333333333'
      )!
      act(() => clickNode(pdfItem))
      expect(toggleBtn.textContent).toContain('本轮协作附件授权：已选 1/2')

      // Submit the draft -> message carries both attachments, while authorizedAttachmentIds carries only the explicitly authorized PNG
      const form = findByTestId(container, 'chat-composer-form')!
      await act(async () => {
        invokeReactProp(form, 'onSubmit', { preventDefault: vi.fn() })
        await new Promise((r) => setTimeout(r, 10))
      })

      expect(sendMessageSpy).toHaveBeenCalledTimes(1)
      expect(sendMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: RHEA734_CONV_DM,
          attachmentIds: ['att_1111111111111111', 'att_3333333333333333'],
          authorizedAttachmentIds: ['att_1111111111111111']
        })
      )
    })

    it('regression #1: LunaChatPane switches cleanly between valid activeConvId -> null empty state -> valid activeConvId with zero Hook-order errors', () => {
      const scopeKey = makeHubScopeKey(RHEA734_HUB_ID, RHEA734_ACCOUNT_ID)
      seedHubScopeWithRuns([SYNTHETIC_RUN_SCENARIOS.singleImageDirect])
      useHubConnectionStore.setState((state) => ({
        scopedData: {
          ...state.scopedData,
          [scopeKey]: {
            ...state.scopedData[scopeKey]!,
            activeConversationId: RHEA734_CONV_DM,
            previews: [
              {
                conversationId: RHEA734_CONV_DM,
                kind: 'dm',
                surface: 'inbox',
                title: 'Gemini A',
                primaryBotRoute: RHEA734_ROUTE_GEMINI_A,
                lastVisibleSeq: 1,
                lastMessagePreview: 'ok',
                lastActivityAtMs: 1_766_845_001_500,
                unreadCount: 0,
                pinned: false
              }
            ],
            conversationsById: {
              [RHEA734_CONV_DM]: {
                tenantId: 'tenant_qa',
                accountId: RHEA734_ACCOUNT_ID,
                conversationId: RHEA734_CONV_DM,
                kind: 'dm',
                surface: 'inbox',
                title: 'Gemini A',
                primaryBotRoute: RHEA734_ROUTE_GEMINI_A,
                createdBy: 'usr_qa_synthetic',
                createdAtMs: 1_766_845_000_000,
                updatedAtMs: 1_766_845_001_500,
                latestSeq: 1,
                participants: [
                  {
                    participantId: 'usr_qa_synthetic',
                    kind: 'human',
                    role: 'owner',
                    displayName: 'QA Synthetic',
                    joinedAtMs: 1_766_845_000_000
                  },
                  {
                    participantId: 'bot_gemini_a',
                    kind: 'bot',
                    role: 'bot',
                    displayName: 'Gemini A',
                    platformId: 'gemini',
                    accountId: RHEA734_ACCOUNT_ID,
                    route: RHEA734_ROUTE_GEMINI_A,
                    joinedAtMs: 1_766_845_000_000
                  }
                ]
              }
            },
            messagesByConversationId: { [RHEA734_CONV_DM]: [] }
          }
        }
      }))

      const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
      expect(findByTestId(container, 'chat-composer-form')).toBeTruthy()

      // Switch to null (empty state early return)
      act(() => {
        useHubConnectionStore.setState((state) => ({
          scopedData: {
            ...state.scopedData,
            [scopeKey]: {
              ...state.scopedData[scopeKey]!,
              activeConversationId: null
            }
          }
        }))
      })
      expect(container.textContent).toContain('选择一个会话')
      expect(findByTestId(container, 'chat-composer-form')).toBeUndefined()

      // Switch back to valid conversation
      act(() => {
        useHubConnectionStore.setState((state) => ({
          scopedData: {
            ...state.scopedData,
            [scopeKey]: {
              ...state.scopedData[scopeKey]!,
              activeConversationId: RHEA734_CONV_DM
            }
          }
        }))
      })
      expect(findByTestId(container, 'chat-composer-form')).toBeTruthy()
    })

    it('regression #2: CollabHistoryDrawer toggles open=false -> open=true -> open=false with zero Hook-order errors', async () => {
      seedHubScopeWithRuns([SYNTHETIC_RUN_SCENARIOS.singleImageDirect])
      const thread = makeSyntheticThread()
      useHubConnectionStore.setState({
        refreshCollabState: vi.fn().mockResolvedValue(undefined),
        fetchCollabThreadDetailById: vi.fn().mockResolvedValue({
          ok: true,
          data: {
            ok: true,
            thread,
            memory: null,
            runs: [SYNTHETIC_RUN_SCENARIOS.singleImageDirect]
          }
        })
      })

      const onClose = vi.fn()
      const { root, container } = mount(
        createElement(CollabHistoryDrawer, {
          open: false,
          sourceConversationId: RHEA734_CONV_DM,
          initialThreadId: thread.collabThreadId,
          onClose
        })
      )
      expect(findByTestId(container, 'collab-history-drawer')).toBeUndefined()

      // Open drawer (crosses past `if (!open) return null`)
      await act(async () => {
        root.render(
          createElement(CollabHistoryDrawer, {
            open: true,
            sourceConversationId: RHEA734_CONV_DM,
            initialThreadId: thread.collabThreadId,
            onClose
          })
        )
        await new Promise((r) => setTimeout(r, 10))
      })
      expect(findByTestId(container, 'collab-history-drawer')).toBeTruthy()

      // Close drawer again
      act(() => {
        root.render(
          createElement(CollabHistoryDrawer, {
            open: false,
            sourceConversationId: RHEA734_CONV_DM,
            initialThreadId: thread.collabThreadId,
            onClose
          })
        )
      })
      expect(findByTestId(container, 'collab-history-drawer')).toBeUndefined()
    })

    it('regression #3: unmodified CollabAttachmentSelector in Qwen & unconfigured Local Relay DMs preserves full attachmentIds without silently stripping to []', async () => {
      const cases = [
        {
          label: 'Qwen DM with PDF',
          convId: 'conv_qwen_pdf_dm',
          route: RHEA734_ROUTE_QWEN_B,
          displayName: 'Qwen B',
          providerId: 'qwen' as const,
          attachment: {
            localId: 'draft_pdf_qwen',
            idempotencyKey: 'idem_pdf_qwen',
            name: 'synthetic-doc-rhea-731.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 726,
            attachmentId: 'att_3333333333333333',
            sha256: SYNTHETIC_MEDIA_REFS.syntheticPdf.sha256
          }
        },
        {
          label: 'Unconfigured Local Relay (Meta Muse) DM with PNG',
          convId: 'conv_relay_png_dm',
          route: RHEA734_ROUTE_MUSE_RELAY,
          displayName: 'Meta Muse (Mac)',
          providerId: 'meta-muse' as const,
          attachment: {
            localId: 'draft_png_relay',
            idempotencyKey: 'idem_png_relay',
            name: 'bicolor-red-blue-64x32.png',
            mimeType: 'image/png',
            sizeBytes: 112,
            attachmentId: 'att_1111111111111111',
            sha256: SYNTHETIC_MEDIA_REFS.bicolorPng.sha256
          }
        }
      ]

      for (const tc of cases) {
        clearHubComposerDraftsForTests()
        const scopeKey = makeHubScopeKey(RHEA734_HUB_ID, RHEA734_ACCOUNT_ID)
        seedHubScopeWithRuns([])
        const sendMessageSpy = vi.fn().mockResolvedValue({ ok: true })
        useHubConnectionStore.setState((state) => ({
          sendMessage: sendMessageSpy,
          scopedData: {
            ...state.scopedData,
            [scopeKey]: {
              ...state.scopedData[scopeKey]!,
              activeConversationId: tc.convId,
              nodes: [],
              previews: [
                {
                  conversationId: tc.convId,
                  kind: 'dm',
                  surface: 'inbox',
                  title: tc.displayName,
                  primaryBotRoute: tc.route,
                  lastVisibleSeq: 1,
                  lastMessagePreview: 'ready',
                  lastActivityAtMs: 1_766_845_001_500,
                  unreadCount: 0,
                  pinned: false
                }
              ],
              conversationsById: {
                [tc.convId]: {
                  tenantId: 'tenant_qa',
                  accountId: RHEA734_ACCOUNT_ID,
                  conversationId: tc.convId,
                  kind: 'dm',
                  surface: 'inbox',
                  title: tc.displayName,
                  primaryBotRoute: tc.route,
                  createdBy: 'usr_qa_synthetic',
                  createdAtMs: 1_766_845_000_000,
                  updatedAtMs: 1_766_845_001_500,
                  latestSeq: 1,
                  participants: [
                    {
                      participantId: 'usr_qa_synthetic',
                      kind: 'human',
                      role: 'owner',
                      displayName: 'QA Synthetic',
                      joinedAtMs: 1_766_845_000_000
                    },
                    {
                      participantId: tc.route.botId,
                      kind: 'bot',
                      role: 'bot',
                      displayName: tc.displayName,
                      platformId: tc.providerId,
                      accountId: RHEA734_ACCOUNT_ID,
                      route: tc.route,
                      joinedAtMs: 1_766_845_000_000
                    }
                  ]
                }
              },
              messagesByConversationId: { [tc.convId]: [] },
              bots: [
                {
                  tenantId: 'tenant_qa',
                  route: tc.route,
                  routeKey: `${RHEA734_HUB_ID}::${tc.providerId}::${RHEA734_ACCOUNT_ID}::${tc.route.botId}`,
                  displayName: tc.displayName,
                  providerId: tc.providerId,
                  accountAlias: 'QA',
                  disambiguationLabel: `${tc.displayName} · QA`,
                  collaborationMode: 'shared_workspace',
                  enabled: true,
                  locality: tc.providerId === 'meta-muse' ? 'desktop_local_node' : 'cloud_bot',
                  onlineStatus: 'online',
                  capabilities: ['analysis'],
                  acceptsDelegation: true
                }
              ]
            }
          }
        }))

        const draftKey = `${RHEA734_HUB_ID}::${RHEA734_ACCOUNT_ID}::${tc.convId}`
        setHubComposerDraft(draftKey, {
          text: '请交给 Gemini B 分析这份附件',
          attachments: [
            {
              localId: tc.attachment.localId,
              idempotencyKey: tc.attachment.idempotencyKey,
              name: tc.attachment.name,
              mimeType: tc.attachment.mimeType,
              sizeBytes: tc.attachment.sizeBytes,
              status: 'ready',
              uploaded: {
                attachmentId: tc.attachment.attachmentId,
                tenantId: 'tenant_qa',
                accountId: RHEA734_ACCOUNT_ID,
                conversationId: tc.convId,
                parentMessageId: '',
                name: tc.attachment.name,
                mimeType: tc.attachment.mimeType,
                sniffedMimeType: tc.attachment.mimeType,
                sizeBytes: tc.attachment.sizeBytes,
                sha256: tc.attachment.sha256,
                status: 'staged',
                createdAtMs: 1_766_845_000_000,
                createdBy: 'usr_qa_synthetic'
              }
            }
          ]
        })

        const mounted = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

        // Shows honest compatibility hint without mutating outbound payload
        const toggleBtn = findByTestId(mounted.container, 'composer-collab-att-toggle')!
        expect(toggleBtn.textContent).toContain('默认全部（1）')
        expect(toggleBtn.textContent).toContain('1 个当前目标不支持')

        // Submit WITHOUT touching CollabAttachmentSelector
        const form = findByTestId(mounted.container, 'chat-composer-form')!
        await act(async () => {
          invokeReactProp(form, 'onSubmit', { preventDefault: vi.fn() })
          await new Promise((r) => setTimeout(r, 10))
        })

        expect(sendMessageSpy).toHaveBeenCalledTimes(1)
        const sentPayload = sendMessageSpy.mock.calls[0]![0] as Record<string, unknown>
        expect(sentPayload.attachmentIds).toEqual([tc.attachment.attachmentId])
        // MUST NOT silently strip to authorizedAttachmentIds: []
        expect(sentPayload).not.toHaveProperty('authorizedAttachmentIds')

        const item = roots.pop()!
        act(() => item.root.unmount())
        if (item.container.parentNode) item.container.parentNode.removeChild(item.container)
      }
    })
  })
})
