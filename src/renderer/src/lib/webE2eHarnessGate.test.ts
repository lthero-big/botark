import { describe, expect, it, vi } from 'vitest'
import {
  WEB_E2E_HARNESS_ENV_FLAG,
  WEB_E2E_HARNESS_GLOBAL_KEY,
  isE2eHarnessBuildEnabled,
  mountWebE2eHarness,
  shouldExposeWebE2eHarness,
  type WebE2eHarnessEnv
} from './webE2eHarnessGate'

function createFakeStorage(entries: Record<string, string>): Pick<Storage, 'getItem'> {
  return {
    getItem: (key: string) => (Object.prototype.hasOwnProperty.call(entries, key) ? entries[key]! : null)
  }
}

describe('webE2eHarnessGate (RHEA-706 Phase 0A)', () => {
  it('blocks harness in default production build even with ?e2e=1 and BOTHUB_E2E=1', () => {
    const prodEnv: WebE2eHarnessEnv = {
      DEV: false,
      PROD: true,
      MODE: 'production'
    }
    const getItemSpy = vi.fn((key: string) => (key === 'BOTHUB_E2E' ? '1' : null))

    expect(isE2eHarnessBuildEnabled(prodEnv)).toBe(false)
    expect(
      shouldExposeWebE2eHarness({
        env: prodEnv,
        search: '?e2e=1'
      })
    ).toBe(false)
    expect(
      shouldExposeWebE2eHarness({
        env: prodEnv,
        storage: { getItem: getItemSpy }
      })
    ).toBe(false)
    expect(
      shouldExposeWebE2eHarness({
        env: prodEnv,
        search: '?utm=phish&e2e=1',
        storage: createFakeStorage({ BOTHUB_E2E: '1' })
      })
    ).toBe(false)

    // Production gate must never even consult localStorage.
    expect(getItemSpy).not.toHaveBeenCalled()
  })

  it('ignores global window location ?e2e=1 and localStorage BOTHUB_E2E=1 in production mode', () => {
    const prevWindow = (globalThis as { window?: unknown }).window
    try {
      ;(globalThis as { window?: unknown }).window = {
        location: { search: '?e2e=1' },
        localStorage: createFakeStorage({ BOTHUB_E2E: '1' })
      }
      const prodEnv: WebE2eHarnessEnv = { DEV: false, PROD: true, MODE: 'production' }
      expect(shouldExposeWebE2eHarness({ env: prodEnv })).toBe(false)

      const fakeWindow: Record<string, unknown> = {}
      const factory = vi.fn(() => ({ store: 'secret' }))
      const mounted = mountWebE2eHarness(fakeWindow, factory, prodEnv)
      expect(mounted).toBe(false)
      expect(factory).not.toHaveBeenCalled()
      expect(fakeWindow[WEB_E2E_HARNESS_GLOBAL_KEY]).toBeUndefined()
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = prevWindow
      }
    }
  })

  it('fails closed on non-exact VITE_ENABLE_E2E_HARNESS values or empty env', () => {
    const invalidValues = ['', '0', 'true', 'TRUE', 'yes', ' 1 ', '1 ', ' 1']
    for (const value of invalidValues) {
      expect(
        isE2eHarnessBuildEnabled({
          DEV: false,
          PROD: true,
          [WEB_E2E_HARNESS_ENV_FLAG]: value
        })
      ).toBe(false)
    }
    expect(isE2eHarnessBuildEnabled({})).toBe(false)
  })

  it('allows harness strictly when DEV === true', () => {
    const devEnv: WebE2eHarnessEnv = { DEV: true, PROD: false, MODE: 'development' }
    expect(isE2eHarnessBuildEnabled(devEnv)).toBe(true)
    expect(shouldExposeWebE2eHarness({ env: devEnv })).toBe(true)

    const fakeWindow: Record<string, unknown> = {}
    const harness = { store: 'dev-store' }
    const factory = vi.fn(() => harness)
    expect(mountWebE2eHarness(fakeWindow, factory, devEnv)).toBe(true)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(fakeWindow[WEB_E2E_HARNESS_GLOBAL_KEY]).toBe(harness)
  })

  it('allows harness in explicit E2E build when VITE_ENABLE_E2E_HARNESS === "1"', () => {
    const e2eBuildEnv: WebE2eHarnessEnv = {
      DEV: false,
      PROD: true,
      MODE: 'production',
      VITE_ENABLE_E2E_HARNESS: '1'
    }
    expect(isE2eHarnessBuildEnabled(e2eBuildEnv)).toBe(true)
    expect(shouldExposeWebE2eHarness({ env: e2eBuildEnv })).toBe(true)

    const fakeWindow: Record<string, unknown> = {}
    const harness = { store: 'e2e-store' }
    expect(mountWebE2eHarness(fakeWindow, () => harness, e2eBuildEnv)).toBe(true)
    expect(fakeWindow[WEB_E2E_HARNESS_GLOBAL_KEY]).toBe(harness)
  })

  it('safely skips mounting when targetWindow is missing', () => {
    const factory = vi.fn(() => ({ store: 'dev-store' }))
    expect(mountWebE2eHarness(undefined, factory, { DEV: true })).toBe(false)
    expect(mountWebE2eHarness(null, factory, { DEV: true })).toBe(false)
    expect(factory).not.toHaveBeenCalled()
  })
})
