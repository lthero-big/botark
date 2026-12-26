#!/usr/bin/env node
/**
 * Lightweight (<3s) brand & static icon asset verifier for BotArk CI.
 *
 * Validates:
 *   1. Binary magic bytes, non-empty size, and structural integrity for PNG, ICNS, and ICO files.
 *   2. SVG icon structural validity and absence of executable <script> tags.
 *   3. Every icon referenced by `electron-builder.config.cjs` exists and matches its format.
 *   4. Optional `build/icon.ico` (validated whenever present on disk or referenced in config).
 *   5. Local icon `<link>` references in `site/index.html` and `src/renderer/index.html`
 *      resolve to valid files on disk.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function validatePngBuffer(buf, options = {}) {
  const { minWidth = 1, minHeight = 1, requireSquare = false } = options
  if (!Buffer.isBuffer(buf) || buf.length < 24) {
    return { ok: false, error: 'PNG file is empty or smaller than 24-byte header' }
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, error: 'Invalid PNG magic bytes' }
  }
  const chunkType = buf.subarray(12, 16).toString('ascii')
  if (chunkType !== 'IHDR') {
    return { ok: false, error: `Expected IHDR chunk at offset 12, got '${chunkType}'` }
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (width < minWidth || height < minHeight) {
    return {
      ok: false,
      error: `PNG dimensions ${width}x${height} below minimum ${minWidth}x${minHeight}`
    }
  }
  if (requireSquare && width !== height) {
    return { ok: false, error: `Expected square PNG icon, got ${width}x${height}` }
  }
  return { ok: true, format: 'png', width, height, bytes: buf.length }
}

export function validateIcnsBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) {
    return { ok: false, error: 'ICNS file is empty or smaller than 16 bytes' }
  }
  const magic = buf.subarray(0, 4).toString('ascii')
  if (magic !== 'icns') {
    return { ok: false, error: `Invalid ICNS magic bytes: '${magic}'` }
  }
  const declaredLength = buf.readUInt32BE(4)
  if (declaredLength !== buf.length) {
    return {
      ok: false,
      error: `ICNS declared length (${declaredLength}) does not match file size (${buf.length})`
    }
  }
  return { ok: true, format: 'icns', bytes: buf.length }
}

export function validateIcoBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    return { ok: false, error: 'ICO file is empty or smaller than 22 bytes' }
  }
  const reserved = buf.readUInt16LE(0)
  const type = buf.readUInt16LE(2)
  const count = buf.readUInt16LE(4)
  if (reserved !== 0 || type !== 1) {
    return {
      ok: false,
      error: `Invalid ICO header (reserved=${reserved}, type=${type}; expected 0, 1)`
    }
  }
  if (count < 1) {
    return { ok: false, error: 'ICO directory contains 0 images' }
  }
  const dirEnd = 6 + count * 16
  if (buf.length < dirEnd) {
    return {
      ok: false,
      error: `ICO file truncated (${buf.length} bytes < directory end ${dirEnd})`
    }
  }
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16
    const bytesInRes = buf.readUInt32LE(entryOffset + 8)
    const imageOffset = buf.readUInt32LE(entryOffset + 12)
    if (bytesInRes === 0 || imageOffset < dirEnd || imageOffset + bytesInRes > buf.length) {
      return {
        ok: false,
        error: `ICO entry #${i} has invalid range (offset=${imageOffset}, size=${bytesInRes}, file=${buf.length})`
      }
    }
  }
  return { ok: true, format: 'ico', count, bytes: buf.length }
}

export function validateSvgContent(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { ok: false, error: 'SVG file is empty' }
  }
  if (!/<svg\b/i.test(text) || !/<\/svg>/i.test(text)) {
    return { ok: false, error: 'SVG file is missing <svg>...</svg> root tags' }
  }
  if (/<script\b/i.test(text)) {
    return { ok: false, error: 'SVG icon must not contain <script> tags' }
  }
  return { ok: true, format: 'svg', bytes: Buffer.byteLength(text, 'utf8') }
}

export function validateAssetFile(filePath, options = {}) {
  if (!existsSync(filePath)) {
    return { ok: false, error: `Missing asset file: ${filePath}` }
  }
  const stat = statSync(filePath)
  if (!stat.isFile() || stat.size === 0) {
    return { ok: false, error: `Asset is not a non-empty file: ${filePath}` }
  }
  const ext = extname(filePath).toLowerCase()
  const buf = readFileSync(filePath)
  if (ext === '.png') return validatePngBuffer(buf, options)
  if (ext === '.icns') return validateIcnsBuffer(buf)
  if (ext === '.ico') return validateIcoBuffer(buf)
  if (ext === '.svg') return validateSvgContent(buf.toString('utf8'))
  return { ok: false, error: `Unsupported icon asset extension '${ext}' for ${filePath}` }
}

export function extractHtmlIconHrefs(html) {
  const hrefs = []
  const linkTagRe = /<link\b[^>]*>/gi
  let match
  while ((match = linkTagRe.exec(html)) !== null) {
    const tag = match[0]
    const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(tag)
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)
    if (!relMatch || !hrefMatch) continue
    const rel = relMatch[1].toLowerCase()
    if (!rel.includes('icon')) continue
    const href = hrefMatch[1].trim()
    if (!href || /^(https?:|data:|\/\/)/i.test(href)) continue
    hrefs.push(href)
  }
  return hrefs
}

function collectElectronBuilderIcons(repoRoot) {
  const configPath = join(repoRoot, 'electron-builder.config.cjs')
  if (!existsSync(configPath)) return []
  const require = createRequire(import.meta.url)
  delete require.cache[configPath]
  const cfg = require(configPath)
  const paths = new Set()
  for (const key of ['mac', 'win', 'linux']) {
    if (cfg?.[key]?.icon && typeof cfg[key].icon === 'string') {
      paths.add(cfg[key].icon)
    }
  }
  if (Array.isArray(cfg?.extraResources)) {
    for (const entry of cfg.extraResources) {
      if (entry && typeof entry.from === 'string' && /^build\/icon\./.test(entry.from)) {
        paths.add(entry.from)
      }
    }
  }
  return [...paths]
}

export function verifyBrandAssets(repoRoot) {
  const errors = []
  const checked = []

  const checkRel = (relPath, options = {}) => {
    const abs = join(repoRoot, relPath)
    const res = validateAssetFile(abs, options)
    if (!res.ok) {
      errors.push(`${relPath}: ${res.error}`)
    } else {
      checked.push({ path: relPath, ...res })
    }
  }

  // 1. Core desktop app icon assets
  checkRel('build/icon.png', { minWidth: 512, minHeight: 512, requireSquare: true })
  checkRel('build/icon.icns')
  if (existsSync(join(repoRoot, 'build/icon.ico'))) {
    checkRel('build/icon.ico')
  }

  // 2. Every icon referenced by electron-builder.config.cjs
  const alreadyChecked = new Set(checked.map((c) => c.path))
  for (const refPath of collectElectronBuilderIcons(repoRoot)) {
    if (!alreadyChecked.has(refPath)) {
      checkRel(refPath)
      alreadyChecked.add(refPath)
    }
  }

  // 3. Key brand PNGs used by website and README/docs
  for (const rel of ['docs/assets/logo.png', 'site/public/logo.png', 'site/public/og-cover.png']) {
    if (!alreadyChecked.has(rel)) {
      checkRel(rel, { minWidth: 128, minHeight: 128 })
      alreadyChecked.add(rel)
    }
  }

  // 4. Local icon links in site/index.html and src/renderer/index.html
  const htmlTargets = [
    { htmlRel: 'site/index.html', publicDirRel: 'site/public' },
    { htmlRel: 'src/renderer/index.html', publicDirRel: 'src/renderer/public' }
  ]
  for (const { htmlRel, publicDirRel } of htmlTargets) {
    const htmlAbs = join(repoRoot, htmlRel)
    if (!existsSync(htmlAbs)) continue
    const html = readFileSync(htmlAbs, 'utf8')
    const htmlDir = dirname(htmlAbs)
    for (const href of extractHtmlIconHrefs(html)) {
      const cleaned = href.replace(/^\.?\//, '')
      const candidates = [
        join(repoRoot, publicDirRel, cleaned),
        join(htmlDir, cleaned)
      ]
      const found = candidates.find((p) => existsSync(p))
      if (!found) {
        errors.push(`${htmlRel}: referenced icon '${href}' not found in ${publicDirRel}/ or ${dirname(htmlRel)}/`)
        continue
      }
      const foundRel = found.slice(repoRoot.length + 1)
      if (!alreadyChecked.has(foundRel)) {
        checkRel(foundRel)
        alreadyChecked.add(foundRel)
      }
    }
  }

  return { ok: errors.length === 0, checked, errors }
}

const isMain =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])

if (isMain) {
  const started = performance.now()
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const result = verifyBrandAssets(repoRoot)
  const elapsedMs = Math.round(performance.now() - started)
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`::error::${err}`)
    }
    console.error(`Brand asset verification failed (${result.errors.length} error(s), ${elapsedMs}ms)`)
    process.exit(1)
  }
  console.log(
    `Brand asset verification passed (${result.checked.length} asset(s) verified in ${elapsedMs}ms):`
  )
  for (const item of result.checked) {
    const dim = item.width ? ` ${item.width}x${item.height}` : item.count ? ` ${item.count} icons` : ''
    console.log(`  - ${item.path} [${item.format}${dim}, ${item.bytes} bytes]`)
  }
}
