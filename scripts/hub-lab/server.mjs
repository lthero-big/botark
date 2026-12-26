/**
 * BotArk 152 Isolated Persistent Hub Lab Launcher (RHEA-650).
 *
 * Runs directly on Node >= 22.19 with `--experimental-strip-types` (zero build, zero SQL/DB):
 * - Enforces `umask(0o077)` and strict loopback bind (`127.0.0.1:18841`).
 * - Persists all 4 state files (`event-log.json`, `content-slots.json`, `security-state.json`,
 *   `users-state.json`) under `BOTARK_HUB_DATA_DIR` with atomic `0600` AES-256-GCM encryption.
 * - Exposes `/api/hub/v1/auth/*` + `/health` + full `StandaloneHubServer` HTTP/WS routes.
 * - Optionally starts the co-located same-origin reverse proxy (`127.0.0.1:18842`) in the same
 *   lightweight process (`BOTARK_HUB_START_PROXY=true` or `--with-proxy`) to stay well under 512MB RAM.
 * - Idempotently seeds ONLY synthetic test user/directory/starter rooms on first boot (zero real credentials).
 */
import { execFileSync } from 'node:child_process'
import { hkdfSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AutonomousDelegationToolsEngine } from '../../src/main/hubPrototype/autonomousDelegationTools.ts'
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime
} from '../../src/main/hubPrototype/cloudConnectorRuntime.ts'
import { CloudConnectorVault } from '../../src/main/hubPrototype/cloudConnectorVault.ts'
import { HubStore } from '../../src/main/hubPrototype/eventStore.ts'
import { isLoopbackHost } from '../../src/main/hubPrototype/security.ts'
import { UserAuthGatewayServer, UserAuthStore } from '../../src/main/hubPrototype/userAuth.ts'
import { createHubLabProxyServer } from './proxy.mjs'

process.umask(0o077)

function parseEnvFile(filePath) {
  if (!existsSync(filePath)) return
  const raw = readFileSync(filePath, 'utf8')
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    if (process.env[key] === undefined) {
      process.env[key] = val
    }
  }
}

function parseCliArgs(argv) {
  const out = { withProxy: undefined, envFile: undefined, webDistDir: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--env-file' && argv[i + 1]) out.envFile = argv[++i]
    else if (arg === '--web-dist' && argv[i + 1]) out.webDistDir = argv[++i]
    else if (arg === '--with-proxy') out.withProxy = true
    else if (arg === '--no-proxy') out.withProxy = false
  }
  return out
}

const cli = parseCliArgs(process.argv.slice(2))
const labDir = resolve(process.env.BOTARK_HUB_LAB_DIR || '/srv/botark-hub-lab')
const envFilePath = cli.envFile ? resolve(cli.envFile) : join(labDir, 'env')
parseEnvFile(envFilePath)

const dataDir = resolve(process.env.BOTARK_HUB_DATA_DIR || join(labDir, 'data'))
const hubHost = process.env.BOTARK_HUB_HOST || '127.0.0.1'
const hubPort = Number(process.env.BOTARK_HUB_PORT || 18841)
const hubId = (process.env.BOTARK_HUB_ID || 'hub-152-lab').trim()
const masterKey = (process.env.BOTARK_HUB_MASTER_KEY || '').trim()
const bootstrapToken = (process.env.BOTARK_HUB_BOOTSTRAP_TOKEN || '').trim()
const accessTtlMs = Math.min(
  15 * 60 * 1000,
  Math.max(60 * 1000, Number(process.env.BOTARK_HUB_ACCESS_TTL_MS || 15 * 60 * 1000))
)
const allowSelfRegistration = process.env.BOTARK_HUB_ALLOW_SELF_REGISTER === 'true'
const startProxy =
  cli.withProxy !== undefined
    ? cli.withProxy
    : process.env.BOTARK_HUB_START_PROXY !== 'false'
