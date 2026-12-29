import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import {
  connectorValue,
  type ConnectorChanges,
  type ConnectorConflict,
  type ConnectorField,
  type ConnectorValue
} from '@/services/connectorConfigSave'

function fieldLabel(field: ConnectorField): string {
  switch (field) {
    case 'name': return desktopCopy('名称', 'Name')
    case 'baseUrl':
    case 'gatewayUrl': return desktopCopy('连接地址', 'Address')
    case 'region': return desktopCopy('区域', 'Region')
    case 'model': return desktopCopy('模型', 'Model')
    case 'systemInstruction': return desktopCopy('系统提示词', 'System instruction')
    case 'temperature': return desktopCopy('温度', 'Temperature')
    case 'enableSearchGrounding': return desktopCopy('Google 搜索', 'Google Search')
    case 'showThinking': return desktopCopy('显示思考摘要', 'Thought summaries')
    case 'thinkingLevel': return desktopCopy('思考强度', 'Thinking level')
  }
}

function valueText(value: ConnectorValue | undefined): string {
  if (typeof value === 'boolean') return value ? desktopCopy('开', 'On') : desktopCopy('关', 'Off')
  return value === undefined || value === null || value === ''
    ? desktopCopy('未设置', 'Not set')
    : String(value)
}

/** Shows both sides of a configuration conflict. Never shows a key or its fingerprint. */
export function ConnectorConflictNotice({ conflict, changes, busy, onKeepMine, onUseCloud }: {
  conflict: ConnectorConflict
  changes: ConnectorChanges
  busy: boolean
  onKeepMine: () => void
  onUseCloud: () => void
}) {
  useDesktopLocale()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.scrollIntoView?.({ block: 'nearest' }), [])

  const endpointItems = (conflict.keyEndpointFields ?? []).map((field) => {
    const cloudValue = connectorValue(conflict.current, field)
    const hasLocalOverride = changes[field] !== undefined
    const targetValue = hasLocalOverride ? changes[field] : cloudValue
    return { field, cloudValue, targetValue, hasLocalOverride }
  })
  const requiresEndpointConfirm = endpointItems.length > 0
  // Confirmation binds to the exact connector version and target endpoints; any switch or newer address resets it.
  const endpointConfirmKey = requiresEndpointConfirm
    ? JSON.stringify([
        conflict.current.connectorId,
        conflict.current.configVersion ?? null,
        endpointItems.map(({ field, cloudValue, targetValue }) => [field, cloudValue, targetValue])
      ])
    : ''
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null)
  const endpointConfirmed = requiresEndpointConfirm && confirmedKey === endpointConfirmKey
  const targetSummary = endpointItems
    .map(({ field, targetValue }) =>
      endpointItems.length > 1
        ? `${fieldLabel(field)}: ${valueText(targetValue)}`
        : valueText(targetValue)
    )
    .join(' / ')

  return (
    <div
      ref={ref}
      role="alert"
      data-testid="connector-save-conflict"
      className="space-y-2 rounded-xl border border-line-strong bg-canvas px-3 py-2.5 text-[12px] text-ink-secondary"
    >
      <p className="font-medium text-ink">
        {desktopCopy('还没有保存：另一台设备刚刚改了同样的内容。', 'Not saved yet: another device just changed the same settings.')}
      </p>
      {conflict.fields.map((field) => (
        <div key={field} data-testid={`connector-conflict-${field}`} className="space-y-1">
          <p className="text-ink">{fieldLabel(field)}</p>
          <dl className="grid grid-cols-2 gap-2">
            {[
              [desktopCopy('云端', 'On the server'), connectorValue(conflict.current, field)] as const,
              [desktopCopy('我的', 'Mine'), changes[field]] as const
            ].map(([label, value]) => (
              <div key={label} className="min-w-0 rounded-lg border border-line bg-surface px-2 py-1.5">
                <dt className="text-[11px] text-ink-muted">{label}</dt>
                <dd className="max-h-32 overflow-y-auto break-words whitespace-pre-wrap text-ink">{valueText(value)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
      {(conflict.keyRotated || requiresEndpointConfirm) && (
        <div data-testid="connector-conflict-key" className="space-y-2">
          {conflict.keyRotated && (
            <p data-testid="connector-conflict-key-rotated">
              {desktopCopy(
                '另一台设备已更换密钥。保留我的会用你刚输入的密钥替换它。',
                'Another device replaced the key. Keeping yours replaces it with the key you just entered.'
              )}
            </p>
          )}
          {requiresEndpointConfirm && (
            <div
              data-testid="connector-conflict-endpoint"
              className="space-y-1.5 rounded-lg border border-status-error/30 bg-status-error/8 px-2.5 py-2 text-ink"
            >
              {endpointItems.map(({ field, cloudValue, targetValue, hasLocalOverride }) => (
                <p key={field} className="break-words">
                  {hasLocalOverride
                    ? desktopCopy(
                        '另一台设备已将{0}改为：{1}。如点击「保留我的」，将覆盖为你的{0}并将新密钥绑定并发送到：{2}；如点击「使用云端的」，将采用云端配置且不会发送你刚输入的密钥。',
                        'Another device changed {0} to: {1}. Keeping yours overwrites it and binds your new key to: {2}. Choosing the server’s keeps the server’s settings without sending your key.',
                        [fieldLabel(field), valueText(cloudValue), valueText(targetValue)]
                      )
                    : desktopCopy(
                        '另一台设备已更改{0}，云端最新{0}为：{1}。如点击「保留我的」，你刚输入的密钥将绑定并发送到该地址：{2}。',
                        'Another device changed {0}. The latest server {0} is: {1}. Keeping yours binds and sends the key you just entered to: {2}.',
                        [fieldLabel(field), valueText(cloudValue), valueText(targetValue)]
                      )}
                </p>
              ))}
              <label className="flex cursor-pointer items-start gap-2 pt-0.5 text-[11.5px] font-medium text-ink">
                <input
                  type="checkbox"
                  checked={endpointConfirmed}
                  disabled={busy}
                  data-testid="connector-conflict-endpoint-confirm"
                  onChange={(e) => setConfirmedKey(e.target.checked ? endpointConfirmKey : null)}
                  className="mt-0.5 shrink-0"
                />
                <span className="break-words">
                  {desktopCopy(
                    '我已核对目标连接地址（{0}），确认将新密钥保存到该地址',
                    'I verified the target address ({0}) and confirm saving my new key to it',
                    [targetSummary]
                  )}
                </span>
              </label>
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy} data-testid="connector-conflict-use-cloud" onClick={onUseCloud}>
          {desktopCopy('使用云端的', 'Use the server’s')}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || (requiresEndpointConfirm && !endpointConfirmed)}
          data-testid="connector-conflict-keep-mine"
          onClick={() => {
            if (requiresEndpointConfirm && !endpointConfirmed) return
            onKeepMine()
          }}
        >
          {desktopCopy('保留我的', 'Keep mine')}
        </Button>
      </div>
    </div>
  )
}
