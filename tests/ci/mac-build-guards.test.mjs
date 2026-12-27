import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  assertAppUpdateYamlForkOwner,
  collectMacAdHocSignPlan,
  hasFormalMacSigningIdentity,
  isIsolatedTrialBuild,
  isMachOBuffer,
  runAfterPack,
  signMacAppBundleAdHoc,
  writeIsolatedTrialUpdatePolicy
} from '../../scripts/mac-adhoc-sign.mjs'
import {
  parseVerifyArgs,
  validateBundleContents,
  validateCodesignDetails
} from '../../scripts/verify-mac-dmg.mjs'

function makeMachO64Buffer() {
  const buf = Buffer.alloc(16)
  buf.writeUInt32BE(0xcffaedfe, 0) // MH_CIGAM_64 (arm64 / x86_64 little-endian Mach-O)
  return buf
}

function makeFatMachOBuffer(archCount = 2) {
  const buf = Buffer.alloc(16)
  buf.writeUInt32BE(0xcafebabe, 0)
  buf.writeUInt32BE(archCount, 4)
  return buf
}

function createSyntheticMacApp(rootDir) {
  const appPath = join(rootDir, 'BotArk.app')
  const write = (relPath, data) => {
    const full = join(appPath, relPath)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, data)
    return full
  }

  // Main executable and resources
  write('Contents/MacOS/BotArk', makeMachO64Buffer())
  write('Contents/Info.plist', '<plist></plist>')
  write('Contents/Resources/app.asar', Buffer.from('synthetic-asar-payload'))
  write(
    'Contents/Resources/app-update.yml',
    'owner: lthero-big\nrepo: botark\nprovider: github\nreleaseType: draft\n'
  )
  write('Contents/Resources/bin/cloudflared', makeMachO64Buffer())
  write('Contents/Resources/app.asar.unpacked/native/addon.node', makeMachO64Buffer())
  write('Contents/Resources/README.txt', 'plain text should not be signed')

  // Electron Framework + nested libraries/helpers
  write(
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
    makeMachO64Buffer()
  )
  write(
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
    makeMachO64Buffer()
  )
  write(
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler',
    makeMachO64Buffer()
  )
  symlinkSync('A', join(appPath, 'Contents/Frameworks/Electron Framework.framework/Versions/Current'))

  // Squirrel + ShipIt + Mantle + ReactiveObjC
  write('Contents/Frameworks/Squirrel.framework/Versions/A/Squirrel', makeMachO64Buffer())
  write('Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt', makeMachO64Buffer())
  write('Contents/Frameworks/Mantle.framework/Versions/A/Mantle', makeMachO64Buffer())
  write('Contents/Frameworks/ReactiveObjC.framework/Versions/A/ReactiveObjC', makeMachO64Buffer())

  // 4 Helper apps
  for (const helper of [
    'BotArk Helper',
    'BotArk Helper (GPU)',
    'BotArk Helper (Plugin)',
    'BotArk Helper (Renderer)'
  ]) {
    write(`Contents/Frameworks/${helper}.app/Contents/MacOS/${helper}`, makeMachO64Buffer())
    write(`Contents/Frameworks/${helper}.app/Contents/Info.plist`, '<plist></plist>')
  }

  return appPath
}

test('hasFormalMacSigningIdentity detects Developer ID env vars and skips ad-hoc fallback', () => {
  assert.equal(hasFormalMacSigningIdentity({}), false)
  assert.equal(hasFormalMacSigningIdentity({ APPLE_SIGN: '0', CSC_LINK: '   ' }), false)
  assert.equal(hasFormalMacSigningIdentity({ CSC_LINK: 'base64-p12' }), true)
  assert.equal(hasFormalMacSigningIdentity({ CSC_NAME: 'Developer ID Application: Test' }), true)
  assert.equal(hasFormalMacSigningIdentity({ APPLE_SIGN: '1' }), true)
})

