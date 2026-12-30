import type { FriendDmExchangeRecord } from '@shared/hub/friendCollab'

export interface HubConsultationItem {
  readonly key: string
  readonly name: string
  readonly answered: boolean
  /** Short outcome, e.g. `结果未知`. */
  readonly label: string
  /** One plain sentence for the expanded view when there is no reply to show. */
  readonly detail?: string
  readonly reply?: string
  readonly collabRunId?: string
}

export interface HubConsultation {
  /** False when every target was refused before anything was sent. */
  readonly contacted: boolean
  readonly items: readonly HubConsultationItem[]
}

type Outcome = Pick<HubConsultationItem, 'label' | 'detail'>

const RESULT_UNKNOWN = 'CONSULT_RESULT_UNKNOWN'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function statusCause(status: string | undefined): Outcome {
  switch (status) {
    case 'node_offline':
      return { label: '离线', detail: '执行设备已离线。' }
    case 'timeout':
      return { label: '超时', detail: '等待回复超时。' }
    case 'revoked_cancelled':
      return { label: '授权已撤销', detail: '咨询期间授权已撤销。' }
    case 'cancelled':
      return { label: '已取消', detail: '咨询已取消。' }
    default:
      return { label: '咨询失败', detail: '对方没有完成这次咨询。' }
  }
}

function exchangeFailure(status: string | undefined, code: string | undefined): Outcome {
  if (code === RESULT_UNKNOWN) {
    const cause = status === 'failed' ? '' : statusCause(status).detail
    return {
      label: '结果未知',
      detail: `${cause}请求可能已送达，但没有收到明确结果。Hub 没有重复发送，需要时请发一条新消息重新询问。`
    }
  }
  switch (code) {
    case 'UPSTREAM_HTTP_429':
      return { label: '请求受限', detail: '对方平台限制了请求频率或额度，请稍后再问。' }
    case 'UPSTREAM_HTTP_401':
    case 'UPSTREAM_HTTP_403':
      return { label: '平台拒绝访问', detail: '对方平台拒绝了请求，请检查该 Bot 的账号连接。' }
    default:
      return statusCause(status)
  }
}

function rejection(code: string | undefined): Outcome {
  switch (code) {
    case 'TARGET_NOT_AUTHORIZED':
      return { label: '未授权', detail: '不在当前已授权的好友中，没有发送请求。' }
    case 'BOT_REVOKED':
    case 'CONNECTOR_REVOKED':
    case 'COLLAB_PERMISSION_REVOKED':
      return { label: '授权已撤销', detail: '该 Bot 已停用或撤权，没有发送请求。' }
    case 'TARGET_NO_ISOLATED_SESSION':
      return { label: '不支持代为咨询', detail: '该 Bot 无法使用独立会话，没有发送请求。' }
    case 'ATTACHMENT_UNAUTHORIZED':
      return { label: '附件未授权', detail: '附件没有转发授权，没有发送请求。' }
    case 'NODE_OFFLINE':
      return { label: '离线', detail: '执行设备离线，没有发送请求。' }
    default:
      return { label: '未发送', detail: '暂时无法咨询，没有发送请求。' }
  }
}

/**
 * Reads the consultation that the Hub ran for a direct-message reply.
 *
 * Returns null unless the Hub states that it orchestrated the turn and that the model made no
 * native tool call, so nothing else can be labelled as a Hub consultation.
 */
export function parseHubConsultation(
  metadata: Readonly<Record<string, unknown>> | undefined
): HubConsultation | null {
  const raw = metadata?.['autonomousFriendCollaboration']
  if (!isRecord(raw) || raw['orchestratedBy'] !== 'botark_hub' || raw['nativeMcpToolCall'] !== false) {
    return null
  }
  const list = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : [])
  const exchanges = list(raw['friendDmExchanges']) as Array<
    Partial<FriendDmExchangeRecord> & Record<string, unknown>
  >
  const names = exchanges.map((ex) => text(ex.targetDisplayName) ?? '未命名 Bot')

  const items: HubConsultationItem[] = exchanges.map((ex, index) => {
    const name = names[index]!
    const alias = text(ex.targetAccountAlias)
    const isDuplicate = names.filter((n) => n === name).length > 1
    const answered = ex.status === 'completed' && !text(ex.errorCode)
    const reply = answered ? text(ex.rawResponse) : undefined
    return {
      key: `exchange-${index}`,
      name: isDuplicate && alias ? `${name}（${alias}）` : name,
      answered,
      ...(answered
        ? { label: '已回复', ...(reply ? { reply } : { detail: '没有可显示的文字回复。' }) }
        : exchangeFailure(text(ex.status), text(ex.errorCode))),
      ...(text(ex.collabRunId) ? { collabRunId: text(ex.collabRunId) } : {})
    }
  })
  list(raw['rejectedTargets']).forEach((target, index) => {
    items.push({
      key: `rejected-${index}`,
      name: text(target['target']) ?? '目标 Bot',
      answered: false,
      ...rejection(text(target['errorCode']))
    })
  })
  return items.length > 0 ? { contacted: exchanges.length > 0, items } : null
}
