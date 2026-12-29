import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { clickNode, findByTestId, testDoc } from '@/components/chat/_stage4aTestDom'
import { useBotStore } from '@/store/botStore'
import { AppShell } from './AppShell'
import { OpenSidebarButton } from './OpenSidebarButton'

afterEach(() => vi.unstubAllGlobals())

async function renderShell(narrow: boolean) {
  window.matchMedia = (() => ({ matches: narrow, addEventListener() {}, removeEventListener() {} })) as never
  useBotStore.setState({ sidebarCollapsed: false })
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  const show = (pageKey: string) => act(async () => root.render(createElement(AppShell, {
    pageKey, asideOpen: false, aside: null, sidebar: null, main: createElement(OpenSidebarButton)
  })))
  await show('canvas')
  return { container, show, end: () => act(async () => root.unmount()) }
}
const collapsed = () => useBotStore.getState().sidebarCollapsed

it('on a phone a page can open the Bot list, which closes when another page opens', async () => {
  const { container, show, end } = await renderShell(true)
  expect(collapsed()).toBe(true)
  await clickNode(findByTestId(container, 'open-sidebar-btn')!)
  expect(collapsed()).toBe(false)
  await show('canvas')
  expect(collapsed()).toBe(false)
  await show('settings')
  expect(collapsed()).toBe(true)
  await end()
})

it('on a wide window the sidebar stays open when the page changes', async () => {
  const { show, end } = await renderShell(false)
  await show('settings')
  expect(collapsed()).toBe(false)
  await end()
})