test('isIsolatedTrialBuild enables trial policy on --publish never or env flags, disables on --publish always', () => {
  assert.equal(isIsolatedTrialBuild({}, ['node', 'electron-builder', '--mac', '--publish', 'never']), true)
  assert.equal(isIsolatedTrialBuild({}, ['node', 'electron-builder', '--publish=never']), true)
  assert.equal(isIsolatedTrialBuild({ BOTARK_ISOLATED_TRIAL: '1' }, ['node', 'electron-builder']), true)
  assert.equal(isIsolatedTrialBuild({ BOTARK_AUTO_UPDATE_ENABLED: '0' }, ['node', 'electron-builder', '--publish', 'always']), true)
  assert.equal(isIsolatedTrialBuild({ BOTARK_AUTO_UPDATE_ENABLED: '1' }, ['node', 'electron-builder', '--publish', 'never']), false)
  assert.equal(isIsolatedTrialBuild({}, ['node', 'electron-builder', '--mac', '--publish', 'always']), false)
})

test('isMachOBuffer distinguishes Mach-O 64/fat binaries from Java .class and text payloads', () => {
  assert.equal(isMachOBuffer(makeMachO64Buffer()), true)
  assert.equal(isMachOBuffer(makeFatMachOBuffer(2)), true)
  // Java .class file shares 0xCAFEBABE magic but has major_version >= 45 in bytes 4..7
  const javaClass = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41])
  assert.equal(isMachOBuffer(javaClass), false)
  assert.equal(isMachOBuffer(Buffer.from('{"hello":"world"}')), false)
  assert.equal(isMachOBuffer(Buffer.from([0xfe, 0xed])), false)
})

