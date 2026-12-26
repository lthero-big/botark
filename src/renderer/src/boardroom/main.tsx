import '@/styles/globals.css'
import '@fontsource-variable/inter'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BoardroomPrototypeApp } from './BoardroomPrototypeApp'
import { selectConversation, setMobileTab } from './boardroomStore'
import { createInitialBoardroomState } from './mockData'
import type { MobileNavTab } from './types'

function resolveInitialProps() {
  const params = new URLSearchParams(window.location.search)
  let state = createInitialBoardroomState()

  const conv = params.get('conv')
  if (conv) {
    state = selectConversation(state, conv)
  }

  const tab = params.get('tab') as MobileNavTab | null
  if (tab === 'chats' || tab === 'contacts' || tab === 'progress') {
    state = setMobileTab(state, tab)
  }

  const screen = params.get('screen')
  if (screen === 'list' || screen === 'chat') {
    state = { ...state, mobileScreen: screen }
  }

  const branch = params.get('branch')
  if (branch && state.branchesById[branch]) {
    state = { ...state, activeBranchId: branch }
  }

  const brief = params.get('brief')
  if (brief && state.decisionBriefs[brief]) {
    state = { ...state, activeDecisionBriefId: brief }
  }

  if (params.get('sheet') === 'open') {
    state = { ...state, handoffSheetOpen: true }
  }

  const theme = params.get('theme') === 'dark' ? 'dark' : 'light'
  const previewMode = params.get('preview') === 'mobile' ? 'mobile-frame' : 'responsive'
  document.documentElement.dataset.theme = theme

  return { initialState: state, initialTheme: theme as 'light' | 'dark', initialPreviewMode: previewMode as 'responsive' | 'mobile-frame' }
}

const root = document.getElementById('root')
if (root) {
  const initialProps = resolveInitialProps()
  createRoot(root).render(
    <StrictMode>
      <BoardroomPrototypeApp {...initialProps} />
    </StrictMode>
  )
}
