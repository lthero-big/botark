import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltInAdapters } from '@adapters/index'
import { clickNode, findByTestId, testDoc } from '@/components/chat/_stage4aTestDom'
import { HubGeminiConfigSection } from '@/components/gemini/GeminiInfoSections'
import { ACCOUNT, HUB, SCOPE, createTestHub } from '@/services/_botSettingsTestHub'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { WebCloudConnectorStep } from './CloudConnectorPanel'

registerBuiltInAdapters()

const BOT = 'bot-c'
const route = { hubId: HUB, providerId: 'gemini' as const, accountId: ACCOUNT, botId: BOT }
let root: Root | undefined
let container: ReturnType<typeof testDoc.createElement>

type Config = Record<string, unknown>
interface Patch { alias?: string; displayName?: string; secret?: { apiKey: string }; config?: Config; expectedConfigVersion?: number }

/** One Gemini connector, following `update_config` in `rust/botark-hub/src/connectors.rs`. Synthetic. */
async function setup() {
  const base = await createTestHub({ desktop: false, directory: { locality: 'cloud_bot', providerId: 'gemini', displayName: 'Cloud' } })
  const otherRequests = globalThis.fetch
  let connector = {
    id: 'c1', connectorId: 'c1', providerId: 'gemini', accountId: ACCOUNT, botId: BOT, alias: 'Cloud', state: 'ready',
    hasCredential: true, keyFingerprint: 'fp-old', configVersion: 5, updatedAtMs: 1,
    config: { baseUrl: 'https://one.invalid', model: 'm1', systemInstruction: 'Old', temperature: 0.5 } as Config
  }
  const other = { ...connector, id: 'c2', connectorId: 'c2', botId: 'bot-d', alias: 'Other', config: { ...connector.config, model: 'm2' } }
  const patches: Patch[] = []
  const modelRequests: { url: string; body: Record<string, unknown> }[] = []
  let modelGate: Promise<void> | undefined
  const apply = ({ alias, secret, config }: Patch) => {
    connector = {
      ...connector, configVersion: connector.configVersion + 1, updatedAtMs: connector.updatedAtMs + 1,
      ...(alias ? { alias } : {}), ...(secret ? { keyFingerprint: 'fp-' + secret.apiKey.length } : {}),
      config: { ...connector.config, ...config }
    }
  }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (init.method === 'PATCH' && String(url).endsWith('/connectors/c1/config')) {
      const body = JSON.parse(String(init.body)) as Patch
      patches.push(body)
      if (body.expectedConfigVersion !== undefined && body.expectedConfigVersion !== connector.configVersion) {
        return Response.json({ code: 'VERSION_CONFLICT', message: 'stale' }, { status: 409 })
      }
      apply(body)
      return Response.json({ connector })
    }
    if (/\/connectors(\?|$)/.test(String(url))) return Response.json({ connectors: [connector, other] })
    if (init.method === 'POST' && String(url).endsWith('/models')) {
      modelRequests.push({ url: String(url), body: JSON.parse(String(init.body)) })
      await modelGate
      return Response.json({ ok: true, providerId: 'gemini', baseUrl: 'https://one.invalid', modelListMode: 'dynamic', fetchedAtMs: 1,
        models: [{ id: 'first', label: 'First' }] })
    }
    return otherRequests(url, init)
  })
  const bot = { ...base.item, route, routeKey: `${HUB}::gemini::${ACCOUNT}::${BOT}`, executionNodeId: undefined, configVersion: 5 }
  useHubConnectionStore.setState((s) => ({
    notice: null, syncActiveHub: async () => {},
    scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, bots: [bot] } }
  }))
  return {
    patches, modelRequests, elsewhere: apply,
    /** Hold back the model list until the returned function is called. */
    holdModels() {
      let release = () => {}
      modelGate = new Promise((resolve) => { release = resolve })
      return release
    },
    get connector() { return connector }
  }
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const get = (id: string) => findByTestId(container, id)
const has = (id: string) => Boolean(get(id))
/** The fake DOM does not turn input events into React changes, so handlers are called directly. */
type Props = Record<string, never> & { value?: unknown; onChange: (e: unknown) => void; onKeyUp: () => void; onSubmit?: (e: unknown) => void }
function propsOf(node: unknown): Props {
  const record = node as Record<string, Props>
  return record[Object.keys(record).find((k) => k.startsWith('__reactProps$')) ?? ''] ?? ({} as Props)
}
const type = (id: string, value: string) => act(async () => propsOf(get(id)).onChange({ target: { value } }))
async function click(id: string) {
  expect(has(id), id).toBe(true)
  await act(async () => clickNode(get(id)))
  await settle()
}
async function mount(element: ReturnType<typeof createElement>) {
  container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  root = createRoot(container as unknown as Element)
  await act(async () => root!.render(element))
  await settle()
}
const valueOf = (id: string) => propsOf(get(id)).value

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the cloud Bot form', () => {
  const NAME = 'connector-display-name-gemini'
  const KEY = 'connector-api-key-gemini'
  async function submit() {
    let node = get('submit-cloud-connector-gemini') as { parentNode?: unknown } | undefined
    while (node && !propsOf(node).onSubmit) node = node.parentNode as typeof node
    await act(async () => propsOf(node).onSubmit!({ preventDefault() {} }))
    await settle()
  }
  async function open() {
    const hub = await setup()
    await mount(createElement(WebCloudConnectorStep, { platformId: 'gemini', onSuccess: () => {} }))
    await click('edit-connector-btn-c1')
    return hub
  }

  it('sends only the changed field, and nothing when nothing changed', async () => {
    const hub = await open()
    await submit()
    expect(hub.patches).toEqual([])
    await type(NAME, 'Renamed')
    await submit()
    expect(hub.patches).toEqual([{ displayName: 'Renamed', alias: 'Renamed', expectedConfigVersion: 5 }])
  })

  it('keeps what another device changed in other fields', async () => {
    const hub = await open()
    hub.elsewhere({ config: { systemInstruction: 'Theirs' } })
    await type(NAME, 'Renamed')
    await submit()
    expect(has('connector-save-conflict')).toBe(false)
    expect(hub.connector).toMatchObject({ alias: 'Renamed', config: { systemInstruction: 'Theirs' } })
    expect(useHubConnectionStore.getState().notice).toBeNull()
  })

  it.each([['keep-mine', 'Mine'], ['use-cloud', 'Theirs']])('shows both names and does as told: %s', async (choice, expected) => {
    const hub = await open()
    hub.elsewhere({ alias: 'Theirs' })
    await type(NAME, 'Mine')
    await submit()
    const text = get('connector-conflict-name')!.textContent
    expect(text).toContain('Theirs')
    expect(text).toContain('Mine')
    expect(hub.connector.alias).toBe('Theirs')
    // The optimistic name is taken back, and no error is shown on top of the question.
    expect(useHubConnectionStore.getState().scopedData[SCOPE]!.bots[0]!.displayName).toBe('Cloud')
    expect(useHubConnectionStore.getState().notice).toBeNull()
    await click(`connector-conflict-${choice}`)
    expect(has('connector-save-conflict')).toBe(false)
    expect(hub.connector.alias).toBe(expected)
    expect(valueOf(NAME)).toBe(expected)
  })

  it('loading models from the list keeps the saved model, and uses nothing typed for another Bot', async () => {
    const hub = await open()
    await click('edit-connector-btn-c2')
    await type(KEY, 'typed-for-other')
    await type('gemini-base-url-input', 'https://typed-for-other.invalid')
    await click('refresh-models-btn-c1')
    expect(hub.modelRequests).toHaveLength(1)
    expect(JSON.stringify(hub.modelRequests)).not.toContain('typed-for-other')
    await type(NAME, 'Renamed')
    await submit()
    expect(hub.patches).toHaveLength(1)
    expect(hub.patches[0]!.config).not.toHaveProperty('model')
    expect(hub.connector).toMatchObject({ alias: 'Renamed', config: { model: 'm1' } })
  })

  it('loading models as the first step on the page keeps the saved model, too', async () => {
    const hub = await setup()
    await mount(createElement(WebCloudConnectorStep, { platformId: 'gemini', onSuccess: () => {} }))
    await click('refresh-models-btn-c1')
    await type(NAME, 'Renamed')
    await submit()
    expect(hub.patches).toHaveLength(1)
    expect(hub.patches[0]!.config).not.toHaveProperty('model')
    expect(hub.connector.config.model).toBe('m1')
  })

  it('a model list that arrives after another Bot was opened is not put into its form', async () => {
    const hub = await open()
    const release = hub.holdModels()
    await click('refresh-models-btn-c2')
    await click('edit-connector-btn-c1')
    release()
    await settle()
    expect(container.textContent).not.toContain('已从上游实时拉取')
    await type(NAME, 'Renamed')
    await submit()
    expect(hub.patches).toEqual([{ displayName: 'Renamed', alias: 'Renamed', expectedConfigVersion: 5 }])
  })

  it('asks before replacing a key that was replaced elsewhere, without showing either', async () => {
    const hub = await open()
    hub.elsewhere({ secret: { apiKey: 'their-synthetic-key' } })
    await type(KEY, 'my-synthetic-key')
    await submit()
    expect(has('connector-conflict-key')).toBe(true)
    const shown = get('connector-save-conflict')!.textContent
    expect(shown).not.toContain('synthetic-key')
    expect(shown).not.toContain('fp-')
    expect(hub.connector.keyFingerprint).toBe('fp-19')
    await click('connector-conflict-use-cloud')
    expect(hub.connector.keyFingerprint).toBe('fp-19')
    expect(valueOf(KEY)).toBe('')
  })
})

