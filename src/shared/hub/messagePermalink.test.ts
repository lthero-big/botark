import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildMessagePermalink,
  buildMessageReferenceKey,
  consumePendingPermalinkRedirect,
  extractMessageReferencesFromText,
  isOfflineOrTemporaryMessage,
  isValidHubId,
  isValidPermalinkEntityId,
  matchPermalinkProfile,
  normalizeControlledOrigin,
  parseMessagePermalink,
  readPendingPermalinkRedirect,
  sanitizePostLoginRedirect,
  savePendingPermalinkRedirect,
  shouldIncludeHubDisambiguationParam,
  validateResolvedAttachmentFetchPath,
  type PermalinkProfileCandidate
} from './messagePermalink'

const vectorsPath = resolve(__dirname, '../../../docs/architecture/rhea-736-test-vectors.json')
const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as {
  positiveVectors: Array<{ id: string; input: Record<string, unknown>; expected: Record<string, unknown> }>
  negativeVectors: Array<{ id: string; input: Record<string, unknown>; expected: Record<string, unknown> }>
}

const findNeg = (id: string) => vectors.negativeVectors.find((v) => v.id === id)!
const findPos = (id: string) => vectors.positiveVectors.find((v) => v.id === id)!

const PROFILE_ALPHA: PermalinkProfileCandidate = {
  id: 'srv_alpha',
  displayName: 'Hub Alpha',
  hubId: 'hub-alpha',
  endpointUrl: 'https://bots.example.test',
  publicOrigin: 'https://bots.example.test'
}

const PROFILE_BETA: PermalinkProfileCandidate = {
  id: 'srv_beta',
  displayName: 'Hub Beta',
  hubId: 'hub-beta',
  endpointUrl: 'https://beta.example.test',
  publicOrigin: 'https://beta.example.test'
}

