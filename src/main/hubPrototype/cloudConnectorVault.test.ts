import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tiers } from '../../shared/hub/cloudConnectorContract.ts'
import { HUB_PLATFORM_IDS } from '../../shared/hub/types.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import {
  CLOUD_CONNECTOR_CATALOG,
  CloudConnectorError,
  CloudConnectorVault,
  type VaultActorContext,
  type VaultAuditCallbackEvent
} from './cloudConnectorVault.ts'

describe('CloudConnectorVault (Trust Zone 2B)', () => {
  let dir: string
  let masterKey: string
  let audits: VaultAuditCallbackEvent[]
  const actorA: VaultActorContext = {
    tenantId: 'tenant-1',
    ownerId: 'user-a',
    accountId: 'acc-a',
    deviceId: 'dev-a'
  }
  const actorB: VaultActorContext = {
    tenantId: 'tenant-1',
    ownerId: 'user-b',
    accountId: 'acc-b',
    deviceId: 'dev-b'
  }
  const actorOtherTenant: VaultActorContext = {
    tenantId: 'tenant-2',
    ownerId: 'user-a',
    accountId: 'acc-a',
    deviceId: 'dev-x'
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-connector-vault-'))
    masterKey = generateMasterKeyBase64Url()
    audits = []
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('covers all 14 BotArk platforms in exact alignment with cloudConnectorContract tiers', () => {
    expect(CLOUD_CONNECTOR_CATALOG).toHaveLength(14)
    expect(CLOUD_CONNECTOR_CATALOG.map((p) => p.providerId).sort()).toEqual([...HUB_PLATFORM_IDS].sort())
    for (const entry of CLOUD_CONNECTOR_CATALOG) {
      expect(entry.tier).toBe(tiers[entry.providerId])
      if (entry.tier === 'T1' || entry.tier === 'T3') {
        expect(entry.canEnrollInHub).toBe(true)
      } else {
        expect(entry.canEnrollInHub).toBe(false)
      }
    }
  })

  it('encrypts T1/T3 secrets atomically with 0600 permissions, zero plaintext on disk, and zero secret return to clients', () => {
    const vault = new CloudConnectorVault({
      hubId: 'hub-test',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true,
      onAudit: (ev) => audits.push(ev)
    })

    const syntheticGeminiKey = 'AIzaSySyntheticVaultKey1234567890'
    const syntheticQwenKey = 'sk-synthetic-qwen-vault-key-987654'
    const syntheticDoubaoKey = 'ark-synthetic-doubao-vault-key-55555'
    const syntheticHermesToken = 'hermes-synthetic-gw-token-abcdef12'
    const syntheticDsBotToken = 'dsbot-synthetic-gw-token-99887766'

    const gView = vault.enrollConnector(actorA, {
      providerId: 'gemini',
      botId: 'gemini-main',
      alias: 'My Gemini',
      apiKey: syntheticGeminiKey
    })
    const qView = vault.enrollConnector(actorA, {
      providerId: 'qwen',
      botId: 'qwen-main',
      region: 'intl',
      apiKey: syntheticQwenKey
    })
    const dView = vault.enrollConnector(actorA, {
      providerId: 'doubao',
      botId: 'doubao-main',
      apiKey: syntheticDoubaoKey
    })
    const hView = vault.enrollConnector(actorA, {
      providerId: 'hermes',
      botId: 'hermes-gw',
      gatewayUrl: 'http://127.0.0.1:8642',
      token: syntheticHermesToken
    })
    const dsView = vault.enrollConnector(actorA, {
      providerId: 'ds-bot',
      botId: 'dsbot-gw',
      transportMode: 'mcp',
      gatewayUrl: 'http://127.0.0.1:8797/mcp',
      token: syntheticDsBotToken
    })

    // 1. Public views NEVER contain plaintext secrets
    const allViewsJson = JSON.stringify([gView, qView, dView, hView, dsView, vault.listConnectors(actorA)])
    for (const secret of [
      syntheticGeminiKey,
      syntheticQwenKey,
      syntheticDoubaoKey,
      syntheticHermesToken,
      syntheticDsBotToken
    ]) {
      expect(allViewsJson).not.toContain(secret)
    }
    expect(gView.hasCredential).toBe(true)
    expect(gView.state).toBe('ready')
    expect(gView.locality).toBe('hub_cloud_connector')
    expect(hView.locality).toBe('hub_private_gateway')
    expect(dsView.config.transportMode).toBe('mcp')

    // 2. Isolated file `connectors-vault.json` is 0600 encrypted AES-256-GCM with zero plaintext on disk
    const vaultFile = join(dir, 'connectors-vault.json')
    const rawDisk = readFileSync(vaultFile, 'utf8')
    expect(rawDisk).toContain('"format": "botark-hub-enc-v1"')
    expect(rawDisk).toContain('"cipher": "AES-256-GCM"')
    for (const secret of [
      syntheticGeminiKey,
      syntheticQwenKey,
      syntheticDoubaoKey,
      syntheticHermesToken,
      syntheticDsBotToken
    ]) {
      expect(rawDisk).not.toContain(secret)
    }
    if (process.platform !== 'win32') {
      expect(statSync(vaultFile).mode & 0o777).toBe(0o600)
    }

    // 3. Reloading with same master key unseals accurately; wrong master key fails closed
    const reloaded = new CloudConnectorVault({
      hubId: 'hub-test',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    expect(reloaded.listConnectors(actorA)).toHaveLength(5)
    expect(
      reloaded.openSecretForExecution(actorA.tenantId, gView.connectorId, {
        expectedOwnerId: actorA.ownerId,
        expectedAccountId: actorA.accountId
      }).secret.apiKey
    ).toBe(
      syntheticGeminiKey
    )

    expect(
      () =>
        new CloudConnectorVault({
          hubId: 'hub-test',
          dirPath: dir,
          encryptionKeyBase64Url: generateMasterKeyBase64Url()
        })
    ).toThrow()

    // 4. Audit trail captured all 5 enrollments without secret values
    expect(audits.filter((a) => a.action === 'connector.enrolled')).toHaveLength(5)
    expect(JSON.stringify(audits)).not.toContain(syntheticGeminiKey)
  })

  it('hard-rejects all T4 local-only platforms, all unapproved T2 platforms, and ds-bot relay with 403 LOCAL_NODE_ONLY', () => {
    const vault = new CloudConnectorVault({
      hubId: 'hub-test',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true,
      onAudit: (ev) => audits.push(ev)
    })

    const t4Platforms = ['antigravity', 'meta-muse', 'gemini-web', 'hark', 'today', 'orca'] as const
    for (const providerId of t4Platforms) {
      let caught: unknown
      try {
        vault.enrollConnector(actorA, { providerId, apiKey: 'synthetic-key-12345678' })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CloudConnectorError)
      const ce = caught as CloudConnectorError
      expect(ce.status).toBe(403)
      expect(ce.code).toBe('LOCAL_NODE_ONLY')
      expect(ce.details?.tier).toBe('T4')
    }

    const t2Platforms = ['grok', 'cue', 'dot'] as const
    for (const providerId of t2Platforms) {
      let caught: unknown
      try {
        vault.enrollConnector(actorA, { providerId, apiKey: 'synthetic-key-12345678' })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CloudConnectorError)
      const ce = caught as CloudConnectorError
      expect(ce.status).toBe(403)
      expect(ce.code).toBe('LOCAL_NODE_ONLY')
      expect(ce.details?.tier).toBe('T2')
      expect(ce.details?.reason).toBe('OFFICIAL_OAUTH_PENDING')
    }

    // ds-bot relay must be rejected even though ds-bot is T3
    let relayErr: unknown
    try {
      vault.enrollConnector(actorA, {
        providerId: 'ds-bot',
        transportMode: 'relay',
        gatewayUrl: 'https://relay.example.com',
        token: 'synthetic-relay-token-12345'
      })
    } catch (err) {
      relayErr = err
    }
    expect(relayErr).toBeInstanceOf(CloudConnectorError)
    expect((relayErr as CloudConnectorError).status).toBe(403)
    expect((relayErr as CloudConnectorError).code).toBe('LOCAL_NODE_ONLY')
  })

  it('blocks desktop cookies, PEM keys, vault blobs, metadata SSRF URLs, and arbitrary Qwen/Doubao baseUrls', () => {
    const vault = new CloudConnectorVault({
      hubId: 'hub-test',
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: false
    })

    expect(() =>
      vault.enrollConnector(actorA, {
        providerId: 'gemini',
        apiKey: '__Secure-1PSID=desktop_cookie_never_upload'
      })
    ).toThrow(CloudConnectorError)

    expect(() =>
      vault.enrollConnector(actorA, {
        providerId: 'gemini',
        apiKey: 'internal.gemini.local-desktop-ref'
      })
    ).toThrow(CloudConnectorError)

    expect(() =>
      vault.enrollConnector(actorA, {
        providerId: 'hermes',
        gatewayUrl: 'http://169.254.169.254/latest/meta-data',
        token: 'synthetic-token-123456'
      })
    ).toThrow(CloudConnectorError)

    expect(() =>
      vault.enrollConnector(actorA, {
        providerId: 'qwen',
        baseUrl: 'https://evil.example.com',
        apiKey: 'synthetic-qwen-key-123456'
      })
    ).toThrow(CloudConnectorError)

    expect(() =>
      vault.enrollConnector(actorA, {
        providerId: 'doubao',
        baseUrl: 'https://evil.example.com',
        apiKey: 'synthetic-doubao-key-123456'
      })
    ).toThrow(CloudConnectorError)
  })

  it('physically erases ciphertext on revocation and enforces tenant/owner isolation', () => {
    const vault = new CloudConnectorVault({
      hubId: 'hub-test',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      onAudit: (ev) => audits.push(ev)
    })

    const created = vault.enrollConnector(actorA, {
      connectorId: 'conn_gemini_fixed',
      providerId: 'gemini',
      botId: 'gem-1',
      apiKey: 'AIzaSyRevocableKey99999999'
    })

    // Cross-owner and cross-tenant reads & revocations are rejected
    expect(() => vault.getConnectorView(actorB, created.connectorId)).toThrow(CloudConnectorError)
    expect(() => vault.revokeConnector(actorB, created.connectorId)).toThrow(CloudConnectorError)
    expect(() => vault.getConnectorView(actorOtherTenant, created.connectorId)).toThrow(CloudConnectorError)

    // Duplicate connectorId overwrite rejected (409)
    expect(() =>
      vault.enrollConnector(actorA, {
        connectorId: 'conn_gemini_fixed',
        providerId: 'gemini',
        apiKey: 'AIzaSyAnotherKey1111111111'
      })
    ).toThrow(CloudConnectorError)

    // Revoke physically erases sealedSecret from disk
    const revoked = vault.revokeConnector(actorA, created.connectorId)
    expect(revoked.revoked).toBe(true)
    expect(revoked.hasCredential).toBe(false)
    expect(revoked.state).toBe('unsupported')
    expect(vault.listConnectors(actorA)).toHaveLength(0)

    expect(() =>
      vault.openSecretForExecution(actorA.tenantId, created.connectorId, {
        expectedOwnerId: actorA.ownerId,
        expectedAccountId: actorA.accountId
      })
    ).toThrow(
      CloudConnectorError
    )

    // Reload from disk confirms revocation persisted and secret cannot be unsealed
    const reloaded = new CloudConnectorVault({
      hubId: 'hub-test',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey
    })
    expect(() =>
      reloaded.openSecretForExecution(actorA.tenantId, created.connectorId, {
        expectedOwnerId: actorA.ownerId,
        expectedAccountId: actorA.accountId
      })
    ).toThrow(
      CloudConnectorError
    )
    expect(audits.some((a) => a.action === 'connector.revoked' && a.resourceId === created.connectorId)).toBe(
      true
    )

    // Tampered disk ciphertext fails decryption
    const vaultFile = join(dir, 'connectors-vault.json')
    writeFileSync(vaultFile, '{"format":"botark-hub-enc-v1","cipher":"AES-256-GCM","payload":"AAAA"}', 'utf8')
    expect(
      () =>
        new CloudConnectorVault({
          hubId: 'hub-test',
          dirPath: dir,
          encryptionKeyBase64Url: masterKey
        })
    ).toThrow()
  })
})