test('collectMacAdHocSignPlan orders leaf Mach-O -> frameworks -> helper apps -> outer BotArk.app', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botark-sign-plan-'))
  try {
    const appPath = createSyntheticMacApp(dir)
    const plan = collectMacAdHocSignPlan(appPath)

    // Leaf binaries include nested libs/helpers/ShipIt/resources bin/unpacked addon, NOT bundle main binaries or text
    const leafNames = plan.leafBinaries.map((p) => p.split('/').slice(-1)[0]).sort()
    assert.deepEqual(leafNames, [
      'ShipIt',
      'addon.node',
      'chrome_crashpad_handler',
      'cloudflared',
      'libffmpeg.dylib'
    ])
    assert.equal(plan.frameworks.length, 4)
    assert.equal(plan.nestedBundles.length, 4)
    assert.equal(plan.appBundle, appPath)

    // Verify bottom-up execution sequence via mocked execFileSync
    const calls = []
    const res = signMacAppBundleAdHoc(appPath, {
      execFileSync: (cmd, args) => {
        calls.push([cmd, ...args])
        return ''
      },
      logger: { log: () => {} }
    })

    assert.equal(res.signedCount, 5 + 4 + 4 + 1)
    assert.deepEqual(calls[0], ['/usr/bin/xattr', '-cr', appPath])
    // Last two commands: sign outer app, then strict verify
    assert.deepEqual(calls.at(-2), ['/usr/bin/codesign', '--force', '--sign', '-', appPath])
    assert.deepEqual(calls.at(-1), [
      '/usr/bin/codesign',
      '--verify',
      '--deep',
      '--strict',
      '--verbose=2',
      appPath
    ])

    // Every leaf binary is signed before any framework; every framework before any helper app
    const signTargets = calls
      .filter((c) => c[0] === '/usr/bin/codesign' && c[1] === '--force')
      .map((c) => c[4])
    const lastLeafIdx = Math.max(...plan.leafBinaries.map((p) => signTargets.indexOf(p)))
    const firstFwIdx = Math.min(...plan.frameworks.map((p) => signTargets.indexOf(p)))
    const lastFwIdx = Math.max(...plan.frameworks.map((p) => signTargets.indexOf(p)))
    const firstHelperIdx = Math.min(...plan.nestedBundles.map((p) => signTargets.indexOf(p)))
    const appIdx = signTargets.indexOf(appPath)
    assert.ok(lastLeafIdx < firstFwIdx, 'leaf binaries must be signed before frameworks')
    assert.ok(lastFwIdx < firstHelperIdx, 'frameworks must be signed before helper apps')
    assert.ok(firstHelperIdx < appIdx, 'helper apps must be signed before outer app')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runAfterPack writes isolated-trial update-policy.json before macOS signing and skips ad-hoc sign when Developer ID is present', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botark-afterpack-'))
  try {
    const appPath = createSyntheticMacApp(dir)
    const calls = []
    await runAfterPack(
      {
        appOutDir: dir,
        electronPlatformName: 'darwin',
        packager: { appInfo: { productFilename: 'BotArk' } }
      },
      {
        env: { BOTARK_ISOLATED_TRIAL: '1' },
        argv: ['node', 'electron-builder', '--mac', '--publish', 'never'],
        platform: 'darwin',
        execFileSync: (cmd, args) => {
          calls.push([cmd, ...args])
          return ''
        },
        logger: { log: () => {} }
      }
    )

    const policy = JSON.parse(readFileSync(join(appPath, 'Contents/Resources/update-policy.json'), 'utf8'))
    assert.equal(policy.autoUpdateEnabled, false)
    assert.equal(policy.githubOwner, 'lthero-big')
    assert.ok(calls.some((c) => c[0] === '/usr/bin/codesign' && c[1] === '--verify'))

    // When Developer ID signing env is provided, ad-hoc signing is skipped cleanly
    const formalCalls = []
    await runAfterPack(
      {
        appOutDir: dir,
        electronPlatformName: 'darwin',
        packager: { appInfo: { productFilename: 'BotArk' } }
      },
      {
        env: { CSC_LINK: 'base64-dev-id' },
        argv: ['node', 'electron-builder', '--mac', '--publish', 'always'],
        platform: 'darwin',
        execFileSync: (cmd, args) => {
          formalCalls.push([cmd, ...args])
          return ''
        },
        logger: { log: () => {} }
      }
    )
    assert.equal(formalCalls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assertAppUpdateYamlForkOwner rejects upstream qybaihe and accepts lthero-big', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botark-update-yaml-'))
  try {
    writeFileSync(join(dir, 'app-update.yml'), 'owner: qybaihe\nrepo: botark\n', 'utf8')
    assert.throws(() => assertAppUpdateYamlForkOwner(dir), /qybaihe/)

    writeFileSync(join(dir, 'app-update.yml'), 'owner: lthero-big\nrepo: botark\n', 'utf8')
    assert.equal(assertAppUpdateYamlForkOwner(dir).checked, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verify-mac-dmg validators reject stale Electron ad-hoc metadata and validate complete fork bundle', () => {
  assert.throws(
    () =>
      validateCodesignDetails(
        'Identifier=Electron\nInfo.plist=not bound\nSealed Resources=none\n',
        'com.qybaihe.botark'
      ),
    /Expected codesign Identifier=com\.qybaihe\.botark/
  )
  assert.throws(
    () =>
      validateCodesignDetails(
        'Identifier=com.qybaihe.botark\nInfo.plist=not bound\nSealed Resources=version=2 rules=13 files=100\n',
        'com.qybaihe.botark'
      ),
    /Info\.plist=not bound/
  )
  assert.equal(
    validateCodesignDetails(
      'Identifier=com.qybaihe.botark\nInfo.plist entries=25\nSealed Resources version=2 rules=13 files=200\n',
      'com.qybaihe.botark'
    ).identifier,
    'com.qybaihe.botark'
  )

  const dir = mkdtempSync(join(tmpdir(), 'botark-bundle-validate-'))
  try {
    const appPath = createSyntheticMacApp(dir)
    writeIsolatedTrialUpdatePolicy(join(appPath, 'Contents/Resources'))
    const ok = validateBundleContents(appPath, {
      expectedUpdateOwner: 'lthero-big',
      expectIsolatedTrial: true
    })
    assert.equal(ok.checkedNested.length, 8)
    assert.equal(ok.updatePolicy.autoUpdateEnabled, false)

    // Upstream qybaihe in app-update.yml must fail validation
    writeFileSync(
      join(appPath, 'Contents/Resources/app-update.yml'),
      'owner: qybaihe\nrepo: botark\n',
      'utf8'
    )
    assert.throws(
      () => validateBundleContents(appPath, { expectedUpdateOwner: 'lthero-big' }),
      /qybaihe/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const parsed = parseVerifyArgs([
    '--dmg',
    'release/BotArk-0.27.0-arm64.dmg',
    '--expect-isolated-trial',
    '--launch-ms',
    '4000'
  ])
  assert.equal(parsed.dmgPath, 'release/BotArk-0.27.0-arm64.dmg')
  assert.equal(parsed.expectIsolatedTrial, true)
  assert.equal(parsed.launchMs, 4000)
})