const proxyHost = process.env.BOTARK_PROXY_HOST || '127.0.0.1'
const proxyPort = Number(process.env.BOTARK_PROXY_PORT || 18842)
const webDistDir = cli.webDistDir || process.env.BOTARK_WEB_DIST || join(labDir, 'web-dist')
const appRootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function resolveBuildCommit() {
  const fromEnv = (process.env.BOTARK_BUILD_COMMIT || '').trim()
  if (fromEnv) return fromEnv
  const markerPath = join(appRootDir, '.build-commit')
  if (existsSync(markerPath)) {
    const marker = readFileSync(markerPath, 'utf8').trim()
    if (marker) return marker
  }
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: appRootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (sha) return sha
  } catch {
    /* non-git deploy directory without .build-commit */
  }
  return 'unknown'
}

const buildCommit = resolveBuildCommit()

if (!isLoopbackHost(hubHost)) {
  console.error(`[botark-hub-lab] FATAL: refusing non-loopback hub bind host "${hubHost}"`)
  process.exit(1)
}
if (!masterKey || Buffer.from(masterKey, 'base64url').length !== 32) {
  console.error(
    '[botark-hub-lab] FATAL: BOTARK_HUB_MASTER_KEY must be set to a 32-byte base64url AES-256-GCM key'
  )
  process.exit(1)
}
if (!bootstrapToken || bootstrapToken.length < 16) {
  console.error(
    '[botark-hub-lab] FATAL: BOTARK_HUB_BOOTSTRAP_TOKEN must be set (>= 16 chars)'
  )
  process.exit(1)
}

mkdirSync(dataDir, { recursive: true, mode: 0o700 })
try {
  chmodSync(dataDir, 0o700)
} catch {
  /* best effort */
}

const store = new HubStore({
  hubId,
  dirPath: dataDir,
  encryptionKeyBase64Url: masterKey,
  accessTtlMs
})

const userStore = new UserAuthStore({
  dirPath: dataDir,
  encryptionKeyBase64Url: masterKey
})

// Trust Zone 2B: physically isolated `connectors-vault.json` (atomic 0600 AES-256-GCM)
// Key domain separation via HKDF-SHA256 so the connector vault never shares the HubStore master key directly.
const vaultMasterKey = Buffer.from(
  hkdfSync(
    'sha256',
    Buffer.from(masterKey, 'base64url'),
    Buffer.from(hubId, 'utf8'),
    Buffer.from('botark-tz2b-vault-v1', 'utf8'),
    32
  )
).toString('base64url')

// Fail-closed lab toggles: MUST be explicitly opted in via environment variables.
const allowLoopbackConnectors = process.env.BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS === 'true'
if (allowLoopbackConnectors) {
  console.warn(
    '[botark-hub-lab] WARNING: BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS=true enabled (isolated loopback stub testing only; never enable in production)'
  )
}
const allowSyntheticRelay = process.env.BOTARK_HUB_ALLOW_SYNTHETIC_RELAY === 'true'
if (allowSyntheticRelay) {
  console.warn(
    '[botark-hub-lab] WARNING: BOTARK_HUB_ALLOW_SYNTHETIC_RELAY=true enabled (isolated 152 lab synthetic T1/T3 friend relay only; T2/T4 still require online desktop node)'
  )
}

