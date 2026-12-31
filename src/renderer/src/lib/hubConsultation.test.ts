import { describe, expect, it } from 'vitest'
import { parseHubConsultation } from './hubConsultation'

const exchange = (overrides: Record<string, unknown> = {}) => ({
  targetDisplayName: 'Gemini Main',
  targetAccountAlias: 'work',
  collabRunId: 'run-1',
  status: 'completed',
  rawResponse: 'MARKER',
  ...overrides
})
const parse = (summary: Record<string, unknown>) =>
  parseHubConsultation({
    autonomousFriendCollaboration: { orchestratedBy: 'botark_hub', nativeMcpToolCall: false, ...summary }
  })

describe('parseHubConsultation', () => {
  it('only labels turns the Hub explicitly says it orchestrated', () => {
    const friendDmExchanges = [exchange()]
    expect(parseHubConsultation(undefined)).toBeNull()
    expect(parseHubConsultation({ autonomousFriendCollaboration: 'x' })).toBeNull()
    expect(parse({ friendDmExchanges, nativeMcpToolCall: true })).toBeNull()
    expect(parse({ friendDmExchanges, nativeMcpToolCall: undefined })).toBeNull()
    expect(parse({ friendDmExchanges, orchestratedBy: undefined })).toBeNull()
    expect(parse({ friendDmExchanges: [null, 1], rejectedTargets: 'x' })).toBeNull()
    expect(parse({ friendDmExchanges })?.items).toEqual([
      { key: 'exchange-0', name: 'Gemini Main', answered: true, label: '已回复', reply: 'MARKER', collabRunId: 'run-1' }
    ])
  })

  it('reports an unknown result from its code, never as an answer or a plain failure', () => {
    for (const status of ['completed', 'failed', 'timeout', 'node_offline', 'revoked_cancelled']) {
      const item = parse({ friendDmExchanges: [exchange({ status, errorCode: 'CONSULT_RESULT_UNKNOWN' })] })!.items[0]!
      expect(item).toMatchObject({ answered: false, label: '结果未知' })
      expect(item.detail).toContain('为避免重复发送')
      expect(item.reply).toBeUndefined()
    }
  })

  it.each([
    ['node_offline', undefined, '离线'],
    ['timeout', undefined, '超时'],
    ['revoked_cancelled', 'COLLAB_PERMISSION_REVOKED', '授权已撤销'],
    ['cancelled', undefined, '已取消'],
    ['failed', 'UPSTREAM_HTTP_429', '请求受限'],
    ['failed', 'SOMETHING_NEW', '咨询失败']
  ])('explains %s / %s without showing the raw code', (status, errorCode, label) => {
    const item = parse({ friendDmExchanges: [exchange({ status, errorCode })] })!.items[0]!
    expect(item).toMatchObject({ answered: false, label })
    if (errorCode) expect(JSON.stringify(item)).not.toContain(errorCode)
  })

  it('says nothing was sent when every target was refused', () => {
    const parsed = parse({
      friendDmExchanges: [],
      rejectedTargets: [
        { target: 'Dot', errorCode: 'TARGET_NO_ISOLATED_SESSION' },
        { errorCode: 'ATTACHMENT_UNAUTHORIZED' }
      ]
    })!
    expect(parsed.contacted).toBe(false)
    expect(parsed.items.map((i) => [i.name, i.label])).toEqual([
      ['Dot', '不支持代为咨询'],
      ['目标 Bot', '附件未授权']
    ])
  })

  it('adds the account alias only when two targets share a name', () => {
    const names = parse({
      friendDmExchanges: [exchange(), exchange({ targetAccountAlias: 'home' }), exchange({ targetDisplayName: 'Muse' })]
    })!.items.map((i) => i.name)
    expect(names).toEqual(['Gemini Main（work）', 'Gemini Main（home）', 'Muse'])
  })

  it('adds a cause to an unknown result only when there is one', () => {
    const detail = (status?: string) =>
      parse({ friendDmExchanges: [exchange({ status, errorCode: 'CONSULT_RESULT_UNKNOWN' })] })!.items[0]!.detail
    for (const status of ['completed', 'failed', undefined]) expect(detail(status)).toMatch(/^请求可能已送达/)
    expect(detail('timeout')).toMatch(/^等待回复超时。请求可能已送达/)
  })

  it.each([
    ['TARGET_LIMIT_EXCEEDED', '未咨询'],
    ['TARGET_NOT_REQUESTED', '未咨询'],
    ['TARGET_UNCLEAR', '未咨询'],
    ['PRIOR_TARGET_UNAVAILABLE', '未改发'],
    ['DIRECT_DM_ONLY', '不支持代为咨询'],
    ['DELEGATION_DISABLED', '未开启自动协作'],
    ['PROVIDER_AUTH_EXPIRED', '需要重新登录'],
    ['CONNECTOR_LOGIN_REQUIRED', '需要重新登录'],
    ['CONNECTOR_ERROR', '连接异常'],
    ['EXECUTION_NODE_OFFLINE', '离线'],
    ['NODE_HEARTBEAT_TIMEOUT', '离线'],
    ['EXECUTION_NODE_DEGRADED', '节点异常'],
    ['SOMETHING_NEW', '未发送']
  ])('tells refusal %s apart', (errorCode, label) => {
    const item = parse({ rejectedTargets: [{ target: 'Dot', errorCode }] })!.items[0]!
    expect(item.label).toBe(label)
    expect(JSON.stringify(item)).not.toContain(errorCode)
  })

  it('shows the alias when an answered and a refused target share a name', () => {
    const parsed = parse({
      friendDmExchanges: [
        exchange(),
        exchange({ targetDisplayName: 'Muse', status: 'failed', errorCode: 'CONSULT_RESULT_UNKNOWN' })
      ],
      rejectedTargets: [{ target: 'Gemini Main', errorCode: 'DELEGATION_DISABLED' }]
    })!
    expect(parsed.contacted).toBe(true)
    expect(parsed.items.map((i) => [i.name, i.label])).toEqual([
      ['Gemini Main（work）', '已回复'],
      ['Muse', '结果未知'],
      ['Gemini Main', '未开启自动协作']
    ])
  })
})
