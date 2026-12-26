#!/usr/bin/env node
/**
 * RHEA-630 Stage 1B — Deterministic TS Hub Baseline Contract & Crypto Vector Generator.
 *
 * Directly imports the frozen TS Hub baseline (`0eaacb8f96750adb711d2368f5e8b474ab8b97e6`):
 * - `src/main/hubPrototype/security.ts`
 * - `src/main/hubPrototype/userAuth.ts`
 * - `src/main/hubPrototype/eventStore.ts`
 * - `src/main/hubPrototype/cloudConnectorVault.ts`
 * - `src/shared/hub/botAvailability.ts`
 *
 * Produces `tests/rust-hub-compat/vectors/ts-baseline-vectors.json` containing:
 * 1. Deterministic cryptographic primitives (HKDF-SHA256 TZ2B, AES-256-GCM `botark-hub-enc-v1`,
 *    scrypt password vectors, 64-wide sliding replay bitmap, HMAC `SignedSyncEnvelope`,
 *    principal-bound opaque cursor).
 * 2. Orthogonal 5-state `BotAvailabilityState` vectors + 14-platform catalog summary.
 * 3. Real encrypted 5-file synthetic snapshot (`users-state.json`, `security-state.json`,
 *    `event-log.json`, `content-slots.json`, `connectors-vault.json`) with 24 synthetic devices
 *    for `lab_tester`, starter DM/Group conversations (including edit + physical shred),
 *    and synthetic T1/T3 connectors — 100% synthetic data, ZERO real credentials.
 *
 * Usage:
 *   node --experimental-strip-types tests/rust-hub-compat/generate-vectors.mjs [--out <path>]
 */
import assert from 'node:assert/strict'
import { createCipheriv, createHash, hkdfSync, scryptSync } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CLOUD_CONNECTOR_CATALOG,
  CloudConnectorVault
} from '../../src/main/hubPrototype/cloudConnectorVault.ts'
import { HubStore } from '../../src/main/hubPrototype/eventStore.ts'
import {
  canonicalSyncEnvelopeString,
  computeKeyFingerprint,
  createInitialReplayWindow,
  decryptAtRest,
  encryptAtRest,
  REPLAY_WINDOW_WIDTH,
  sealBoundCursor,
  signSyncEnvelope,
  unsealBoundCursor,
  verifyAndAdvanceReplayWindow,
  verifySyncEnvelopeSignature
} from '../../src/main/hubPrototype/security.ts'
import {
  hashPasswordScrypt,
  UserAuthStore,
  verifyPasswordScrypt
} from '../../src/main/hubPrototype/userAuth.ts'
import { resolveBotAvailability } from '../../src/shared/hub/botAvailability.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_OUT_PATH = resolve(__dirname, 'vectors', 'ts-baseline-vectors.json')

const BASELINE_COMMIT = '0eaacb8f96750adb711d2368f5e8b474ab8b97e6'
const HUB_ID = 'hub-rhea630-compat-baseline'
const TENANT_ID = 'default'
const TZ2B_INFO = 'botark-tz2b-vault-v1'
const BASE_NOW_MS = 1_766_700_000_000

function parseOutArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) return resolve(argv[i + 1])
  }
  return DEFAULT_OUT_PATH
}

function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function deriveVaultMasterKey(masterKeyBase64Url, hubId) {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(masterKeyBase64Url, 'base64url'),
      Buffer.from(hubId, 'utf8'),
      Buffer.from(TZ2B_INFO, 'utf8'),
      32
    )
  ).toString('base64url')
}

