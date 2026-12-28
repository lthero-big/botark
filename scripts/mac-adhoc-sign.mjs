#!/usr/bin/env node
/**
 * BotArk electron-builder `afterPack` hook:
 * 1. Guards packaged `app-update.yml` so fork builds never point at upstream `qybaihe/botark`.
 * 2. Writes `resources/update-policy.json` for isolated trial builds (`--publish never` or
 *    `BOTARK_ISOLATED_TRIAL=1` / `BOTARK_AUTO_UPDATE_ENABLED=0`) on all platforms BEFORE macOS
 *    signing so the marker is sealed into `CodeResources`.
 * 3. On macOS without formal Developer ID signing credentials (`CSC_LINK` / `CSC_NAME` /
 *    `APPLE_SIGN=1`), performs deterministic bottom-up ad-hoc signing (`codesign --force --sign -`)
 *    across all nested Mach-O libraries/executables, `.framework` bundles, `BotArk Helper*.app`
 *    bundles, and the outer `BotArk.app`, then runs `codesign --verify --deep --strict --verbose=2`
 *    fail-closed.
 *
 * When formal Developer ID credentials are present, ad-hoc signing is skipped so electron-builder's
 * existing Developer ID + Notarization pipeline runs untouched.
 */
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

export const FORK_GITHUB_OWNER = 'lthero-big'
export const FORK_GITHUB_REPO = 'botark'
export const UPDATE_POLICY_FILENAME = 'update-policy.json'

const MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca // FAT_CIGAM_64
])

const FAT_MAGIC_BE = 0xcafebabe

function hasNonEmptyEnv(env, name) {
  return Boolean(env?.[name] && String(env[name]).trim())
}

function parseBoolEnv(value) {
  if (value == null) return null
  const normalized = String(value).trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') return false
  return null
}

export function hasFormalMacSigningIdentity(env = process.env) {
  return (
    hasNonEmptyEnv(env, 'CSC_LINK') ||
    hasNonEmptyEnv(env, 'CSC_NAME') ||
    String(env?.APPLE_SIGN ?? '').trim() === '1'
  )
}

export function hasPublishNeverFlag(argv = process.argv) {
  const args = Array.isArray(argv) ? argv.map(String) : []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--publish=never' || arg === '-p=never') return true
    if ((arg === '--publish' || arg === '-p') && args[i + 1] === 'never') return true
  }
  return false
}

export function isIsolatedTrialBuild(env = process.env, argv = process.argv) {
  const explicitAutoUpdate = parseBoolEnv(env?.BOTARK_AUTO_UPDATE_ENABLED)
  if (explicitAutoUpdate === false) return true
  if (explicitAutoUpdate === true) return false

  const explicitTrial = parseBoolEnv(env?.BOTARK_ISOLATED_TRIAL)
  if (explicitTrial !== null) return explicitTrial

  return hasPublishNeverFlag(argv)
}

export function resolveResourcesDir(appOutDir, electronPlatformName, productFilename = 'BotArk') {
  if (electronPlatformName === 'darwin' || electronPlatformName === 'mas') {
    return join(appOutDir, `${productFilename}.app`, 'Contents', 'Resources')
  }
  return join(appOutDir, 'resources')
}

export function isMachOBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false
  const magic = buf.readUInt32BE(0)
  if (MACHO_MAGICS.has(magic)) return true
  if (magic === FAT_MAGIC_BE) {
    // Disambiguate Mach-O universal fat binaries from Java .class files (which share 0xCAFEBABE):
    // Mach-O fat headers carry a small nfat_arch count (1..32), whereas Java class files store
    // minor_version/major_version (>= 45, typically 0x00000034..0x00000045).
    if (buf.length < 8) return false
    const nfatArch = buf.readUInt32BE(4)
    return nfatArch >= 1 && nfatArch <= 32
  }
  return false
}

export function isMachOFile(filePath) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const header = Buffer.alloc(8)
    const bytesRead = readSync(fd, header, 0, 8, 0)
    if (bytesRead < 4) return false
    return isMachOBuffer(header.subarray(0, bytesRead))
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function pathDepth(p) {
  return p.split(sep).filter(Boolean).length
}

function sortDeepestFirst(paths) {
  return [...paths].sort((a, b) => {
    const depthDiff = pathDepth(b) - pathDepth(a)
    if (depthDiff !== 0) return depthDiff
    return a.localeCompare(b)
  })
}

function isMainExecutableOfBundle(filePath, appPath) {
  const rel = relative(appPath, filePath)
  const parts = rel.split(sep)
  const fileName = basename(filePath)
  const parentName = basename(dirname(filePath))

  // Outer .app main binary: Contents/MacOS/<ProductName>
  const appBase = basename(appPath, '.app')
  if (parts.length === 3 && parts[0] === 'Contents' && parts[1] === 'MacOS' && fileName === appBase) {
    return true
  }

  // Nested .app / .xpc / .appex main binary: .../<Name>.(app|xpc|appex)/Contents/MacOS/<Name>
  if (parentName === 'MacOS' && parts.length >= 4) {
    const contentsIdx = parts.length - 3
    if (parts[contentsIdx] === 'Contents') {
      const bundleDir = parts[contentsIdx - 1]
      const bundleExt = extname(bundleDir)
      if (bundleExt === '.app' || bundleExt === '.xpc' || bundleExt === '.appex') {
        const bundleBase = bundleDir.slice(0, -bundleExt.length)
        if (fileName === bundleBase) return true
      }
    }
  }

  // Nested .framework main binary: .../<Name>.framework/Versions/<Ver>/<Name>
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].endsWith('.framework')) {
      const fwBase = parts[i].slice(0, -'.framework'.length)
      if (
        parts[i + 1] === 'Versions' &&
        parts.length === i + 4 &&
        parts[i + 3] === fwBase
      ) {
        return true
      }
      break
    }
  }

  return false
}

