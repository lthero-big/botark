import { PanelLeft } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'

/** On a phone the sidebar is a drawer, and this is how a page opens it. */
export function OpenSidebarButton() {
  const t = useT()
  return (
    <IconButton
      label={t('Expand sidebar')}
      round
      data-testid="open-sidebar-btn"
      className="md:hidden"
      onClick={() => useBotStore.setState({ sidebarCollapsed: false })}
    >
      <PanelLeft />
    </IconButton>
  )
}
