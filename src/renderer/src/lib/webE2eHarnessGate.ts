/**
 * Production E2E Harness Gate (RHEA-706 / Phase 0A).
 *
 * Security invariant:
 *   `window.__bothub` exposes full renderer stores and adapter registries for
 *   local development and explicit E2E test builds ONLY. In default production
 *   builds (`DEV !== true` and `VITE_ENABLE_E2E_HARNESS !== '1'`), runtime
 *   toggles such as `?e2e=1` or `localStorage.BOTHUB_E2E=1` MUST be ignored
 *   completely so phishing links or untrusted same-origin scripts cannot mount
 *   privileged internal stores.
 */

export const WEB_E2E_HARNESS_GLOBAL_KEY = '__bothub' as const
export const WEB_E2E_HARNESS_ENV_FLAG = 'VITE_ENABLE_E2E_HARNESS' as const

export interface WebE2eHarnessEnv {
  readonly DEV?: boolean
  readonly PROD?: boolean
  readonly MODE?: string
  readonly VITE_ENABLE_E2E_HARNESS?: string
}

export interface ShouldExposeWebE2eHarnessOptions {
  /**
   * Build-time Vite environment snapshot. Defaults to `import.meta.env`.
   */
  readonly env?: WebE2eHarnessEnv
  /**
   * Intentionally ignored in production builds; accepted only so callers/tests
   * can assert that URL query flags like `?e2e=1` have zero effect.
   */
  readonly search?: string
  /**
   * Intentionally ignored in production builds; accepted only so callers/tests
   * can assert that `localStorage.BOTHUB_E2E=1` has zero effect.
   */
  readonly storage?: Pick<Storage, 'getItem'> | null
}

function readDefaultImportMetaEnv(): WebE2eHarnessEnv {
  const meta = import.meta as unknown as { env?: WebE2eHarnessEnv }
  return meta.env ?? {}
}

/**
 * Returns `true` strictly when the bundle was built for local development
 * (`import.meta.env.DEV === true`) or with the explicit compile-time flag
 * `VITE_ENABLE_E2E_HARNESS === '1'`.
 *
 * Fail-closed: any other value (`'true'`, `'yes'`, `' 1 '`, undefined, etc.)
 * returns `false`.
 */
export function isE2eHarnessBuildEnabled(
  env: WebE2eHarnessEnv = readDefaultImportMetaEnv()
): boolean {
  if (!env || typeof env !== 'object') return false
  return env.DEV === true || env.VITE_ENABLE_E2E_HARNESS === '1'
}

/**
 * Pure gate deciding whether `window.__bothub` may be exposed.
 *
 * Runtime switches (`?e2e=1`, `localStorage.BOTHUB_E2E=1`) are NEVER honored
 * in production builds and are intentionally never read here.
 */
export function shouldExposeWebE2eHarness(
  options?: ShouldExposeWebE2eHarnessOptions
): boolean {
  const env = options?.env ?? readDefaultImportMetaEnv()
  return isE2eHarnessBuildEnabled(env)
}

/**
 * Conditionally mounts the `__bothub` harness on `targetWindow` ONLY when the
 * build-time gate permits it. When denied, `createHarness` is never invoked
 * and `targetWindow.__bothub` is never written.
 */
export function mountWebE2eHarness<T extends Record<string, unknown>>(
  targetWindow: Record<string, unknown> | null | undefined,
  createHarness: () => T,
  env: WebE2eHarnessEnv = readDefaultImportMetaEnv()
): boolean {
  if (!targetWindow || !isE2eHarnessBuildEnabled(env)) {
    return false
  }
  targetWindow[WEB_E2E_HARNESS_GLOBAL_KEY] = createHarness()
  return true
}
