import { describe, expect, it } from 'vitest'
import { ISOLATED_PLATFORMS } from '../main/peersync/isolated-adapters'
import { refusesRoomFrame, supportsCollabRooms } from '../renderer/src/rooms/model'
import {
  ADAPTER_CAPABILITIES,
  getAdapterCapabilities,
  getAutonomousToolCallingMode,
  listAdapterCapabilities,
  supportsAutonomousToolCalling,
  supportsDelegationTarget,
  supportsStatefulCursor
} from './capabilities'
import { PLATFORMS } from './platforms'
import type { PlatformId } from './types'

describe('AdapterCapabilities registry', () => {
  it('stays 100% aligned with PLATFORMS catalog (no missing or extra platforms)', () => {
    const catalogIds = PLATFORMS.map((p) => p.id).sort()
    const capabilityIds = Object.keys(ADAPTER_CAPABILITIES).sort()

    expect(capabilityIds).toEqual(catalogIds)
    expect(capabilityIds).toHaveLength(14)

    for (const platform of PLATFORMS) {
      const caps = getAdapterCapabilities(platform.id)
      expect(caps.platformId).toBe(platform.id)
      expect(caps.directChat).toBe(true)
      expect(caps.degradationNotes.length).toBeGreaterThan(0)
    }

    expect(listAdapterCapabilities().map((c) => c.platformId)).toEqual(PLATFORMS.map((p) => p.id))
  })

  it('throws on unknown platform ids at runtime', () => {
    expect(() => getAdapterCapabilities('nonexistent' as PlatformId)).toThrow(/Unknown platform capabilities/)
  })

  it('matches room eligibility and refusesRoomFrame guards in rooms/model.ts', () => {
    for (const platform of PLATFORMS) {
      const caps = getAdapterCapabilities(platform.id)
      expect(caps.groupChat).toBe(supportsCollabRooms(platform.id))
      expect(caps.refusesRoomFrame).toBe(refusesRoomFrame(platform.id))
    }

    expect(getAdapterCapabilities('orca').groupChat).toBe(false)
    expect(getAdapterCapabilities('today').groupChat).toBe(false)
    expect(getAdapterCapabilities('hark').refusesRoomFrame).toBe(true)
  })

  it('distinguishes stateful cursor-capable adapters from stateless APIs and receipt-sessionId gaps', () => {
    const statelessPlatforms: PlatformId[] = ['gemini', 'qwen', 'doubao']
    for (const id of statelessPlatforms) {
      expect(getAdapterCapabilities(id).sessionPersistence).toBe('stateless')
      expect(supportsStatefulCursor(id)).toBe(false)
    }

    // Stateful upstream protocols whose current adapters omit SendReceipt.sessionId (P0 verified gap).
    expect(getAdapterCapabilities('grok').sessionPersistence).toBe('stateful')
    expect(getAdapterCapabilities('grok').returnsStableSessionId).toBe(false)
    expect(supportsStatefulCursor('grok')).toBe(false)

    expect(getAdapterCapabilities('ds-bot').sessionPersistence).toBe('stateful')
    expect(getAdapterCapabilities('ds-bot').returnsStableSessionId).toBe(false)
    expect(supportsStatefulCursor('ds-bot')).toBe(false)

    // Stateful adapters that return a stable sessionId (or hermesSessionKey).
    const cursorCapable: PlatformId[] = [
      'antigravity',
      'meta-muse',
      'dot',
      'hark',
      'gemini-web',
      'hermes',
      'cue',
      'orca',
      'today'
    ]
    for (const id of cursorCapable) {
      expect(supportsStatefulCursor(id)).toBe(true)
    }
    expect(getAdapterCapabilities('hermes').canRotateSession).toBe(true)
  })

  it('aligns strict ephemeral delegation targets with PeerSync ISOLATED_PLATFORMS', () => {
    const ephemeralTargets = PLATFORMS.map((p) => p.id)
      .filter((id) => supportsDelegationTarget(id, { requireEphemeralIsolation: true }))
      .sort()
    expect(ephemeralTargets).toEqual([...ISOLATED_PLATFORMS].sort())
  })

  it('accurately classifies cross-Bot delegation targets and native MCP clients for Dot -> Muse/Gemini (Grok isolated delegation disabled)', () => {
    // Delegation targets capable of isolated or fresh-session runs
    expect(supportsDelegationTarget('meta-muse')).toBe(true)
    expect(supportsDelegationTarget('gemini')).toBe(true)
    expect(supportsDelegationTarget('gemini-web')).toBe(true)
    expect(supportsDelegationTarget('qwen')).toBe(true)
    expect(supportsDelegationTarget('doubao')).toBe(true)
    expect(supportsDelegationTarget('antigravity')).toBe(true)
    expect(supportsDelegationTarget('hark')).toBe(true)
    expect(supportsDelegationTarget('hermes')).toBe(true)

    // Platforms whose primary/sticky conversation would be polluted by delegation
    // (RHEA-914 / RHEA-919 Gap 2: Grok StartFresh returns 400 failed_precondition -> isolatedDelegation='none')
    expect(supportsDelegationTarget('grok')).toBe(false)
    expect(getAdapterCapabilities('grok').canRotateSession).toBe(false)
    expect(getAdapterCapabilities('grok').isolatedDelegation).toBe('none')
    expect(supportsDelegationTarget('orca')).toBe(false)
    expect(supportsDelegationTarget('today')).toBe(false)
    expect(supportsDelegationTarget('dot')).toBe(false)
    expect(supportsDelegationTarget('cue')).toBe(false)
    expect(supportsDelegationTarget('ds-bot')).toBe(false)

    // Verified native external MCP clients
    const nativeMcpClients = PLATFORMS.map((p) => p.id)
      .filter((id) => getAdapterCapabilities(id).mcpClientNative)
      .sort()
    expect(nativeMcpClients).toEqual(['dot', 'grok', 'hermes'])

    // Grok isolated dispatch is fail-closed disabled (RHEA-919 Gap 1 & Gap 2)
    const dispatchWired = PLATFORMS.map((p) => p.id).filter(
      (id) => getAdapterCapabilities(id).wiredInDispatchMcp
    )
    expect(dispatchWired).toEqual([])
  })

  it('captures verified protocol nuances (replyQuote, attachments, streaming, local-abort cancellation)', () => {
    // Only Grok currently wires replyToId/replyQuote
    const replyQuotePlatforms = PLATFORMS.map((p) => p.id).filter(
      (id) => getAdapterCapabilities(id).replyQuote
    )
    expect(replyQuotePlatforms).toEqual(['grok'])

    // Attachment boundaries
    expect(getAdapterCapabilities('gemini-web').attachments).toBe('images-only')
    expect(getAdapterCapabilities('qwen').attachments).toBe('none')
    expect(getAdapterCapabilities('doubao').attachments).toBe('none')
    expect(getAdapterCapabilities('orca').attachments).toBe('none')
    expect(getAdapterCapabilities('today').attachments).toBe('none')
    expect(getAdapterCapabilities('antigravity').attachments).toBe('none')

    // Non-streaming platforms
    expect(getAdapterCapabilities('orca').streaming).toBe(false)
    expect(getAdapterCapabilities('today').streaming).toBe(false)

    // Local-abort-only cancellation (no remote cancel RPC)
    expect(getAdapterCapabilities('gemini-web').cancellationMode).toBe('local-abort-only')
    expect(getAdapterCapabilities('today').cancellationMode).toBe('local-abort-only')
  })

  it('honestly classifies autonomous tool-calling modes across all 14 platforms (RHEA-656)', () => {
    const mcpNative = PLATFORMS.map((p) => p.id)
      .filter((id) => getAutonomousToolCallingMode(id) === 'mcp_native')
      .sort()
    expect(mcpNative).toEqual(['dot', 'grok', 'hermes'])

    const nativeFnCalling = PLATFORMS.map((p) => p.id)
      .filter((id) => getAutonomousToolCallingMode(id) === 'native_function_calling')
      .sort()
    expect(nativeFnCalling).toEqual(['doubao', 'gemini', 'qwen'])

    const unsupported = PLATFORMS.map((p) => p.id)
      .filter((id) => getAutonomousToolCallingMode(id) === 'unsupported')
      .sort()
    expect(unsupported).toEqual([
      'antigravity',
      'cue',
      'ds-bot',
      'gemini-web',
      'hark',
      'meta-muse',
      'orca',
      'today'
    ])

    for (const platform of PLATFORMS) {
      const caps = getAdapterCapabilities(platform.id)
      expect(caps.autonomousToolCallingReason.trim().length).toBeGreaterThan(20)
      expect(supportsAutonomousToolCalling(platform.id)).toBe(caps.autonomousToolCalling !== 'unsupported')
    }
  })
})
