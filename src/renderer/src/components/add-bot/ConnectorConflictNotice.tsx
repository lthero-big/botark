import { useEffect, useRef } from 'react'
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
  const address = connectorValue(conflict.current, 'baseUrl') || connectorValue(conflict.current, 'gatewayUrl') ||
    connectorValue(conflict.current, 'region')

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
      {conflict.key === 'rotated' && (
        <p data-testid="connector-conflict-key">
          {desktopCopy('另一台设备已更换密钥。保留我的会用你刚输入的密钥替换它。', 'Another device replaced the key. Keeping yours replaces it with the key you just entered.')}
        </p>
      )}
      {conflict.key === 'endpoint' && (
        <p data-testid="connector-conflict-key" className="break-words">
          {desktopCopy('另一台设备改了连接地址。请确认你刚输入的密钥可以用于：{0}', 'Another device changed the address. Check that the key you just entered is meant for: {0}', [valueText(address)])}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy} data-testid="connector-conflict-use-cloud" onClick={onUseCloud}>
          {desktopCopy('使用云端的', 'Use the server’s')}
        </Button>
        <Button type="button" size="sm" disabled={busy} data-testid="connector-conflict-keep-mine" onClick={onKeepMine}>
          {desktopCopy('保留我的', 'Keep mine')}
        </Button>
      </div>
    </div>
  )
}