describe('the settings beside a chat', () => {
  const PROMPT = 'inspector-gemini-system-prompt-c1'
  const SAVE = 'inspector-gemini-save-prompt-c1'
  const TEMPERATURE = 'inspector-provider-temperature-c1'
  async function open() {
    const hub = await setup()
    await mount(createElement(HubGeminiConfigSection, { providerId: 'gemini', botId: BOT, accountId: ACCOUNT }))
    return hub
  }
  /** The full list read again, as after any change on another device. */
  const deliver = (hub: Awaited<ReturnType<typeof open>>) => act(async () => {
    const copy = { ...hub.connector, configReadVersion: hub.connector.configVersion }
    useHubConnectionStore.setState((s) => ({
      scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, connectors: [copy as never] } }
    }))
  })

  it('a refresh keeps unsaved input and what it was based on', async () => {
    const hub = await open()
    await type(PROMPT, 'Mine')
    hub.elsewhere({ config: { systemInstruction: 'Theirs' } })
    await deliver(hub)
    expect(valueOf(PROMPT)).toBe('Mine')
    await click(SAVE)
    expect(has('connector-conflict-systemInstruction')).toBe(true)
    expect(hub.connector.config.systemInstruction).toBe('Theirs')
    await click('connector-conflict-keep-mine')
    expect(hub.connector.config.systemInstruction).toBe('Mine')
  })

  it('without input it follows the Hub, and taking the cloud side drops mine', async () => {
    const hub = await open()
    hub.elsewhere({ config: { systemInstruction: 'Second' } })
    await deliver(hub)
    expect(valueOf(PROMPT)).toBe('Second')
    await type(PROMPT, 'Mine')
    hub.elsewhere({ config: { systemInstruction: 'Third' } })
    await click(SAVE)
    await click('connector-conflict-use-cloud')
    expect(valueOf(PROMPT)).toBe('Third')
    expect(hub.patches).toHaveLength(1)
  })

  it('a live event without the prompt cannot lead to overwriting it', async () => {
    const hub = await open()
    await deliver(hub)
    hub.elsewhere({ config: { systemInstruction: 'Theirs' } })
    await act(async () => useHubConnectionStore.getState().applyLiveWsEventForTest(HUB, ACCOUNT, {
      conversationId: '__hub__', opaqueCursor: '',
      event: { eventId: 'e6', conversationId: '__hub__', visibleSeq: 6, type: 'bot.updated', actorId: 'owner', occurredAtMs: Date.now(),
        payload: { hubId: HUB, route, routeKey: `${HUB}::gemini::${ACCOUNT}::${BOT}`, connectorId: 'c1',
          configSeq: 6, configVersion: 6, entityVersion: 6, displayName: 'Cloud', hasSystemInstruction: true } }
    }))
    expect(useHubConnectionStore.getState().scopedData[SCOPE]!.connectors![0]).toMatchObject({ configVersion: 6, configReadVersion: 5 })
    await type(PROMPT, 'Mine')
    await click(SAVE)
    expect(has('connector-conflict-systemInstruction')).toBe(true)
    expect(hub.connector.config.systemInstruction).toBe('Theirs')
  })

  it('passing over the temperature with the keyboard saves nothing', async () => {
    const hub = await open()
    await act(async () => propsOf(get(TEMPERATURE)).onKeyUp())
    expect(hub.patches).toEqual([])
    await type(TEMPERATURE, '0.7')
    await act(async () => propsOf(get(TEMPERATURE)).onKeyUp())
    await settle()
    expect(hub.patches).toEqual([{ config: { temperature: 0.7 }, expectedConfigVersion: 5 }])
  })
})
