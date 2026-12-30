import { testDoc, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/ui/GrokBotMark', () => ({ GrokBotMark: () => null }))

import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import {
  buildLocalRouteMapping,
  findDuplicateBotDisplayNames,
  matchesUnifiedBotSearch,
  resolveLocalBotForHubRoute,
  summarizeHubBotAvailability
} from '@/lib/botRouteMapping'
import { useAccountSyncSettingsStore } from '@/services/accountSyncSettings'
import type { Bot, BotAccount } from '@/types'
import { UnifiedBotPicker, type UnifiedBotPickerOption } from './UnifiedBotPicker'
import { UnifiedBotRow } from './UnifiedBotRow'

const mounted: Array<{ unmount(): void }> = []
function render(node: React.ReactElement) {
  const host = testDoc.createElement('div')
  testDoc.body.appendChild(host)
  const root = createRoot(host as unknown as Element)
  act(() => {
    root.render(node)
  })
  mounted.push({
    unmount() {
      act(() => root.unmount())
      if (host.parentNode) host.parentNode.removeChild(host)
    }
  })
  return host
}

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount()
})

describe('RHEA-770 deterministic identity mapping, sync defaults & unslop-ui primitives', () => {
  it('maps localBotId <-> routeKey deterministically without ever merging by displayName', async () => {
    const accounts: Record<string, BotAccount> = {
      'acc-grok-1': { id: 'acc-grok-1', platformId: 'grok', displayName: 'Work', handle: 'work', status: 'online' },
      'acc-grok-2': { id: 'acc-grok-2', platformId: 'grok', displayName: 'Lab', handle: 'lab', status: 'online' }
    }
    const bots: Bot[] = [
      {
        id: 'local-1', name: 'Grok', emoji: '', description: '', platformId: 'grok', groupId: 'g-work',
        accountIds: ['acc-grok-1'], activeAccountId: 'acc-grok-1', memory: [], notes: '', createdAt: 1, unread: 0
      },
      {
        id: 'local-2', name: 'Grok', emoji: '', description: '', platformId: 'grok', groupId: 'g-work',
        accountIds: ['acc-grok-2'], activeAccountId: 'acc-grok-2', memory: [], notes: '', createdAt: 2, unread: 0
      }
    ]
    const mapping = await buildLocalRouteMapping('hub-synth', 'acct-owner', 'dev-1', bots, accounts)
    const rk1 = mapping.localBotIdToRouteKey.get('local-1')
    const rk2 = mapping.localBotIdToRouteKey.get('local-2')
    expect(rk1).toBeTruthy()
    expect(rk2).toBeTruthy()
    expect(rk1).not.toBe(rk2)
    expect(resolveLocalBotForHubRoute(rk1, bots, mapping.routeKeyToLocalBotId)?.id).toBe('local-1')
    expect(resolveLocalBotForHubRoute(rk2, bots, mapping.routeKeyToLocalBotId)?.id).toBe('local-2')
    expect(resolveLocalBotForHubRoute('hub-synth::grok::acct-owner::unknown', bots, mapping.routeKeyToLocalBotId)).toBeUndefined()

    const dups = findDuplicateBotDisplayNames(['Grok', 'Grok', 'Muse Design'])
    expect(dups.has('grok')).toBe(true)
    expect(dups.has('muse design')).toBe(false)
  })

  it('defaults per-(hubId, accountId) cross-device sync and legacy history migration strictly to false', () => {
    const store = useAccountSyncSettingsStore.getState()
    const pref = store.getPreference('hub-fresh', 'acct-fresh')
    expect(pref.crossDeviceSyncEnabled).toBe(false)
    expect(pref.legacyHistoryMigrationEnabled).toBe(false)

    store.setCrossDeviceSyncEnabled('hub-fresh', 'acct-fresh', true)
    expect(useAccountSyncSettingsStore.getState().getPreference('hub-fresh', 'acct-fresh').crossDeviceSyncEnabled).toBe(true)
    expect(useAccountSyncSettingsStore.getState().getPreference('hub-fresh', 'acct-fresh').legacyHistoryMigrationEnabled).toBe(false)
    expect(useAccountSyncSettingsStore.getState().getPreference('hub-fresh', 'acct-other').crossDeviceSyncEnabled).toBe(false)
  })

  it('distinguishes orthogonal direct_dm vs group_or_collab availability honestly', () => {
    const now = Date.now()
    const node: HubExecutionNodeStatus = {
      hubId: 'hub-synth', tenantId: 'default', nodeId: 'node-1', accountId: 'acct-owner', ownerId: 'u1',
      displayName: 'Synth Mac', platform: 'mac', status: 'online', lastHeartbeatAtMs: now - 1000,
      catalogBotKeys: ['hub-synth::grok::acct-owner::b1', 'hub-synth::dot::acct-owner::b2'],
      exposedBotKeys: [],
      directDmBotKeys: ['hub-synth::grok::acct-owner::b1']
    }
    const grokBot: HubBotDirectoryItem = {
      route: { hubId: 'hub-synth', providerId: 'grok', accountId: 'acct-owner', botId: 'b1' },
      routeKey: 'hub-synth::grok::acct-owner::b1', tenantId: 'default', displayName: 'Grok',
      accountAlias: 'Work', providerId: 'grok', collaborationMode: 'isolated_account',
      locality: 'desktop_local_node', executionNodeId: 'node-1', onlineStatus: 'online',
      connectorState: 'ready', executionCapability: 'catalog_only_manual_bridge',
      directDmCapability: 'remote_isolated_relay', capabilities: ['search'],
      acceptsDelegation: false, enabled: true, disambiguationLabel: 'Work'
    }
    const dotBot: HubBotDirectoryItem = {
      ...grokBot,
      route: { hubId: 'hub-synth', providerId: 'dot', accountId: 'acct-owner', botId: 'b2' },
      routeKey: 'hub-synth::dot::acct-owner::b2', displayName: 'ChatGPT Dot',
      providerId: 'dot', directDmCapability: 'catalog_only_manual_bridge'
    }

    // Scheme B (RHEA-923 / RHEA-937): Unauthorized Grok is default-closed (`main_session_auth_required`)
    // and never falls back to legacy `directDmBotKeys`.
    const grokDmUnauthorized = summarizeHubBotAvailability(grokBot, [node], true, 'direct_dm', now)
    expect(grokDmUnauthorized.selectable).toBe(false)
    expect(grokDmUnauthorized.isHealthyNormal).toBe(false)
    expect(grokDmUnauthorized.canDirectDm).toBe(false)
    expect(grokDmUnauthorized.shortReason).toBe('未开启主会话跨端直聊')

    // Once explicitly authorized for owner_only main-session Direct DM AND published via
    // `mainSessionDirectDmBotKeys`, direct_dm is selectable while group_or_collab remains closed.
    const authorizedNode: HubExecutionNodeStatus = {
      ...node,
      mainSessionDirectDmBotKeys: [grokBot.routeKey]
    }
    const authorizedGrokBot: HubBotDirectoryItem = {
      ...grokBot,
      visibilityScope: 'owner_only',
      mainSessionDirectDmAuthorized: true,
      mainSessionAuthVersion: 1
    }
    const grokDm = summarizeHubBotAvailability(authorizedGrokBot, [authorizedNode], true, 'direct_dm', now)
    expect(grokDm.selectable).toBe(true)
    expect(grokDm.isHealthyNormal).toBe(true)
    expect(grokDm.shortReason).toBeUndefined()

    const grokCollab = summarizeHubBotAvailability(authorizedGrokBot, [authorizedNode], true, 'group_or_collab', now)
    expect(grokCollab.selectable).toBe(false)
    expect(grokCollab.shortReason).toBe('暂不支持协作')

    const dotDm = summarizeHubBotAvailability(dotBot, [node], true, 'direct_dm', now)
    expect(dotDm.selectable).toBe(false)
    expect(dotDm.shortReason).toBe('仅本机/官网')

    const grokOffline = summarizeHubBotAvailability(authorizedGrokBot, [{ ...authorizedNode, status: 'offline' }], true, 'direct_dm', now)
    expect(grokOffline.isHealthyNormal).toBe(false)
    expect(grokOffline.shortReason).toBe('节点离线')
  })

  it('renders UnifiedBotRow with zero badges on normal rows, duplicate-only alias, and accessible row click', () => {
    const onClick = vi.fn()
    const normalHost = render(
      createElement(UnifiedBotRow, {
        id: 'b1',
        displayName: 'Muse Design',
        platformId: 'meta-muse',
        seed: 'b1',
        shortAlias: 'Studio',
        showAlias: false,
        testId: 'row-muse',
        onClick
      })
    )
    expect(normalHost.textContent).toContain('Muse Design')
    expect(normalHost.textContent).not.toContain('Studio')
    expect(findByTestId(normalHost, 'unified-bot-exception-reason')).toBeUndefined()

    const row = findByTestId(normalHost, 'row-muse')
    expect(row).toBeDefined()
    expect(row!.getAttribute('tabindex')).toBe('0')

    const dupHost = render(
      createElement(UnifiedBotRow, {
        id: 'b2',
        displayName: 'Grok',
        platformId: 'grok',
        seed: 'b2',
        shortAlias: 'Work',
        showAlias: true,
        exceptionReason: '节点离线',
        exceptionTone: 'warning'
      })
    )
    expect(findByTestId(dupHost, 'unified-bot-short-alias')?.textContent).toContain('Work')
    expect(findByTestId(dupHost, 'unified-bot-exception-reason')?.textContent).toBe('节点离线')
  })

  it('supports unified search (displayName + shortAlias + providerLabel) and disables unselectable bots honestly', () => {
    expect(
      matchesUnifiedBotSearch({ displayName: 'Grok', shortAlias: 'Work', providerLabel: 'Grok Bot' }, 'work')
    ).toBe(true)
    expect(
      matchesUnifiedBotSearch({ displayName: 'Grok', shortAlias: 'Work', providerLabel: 'Grok Bot' }, 'acct_internal_999')
    ).toBe(false)

    const onChange = vi.fn()
    const options: UnifiedBotPickerOption[] = [
      { id: 'r1', displayName: 'Grok', platformId: 'grok', shortAlias: 'Work', selectable: true },
      { id: 'r2', displayName: 'Grok', platformId: 'grok', shortAlias: 'Lab', selectable: true },
      { id: 'r3', displayName: 'ChatGPT Dot', platformId: 'dot', selectable: false, disabledReason: '暂不支持协作' }
    ]
    const host = render(
      createElement(UnifiedBotPicker, {
        options,
        mode: 'multi',
        selectedIds: [],
        onChange
      })
    )
    expect(host.textContent).toContain('Work')
    expect(host.textContent).toContain('Lab')
    expect(host.textContent).toContain('暂不支持协作')

    const dotRow = findByTestId(host, 'picker-bot-r3')
    expect(dotRow?.getAttribute('aria-disabled')).toBe('true')
    const selectableRows = findAll(host, (n) => n.getAttribute('role') === 'checkbox' && n.getAttribute('aria-disabled') !== 'true')
    expect(selectableRows).toHaveLength(2)
  })
})
