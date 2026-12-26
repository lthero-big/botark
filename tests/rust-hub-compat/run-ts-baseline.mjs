#!/usr/bin/env node
/**
 * Ephemeral Isolated TS Hub Baseline Runner for `verify-hub-parity.mjs` (RHEA-630 Stage 1B).
 *
 * - Picks free random loopback ports (NEVER touches 18841/18842 or 18851/18852).
 * - Uses a freshly created temporary directory with `0700` perms (NEVER touches `/srv/botark-hub-lab/`).
 * - Starts `scripts/hub-lab/server.mjs` with synthetic credentials + synthetic master key.
 * - Executes `tests/rust-hub-compat/verify-hub-parity.mjs` to 100% completion.
 * - Always terminates the temporary Hub child process and removes the temporary directory in `finally`.
 *
 * Usage:
 *   node --experimental-strip-types tests/rust-hub-compat/run-ts-baseline.mjs
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')
const SERVER_ENTRY = resolve(REPO_ROOT, 'scripts', 'hub-lab', 'server.mjs')
const PARITY_ENTRY = resolve(__dirname, 'verify-hub-parity.mjs')

function getFreeLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

async function waitForHealth(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`, { cache: 'no-store' })
      if (res.ok) {
        const body = await res.json()
        if (body.ok) return body
      }
    } catch {
      /* wait for startup */
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for temporary TS Hub health at ${url}/health`)
}

async function main() {
  const hubPort = await getFreeLoopbackPort()
  const labDir = mkdtempSync(join(tmpdir(), 'botark-ts-parity-ephemeral-'))
  chmodSync(labDir, 0o700)
  const dataDir = join(labDir, 'data')

  const masterKey = randomBytes(32).toString('base64url')
  const bootstrapToken = `synth_boot_${randomBytes(16).toString('hex')}`
  const seedUsername = 'lab_tester'
  const seedPassword = `SynthParity!${randomBytes(8).toString('hex')}`
  const hubId = `hub-ts-parity-${hubPort}`
  const hubUrl = `http://127.0.0.1:${hubPort}`

  console.log(
    `[run-ts-baseline] Starting ephemeral TS Hub on ${hubUrl} (dataDir=${dataDir}, zero touch to /srv/botark-hub-lab & 18841/18842)`
  )

  const serverChild = spawn(
    process.execPath,
    ['--experimental-strip-types', SERVER_ENTRY, '--no-proxy'],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        BOTARK_HUB_LAB_DIR: labDir,
        BOTARK_HUB_DATA_DIR: dataDir,
        BOTARK_HUB_HOST: '127.0.0.1',
        BOTARK_HUB_PORT: String(hubPort),
        BOTARK_HUB_ID: hubId,
        BOTARK_HUB_MASTER_KEY: masterKey,
        BOTARK_HUB_BOOTSTRAP_TOKEN: bootstrapToken,
        BOTARK_HUB_START_PROXY: 'false',
        BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS: 'true',
        BOTARK_HUB_ALLOW_SYNTHETIC_RELAY: 'true',
        BOTARK_SEED_USERNAME: seedUsername,
        BOTARK_SEED_PASSWORD: seedPassword,
        BOTARK_BUILD_COMMIT: '0eaacb8'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  let serverLogs = ''
  serverChild.stdout.on('data', (c) => {
    serverLogs += c.toString('utf8')
  })
  serverChild.stderr.on('data', (c) => {
    serverLogs += c.toString('utf8')
  })

  let exitCode = 1
  try {
    await waitForHealth(hubUrl)
    console.log(`[run-ts-baseline] Ephemeral TS Hub ready at ${hubUrl}; launching verify-hub-parity.mjs...`)

    exitCode = await new Promise((resolveExit, rejectExit) => {
      const parity = spawn(
        process.execPath,
        ['--experimental-strip-types', PARITY_ENTRY],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            BOTARK_TARGET_HUB_URL: hubUrl,
            BOTARK_TARGET_DATA_DIR: dataDir,
            BOTARK_TARGET_MASTER_KEY: masterKey,
            BOTARK_TARGET_BOOTSTRAP_TOKEN: bootstrapToken,
            BOTARK_TARGET_HUB_ID: hubId,
            BOTARK_SEED_USERNAME: seedUsername,
            BOTARK_SEED_PASSWORD: seedPassword
          },
          stdio: 'inherit'
        }
      )
      parity.once('error', rejectExit)
      parity.once('exit', (code) => resolveExit(code ?? 1))
    })
  } catch (err) {
    console.error(`[run-ts-baseline] ERROR: ${err.message}\nServer logs:\n${serverLogs}`)
    exitCode = 1
  } finally {
    console.log('[run-ts-baseline] Cleaning up ephemeral TS Hub process and temporary directory...')
    if (!serverChild.killed) {
      serverChild.kill('SIGTERM')
      await new Promise((resolveStop) => {
        const timer = setTimeout(() => {
          if (!serverChild.killed) serverChild.kill('SIGKILL')
          resolveStop()
        }, 3000)
        serverChild.once('exit', () => {
          clearTimeout(timer)
          resolveStop()
        })
      })
    }
    rmSync(labDir, { recursive: true, force: true })
    console.log('[run-ts-baseline] Cleanup complete.')
  }

  process.exit(exitCode)
}

main()