describe('RHEA-736 shared messagePermalink contract & test vectors', () => {
  it('generates canonical permalinks preferring controlled publicOrigin over endpointUrl', () => {
    const built = buildMessagePermalink({
      publicOrigin: 'https://bots.example.test/',
      endpointUrl: 'http://127.0.0.1:18741',
      hubId: 'hub-alpha',
      conversationId: 'conv_synth_group_long',
      messageId: 'msg_synth_0042',
      seq: 42
    })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.url).toBe('https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042')
      expect(built.path).toBe('/c/conv_synth_group_long/m/msg_synth_0042')
    }
  })

  it('supports dotted IDs (POS-08) and multi-Hub ?hub disambiguation (POS-05)', () => {
    const pos08 = findPos('POS-08')
    const dottedPath = String(pos08.input['path'])
    const parsedDotted = parseMessagePermalink(dottedPath, {
      baseOrigin: 'https://bots.example.test'
    })
    expect(parsedDotted.ok).toBe(true)
    if (parsedDotted.ok) {
      expect(parsedDotted.target.conversationId).toBe('conv.v1.synth.dot')
      expect(parsedDotted.target.messageId).toBe('msg.2026.001')
      expect(parsedDotted.target.canonicalUrl).toBe(
        'https://bots.example.test/c/conv.v1.synth.dot/m/msg.2026.001'
      )
    }

    const pos05 = findPos('POS-05')
    const parsedBeta = parseMessagePermalink(String(pos05.input['permalink']))
    expect(parsedBeta.ok).toBe(true)
    if (parsedBeta.ok) {
      expect(parsedBeta.target.hubId).toBe('hub-beta')
      const matched = matchPermalinkProfile(parsedBeta.target, [PROFILE_ALPHA, PROFILE_BETA])
      expect(matched.status).toBe('matched')
      if (matched.status === 'matched') {
        expect(matched.profile.hubId).toBe('hub-beta')
      }
    }

    const parsedNative = parseMessagePermalink(String(pos05.input['nativeDeepLink']))
    expect(parsedNative.ok).toBe(true)
    if (parsedNative.ok) {
      expect(parsedNative.target.scheme).toBe('botark')
      expect(parsedNative.target.hubId).toBe('hub-beta')
      expect(parsedNative.target.origin).toBe('https://beta.example.test')
      const matched = matchPermalinkProfile(parsedNative.target, [PROFILE_ALPHA, PROFILE_BETA])
      expect(matched.status).toBe('matched')
      if (matched.status === 'matched') {
        expect(matched.profile.id).toBe('srv_beta')
      }
    }
  })

  it('NEG-10: isolates cross-Hub / unpaired permalinks and never matches wrong Hub profile', () => {
    const neg10 = findNeg('NEG-10')
    for (const raw of [neg10.input['unpairedPermalink'], neg10.input['unpairedNativeDeepLink']]) {
      const parsed = parseMessagePermalink(String(raw))
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        const matched = matchPermalinkProfile(parsed.target, [PROFILE_ALPHA, PROFILE_BETA])
        expect(matched.status).toBe('unmatched')
      }
    }
  })

  it('detects ambiguous shared-origin Hub profiles and flags ?hub disambiguation', () => {
    const sharedB: PermalinkProfileCandidate = {
      id: 'srv_shared_b',
      displayName: 'Hub Shared B',
      hubId: 'hub-shared-b',
      endpointUrl: 'https://bots.example.test',
      publicOrigin: 'https://bots.example.test'
    }
    expect(shouldIncludeHubDisambiguationParam(PROFILE_ALPHA, [PROFILE_ALPHA, sharedB])).toBe(true)
    expect(shouldIncludeHubDisambiguationParam(PROFILE_ALPHA, [PROFILE_ALPHA, PROFILE_BETA])).toBe(
      false
    )

    const parsedNoHub = parseMessagePermalink(
      'https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042'
    )
    expect(parsedNoHub.ok).toBe(true)
    if (parsedNoHub.ok) {
      const res = matchPermalinkProfile(parsedNoHub.target, [PROFILE_ALPHA, sharedB])
      expect(res.status).toBe('ambiguous')
      if (res.status === 'ambiguous') {
        expect(res.candidates).toHaveLength(2)
      }
    }
  })

  it('NEG-11: blocks ALL 12 Open Redirect payloads in sanitizePostLoginRedirect', () => {
    const neg11 = findNeg('NEG-11')
    const payloads = neg11.input['maliciousRedirectPayloads'] as string[]
    expect(payloads.length).toBeGreaterThanOrEqual(12)
    for (const payload of payloads) {
      expect(sanitizePostLoginRedirect(payload), `payload=${JSON.stringify(payload)}`).toBe('/')
    }
    // Also reject percent-encoded smuggling and oversized strings
    expect(sanitizePostLoginRedirect('/c/%2e%2e/m/msg_1')).toBe('/')
    expect(sanitizePostLoginRedirect('/c/conv_1/m/msg_1%0d%0aSet-Cookie:x=1')).toBe('/')
    expect(sanitizePostLoginRedirect(`/c/${'a'.repeat(400)}/m/msg_1`)).toBe('/')

    // Accept canonical paths (POS-03)
    expect(sanitizePostLoginRedirect('/c/conv_synth_group_long/m/msg_synth_0042')).toBe(
      '/c/conv_synth_group_long/m/msg_synth_0042'
    )
    expect(sanitizePostLoginRedirect('/c/conv.v1.synth.dot/m/msg.2026.001?hub=hub-alpha')).toBe(
      '/c/conv.v1.synth.dot/m/msg.2026.001?hub=hub-alpha'
    )
  })

  it('NEG-12: rejects ALL forbidden secret/content/fragment URLs', () => {
    const neg12 = findNeg('NEG-12')
    const urls = neg12.input['forbiddenUrls'] as string[]
    expect(urls.length).toBeGreaterThanOrEqual(6)
    for (const url of urls) {
      const parsed = parseMessagePermalink(url)
      expect(parsed.ok, `expected rejection for ${url}`).toBe(false)
    }
  })

  it('NEG-13: blocks offline / optimistic / failed / temporary messages from generating fake permalinks', () => {
    const neg13 = findNeg('NEG-13')
    const unsynced = neg13.input['unsyncedMessages'] as Array<{
      conversationId: string
      messageId: string
      deliveryState: string
      seq: number | null
    }>
    expect(unsynced).toHaveLength(3)
    for (const item of unsynced) {
      expect(isOfflineOrTemporaryMessage(item)).toBe(true)
      const built = buildMessagePermalink({
        publicOrigin: 'https://bots.example.test',
        hubId: 'hub-alpha',
        conversationId: item.conversationId,
        messageId: item.messageId,
        seq: item.seq,
        deliveryState: item.deliveryState
      })
      expect(built.ok).toBe(false)
      if (!built.ok) {
        expect(built.reasonCode).toBe('OFFLINE_UNSYNCED')
      }
    }
  })

  it('NEG-15 & NEG-16: rejects malicious IDs and invalid publicOrigin values', () => {
    const neg15 = findNeg('NEG-15')
    for (const badId of neg15.input['maliciousIdSamples'] as string[]) {
      expect(isValidPermalinkEntityId(badId), `badId=${JSON.stringify(badId)}`).toBe(false)
    }
    expect(isValidHubId('hub-alpha')).toBe(true)
    expect(isValidHubId('../hub')).toBe(false)

    const neg16 = findNeg('NEG-16')
    const invalidOrigins = (neg16.input['invalidPublicOrigins'] as string[]).filter(
      (u) => !u.includes('unlisted.example.test')
    )
    for (const origin of invalidOrigins) {
      expect(normalizeControlledOrigin(origin), `origin=${origin}`).toBeNull()
    }
    // Loopback HTTP is allowed for local dev / isolated testing
    expect(normalizeControlledOrigin('http://127.0.0.1:18741/')).toBe('http://127.0.0.1:18741')
    expect(normalizeControlledOrigin('https://bots.example.test:443/')).toBe(
      'https://bots.example.test'
    )
  })

  it('NEG-18: validates resolved attachment fetchPaths and rejects anonymous/credentialed URLs', () => {
    const neg18 = findNeg('NEG-18')
    const valid = validateResolvedAttachmentFetchPath(neg18.input['resolvedAttachmentFetchPath'])
    expect(valid.ok).toBe(true)
    expect(valid.conversationId).toBe('conv_synth_group_long')
    expect(valid.attachmentId).toBe('att_synth_png_0042')

    for (const badUrl of neg18.input['forbiddenAttachmentUrls'] as string[]) {
      expect(validateResolvedAttachmentFetchPath(badUrl).ok, `badUrl=${badUrl}`).toBe(false)
    }
  })

  it('extracts structured MessageReferences from pasted canonical permalinks and deduplicates', () => {
    const text = [
      'Check https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042,',
      'and duplicate https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042.',
      'Also beta https://beta.example.test/c/conv_synth_beta_01/m/msg_synth_beta_0007?hub=hub-beta',
      'Ignore leaked https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0099?token=secret'
    ].join(' ')

    const refs = extractMessageReferencesFromText(
      text,
      [PROFILE_ALPHA, PROFILE_BETA],
      'hub-alpha'
    )
    expect(refs).toHaveLength(2)
    expect(refs[0]).toEqual({
      sourceHubId: 'hub-alpha',
      sourceConversationId: 'conv_synth_group_long',
      sourceMessageId: 'msg_synth_0042'
    })
    expect(refs[1]).toEqual({
      sourceHubId: 'hub-beta',
      sourceConversationId: 'conv_synth_beta_01',
      sourceMessageId: 'msg_synth_beta_0007'
    })
    expect(buildMessageReferenceKey(refs[0]!)).toBe(
      'hub-alpha::conv_synth_group_long::msg_synth_0042::'
    )
  })

  it('stores and consumes sanitized pending post-login redirects via sessionStorage', () => {
    const store = new Map<string, string>()
    const prevStorage = (globalThis as Record<string, unknown>)['sessionStorage']
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k)
      }
    })
    try {
      expect(savePendingPermalinkRedirect('https://evil.example.test/c/a/m/b')).toBe('/')
      expect(readPendingPermalinkRedirect()).toBeNull()

      expect(savePendingPermalinkRedirect('/c/conv_synth_group_long/m/msg_synth_0042')).toBe(
        '/c/conv_synth_group_long/m/msg_synth_0042'
      )
      expect(readPendingPermalinkRedirect()).toBe('/c/conv_synth_group_long/m/msg_synth_0042')
      expect(consumePendingPermalinkRedirect()).toBe('/c/conv_synth_group_long/m/msg_synth_0042')
      expect(readPendingPermalinkRedirect()).toBeNull()
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: prevStorage
      })
    }
  })
})
