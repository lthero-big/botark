import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testDoc, clickNode, findAll } from '@/components/chat/_stage4aTestDom'
import type { HubManagedDevice } from '@/services/hubClient'
import { UnifiedDeviceManager } from './UnifiedDeviceManager'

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

function makeSynthetic24Devices(): HubManagedDevice[] {
  const now = Date.now()
  const out: HubManagedDevice[] = []
  const mk = (
    idx: number,
    status: 'current' | 'online' | 'offline' | 'revoked',
    platform: string
  ): HubManagedDevice => ({
    deviceId: `dev_synth_${String(idx).padStart(2, '0')}`,
    tenantId: 'default',
    accountId: 'acct_lab',
    ownerId: 'usr_lab',
    deviceName: `Device-${String(idx).padStart(2, '0')}-${status}`,
    platform,
    deviceKeyFingerprint: `fp_${idx}`,
    sessionId: `sess_${idx}`,
    accessExpiresAtMs: status === 'offline' ? now - 10_000 : now + 600_000,
    refreshExpiresAtMs: now + 86_400_000,
    scopes: ['sync:read', 'sync:write', 'device:manage'],
    createdAtMs: now - idx * 60_000,
    lastSeenAtMs: status === 'offline' ? now - 600_000 : now - idx * 1_000,
    ...(status === 'revoked' ? { revokedAtMs: now - 30_000 } : {}),
    isCurrent: status === 'current',
    status,
    tokenStatus: status === 'revoked' ? 'revoked' : status === 'offline' ? 'access_expired' : 'active',
    hasActiveWs: status === 'current' || status === 'online',
    online: status === 'current' || status === 'online',
    archived: false
  })

  out.push(mk(1, 'current', 'web'))
  for (let i = 2; i <= 6; i++) out.push(mk(i, 'online', i % 2 === 0 ? 'android' : 'mac'))
  for (let i = 7; i <= 18; i++) out.push(mk(i, 'offline', i % 2 === 0 ? 'ios' : 'windows'))
  for (let i = 19; i <= 24; i++) out.push(mk(i, 'revoked', 'web'))
  return out
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const entry of roots) {
    act(() => {
      entry.root.unmount()
    })
    entry.container.parentNode?.removeChild(entry.container)
  }
  roots = []
})

describe('UnifiedDeviceManager (24-device full list, pagination, safe revoke, archive)', () => {
  it('displays all 24 devices without 6-item truncation, forbids remote kick on current device, and supports archive-revoked', async () => {
    let devices = makeSynthetic24Devices()
    let auditCount = 30

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const method = (init?.method ?? 'GET').toUpperCase()

      if (method === 'GET' && url.pathname === '/api/hub/v1/auth/devices') {
        const status = url.searchParams.get('status') ?? 'all'
        const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
        const includeArchived = url.searchParams.get('includeArchived') === 'true'
        const limit = Number(url.searchParams.get('limit') ?? 50)
        const offset = Number(url.searchParams.get('offset') ?? 0)

        const visible = includeArchived ? devices : devices.filter((d) => !d.archived)
        const counts = {
          all: visible.length,
          current: visible.filter((d) => d.status === 'current').length,
          online: visible.filter((d) => d.status === 'online').length,
          offline: visible.filter((d) => d.status === 'offline').length,
          revoked: visible.filter((d) => d.status === 'revoked').length,
          archived: devices.filter((d) => d.archived).length
        }
        const filtered = visible.filter((d) => {
          if (status !== 'all' && d.status !== status) return false
          if (q && !`${d.deviceId} ${d.deviceName} ${d.platform}`.toLowerCase().includes(q)) return false
          return true
        })
        const page = filtered.slice(offset, offset + limit)
        return new Response(
          JSON.stringify({
            ok: true,
            currentDeviceId: 'dev_synth_01',
            totalCount: filtered.length,
            filteredCount: filtered.length,
            unfilteredTotalCount: visible.length,
            counts,
            limit,
            offset,
            hasMore: offset + page.length < filtered.length,
            includeArchived,
            auditEntryCount: auditCount,
            devices: page
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (method === 'POST' && url.pathname === '/api/hub/v1/auth/devices/archive-revoked') {
        const archivedIds: string[] = []
        devices = devices.map((d) => {
          if (d.status === 'revoked' && !d.archived) {
            archivedIds.push(d.deviceId)
            return { ...d, archived: true, archivedAtMs: Date.now() }
          }
          return d
        })
        auditCount += 1
        return new Response(
          JSON.stringify({
            ok: true,
            archivedCount: archivedIds.length,
            archivedDeviceIds: archivedIds,
            auditEntryCount: auditCount
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      return new Response(JSON.stringify({ ok: false, code: 'NOT_FOUND' }), { status: 404 })
    })

    const container = mount(
      createElement(UnifiedDeviceManager, {
        pageSize: 25,
        authOverride: {
          endpointUrl: 'http://127.0.0.1:18842',
          accessToken: 'tok_synth',
          clockOffsetMs: 0
        },
        serverLabelOverride: {
          displayName: '当前同源服务器 (hub-152-lab)',
          endpointUrl: 'http://127.0.0.1:18842',
          hubId: 'hub-152-lab'
        }
      })
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // All 24 rows rendered on page 1 (ZERO .slice(0, 6) truncation!)
    const rows = findAll(container, (n) => (n.getAttribute('data-testid') ?? '').startsWith('udm-device-row-'))
    expect(rows).toHaveLength(24)
    expect(container.textContent).toContain('共 24 台设备')
    expect(container.textContent).toContain('显示 24 / 24 台')

    // Current device has NO remote revoke button (only logout)
    expect(
      findAll(container, (n) => n.getAttribute('data-testid') === 'udm-revoke-btn-dev_synth_01')
    ).toHaveLength(0)
    expect(
      findAll(container, (n) => n.getAttribute('data-testid') === 'udm-logout-current-dev_synth_01')
    ).toHaveLength(1)
    // Remote online device HAS safe remote revoke button
    expect(
      findAll(container, (n) => n.getAttribute('data-testid') === 'udm-revoke-btn-dev_synth_02')
    ).toHaveLength(1)

    // Archive all 6 revoked devices -> visible count drops from 24 to 18, audit entries NEVER decrease!
    const archiveBtn = findAll(
      container,
      (n) => n.getAttribute('data-testid') === 'udm-archive-revoked-btn'
    )[0]
    expect(archiveBtn).toBeDefined()
    await act(async () => {
      if (archiveBtn) clickNode(archiveBtn)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const rowsAfterArchive = findAll(container, (n) =>
      (n.getAttribute('data-testid') ?? '').startsWith('udm-device-row-')
    )
    expect(rowsAfterArchive).toHaveLength(18)
    expect(container.textContent).toContain('安全审计留存 31 条')
    expect(fetchSpy).toHaveBeenCalled()
  })
})