const connectorVault = new CloudConnectorVault({
  hubId,
  dirPath: dataDir,
  encryptionKeyBase64Url: vaultMasterKey,
  allowLoopbackEndpoints: allowLoopbackConnectors,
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

const autonomousDelegation = new AutonomousDelegationToolsEngine({
  store,
  vault: connectorVault
})

const connectorRuntime = new CloudConnectorRuntime({
  store,
  vault: connectorVault,
  autonomousDelegation,
  allowSyntheticRelay
})

// Idempotent synthetic test user & fixture seed (ONLY synthetic data; never overwrites existing state)
const seedUsername = (process.env.BOTARK_SEED_USERNAME || '').trim()
const seedPassword = process.env.BOTARK_SEED_PASSWORD || ''
if (seedUsername && seedPassword) {
  const tenantId = (process.env.BOTARK_SEED_TENANT_ID || 'default').trim()
  const userId = (process.env.BOTARK_SEED_USER_ID || 'usr_lab_tester').trim()
  const accountId = (process.env.BOTARK_SEED_ACCOUNT_ID || 'acct_lab_main').trim()
  const displayName = (process.env.BOTARK_SEED_DISPLAY_NAME || 'BotArk Lab Tester').trim()

  const { user, created } = userStore.ensureUser({
    userId,
    username: seedUsername,
    password: seedPassword,
    displayName,
    tenantId,
    accountId,
    role: 'admin'
  })

  if (created) {
    console.log(
      `[botark-hub-lab] seeded synthetic test user "${user.username}" (userId=${user.userId}, accountId=${user.accountId})`
    )
  }

  // Seed synthetic bot directory + starter DM/group rooms once when the store is empty.
  if (store.getStats().conversationCount === 0) {
    const seedCtx = {
      tenantId: user.tenantId,
      accountId: user.accountId,
      actorId: user.userId,
      deviceId: 'hub-lab-seeder'
    }
    const localGrok = {
      hubId,
      providerId: 'grok',
      accountId: user.accountId,
      botId: 'synth-grok'
    }
    const cloudGemini = {
      hubId,
      providerId: 'gemini',
      accountId: user.accountId,
      botId: 'synth-gemini'
    }
    const localDesktopBot = {
      hubId,
      providerId: 'hermes',
      accountId: user.accountId,
      botId: 'synth-local-desktop'
    }

    // Honest T2 fixture (RHEA-658): Grok lacks verified official OAuth in 152 lab, so it MUST
    // NOT be marked `cloud_bot + online`; it honestly requires an online desktop execution node.
    store.registerBot(seedCtx, {
      providerId: localGrok.providerId,
      botId: localGrok.botId,
      displayName: 'Grok (Desktop Node · Pending Auth)',
      locality: 'desktop_local_node',
      executionNodeId: 'node_synth_desktop',
      onlineStatus: 'offline',
      capabilities: ['search', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(seedCtx, {
      providerId: cloudGemini.providerId,
      botId: cloudGemini.botId,
      displayName: 'Gemini (Synthetic Cloud)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis', 'coding'],
      acceptsDelegation: true
    })
    store.registerBot(seedCtx, {
      providerId: localDesktopBot.providerId,
      botId: localDesktopBot.botId,
      displayName: 'Local Desktop Node (Synthetic Offline)',
      locality: 'desktop_local_node',
      executionNodeId: 'node_synth_desktop',
      onlineStatus: 'offline',
      capabilities: ['execution'],
      acceptsDelegation: true
    })
    store.reportExecutionNodeStatus(seedCtx, {
      nodeId: 'node_synth_desktop',
      displayName: 'Synthetic Desktop Node',
      platform: 'windows',
      status: 'offline',
      exposedBotKeys: [
        `${hubId}::${localGrok.providerId}::${localGrok.accountId}::${localGrok.botId}`,
        `${hubId}::${localDesktopBot.providerId}::${localDesktopBot.accountId}::${localDesktopBot.botId}`
      ],
      offlineReason: 'Synthetic lab fixture: desktop execution node offline'
    })

    store.createConversation(seedCtx, {
      conversationId: 'conv_lab_welcome_dm',
      kind: 'dm',
      title: 'Grok (Desktop Node · Pending Auth)',
      participants: [
        { participantId: user.userId, kind: 'human', role: 'owner', displayName: user.displayName },
        {
          participantId: `${hubId}::grok::${user.accountId}::synth-grok`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Grok (Desktop Node · Pending Auth)',
          platformId: 'grok',
          accountId: user.accountId,
          route: localGrok
        }
      ],
      idempotencyKey: 'seed-lab-welcome-dm'
    })
    store.postMessage(seedCtx, {
      conversationId: 'conv_lab_welcome_dm',
      text: '[Synthetic Fixture] BotArk 152 isolated test Hub initialized. Zero real provider credentials stored.',
      idempotencyKey: 'seed-lab-welcome-dm-msg-1'
    })

    store.createConversation(seedCtx, {
      conversationId: 'conv_lab_boardroom',
      kind: 'group',
      title: 'Synthetic Boardroom (Cloud + Local Node)',
      participants: [
        { participantId: user.userId, kind: 'human', role: 'owner', displayName: user.displayName },
        {
          participantId: `${hubId}::grok::${user.accountId}::synth-grok`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Grok (Desktop Node · Pending Auth)',
          platformId: 'grok',
          accountId: user.accountId,
          route: localGrok
        },
        {
          participantId: `${hubId}::gemini::${user.accountId}::synth-gemini`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Gemini (Synthetic Cloud)',
          platformId: 'gemini',
          accountId: user.accountId,
          route: cloudGemini
        },
        {
          participantId: `${hubId}::hermes::${user.accountId}::synth-local-desktop`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Local Desktop Node (Synthetic Offline)',
          platformId: 'hermes',
          accountId: user.accountId,
          route: localDesktopBot
        }
      ],
      idempotencyKey: 'seed-lab-boardroom'
    })
    store.postMessage(seedCtx, {
      conversationId: 'conv_lab_boardroom',
      text: '[Synthetic Fixture] Multi-device incremental sync verification room ready.',
      idempotencyKey: 'seed-lab-boardroom-msg-1'
    })
    console.log('[botark-hub-lab] seeded initial synthetic bot directory & starter conversations')
  }

  // Idempotent synthetic Bot Friend Network fixtures (NEVER overwrites or clears existing conversations):
  // Ensures `lab_tester` sits in a shared_workspace with discoverable friend bots (including a
  // duplicate-name 4-tuple disambiguation sample, a T4 offline desktop node sample, and a strictly
  // isolated_account control bot that MUST remain invisible and non-delegatable).
  const labCtx = {
    tenantId: user.tenantId,
    accountId: user.accountId,
    actorId: user.userId,
    deviceId: 'hub-lab-seeder'
  }
  const partnerAccountId = 'acct_lab_partner'
  const partnerCtx = {
    tenantId: user.tenantId,
    accountId: partnerAccountId,
    actorId: 'usr_lab_partner',
    deviceId: 'hub-lab-seeder'
  }
  const isolatedAccountId = 'acct_lab_isolated'
  const isolatedCtx = {
    tenantId: user.tenantId,
    accountId: isolatedAccountId,
    actorId: 'usr_lab_isolated',
    deviceId: 'hub-lab-seeder'
  }
  const sharedWorkspaceId = 'ws_lab_boardroom'

  const existingLabPolicy = store.getAccountCollaborationPolicy(labCtx, user.accountId)
  const effectiveWorkspaceId =
    existingLabPolicy?.collaborationMode === 'shared_workspace' && existingLabPolicy.workspaceId
      ? existingLabPolicy.workspaceId
      : sharedWorkspaceId
  if (!existingLabPolicy) {
    store.setAccountCollaborationPolicy(labCtx, {
      providerId: 'gemini',
      accountId: user.accountId,
      accountAlias: 'Lab 主账号',
      collaborationMode: 'shared_workspace',
      workspaceId: effectiveWorkspaceId
    })
  }
  const existingPartnerPolicy = store.getAccountCollaborationPolicy(partnerCtx, partnerAccountId)
  if (!existingPartnerPolicy || existingPartnerPolicy.workspaceId !== effectiveWorkspaceId) {
    store.setAccountCollaborationPolicy(partnerCtx, {
      providerId: 'gemini',
      accountId: partnerAccountId,
      accountAlias: '协作伙伴账号',
      collaborationMode: 'shared_workspace',
      workspaceId: effectiveWorkspaceId
    })
  }
  const existingIsolatedPolicy = store.getAccountCollaborationPolicy(isolatedCtx, isolatedAccountId)
  if (!existingIsolatedPolicy) {
    store.setAccountCollaborationPolicy(isolatedCtx, {
      providerId: 'gemini',
      accountId: isolatedAccountId,
      accountAlias: '隔离对照账号',
      collaborationMode: 'isolated_account'
    })
  }

  const partnerBots = store.listVisibleBots(partnerCtx)
  const hasPartnerGeminiDup = partnerBots.some(
    (b) => b.route.accountId === partnerAccountId && b.route.botId === 'synth-gemini-partner'
  )
  if (!hasPartnerGeminiDup) {
    // Deliberate duplicate displayName (`Gemini (Synthetic Cloud)`) under a second account for 4-tuple disambiguation
    store.registerBot(partnerCtx, {
      providerId: 'gemini',
      botId: 'synth-gemini-partner',
      displayName: 'Gemini (Synthetic Cloud)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis', 'reasoning'],
      acceptsDelegation: true
    })
  }
  const hasPartnerQwen = partnerBots.some(
    (b) => b.route.accountId === partnerAccountId && b.route.botId === 'synth-qwen-partner'
  )
  if (!hasPartnerQwen) {
    store.registerBot(partnerCtx, {
      providerId: 'qwen',
      botId: 'synth-qwen-partner',
      displayName: 'Qwen Advisor (Partner Cloud)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['coding', 'analysis'],
      acceptsDelegation: true
    })
  }
  const hasPartnerMuseOffline = partnerBots.some(
    (b) => b.route.accountId === partnerAccountId && b.route.botId === 'synth-muse-offline'
  )
  if (!hasPartnerMuseOffline) {
    store.registerBot(partnerCtx, {
      providerId: 'meta-muse',
      botId: 'synth-muse-offline',
      displayName: 'Muse Desktop (Synthetic Offline)',
      locality: 'desktop_local_node',
      executionNodeId: 'node_synth_desktop',
      onlineStatus: 'offline',
      capabilities: ['design', 'execution'],
      acceptsDelegation: true
    })
  }

  const isolatedBots = store.listVisibleBots(isolatedCtx)
  const hasIsolatedControlBot = isolatedBots.some(
    (b) => b.route.accountId === isolatedAccountId && b.route.botId === 'synth-isolated-bot'
  )
  if (!hasIsolatedControlBot) {
    store.registerBot(isolatedCtx, {
      providerId: 'gemini',
      botId: 'synth-isolated-bot',
      displayName: 'Isolated Control Bot (Hidden)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis'],
      acceptsDelegation: true
    })
  }
}

const explicitAllowedOrigins = [
  `http://${proxyHost}:${proxyPort}`,
  `http://localhost:${proxyPort}`,
  `http://${hubHost}:${hubPort}`,
  'https://netcup-de.tail416d55.ts.net:8443',
  ...(process.env.BOTARK_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => Boolean(s) && s !== '*' && s !== 'null')
]

const userAuthGateway = new UserAuthGatewayServer({
  store,
  userStore,
  bootstrapToken,
  host: '127.0.0.1',
  port: 0,
  allowedOrigins: explicitAllowedOrigins,
  allowSelfRegistration,
  requireReplayHeaders: true,
  deploymentMode: '152_isolated_single_user_test_lab',
  buildCommit,
  preAuthRateLimit: { maxRequests: 2000, windowMs: 60_000 },
  hubOptions: {
    hubId,
    allowedOrigins: explicitAllowedOrigins,
    requireReplayHeaders: true
  }
})

const gateway = new CloudConnectorGatewayServer({
  store,
  runtime: connectorRuntime,
  autonomousDelegation,
  upstreamHub: userAuthGateway,
  host: hubHost,
  port: hubPort,
  allowedOrigins: explicitAllowedOrigins,
  requireReplayHeaders: true,
  preAuthRateLimit: { maxRequests: 2000, windowMs: 60_000 }
})

const hubInfo = await gateway.start()
console.log(
  `[botark-hub-lab] Hub core + Trust Zone 2B connector gateway + autonomous friend tools listening on ${hubInfo.baseUrl} (hubId=${hubId}, buildCommit=${buildCommit}, dataDir=${dataDir}, encrypted=AES-256-GCM+HKDF, loopbackConnectors=${allowLoopbackConnectors}, syntheticRelay=${allowSyntheticRelay})`
)

let proxy = null
if (startProxy) {
  proxy = createHubLabProxyServer({
    host: proxyHost,
    port: proxyPort,
    upstreamHost: hubHost,
    upstreamPort: hubInfo.port,
    allowedOrigins: explicitAllowedOrigins,
    webDistDir,
    buildCommit
  })
  const proxyInfo = await proxy.start()
  console.log(
    `[botark-hub-lab] Same-origin proxy listening on ${proxyInfo.baseUrl} (webDistMounted=${proxyInfo.webDistMounted}, webDistDir=${webDistDir})`
  )
}

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[botark-hub-lab] received ${signal}, stopping gracefully...`)
  if (proxy) await proxy.stop()
  await gateway.stop()
  process.exit(0)
}

process.once('SIGINT', () => void shutdown('SIGINT'))
process.once('SIGTERM', () => void shutdown('SIGTERM'))
process.once('SIGHUP', () => void shutdown('SIGHUP'))
