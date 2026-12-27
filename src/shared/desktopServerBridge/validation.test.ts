import { describe, expect, it } from 'vitest'
import type { HubProfile } from '@shared/hub/types'
import {
  buildDesktopCspHeader,
  deriveAllowedConnectOrigins,
  isValidDesktopHubId,
  normalizeCertFingerprintSha256,
  validateHubProxyPath,
  validateDesktopServerEndpoint
} from './validation'

function makeProfile(overrides: Partial<HubProfile>): HubProfile {
  return {
    hubId: 'hub-prod',
    displayName: 'Prod Hub',
    kind: 'standalone_hub',
    endpointUrl: 'https://hub.example.com:8443',
    domain: 'hub.example.com:8443',
    connectionState: 'disconnected',
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides
  }
}

describe('desktopServerBridge validation & CSP builder', () => {
  it('reserves WS tickets for the native transport', () => {
    expect(validateHubProxyPath('/api/hub/v1/ws/tickets///').ok).toBe(false)
    expect(validateHubProxyPath('/api/hub/v1/ws/tickets?x=1').ok).toBe(false)
  })

  it('validates safe hub IDs and SHA-256 certificate pins', () => {
    expect(isValidDesktopHubId('hub-work_01.local')).toBe(true)
    expect(isValidDesktopHubId('a')).toBe(false)
    expect(isValidDesktopHubId('bad::id')).toBe(false)

    const hex64 = 'A'.repeat(64)
    expect(normalizeCertFingerprintSha256(hex64)).toBe('a'.repeat(64))
    const colonPin = Array.from({ length: 32 }, () => 'AB').join(':')
    expect(normalizeCertFingerprintSha256(colonPin)).toBe('ab'.repeat(32))
    expect(normalizeCertFingerprintSha256('not-a-pin')).toBeNull()
  })

  it('enforces TLS 1.3 for non-loopback hubs and explicit opt-in for isolated loopback', () => {
    const okHttps = validateDesktopServerEndpoint({ endpointUrl: 'https://hub.example.com:8443/path' })
    expect(okHttps.ok).toBe(true)
    if (okHttps.ok) {
      expect(okHttps.normalizedOrigin).toBe('https://hub.example.com:8443')
      expect(okHttps.wsOrigin).toBe('wss://hub.example.com:8443')
      expect(okHttps.enforcedMinTlsVersion).toBe('TLSv1.3')
    }

    const badCleartext = validateDesktopServerEndpoint({ endpointUrl: 'http://hub.example.com:18741' })
    expect(badCleartext.ok).toBe(false)
    if (!badCleartext.ok) {
      expect(badCleartext.detailCode).toBe('tls_required_for_non_loopback')
    }

    const badLoopbackNoOptIn = validateDesktopServerEndpoint({ endpointUrl: 'http://127.0.0.1:18741' })
    expect(badLoopbackNoOptIn.ok).toBe(false)
    if (!badLoopbackNoOptIn.ok) {
      expect(badLoopbackNoOptIn.detailCode).toBe('cleartext_loopback_not_opted_in')
    }

    const okLoopback = validateDesktopServerEndpoint({
      endpointUrl: 'http://127.0.0.1:18741',
      allowIsolatedLoopback: true
    })
    expect(okLoopback.ok).toBe(true)
    if (okLoopback.ok) {
      expect(okLoopback.normalizedOrigin).toBe('http://127.0.0.1:18741')
      expect(okLoopback.wsOrigin).toBe('ws://127.0.0.1:18741')
      expect(okLoopback.isLoopback).toBe(true)
    }

    const badQueryToken = validateDesktopServerEndpoint({
      endpointUrl: 'https://hub.example.com?access_token=secret'
    })
    expect(badQueryToken.ok).toBe(false)
    if (!badQueryToken.ok) {
      expect(badQueryToken.detailCode).toBe('token_in_query_forbidden')
    }

    const badLegacyNoOptIn = validateDesktopServerEndpoint({
      endpointUrl: 'http://192.168.1.20:17777',
      kind: 'legacy_lan'
    })
    expect(badLegacyNoOptIn.ok).toBe(false)
    if (!badLegacyNoOptIn.ok) {
      expect(badLegacyNoOptIn.code).toBe('legacy_lan_opt_in_required')
    }
  })

  it('derives strict CSP allowlist without wildcards and ignores non-loopback dev origins', () => {
    const profiles: HubProfile[] = [
      makeProfile({ hubId: 'hub-prod', endpointUrl: 'https://hub.example.com:8443' }),
      makeProfile({
        hubId: 'hub-local',
        endpointUrl: 'http://127.0.0.1:18741',
        domain: '127.0.0.1:18741',
        allowIsolatedLoopback: true
      }),
      // Invalid non-loopback cleartext profile must never sneak into CSP allowlist
      makeProfile({
        hubId: 'hub-bad',
        endpointUrl: 'http://evil.example.com:8080',
        domain: 'evil.example.com:8080'
      })
    ]

    const derived = deriveAllowedConnectOrigins(profiles)
    expect(derived.allowedConnectOrigins).toEqual([
      'http://127.0.0.1:18741',
      'https://hub.example.com:8443',
      'ws://127.0.0.1:18741',
      'wss://hub.example.com:8443'
    ])
    expect(derived.loopbackTestingAllowedOrigins).toEqual([
      'http://127.0.0.1:18741',
      'ws://127.0.0.1:18741'
    ])

    const csp = buildDesktopCspHeader(profiles, { devServerOrigin: 'http://evil-dev.example.com:5174' })
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:18741 https://hub.example.com:8443 ws://127.0.0.1:18741 wss://hub.example.com:8443")
    expect(csp).not.toContain('evil.example.com')
    expect(csp).not.toContain('evil-dev.example.com')
    expect(csp).not.toContain('connect-src *')

    const cspWithLocalDev = buildDesktopCspHeader([], { devServerOrigin: 'http://127.0.0.1:5174' })
    expect(cspWithLocalDev).toContain("connect-src 'self' http://127.0.0.1:5174 ws://127.0.0.1:5174")
  })
})
