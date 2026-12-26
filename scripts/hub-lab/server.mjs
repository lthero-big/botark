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
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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
    const cloudGrok = {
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

    store.registerBot(seedCtx, {
      providerId: cloudGrok.providerId,
      botId: cloudGrok.botId,
      displayName: 'Grok (Synthetic Cloud)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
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
        `${hubId}::${localDesktopBot.providerId}::${localDesktopBot.accountId}::${localDesktopBot.botId}`
      ],
      offlineReason: 'Synthetic lab fixture: desktop execution node offline'
    })

    store.createConversation(seedCtx, {
      conversationId: 'conv_lab_welcome_dm',
      kind: 'dm',
      title: 'Grok (Synthetic Cloud)',
      participants: [
        { participantId: user.userId, kind: 'human', role: 'owner', displayName: user.displayName },
        {
          participantId: `${hubId}::grok::${user.accountId}::synth-grok`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Grok (Synthetic Cloud)',
          platformId: 'grok',
          accountId: user.accountId,
          route: cloudGrok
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
          displayName: 'Grok (Synthetic Cloud)',
          platformId: 'grok',
          accountId: user.accountId,
          route: cloudGrok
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
}

const explicitAllowedOrigins = [
  'https://netcup-de.tail416d55.ts.net:8443',
  ...(process.env.BOTARK_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => Boolean(s) && s !== '*' && s !== 'null')
]

const gateway = new UserAuthGatewayServer({
  store,
  userStore,
  bootstrapToken,
  host: hubHost,
  port: hubPort,
  allowedOrigins: explicitAllowedOrigins,
  allowSelfRegistration,
  requireReplayHeaders: true,
  deploymentMode: '152_isolated_single_user_test_lab',
  hubOptions: {
    hubId,
    allowedOrigins: explicitAllowedOrigins,
    requireReplayHeaders: true
  }
})

const hubInfo = await gateway.start()
console.log(
  `[botark-hub-lab] Hub core listening on ${hubInfo.baseUrl} (hubId=${hubId}, dataDir=${dataDir}, encrypted=AES-256-GCM)`
)

let proxy = null
if (startProxy) {
  proxy = createHubLabProxyServer({
    host: proxyHost,
    port: proxyPort,
    upstreamHost: hubHost,
    upstreamPort: hubInfo.port,
    allowedOrigins: explicitAllowedOrigins,
    webDistDir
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