function makeFixedIvEnvelope(plaintext, keyBase64Url, ivHex) {
  const key = Buffer.from(keyBase64Url, 'base64url')
  const iv = Buffer.from(ivHex, 'hex')
  assert.equal(key.length, 32)
  assert.equal(iv.length, 12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const envelopeJson = JSON.stringify(
    {
      format: 'botark-hub-enc-v1',
      cipher: 'AES-256-GCM',
      payload: Buffer.concat([iv, ct, tag]).toString('base64')
    },
    null,
    2
  )
  // Verify byte-level compatibility with TS `decryptAtRest`
  assert.equal(decryptAtRest(envelopeJson, keyBase64Url), plaintext)
  return {
    ivHex,
    ciphertextHex: ct.toString('hex'),
    authTagHex: tag.toString('hex'),
    envelopeJson
  }
}

function buildReplayWindowVectors() {
  const steps = []
  let state = createInitialReplayWindow()
  const sequencePlan = [
    { seq: 1, expectOk: true, note: 'initial sequence sets bit 0' },
    { seq: 5, expectOk: true, note: 'advance window forward by 4' },
    { seq: 3, expectOk: true, note: 'out-of-order HTTP/2 request inside 64-wide window accepted' },
    { seq: 3, expectOk: false, note: 'duplicate sequence inside window rejected' },
    { seq: 1, expectOk: false, note: 'already-seen bit rejected' },
    { seq: 64, expectOk: true, note: 'jump forward to 64 keeps seq=1 at bit 63' },
    { seq: 2, expectOk: true, note: 'boundary bit 62 accepted' },
    { seq: 70, expectOk: true, note: 'advance to 70 evicts seq <= 6' },
    { seq: 6, expectOk: false, note: 'diff=64 outside 64-wide window rejected' },
    { seq: 7, expectOk: true, note: 'diff=63 exact lower boundary accepted' },
    { seq: 0, expectOk: false, note: 'non-positive sequence rejected' }
  ]

  for (const item of sequencePlan) {
    const before = { ...state }
    try {
      const after = verifyAndAdvanceReplayWindow(state, item.seq)
      assert.equal(item.expectOk, true, `Expected seq=${item.seq} to fail`)
      state = after
      steps.push({
        seq: item.seq,
        before,
        expectOk: true,
        after,
        note: item.note
      })
    } catch (err) {
      assert.equal(item.expectOk, false, `Unexpected failure for seq=${item.seq}: ${err}`)
      steps.push({
        seq: item.seq,
        before,
        expectOk: false,
        errorCode: err.code,
        status: err.status,
        note: item.note
      })
    }
  }
  return { windowWidth: REPLAY_WINDOW_WIDTH, steps }
}

function buildBotAvailabilityVectors() {
  const fixedNow = BASE_NOW_MS
  const cases = [
    {
      name: 't1_gemini_cloud_ready_even_when_desktop_offline',
      input: {
        providerId: 'gemini',
        locality: 'hub_cloud_connector',
        providerAuthState: 'authenticated',
        nodeHealth: 'offline',
        nowMs: fixedNow
      }
    },
    {
      name: 't3_hermes_private_gateway_ready_when_desktop_offline',
      input: {
        providerId: 'hermes',
        locality: 'hub_private_gateway',
        providerAuthState: 'authenticated',
        nodeHealth: 'offline',
        nowMs: fixedNow
      }
    },
    {
      name: 't4_meta_muse_local_online_with_fresh_heartbeat',
      input: {
        providerId: 'meta-muse',
        locality: 'desktop_local_node',
        providerAuthState: 'authenticated',
        nodeHealth: 'online',
        nodeId: 'node_synth_1',
        nodeDisplayName: 'Synth Desktop',
        lastHeartbeatAtMs: fixedNow - 15_000,
        nowMs: fixedNow
      }
    },
    {
      name: 't4_meta_muse_waiting_local_node_when_offline',
      input: {
        providerId: 'meta-muse',
        locality: 'desktop_local_node',
        providerAuthState: 'authenticated',
        nodeHealth: 'offline',
        nodeId: 'node_synth_1',
        nowMs: fixedNow
      }
    },
    {
      name: 't4_meta_muse_waiting_local_node_on_stale_heartbeat',
      input: {
        providerId: 'meta-muse',
        locality: 'desktop_local_node',
        providerAuthState: 'authenticated',
        nodeHealth: 'online',
        lastHeartbeatAtMs: fixedNow - 120_000,
        nowMs: fixedNow
      }
    },
    {
      name: 't2_grok_forced_desktop_local_without_official_oauth',
      input: {
        providerId: 'grok',
        locality: 'cloud_bot',
        providerAuthState: 'authenticated',
        officialOAuthVerified: false,
        nodeHealth: 'offline',
        nowMs: fixedNow
      }
    },
    {
      name: 't1_qwen_unconnected',
      input: {
        providerId: 'qwen',
        locality: 'hub_cloud_connector',
        providerAuthState: 'unauthenticated',
        nowMs: fixedNow
      }
    },
    {
      name: 't1_doubao_degraded_error_expired',
      input: {
        providerId: 'doubao',
        locality: 'hub_cloud_connector',
        providerAuthState: 'expired',
        nowMs: fixedNow
      }
    },
    {
      name: 't1_gemini_revoked',
      input: {
        providerId: 'gemini',
        locality: 'hub_cloud_connector',
        providerAuthState: 'revoked',
        nowMs: fixedNow
      }
    }
  ]

  return cases.map((c) => {
    const resolved = resolveBotAvailability(c.input)
    return {
      name: c.name,
      input: c.input,
      expected: {
        state: resolved.state,
        tier: resolved.tier,
        effectiveLocality: resolved.effectiveLocality,
        isAvailable: resolved.isAvailable,
        localNodeIndependent: resolved.localNodeIndependent,
        heartbeatFresh: resolved.heartbeatFresh,
        recoveryAction: resolved.recoveryAction,
        ...(resolved.errorCode ? { errorCode: resolved.errorCode } : {})
      }
    }
  })
}

function generateSyntheticFiveFileSnapshot(masterKeyBase64Url, vaultMasterKeyBase64Url) {
  const tempDir = mkdtempSync(join(tmpdir(), 'botark-rhea630-vectors-'))
  chmodSync(tempDir, 0o700)

  let clockMs = BASE_NOW_MS
  const tick = (deltaMs = 1000) => {
    clockMs += deltaMs
    return clockMs
  }
  const now = () => clockMs

  const synthSecretsToVerifyAbsentOnDisk = [
    'SynthPass!Rhea630Main',
    'SynthPass!Rhea630Partner',
    'SynthPass!Rhea630Iso',
    'SYNTH_GEMINI_COMPAT_KEY_0001',
    'SYNTH_HERMES_COMPAT_TOKEN_0002',
    'SYNTH_QWEN_REVOKED_KEY_0003',
    'Shredded synthetic confidential text'
  ]

  try {
    const store = new HubStore({
      hubId: HUB_ID,
      dirPath: tempDir,
      encryptionKeyBase64Url: masterKeyBase64Url,
      accessTtlMs: 15 * 60 * 1000,
      now
    })
    const userStore = new UserAuthStore({
      dirPath: tempDir,
      encryptionKeyBase64Url: masterKeyBase64Url,
      now
    })
    const vault = new CloudConnectorVault({
      hubId: HUB_ID,
      dirPath: tempDir,
      encryptionKeyBase64Url: vaultMasterKeyBase64Url,
      allowLoopbackEndpoints: true,
      now,
      onAudit: (ev) =>
        store.recordAudit({
          action: ev.outcome === 'allow' ? 'acl.allowed' : 'acl.denied',
          outcome: ev.outcome,
          tenantId: ev.tenantId,
          actorId: ev.actorId,
          deviceId: ev.deviceId,
          resourceKind: 'tool',
          resourceId: ev.resourceId,
          reasonCode: ev.reasonCode
        })
    })

    // 1. Seed 3 synthetic users
    const mainUser = userStore.createUser({
      userId: 'usr_synth_main',
      username: 'lab_tester',
      password: 'SynthPass!Rhea630Main',
      displayName: 'Lab Tester (Synthetic)',
      tenantId: TENANT_ID,
      accountId: 'acct_synth_main',
      role: 'admin'
    })
    tick()
    const partnerUser = userStore.createUser({
      userId: 'usr_synth_partner',
      username: 'lab_partner',
      password: 'SynthPass!Rhea630Partner',
      displayName: 'Lab Partner (Synthetic)',
      tenantId: TENANT_ID,
      accountId: 'acct_synth_partner',
      role: 'user'
    })
    tick()
    const isolatedUser = userStore.createUser({
      userId: 'usr_synth_isolated',
      username: 'lab_isolated',
      password: 'SynthPass!Rhea630Iso',
      displayName: 'Lab Isolated (Synthetic)',
      tenantId: TENANT_ID,
      accountId: 'acct_synth_isolated',
      role: 'user'
    })
    tick()

    // 2. Register 24 synthetic devices for lab_tester (+ 1 partner + 1 isolated = 26 total)
    const platforms = ['web', 'android', 'ios', 'mac', 'windows', 'linux', 'cli']
    const mainDevices = []
    for (let i = 1; i <= 24; i++) {
      tick(200)
      const issued = store.registerDevice({
        tenantId: TENANT_ID,
        accountId: mainUser.accountId,
        ownerId: mainUser.userId,
        deviceName: `Synth-Device-${String(i).padStart(2, '0')}`,
        platform: platforms[(i - 1) % platforms.length],
        scopes: ['sync:read', 'sync:write', 'device:manage', 'attachment:read', 'tool:invoke']
      })
      mainDevices.push(issued)
      synthSecretsToVerifyAbsentOnDisk.push(issued.accessToken, issued.refreshToken)
    }

    // Revoke 8 devices (devices 17..24), archive 3 of them (devices 22..24)
    const primaryDeviceId = mainDevices[0].device.deviceId
    for (let i = 16; i < 24; i++) {
      tick(200)
      store.revokeDevice(mainUser.userId, mainDevices[i].device.deviceId, primaryDeviceId, TENANT_ID)
    }
    for (let i = 21; i < 24; i++) {
      tick(200)
      store.archiveRevokedDevice(
        mainUser.userId,
        mainDevices[i].device.deviceId,
        primaryDeviceId,
        TENANT_ID
      )
    }

    // Partner & isolated devices
    tick(200)
    const partnerDevice = store.registerDevice({
      tenantId: TENANT_ID,
      accountId: partnerUser.accountId,
      ownerId: partnerUser.userId,
      deviceName: 'Synth-Partner-Web',
      platform: 'web',
      scopes: ['sync:read', 'sync:write', 'device:manage', 'attachment:read', 'tool:invoke']
    })
    tick(200)
    const isolatedDevice = store.registerDevice({
      tenantId: TENANT_ID,
      accountId: isolatedUser.accountId,
      ownerId: isolatedUser.userId,
      deviceName: 'Synth-Isolated-Web',
      platform: 'web',
      scopes: ['sync:read', 'sync:write', 'device:manage', 'attachment:read', 'tool:invoke']
    })
    synthSecretsToVerifyAbsentOnDisk.push(
      partnerDevice.accessToken,
      partnerDevice.refreshToken,
      isolatedDevice.accessToken,
      isolatedDevice.refreshToken
    )

    // 3. Collaboration policies + 4-tuple Bots + Execution Node
    const mainCtx = {
      tenantId: TENANT_ID,
      accountId: mainUser.accountId,
      actorId: mainUser.userId,
      deviceId: primaryDeviceId
    }
    const partnerCtx = {
      tenantId: TENANT_ID,
      accountId: partnerUser.accountId,
      actorId: partnerUser.userId,
      deviceId: partnerDevice.device.deviceId
    }
    const isoCtx = {
      tenantId: TENANT_ID,
      accountId: isolatedUser.accountId,
      actorId: isolatedUser.userId,
      deviceId: isolatedDevice.device.deviceId
    }

    store.setAccountCollaborationPolicy(mainCtx, {
      providerId: 'gemini',
      accountId: mainUser.accountId,
      accountAlias: 'Synth Main Account',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws_synth_compat'
    })
    store.setAccountCollaborationPolicy(partnerCtx, {
      providerId: 'gemini',
      accountId: partnerUser.accountId,
      accountAlias: 'Synth Partner Account',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws_synth_compat'
    })
    store.setAccountCollaborationPolicy(isoCtx, {
      providerId: 'gemini',
      accountId: isolatedUser.accountId,
      accountAlias: 'Synth Isolated Account',
      collaborationMode: 'isolated_account'
    })

    const geminiRoute = {
      hubId: HUB_ID,
      providerId: 'gemini',
      accountId: mainUser.accountId,
      botId: 'synth-gemini-main'
    }
    const grokRoute = {
      hubId: HUB_ID,
      providerId: 'grok',
      accountId: mainUser.accountId,
      botId: 'synth-grok-desktop'
    }
    const partnerQwenRoute = {
      hubId: HUB_ID,
      providerId: 'qwen',
      accountId: partnerUser.accountId,
      botId: 'synth-qwen-partner'
    }

    store.registerBot(mainCtx, {
      providerId: 'gemini',
      botId: geminiRoute.botId,
      displayName: 'Gemini (Synthetic Cloud)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis', 'coding'],
      acceptsDelegation: true
    })
    store.registerBot(mainCtx, {
      providerId: 'grok',
      botId: grokRoute.botId,
      displayName: 'Grok (Desktop Node · Pending Auth)',
      locality: 'desktop_local_node',
      executionNodeId: 'node_synth_desktop',
      onlineStatus: 'offline',
      capabilities: ['search', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(partnerCtx, {
      providerId: 'qwen',
      botId: partnerQwenRoute.botId,
      displayName: 'Qwen Partner (Synthetic Cloud)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['coding', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(isoCtx, {
      providerId: 'gemini',
      botId: 'synth-isolated-hidden',
      displayName: 'Isolated Bot (Hidden)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis'],
      acceptsDelegation: true
    })
    store.reportExecutionNodeStatus(mainCtx, {
      nodeId: 'node_synth_desktop',
      displayName: 'Synthetic Desktop Node',
      platform: 'linux',
      status: 'offline',
      exposedBotKeys: [`${HUB_ID}::grok::${mainUser.accountId}::${grokRoute.botId}`],
      offlineReason: 'Synthetic compat baseline offline fixture'
    })

    // 4. Conversations & Messages (create + reply + edit + physical delete/shred)
    store.createConversation(mainCtx, {
      conversationId: 'conv_synth_dm',
      kind: 'dm',
      title: 'Synthetic DM (Gemini)',
      participants: [
        { participantId: mainUser.userId, kind: 'human', role: 'owner', displayName: mainUser.displayName },
        {
          participantId: `${HUB_ID}::gemini::${mainUser.accountId}::${geminiRoute.botId}`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Gemini (Synthetic Cloud)',
          platformId: 'gemini',
          accountId: mainUser.accountId,
          route: geminiRoute
        }
      ],
      idempotencyKey: 'vec-conv-dm'
    })
    tick()
    const m1 = store.postMessage(mainCtx, {
      conversationId: 'conv_synth_dm',
      text: 'Hello synthetic baseline v1',
      idempotencyKey: 'vec-dm-msg-1'
    }).data
    tick()
    store.editMessage(mainCtx, {
      conversationId: 'conv_synth_dm',
      messageId: m1.messageId,
      text: 'Hello synthetic baseline v2 (edited)',
      expectedVersion: 1,
      idempotencyKey: 'vec-dm-msg-1-edit'
    })
    tick()
    store.postMessage(mainCtx, {
      conversationId: 'conv_synth_dm',
      text: 'Reply referencing edited message',
      replyToMessageId: m1.messageId,
      idempotencyKey: 'vec-dm-msg-2'
    })
    tick()
    const mShred = store.postMessage(mainCtx, {
      conversationId: 'conv_synth_dm',
      text: 'Shredded synthetic confidential text',
      idempotencyKey: 'vec-dm-msg-3'
    }).data
    tick()
    store.deleteMessage(mainCtx, {
      conversationId: 'conv_synth_dm',
      messageId: mShred.messageId,
      reason: 'compat-shred-verification',
      idempotencyKey: 'vec-dm-msg-3-del'
    })

    store.createConversation(mainCtx, {
      conversationId: 'conv_synth_group',
      kind: 'group',
      title: 'Synthetic Boardroom Group',
      participants: [
        { participantId: mainUser.userId, kind: 'human', role: 'owner', displayName: mainUser.displayName },
        {
          participantId: `${HUB_ID}::gemini::${mainUser.accountId}::${geminiRoute.botId}`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Gemini (Synthetic Cloud)',
          platformId: 'gemini',
          accountId: mainUser.accountId,
          route: geminiRoute
        },
        {
          participantId: `${HUB_ID}::grok::${mainUser.accountId}::${grokRoute.botId}`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Grok (Desktop Node · Pending Auth)',
          platformId: 'grok',
          accountId: mainUser.accountId,
          route: grokRoute
        }
      ],
      idempotencyKey: 'vec-conv-group'
    })
    tick()
    store.postMessage(mainCtx, {
      conversationId: 'conv_synth_group',
      text: 'Boardroom multi-bot sync baseline message',
      idempotencyKey: 'vec-group-msg-1'
    })

    // 5. Enroll synthetic T1 + T3 connectors (+ 1 revoked T1 connector) in Trust Zone 2B vault
    const vaultActor = {
      tenantId: TENANT_ID,
      ownerId: mainUser.userId,
      accountId: mainUser.accountId,
      deviceId: primaryDeviceId
    }
    const connGemini = vault.enrollConnector(vaultActor, {
      connectorId: 'conn_synth_gemini_01',
      providerId: 'gemini',
      botId: 'synth-gemini-main',
      alias: 'Synthetic Gemini T1 Connector',
      secret: { apiKey: 'SYNTH_GEMINI_COMPAT_KEY_0001' },
      config: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' }
    })
    const connHermes = vault.enrollConnector(vaultActor, {
      connectorId: 'conn_synth_hermes_01',
      providerId: 'hermes',
      botId: 'synth-hermes-gw',
      alias: 'Synthetic Hermes T3 Private Gateway',
      secret: { token: 'SYNTH_HERMES_COMPAT_TOKEN_0002' },
      config: { gatewayUrl: 'https://hermes-synth.example.invalid' }
    })
    const connQwenRevoked = vault.enrollConnector(vaultActor, {
      connectorId: 'conn_synth_qwen_revoked',
      providerId: 'qwen',
      botId: 'synth-qwen-revoked',
      alias: 'Synthetic Qwen Revoked Connector',
      secret: { apiKey: 'SYNTH_QWEN_REVOKED_KEY_0003' },
      config: { region: 'cn', model: 'qwen-plus' }
    })
    vault.revokeConnector(vaultActor, connQwenRevoked.connectorId)

    // 6. Read all 5 encrypted files from disk & verify permissions, encryption, and zero plaintext leaks
    const fileNames = [
      'users-state.json',
      'security-state.json',
      'event-log.json',
      'content-slots.json',
      'connectors-vault.json'
    ]
    const files = {}
    const fileDigestsSha256 = {}
    const decryptedSummary = {}

    for (const fname of fileNames) {
      const fullPath = join(tempDir, fname)
      const mode = statSync(fullPath).mode & 0o777
      assert.equal(mode, 0o600, `${fname} must have 0600 mode (got ${mode.toString(8)})`)
      const raw = readFileSync(fullPath, 'utf8')
      const parsedEnv = JSON.parse(raw)
      assert.equal(parsedEnv.format, 'botark-hub-enc-v1', `${fname} format mismatch`)
      assert.equal(parsedEnv.cipher, 'AES-256-GCM', `${fname} cipher mismatch`)

      for (const forbidden of synthSecretsToVerifyAbsentOnDisk) {
        assert.equal(
          raw.includes(forbidden),
          false,
          `Plaintext sensitive value leaked in ${fname}`
        )
      }

      const key = fname === 'connectors-vault.json' ? vaultMasterKeyBase64Url : masterKeyBase64Url
      const plain = JSON.parse(decryptAtRest(raw, key))
      assert.equal(plain.schemaVersion, 1, `${fname} schemaVersion must be 1`)

      files[fname] = raw
      fileDigestsSha256[fname] = sha256Hex(raw)

      if (fname === 'users-state.json') {
        decryptedSummary.userCount = plain.users.length
        decryptedSummary.usernames = plain.users.map((u) => u.username)
      } else if (fname === 'security-state.json') {
        const mainDevs = plain.devices.filter((d) => d.ownerId === mainUser.userId)
        decryptedSummary.totalDeviceCount = plain.devices.length
        decryptedSummary.mainUserDeviceCount = mainDevs.length
        decryptedSummary.mainUserActiveDeviceCount = mainDevs.filter((d) => d.revokedAtMs === undefined).length
        decryptedSummary.mainUserRevokedDeviceCount = mainDevs.filter((d) => d.revokedAtMs !== undefined).length
        decryptedSummary.mainUserArchivedDeviceCount = mainDevs.filter((d) => d.archivedAtMs !== undefined).length
        decryptedSummary.auditEntryCount = plain.auditLog.length
      } else if (fname === 'event-log.json') {
        decryptedSummary.conversationCount = plain.conversations.length
        decryptedSummary.eventCount = plain.events.length
        decryptedSummary.botCount = plain.bots.length
        decryptedSummary.executionNodeCount = plain.executionNodes.length
        decryptedSummary.latestLogSeq = plain.latestLogSeq
      } else if (fname === 'content-slots.json') {
        decryptedSummary.contentSlotCount = Object.keys(plain.slots).length
        // Confirm physically shredded message text is absent even in decrypted content-slots.json
        assert.equal(
          JSON.stringify(plain).includes('Shredded synthetic confidential text'),
          false,
          'Shredded message must not exist inside decrypted content-slots.json'
        )
      } else if (fname === 'connectors-vault.json') {
        decryptedSummary.connectorRecordCount = plain.records.length
        decryptedSummary.activeConnectorCount = plain.records.filter((r) => !r.revoked).length
        decryptedSummary.revokedConnectorCount = plain.records.filter((r) => r.revoked).length
        decryptedSummary.activeConnectorIds = [connGemini.connectorId, connHermes.connectorId]
      }
    }

    assert.equal(decryptedSummary.mainUserDeviceCount, 24)
    assert.equal(decryptedSummary.mainUserActiveDeviceCount, 16)
    assert.equal(decryptedSummary.mainUserRevokedDeviceCount, 8)
    assert.equal(decryptedSummary.mainUserArchivedDeviceCount, 3)

    return {
      hubId: HUB_ID,
      tenantId: TENANT_ID,
      encryptionKeyMap: {
        'users-state.json': 'masterKey',
        'security-state.json': 'masterKey',
        'event-log.json': 'masterKey',
        'content-slots.json': 'masterKey',
        'connectors-vault.json': 'vaultMasterKey (HKDF-SHA256 TZ2B)'
      },
      syntheticCredentialsForLoginTests: {
        main: { username: 'lab_tester', password: 'SynthPass!Rhea630Main', userId: 'usr_synth_main', accountId: 'acct_synth_main' },
        partner: { username: 'lab_partner', password: 'SynthPass!Rhea630Partner', userId: 'usr_synth_partner', accountId: 'acct_synth_partner' },
        isolated: { username: 'lab_isolated', password: 'SynthPass!Rhea630Iso', userId: 'usr_synth_isolated', accountId: 'acct_synth_isolated' }
      },
      syntheticConnectorSecretsForDecryptTests: {
        conn_synth_gemini_01: { apiKey: 'SYNTH_GEMINI_COMPAT_KEY_0001' },
        conn_synth_hermes_01: { token: 'SYNTH_HERMES_COMPAT_TOKEN_0002' }
      },
      expectedSummary: decryptedSummary,
      fileDigestsSha256,
      files
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function main() {
  const outPath = parseOutArg(process.argv.slice(2))

  // Deterministic synthetic 32-byte master key (100% synthetic, zero real secret)
  const masterKeyBytes = createHash('sha256')
    .update('BOTARK_RHEA_630_SYNTHETIC_COMPAT_MASTER_KEY_V1', 'utf8')
    .digest()
  const masterKeyBase64Url = masterKeyBytes.toString('base64url')
  const vaultMasterKeyBase64Url = deriveVaultMasterKey(masterKeyBase64Url, HUB_ID)

  // Deterministic AES-256-GCM botark-hub-enc-v1 vector + live TS encryptAtRest vector
  const samplePlaintext = JSON.stringify({ schemaVersion: 1, probe: 'botark-rhea630-enc-v1', unicode: '双栈兼容验证' })
  const deterministicEncVector = makeFixedIvEnvelope(
    samplePlaintext,
    masterKeyBase64Url,
    '00112233445566778899aabb'
  )
  const liveTsEnvelope = encryptAtRest(samplePlaintext, masterKeyBase64Url)
  assert.equal(decryptAtRest(liveTsEnvelope, masterKeyBase64Url), samplePlaintext)

  // Deterministic scrypt vector (fixed salt) + live TS hashPasswordScrypt vector
  const scryptPassword = 'SynthPass!Rhea630Vector'
  const fixedSalt = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex')
  const fixedDerived = scryptSync(scryptPassword, fixedSalt, 64, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 32 * 1024 * 1024
  })
  const deterministicScryptHash = `scrypt$16384$8$1$${fixedSalt.toString('base64url')}$${fixedDerived.toString('base64url')}`
  assert.equal(verifyPasswordScrypt(scryptPassword, deterministicScryptHash), true)
  assert.equal(verifyPasswordScrypt('WrongPass!99999', deterministicScryptHash), false)

  const liveTsScryptHash = hashPasswordScrypt(scryptPassword)
  assert.equal(verifyPasswordScrypt(scryptPassword, liveTsScryptHash), true)

  // Deterministic HMAC-SHA256 SignedSyncEnvelope vector
  const signingKeyBase64Url = createHash('sha256')
    .update('BOTARK_RHEA_630_SYNTHETIC_DEVICE_SIGNING_KEY_V1', 'utf8')
    .digest()
    .toString('base64url')
  const unsignedEnvelope = {
    envelopeId: 'env_synth_0001',
    tenantId: TENANT_ID,
    accountId: 'acct_synth_main',
    deviceId: 'dev_synth_0001',
    deviceKeyFingerprint: computeKeyFingerprint(signingKeyBase64Url),
    sessionId: 'sess_synth_0001',
    nonce: 'nonce_synth_0001',
    clientSeq: 7,
    sentAtMs: BASE_NOW_MS,
    resourceType: 'message',
    resourceId: 'conv_synth_dm',
    action: 'write',
    payloadHash: sha256Hex('{"text":"compat-probe"}')
  }
  const canonicalString = canonicalSyncEnvelopeString(unsignedEnvelope)
  const signedEnvelope = signSyncEnvelope(unsignedEnvelope, signingKeyBase64Url)
  assert.equal(verifySyncEnvelopeSignature(signedEnvelope, signingKeyBase64Url), true)

  // Deterministic Principal-Bound Opaque Cursor vector
  const cursorSecret = createHash('sha256')
    .update('BOTARK_RHEA_630_SYNTHETIC_CURSOR_SECRET_V1', 'utf8')
    .digest()
  const cursorPayload = {
    v: 1,
    tenantId: TENANT_ID,
    actorId: 'usr_synth_main',
    deviceId: 'dev_synth_0001',
    scope: 'conv:conv_synth_dm',
    visiblePos: 4,
    internalSeq: 12
  }
  const sealedCursor = sealBoundCursor(cursorPayload, cursorSecret)
  const unsealedCursor = unsealBoundCursor(
    sealedCursor,
    {
      tenantId: cursorPayload.tenantId,
      actorId: cursorPayload.actorId,
      deviceId: cursorPayload.deviceId,
      scope: cursorPayload.scope
    },
    cursorSecret
  )
  assert.deepEqual(unsealedCursor, cursorPayload)

  // Real TS 5-file encrypted synthetic snapshot
  const fiveFileSnapshot = generateSyntheticFiveFileSnapshot(
    masterKeyBase64Url,
    vaultMasterKeyBase64Url
  )

  const bundle = {
    schemaVersion: 1,
    baselineCommit: BASELINE_COMMIT,
    syntheticOnly: true,
    generatedBy: 'tests/rust-hub-compat/generate-vectors.mjs',
    hubId: HUB_ID,
    tenantId: TENANT_ID,
    crypto: {
      masterKeyBase64Url,
      masterKeyHex: masterKeyBytes.toString('hex'),
      masterKeyFingerprint: computeKeyFingerprint(masterKeyBase64Url),
      hkdfTz2b: {
        hash: 'SHA-256',
        saltUtf8: HUB_ID,
        infoUtf8: TZ2B_INFO,
        outputBytes: 32,
        expectedVaultMasterKeyBase64Url: vaultMasterKeyBase64Url,
        expectedVaultMasterKeyHex: Buffer.from(vaultMasterKeyBase64Url, 'base64url').toString('hex'),
        expectedVaultKeyFingerprint: computeKeyFingerprint(vaultMasterKeyBase64Url)
      },
      aes256GcmEnvelopeV1: {
        format: 'botark-hub-enc-v1',
        cipher: 'AES-256-GCM',
        plaintext: samplePlaintext,
        deterministic: deterministicEncVector,
        liveTsEnvelopeJson: liveTsEnvelope
      },
      scryptPassword: {
        params: { N: 16384, r: 8, p: 1, saltBytes: 16, keylenBytes: 64, maxmemBytes: 33554432 },
        password: scryptPassword,
        wrongPassword: 'WrongPass!99999',
        deterministicSaltHex: fixedSalt.toString('hex'),
        deterministicStoredHash: deterministicScryptHash,
        liveTsStoredHash: liveTsScryptHash
      },
      replayWindow64: buildReplayWindowVectors(),
      signedSyncEnvelope: {
        signingKeyBase64Url,
        unsignedEnvelope,
        canonicalString,
        expectedHmacSignatureHex: signedEnvelope.hmacSignature
      },
      opaqueBoundCursor: {
        cursorSecretBase64Url: cursorSecret.toString('base64url'),
        payload: cursorPayload,
        expectedOpaqueCursor: sealedCursor
      }
    },
    connectorCatalogSummary: {
      platformCount: CLOUD_CONNECTOR_CATALOG.length,
      platforms: CLOUD_CONNECTOR_CATALOG.map((p) => ({
        providerId: p.providerId,
        tier: p.tier,
        defaultLocality: p.defaultLocality,
        canEnrollInHub: p.canEnrollInHub,
        ...(p.hubRejectReason ? { hubRejectReason: p.hubRejectReason } : {})
      }))
    },
    botAvailabilityVectors: buildBotAvailabilityVectors(),
    fiveFileSyntheticSnapshot: fiveFileSnapshot
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8')
  console.log(
    `[generate-vectors] OK out=${outPath} platforms=${bundle.connectorCatalogSummary.platformCount} devices=${bundle.fiveFileSyntheticSnapshot.expectedSummary.mainUserDeviceCount} connectors=${bundle.fiveFileSyntheticSnapshot.expectedSummary.connectorRecordCount} auditEntries=${bundle.fiveFileSyntheticSnapshot.expectedSummary.auditEntryCount}`
  )
}

main()
