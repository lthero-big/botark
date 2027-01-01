#!/usr/bin/env node
/**
 * Ephemeral Isolated Rust Hub Protocol & Security Regression Runner for `verify-hub-parity.mjs`
 * (RHEA-630 / RHEA-672 / RHEA-764 Rust-only backend).
 *
 * - Picks a free random loopback port on `127.0.0.1` (NEVER touches fixed ports 18851/18852).
 * - Uses a freshly created temporary directory with `0700` perms (NEVER touches `/srv/botark-*`).
 * - Starts the compiled `botark-hub` binary with synthetic master key, bootstrap token, and test credentials.
 * - Executes `tests/rust-hub-compat/verify-hub-parity.mjs` (20/20 Rust protocol & security checks).
 * - Always terminates the temporary Rust Hub child process and removes the temporary directory in `finally`.
 *
 * Usage:
 *   node --experimental-strip-types tests/rust-hub-compat/run-rust-parity.mjs \
 *     [--bin-path rust/botark-hub/target/debug/botark-hub]
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')
const PARITY_ENTRY = resolve(__dirname, 'verify-hub-parity.mjs')
const TRANSPORT_SELF_TEST = resolve(__dirname, 'lib', 'rfc6455Client.test.mjs')

function parseArgs(argv) {
  let binPath =
    process.env.BOTARK_RUST_HUB_BIN ||
    resolve(REPO_ROOT, 'rust', 'botark-hub', 'target', 'debug', 'botark-hub')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--bin-path' && argv[i + 1]) {
      binPath = resolve(REPO_ROOT, argv[++i])
    }
  }
  return { binPath }
}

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
        if (body.ok && body.runtime === 'rust') return body
      }
    } catch {
      /* wait for startup */
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for temporary Rust Hub health at ${url}/health`)
}

async function main() {
  const { binPath } = parseArgs(process.argv.slice(2))
  if (!existsSync(binPath)) {
    throw new Error(`Rust Hub binary not found at ${binPath}; build it with cargo build --locked --bin botark-hub`)
  }

  const hubPort = await getFreeLoopbackPort()
  const labDir = mkdtempSync(join(tmpdir(), 'botark-rust-parity-ephemeral-'))
  chmodSync(labDir, 0o700)
  const dataDir = join(labDir, 'data')

  const masterKey = randomBytes(32).toString('base64url')
  const bootstrapToken = `synth_boot_${randomBytes(16).toString('hex')}`
  const seedUsername = 'lab_tester'
  const seedPassword = `SynthParity!${randomBytes(8).toString('hex')}`
  const hubId = `hub-rust-parity-${hubPort}`
  const hubUrl = `http://127.0.0.1:${hubPort}`

  console.log(
    `[run-rust-parity] Starting ephemeral Rust Hub (${binPath}) on ${hubUrl} (dataDir=${dataDir}, zero touch to /srv/botark-* & fixed ports)`
  )

  const serverChild = spawn(
    binPath,
    ['serve', '--host', '127.0.0.1', '--port', String(hubPort), '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        BOTARK_HUB_ID: hubId,
        BOTARK_HUB_MASTER_KEY: masterKey,
        BOTARK_HUB_BOOTSTRAP_TOKEN: bootstrapToken,
        BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS: 'true',
        BOTARK_HUB_ALLOW_SYNTHETIC_RELAY: 'true',
        BOTARK_SEED_USERNAME: seedUsername,
        BOTARK_SEED_PASSWORD: seedPassword,
        BOTARK_BUILD_COMMIT: process.env.GITHUB_SHA?.slice(0, 7) || 'rust-ci'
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
    const transportSelfTestCode = await new Promise((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, ['--test', TRANSPORT_SELF_TEST], {
        cwd: REPO_ROOT,
        stdio: 'inherit'
      })
      child.once('error', rejectExit)
      child.once('exit', (code) => resolveExit(code ?? 1))
    })
    if (transportSelfTestCode !== 0) {
      throw new Error(`rfc6455Client.test.mjs failed with exit code ${transportSelfTestCode}`)
    }

    const health = await waitForHealth(hubUrl)
    console.log(
      `[run-rust-parity] Ephemeral Rust Hub ready at ${hubUrl} (runtime=${health.runtime}, protocol=${health.protocolVersion}); launching verify-hub-parity.mjs...`
    )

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
            BOTARK_TARGET_BIN_PATH: binPath,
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
    console.error(`[run-rust-parity] ERROR: ${err.message}\nServer logs:\n${serverLogs}`)
    exitCode = 1
  } finally {
    console.log('[run-rust-parity] Cleaning up ephemeral Rust Hub process and temporary directory...')
    if (!serverChild.killed && serverChild.exitCode === null) {
      serverChild.kill('SIGTERM')
      await new Promise((resolveStop) => {
        const timer = setTimeout(() => {
          if (!serverChild.killed && serverChild.exitCode === null) serverChild.kill('SIGKILL')
          resolveStop()
        }, 3000)
        serverChild.once('exit', () => {
          clearTimeout(timer)
          resolveStop()
        })
      })
    }
    rmSync(labDir, { recursive: true, force: true })
    console.log('[run-rust-parity] Cleanup complete.')
  }

  // Rust Hub Verify: serialize the two real processes and propagate either failure.
  if (exitCode === 0) {
    exitCode = await new Promise((resolveExit, rejectExit) => {
      const wire = spawn(process.execPath, [
        join(REPO_ROOT, 'node_modules/vitest/vitest.mjs'), 'run',
        '--config', join(__dirname, 'vitest.config.mts'),
        // Needs the built web app and a browser: it has a CI job of its own.
        '--exclude', '**/manage-view-wire.test.mjs'
      ], {
        cwd: REPO_ROOT,
        env: { ...process.env, BOTARK_RUST_HUB_BIN: binPath },
        stdio: 'inherit'
      })
      wire.once('error', rejectExit)
      wire.once('exit', code => resolveExit(code ?? 1))
    })
  }
  process.exit(exitCode)
}

main()
