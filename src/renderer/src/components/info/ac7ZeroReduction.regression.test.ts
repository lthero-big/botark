import { testDoc, findAll } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))
import type { PlatformId } from '@adapters/types'
import { ChatHeader } from '@/components/chat/ChatHeader'
import { PLATFORM_INSPECTORS } from '@/components/info/platformInspector'
import { GeneralSettingsSection } from '@/components/settings/GeneralSettingsSection'
import { PLATFORM_SETTINGS_ENTRIES } from '@/components/settings/settingsTabs'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'

const ALL_V027_PLATFORMS: readonly PlatformId[] = [
  'meta-muse',
  'dot',
  'grok',
  'hark',
  'gemini',
  'qwen',
  'doubao',
  'gemini-web',
  'hermes',
  'antigravity',
  'cue',
  'ds-bot',
  'orca',
  'today'
]

let roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(el: ReturnType<typeof createElement>) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return container
}

describe('AC-7 original v0.27.0 zero-reduction regression checklist', () => {
  afterEach(() => {
    for (const entry of roots) {
      act(() => {
        entry.root.unmount()
      })
      entry.container.parentNode?.removeChild(entry.container)
    }
    roots = []
  })

  it('retains all 14 provider inspectors, differentiated tabs, and settings entries', () => {
    for (const platformId of ALL_V027_PLATFORMS) {
      const inspector = PLATFORM_INSPECTORS[platformId]
      expect(inspector, `Missing inspector for ${platformId}`).toBeDefined()
      expect(inspector.tabs.some((tab) => tab.id === 'overview')).toBe(true)
      expect(
        PLATFORM_SETTINGS_ENTRIES.some((entry) => entry.id === platformId),
        `Missing settings entry for ${platformId}`
      ).toBe(true)
    }

    // Key provider-differentiated panels (Library / Sandbox / Agents / Memory / Tools / Environments)
    expect(PLATFORM_INSPECTORS['meta-muse'].tabs.map((t) => t.id)).toEqual(['overview', 'library', 'computer', 'members'])
    expect(PLATFORM_INSPECTORS.grok.tabs.map((t) => t.id)).toEqual(['overview', 'library', 'computer', 'members'])
    expect(PLATFORM_INSPECTORS.hark.tabs.map((t) => t.id)).toEqual(['overview', 'library', 'computer', 'members'])
    expect(PLATFORM_INSPECTORS.dot.tabs.map((t) => t.id)).toEqual(['overview', 'memory', 'library'])
    expect(PLATFORM_INSPECTORS.hermes.tabs.map((t) => t.id)).toEqual(['overview', 'computer'])
    expect(PLATFORM_INSPECTORS.antigravity.tabs.map((t) => t.id)).toEqual(['overview', 'computer', 'members'])
    expect(PLATFORM_INSPECTORS.cue.tabs.map((t) => t.id)).toEqual(['overview', 'library', 'computer', 'members'])
    expect(PLATFORM_INSPECTORS['ds-bot'].tabs.map((t) => t.id)).toEqual(['overview', 'memory', 'members'])
  })

  it('retains one-click official native web session toggle in ChatHeader for web-backed providers', () => {
    const webPlatforms: PlatformId[] = ['meta-muse', 'hark', 'dot', 'gemini', 'gemini-web', 'antigravity', 'cue']
    for (const platformId of webPlatforms) {
      expect(PLATFORM_INSPECTORS[platformId].supportsWebSession).toBe(true)
      const bot: Bot = {
        id: `bot_${platformId}`,
        name: `Test ${platformId}`,
        emoji: '',
        description: '',
        platformId,
        groupId: 'g1',
        accountIds: [`acc_${platformId}`],
        activeAccountId: `acc_${platformId}`,
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      }
      useBotStore.setState({
        bots: [bot],
        accounts: {
          [`acc_${platformId}`]: {
            id: `acc_${platformId}`,
            platformId,
            displayName: 'Test Account',
            handle: '@test',
            status: 'online'
          }
        },
        messages: { [bot.id]: [] }
      })
      const container = mount(createElement(ChatHeader, { bot, showTranscriptSearch: true }))
      const labels = findAll(container, (n) => n.tagName === 'BUTTON').map((b) => b.getAttribute('aria-label') ?? '')
      expect(labels.some((label) => /web session|网页会话/i.test(label))).toBe(true)
      expect(labels.some((label) => /details|详情/i.test(label))).toBe(true)
      const mounted = roots.pop()
      if (mounted) {
        act(() => {
          mounted.root.unmount()
        })
        mounted.container.parentNode?.removeChild(mounted.container)
      }
    }
  })

  it('retains all original General & Security sections alongside the new reading preferences section', () => {
    const container = mount(
      createElement(GeneralSettingsSection, {
        active: true,
        navigationRevision: 0,
        activity: { busy: false, setBusy: () => {}, setHint: () => {}, setError: () => {} },
        cleaning: { current: false },
        onCleanupStart: () => {},
        onCleanupSuccess: () => {},
        onCleanupFinish: () => {}
      })
    )
    expect(findAll(container, (n) => n.getAttribute('data-settings-section') === 'reading-prefs')).toHaveLength(1)
    expect(container.textContent).toContain('Appearance')
    expect(container.textContent).toContain('Language')
    expect(container.textContent).toContain('Prompt library')
    expect(container.textContent).toContain('Desktop notifications')
    expect(container.textContent).toContain('Export sanitized JSON')
    expect(container.textContent).toContain('Clear saved credentials')
    expect(container.textContent).toContain('Factory reset')
  })
})