/**
 * Enumerate all nested Mach-O files, `.framework` bundles, nested `.xpc`/`.appex`/`.app`
 * bundles, and the outer `.app` bundle in strict bottom-up signing order.
 */
export function collectMacAdHocSignPlan(appPath) {
  const resolvedApp = resolve(appPath)
  const contentsDir = join(resolvedApp, 'Contents')
  if (!existsSync(contentsDir)) {
    throw new Error(`Invalid macOS app bundle (missing Contents/): ${resolvedApp}`)
  }

  const leafBinaries = []
  const frameworks = []
  const nestedBundles = []

  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.name === '_CodeSignature') continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        const ext = extname(entry.name)
        if (ext === '.framework') {
          frameworks.push(fullPath)
        } else if (ext === '.app' || ext === '.xpc' || ext === '.appex') {
          nestedBundles.push(fullPath)
        }
        walk(fullPath)
      } else if (entry.isFile()) {
        if (!isMainExecutableOfBundle(fullPath, resolvedApp) && isMachOFile(fullPath)) {
          leafBinaries.push(fullPath)
        }
      }
    }
  }

  walk(contentsDir)

  return {
    leafBinaries: sortDeepestFirst(leafBinaries),
    frameworks: sortDeepestFirst(frameworks),
    nestedBundles: sortDeepestFirst(nestedBundles),
    appBundle: resolvedApp
  }
}

export function writeIsolatedTrialUpdatePolicy(resourcesDir, options = {}) {
  const owner = options.githubOwner ?? FORK_GITHUB_OWNER
  const repo = options.githubRepo ?? FORK_GITHUB_REPO
  const policyPath = join(resourcesDir, UPDATE_POLICY_FILENAME)
  const payload = {
    schemaVersion: 1,
    channel: 'isolated-trial',
    autoUpdateEnabled: false,
    githubOwner: owner,
    githubRepo: repo
  }
  writeFileSync(policyPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return { policyPath, payload }
}

export function assertAppUpdateYamlForkOwner(resourcesDir, expectedOwner = FORK_GITHUB_OWNER) {
  const yamlPath = join(resourcesDir, 'app-update.yml')
  if (!existsSync(yamlPath)) return { checked: false, yamlPath }
  const content = readFileSync(yamlPath, 'utf8')
  if (/\bqybaihe\b/i.test(content)) {
    throw new Error(`Refusing packaged app-update.yml referencing upstream owner 'qybaihe': ${yamlPath}`)
  }
  const ownerPattern = new RegExp(`^owner:\\s*['"]?${expectedOwner}['"]?\\s*$`, 'm')
  if (!ownerPattern.test(content)) {
    throw new Error(`Packaged app-update.yml does not specify owner '${expectedOwner}': ${yamlPath}`)
  }
  return { checked: true, yamlPath }
}

export function signMacAppBundleAdHoc(appPath, options = {}) {
  const exec = options.execFileSync ?? execFileSync
  const logger = options.logger ?? console
  const resolvedApp = resolve(appPath)

  // Strip extended attributes (FinderInfo/quarantine/resource forks) before signing.
  exec('/usr/bin/xattr', ['-cr', resolvedApp], { stdio: 'pipe' })

  const plan = collectMacAdHocSignPlan(resolvedApp)
  const orderedTargets = [
    ...plan.leafBinaries,
    ...plan.frameworks,
    ...plan.nestedBundles,
    plan.appBundle
  ]

  logger.log(
    `[mac-adhoc-sign] Signing ${resolvedApp} bottom-up (${plan.leafBinaries.length} leaf Mach-O, ${plan.frameworks.length} frameworks, ${plan.nestedBundles.length} nested bundles + main app)`
  )

  for (const target of orderedTargets) {
    exec('/usr/bin/codesign', ['--force', '--sign', '-', target], { stdio: 'pipe' })
  }

  // Fail-closed strict verification immediately after signing.
  exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', resolvedApp], {
    stdio: 'pipe'
  })

  logger.log(`[mac-adhoc-sign] codesign --verify --deep --strict PASSED for ${resolvedApp}`)
  return { signedCount: orderedTargets.length, plan }
}

export async function runAfterPack(context, options = {}) {
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv
  const platform = options.platform ?? process.platform
  const logger = options.logger ?? console

  const productFilename = context?.packager?.appInfo?.productFilename || 'BotArk'
  const resourcesDir = resolveResourcesDir(
    context.appOutDir,
    context.electronPlatformName,
    productFilename
  )

  if (existsSync(resourcesDir)) {
    assertAppUpdateYamlForkOwner(resourcesDir)
    if (isIsolatedTrialBuild(env, argv)) {
      const { policyPath } = writeIsolatedTrialUpdatePolicy(resourcesDir)
      logger.log(`[afterPack] Wrote isolated trial update policy: ${policyPath}`)
    }
  }

  if (context.electronPlatformName !== 'darwin' && context.electronPlatformName !== 'mas') {
    return
  }

  if (hasFormalMacSigningIdentity(env)) {
    logger.log('[mac-adhoc-sign] Formal macOS signing credentials detected; deferring to Developer ID signing & notarization.')
    return
  }

  if (platform !== 'darwin') {
    logger.log(`[mac-adhoc-sign] Skipping macOS ad-hoc codesign on non-darwin host (${platform}).`)
    return
  }

  const appPath = join(context.appOutDir, `${productFilename}.app`)
  signMacAppBundleAdHoc(appPath, options)
}

export default runAfterPack
