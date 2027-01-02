import { cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The page as it is, on a saved answer: only its data and the message list around the answers are stand-ins.
const page = vi.hoisted(() => ({ served: '', mixedCase: false, modelAllowed: true, policy: { requireTee: true, teeLevel: 'private' } as object, candidates: [] as object[], answers: [] as unknown[], sent: null as null | ((options: object) => { body: { peerId: string | null; teeLevel?: string } }), regenerate: () => {}, level: undefined as string | undefined, dearer: null as object | null, badged: null as object | null, picks: new Map<string, { checked: boolean; text: () => string; select: () => void }>(), stored: {} as Record<string, unknown>, loading: '', drawer: null as object | null, details: null as unknown, buttons: [] as Array<{ children?: unknown; disabled?: boolean; onClick?: () => void }>, preview: null as null | { queryKey: unknown[]; queryFn: () => unknown } }))
vi.mock('../app/context', () => ({ useConsole: () => ({ workspace: { id: 'w' }, viewer: {}, me: { member: { id: 'm' } } }) }))
vi.mock('../lib/nav', () => ({ isOrgAdmin: () => false, isWorkspaceAdmin: () => false, canOpen: () => false, panelPath: () => '', linkHandler: () => () => {} }))
vi.mock('../lib/queries', async (original) => ({ ...await original<object>(), useModels: () => ({ isLoading: false, data: [{ id: 'example-model', name: 'Example Model', aliases: [] }] }), useWallet: () => ({}) }))
vi.mock('../lib/mutations', () => ({ useConsoleMutation: () => ({ mutate: () => {} }) }))
vi.mock('../lib/stored', () => ({ loadStored: (key: string, fallback: unknown) => { page.loading = key; return key.includes(':model:') ? 'example-model' : fallback }, saveStored: () => {} }))
// A static render forgets its state: the seller the chat is pinned to is kept here from one render to the next.
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>()
  return {
    ...react,
    useState: (initial: unknown) => {
      page.loading = ''
      const state = react.useState(initial)
      const key = page.loading
      return /:(peer|tee-level):/.test(key) ? [page.stored[key] ?? state[0], (next: unknown) => { page.stored[key] = next }] : state
    },
  }
})
beforeEach(() => { page.stored = {} })
vi.mock('ai', async (original) => ({
  ...await original<object>(),
  DefaultChatTransport: class { constructor(options: { prepareSendMessagesRequest: NonNullable<typeof page.sent> }) { page.sent = options.prepareSendMessagesRequest } },
}))
// The icons and the chat's building blocks come with a React copy of their own, which can't render here.
const plain = vi.hoisted(() => async (original: () => Promise<object>) => {
  const { createElement } = await import('react')
  return Object.fromEntries(Object.keys(await original()).map((name) => [name, ({ children }: { children?: ReactNode }) => createElement('div', {}, children)]))
})
vi.mock('lucide-react', plain)
vi.mock('../components/ApiCall', () => ({ ApiCall: () => null }))
vi.mock('@antseed/ui', async (original) => ({
  ...await original<object>(),
  Drawer: ({ children }: { children?: ReactNode }) => { if (isValidElement<{ pin?: object }>(children) && children.props.pin) { page.drawer = children.props.pin; page.details = children } return null },
  Button: (props: { children?: ReactNode; disabled?: boolean; onClick?: () => void }) => { page.buttons.push(props); return createElement('button', {}, props.children) },
}))
vi.mock('@/chat/components/ui/button', plain)
vi.mock('@/chat/components/ai-elements/conversation', plain)
vi.mock('@/chat/components/ai-elements/model-selector', async (original) => ({
  ...await plain(original),
  ModelSelectorItem: ({ value, disabled, onSelect, children }: { value: string; disabled?: boolean; onSelect: () => void; children: ReactNode[] }) => {
    page.picks.set(value, { checked: isValidElement(children.at(-1)), text: () => renderToStaticMarkup(createElement('b', {}, children)), select: onSelect })
    return createElement('i', { 'data-choice': value, 'data-disabled': String(disabled ?? false) })
  },
}))
vi.mock('@/chat/components/ai-elements/prompt-input', plain)
vi.mock('@ai-sdk/react', () => ({ useChat: () => ({
  messages: [{ id: '1', role: 'assistant', parts: [], metadata: { peers: [{ peerId: page.served, name: null }], costUsd: 0, ...(page.level ? { teeLevel: page.level } : {}) } }],
  status: 'ready', regenerate: () => page.regenerate(), clearError: () => {},
}) }))
vi.mock('@tanstack/react-query', async (original) => ({
  ...await original<object>(),
  useQueryClient: () => ({}),
  useQuery: ({ queryKey, queryFn }: { queryKey: unknown[]; queryFn: () => unknown }) => ({ isLoading: false, data: queryKey[0] === 'chat-route-preview'
    ? (page.preview = { queryKey, queryFn }) && { model: 'example-model', policy: page.policy, sources: [], modelAllowed: page.modelAllowed, candidates: page.candidates }
    : JSON.stringify(queryKey).includes('odels')
      ? [{ id: 'example-model', name: 'Example Model', toolUse: true, inputUsdPerMillion: 0, outputUsdPerMillion: 0, offers: 2, peers: [seller('aa', 0), seller('bb', 7), ...(page.candidates.length > 2 ? [seller('cc', 8)] : [])] }]
      : undefined }),
}))
vi.mock('@/chat/components/ai-elements/message', () => ({
  Message: ({ children }: { children: ReactNode }) => { page.answers.push(children); return createElement('div', {}, children) }, MessageContent: () => null, MessageResponse: () => null,
}))
const seller = (peerId: string, usd: number) => ({ peerId: page.mixedCase ? peerId.replace(/^./, (letter) => letter.toUpperCase()) : peerId, name: `Example ${peerId}`, toolUse: true, inputUsdPerMillion: usd, outputUsdPerMillion: usd, cachedInputUsdPerMillion: null, reputation: null, freeTier: null, ...(page.dearer && peerId === 'aa' ? { teeTier: 'none', teeOffer: { ...page.dearer, peerId } } : {}), ...(peerId === 'aa' ? page.badged : {}) })

const { default: Chat } = await import('./Chat')

type Actions = { onPin: (() => void) | null; onTryAnother: (() => void) | null }
function actionsUnder(node: unknown): Actions[] {
  if (Array.isArray(node)) return node.flatMap(actionsUnder)
  if (!isValidElement<{ actions?: Actions; children?: unknown }>(node)) return []
  return [...(node.props.actions ? [node.props.actions] : []), ...actionsUnder(node.props.children)]
}
/** The page after an answer by this seller: its links, and what they do. */
function answeredBy(served: string, ...candidates: object[]): { html: string; actions: Actions; barred: string[] } {
  Object.assign(page, { served, candidates, answers: [] })
  const html = renderToStaticMarkup(createElement(Chat))
  const barred = [...html.matchAll(/data-choice="Example (\w+) [^"]*" data-disabled="true"/g)].map((match) => match[1]!)
  return { html: html.slice(html.indexOf('aria-live')), actions: actionsUnder(page.answers)[0]!, barred }
}
const below = { peerId: 'aa', eligible: false, rank: null, reasons: [], teeTier: 'none', inputUsdPerMillion: 0, outputUsdPerMillion: 0, selection: null }
const secret = (peerId: string, rank: number) => ({ ...below, peerId, eligible: true, rank, teeTier: 'private' })

it('offers no pin to a seller below the policy\'s TEE level under its earlier answer', () => {
  const { html, actions } = answeredBy('aa', below, secret('bb', 1))
  expect(html).not.toContain('>Pin<')
  expect(actions.onPin).toBeNull()
  expect(html).toContain('>Try another seller<')
})

it('has another seller answer only where one can, and never one below that level', () => {
  const alone = answeredBy('bb', below, secret('bb', 1))
  expect(alone.html).toContain('>Pin<')
  expect(alone.html).not.toContain('>Try another seller<')
  expect(alone.actions.onTryAnother).toBeNull()

  // Left out for something other than its level, so a pin may reach it.
  const other = answeredBy('bb', below, secret('bb', 1), { ...secret('cc', 2), eligible: false, rank: null })
  let regenerated = 0
  page.regenerate = () => { regenerated += 1 }
  other.actions.onTryAnother!()
  expect([regenerated, page.sent!({ id: 'c', messages: [] }).body.peerId]).toEqual([1, 'cc'])
})

it('offers no pin and no retry that the policy refuses for its price, though the seller meets the level', () => {
  const overCap = { ...secret('aa', 2), eligible: false, rank: null, reasons: ['input price $7 over cap $4'], pinRefused: true }
  const { html, actions, barred } = answeredBy('aa', overCap, secret('bb', 1))
  expect(actions.onPin).toBeNull()
  expect(html).not.toContain('>Pin<')
  expect(barred).toEqual(['aa'])
  expect(answeredBy('bb', overCap, secret('bb', 1)).actions.onTryAnother).toBeNull()
})

it('offers neither for a model the policy rules out', () => {
  page.modelAllowed = false
  const { actions, barred } = answeredBy('aa')
  page.modelAllowed = true
  expect([actions.onPin, actions.onTryAnother, barred]).toEqual([null, null, ['aa', 'bb']])
})

describe.each([['in lower case', false, 'aa', 'bb'], ['in mixed case', true, 'Aa', 'Bb']])('with peer ids %s', (_, mixedCase, low, high) => {
  beforeEach(() => { page.mixedCase = mixedCase })
  afterEach(() => { page.mixedCase = false })

  it('offers no pin under an answer of the seller below that level', () => {
    expect(answeredBy(low, below, secret('bb', 1)).actions.onPin).toBeNull()
    expect(answeredBy(high, below, secret('bb', 1)).actions.onPin).not.toBeNull()
  })

  it('has neither that seller nor the same one answer again', () => {
    expect(answeredBy(high, below, secret('bb', 1)).actions.onTryAnother).toBeNull()
  })

  it('bars that seller in the seller menu', () => {
    expect(answeredBy(high, below, secret('bb', 1)).barred).toEqual(['aa'])
  })
})

describe('a seller with a free offer and a dearer Private one', () => {
  const { policy } = page
  beforeEach(() => { page.dearer = { ...seller('aa', 4), teeTier: 'private', teeUpstreams: ['tee.example'] } })
  afterEach(() => { Object.assign(page, { level: undefined, dearer: null, policy }) })
  const rows = () => {
    page.picks = new Map()
    answeredBy('aa', secret('aa', 1), secret('bb', 2))
    return [...page.picks].filter(([value]) => value.startsWith('Example aa ')).map(([, pick]) => pick)
  }
  const sent = () => page.sent!({ id: 'c', messages: [] }).body

  it('is listed with both, each with its own price and badge', () => {
    expect(rows().map(({ text }) => [/>Free</, /Private \(TEE\)/, /4\.00/].map((part) => part.test(text())))).toEqual([[true, false, false], [false, true, true]])
  })

  it('is asked for the level of the one picked', () => {
    page.policy = {}
    rows()[1]!.select()
    expect(rows().map(({ checked }) => checked)).toEqual([false, true])
    expect(sent()).toMatchObject({ peerId: 'aa', teeLevel: 'private' })
    rows()[0]!.select()
    expect(rows().map(({ checked }) => checked)).toEqual([true, false])
    expect(sent()).toMatchObject({ peerId: 'aa', teeLevel: 'none' })
  })

  it('shows its Private offer as the pinned one once the policy asks for Private, though its free one was pinned before', () => {
    const shown = () => {
      page.picks = new Map()
      Object.assign(page, { served: 'aa', candidates: [secret('aa', 1), secret('bb', 2)], answers: [] })
      const html = renderToStaticMarkup(createElement(Chat))
      const menu = [...html.matchAll(/data-choice="(Example aa [^"]*)" data-disabled="(\w+)"/g)].map(([, value, disabled]) => [page.picks.get(value!)!.checked, disabled])
      return { menu, card: /via Example aa<\/span><span[^>]*>([^<]*)/.exec(html)?.[1] }
    }
    page.policy = {}
    rows()[0]!.select()
    expect(shown()).toEqual({ menu: [[true, 'false'], [false, 'false']], card: 'Free' })
    page.policy = policy
    expect(shown()).toEqual({ menu: [[false, 'true'], [true, 'false']], card: expect.stringContaining('$4.00 in') })
    // A seller with no offer at that level stays the pinned one: its turns are refused, not sent to another.
    Object.assign(page, { dearer: null, badged: { teeTier: 'none' } })
    expect(shown().menu).toEqual([[true, 'false']])
  })

  it('tells the model\'s details, and so their API call, the level it asks for', () => {
    rows()[1]!.select()
    rows()
    expect(page.drawer).toMatchObject({ peerId: 'aa', teeLevel: 'private' })
  })

  it('keeps the level of a badged offer it is pinned to when the seller gets a cheaper one without it', () => {
    const { dearer } = page
    Object.assign(page, { dearer: null, badged: { teeTier: 'private', teeUpstreams: ['tee.example'] } })
    const [only] = rows()
    only!.select()
    expect([rows().map(({ checked }) => checked), sent()]).toEqual([[true], expect.objectContaining({ peerId: 'aa', teeLevel: 'private' })])
    Object.assign(page, { dearer, badged: null })
    expect([rows().map(({ checked }) => checked), sent()]).toEqual([[false, true], expect.objectContaining({ peerId: 'aa', teeLevel: 'private' })])
  })

  it('says an answer\'s seller is pinned when the routing policy alone asked for the answer\'s level', () => {
    page.level = 'private'
    const pinned = () => (answeredBy('aa', secret('aa', 1)).actions as unknown as { pinned: boolean }).pinned
    expect(pinned()).toBe(false)
    rows()[0]!.select()
    // The next turn sends that answer again, so it keeps the level, whichever of the seller's offers is picked.
    expect([sent().teeLevel, pinned()]).toEqual(['private', true])
  })

  it('has an answer at a level given again at it, only by a seller that has one', () => {
    page.level = 'private'
    expect(answeredBy('aa', secret('aa', 1), { ...below, peerId: 'bb' }).actions.onTryAnother).toBeNull()
    answeredBy('bb', secret('aa', 1), secret('bb', 2)).actions.onTryAnother!()
    expect(sent()).toMatchObject({ peerId: 'aa', teeLevel: 'private' })
  })
})

describe.each([['a chat with a Private turn', 'private', {}], ['a policy that asks for Private', undefined, { requireTee: true, teeLevel: 'private' }]])('the seller menu in %s', (_, level, policy) => {
  const { policy: usual } = page
  beforeEach(() => { Object.assign(page, { level, policy, dearer: { ...seller('aa', 4), teeTier: 'private', teeUpstreams: ['tee.example'] } }) })
  afterEach(() => { Object.assign(page, { level: undefined, policy: usual, dearer: null }) })

  it('offers only the seller\'s Private offer, with its place in the routing order, not the free one it would not send to', () => {
    page.picks = new Map()
    Object.assign(page, { served: 'bb', candidates: [secret('aa', 1), secret('bb', 2)], answers: [] })
    const html = renderToStaticMarkup(createElement(Chat))
    const rows = [...html.matchAll(/data-choice="(Example aa [^"]*)" data-disabled="(\w+)"/g)].map(([, value, disabled]) => {
      const text = page.picks.get(value!)!.text()
      return [/>Free</.test(text), disabled, text.includes('#1'), /Below the level your routing policy( or this chat)? asks? for\./.test(text)]
    })
    expect(rows).toEqual([[true, 'true', false, true], [false, 'false', true, false]])
  })
})

it('keeps showing a seller without a tier yet as pinned when it answers again at the chat\'s level', () => {
  page.level = 'private'
  const pending = { ...secret('bb', 2), teeTier: undefined }
  answeredBy('aa', secret('aa', 1), pending).actions.onTryAnother!()
  expect(page.sent!({ id: 'c', messages: [] }).body).toMatchObject({ peerId: 'bb', teeLevel: 'private' })
  page.picks = new Map()
  const html = renderToStaticMarkup(createElement(Chat))
  page.level = undefined
  expect([html.includes('no longer offers'), [...page.picks].filter(([value, { checked }]) => checked && /^(auto|Example (aa|bb)) /.test(value)).map(([value]) => value)]).toEqual([false, ['Example bb bb']])
})

it('sends a chat pinned from the model\'s details at the level of the offer pinned there', () => {
  answeredBy('bb', secret('bb', 1))
  const offer = { peerId: 'bb', displayName: 'Example bb', serviceId: 'example-model', provider: 'openai', protocols: [], inputUsdPerMillion: 7, outputUsdPerMillion: 7, cachedInputUsdPerMillion: null, usdPerImage: null, free: false, freeTier: null, trustScore: null, verificationLinks: [], modelCheck: null, teeTier: 'private', teeUpstreams: ['tee.example'] }
  const model = { id: 'example-model', type: 'text', sellers: 1, capabilities: [], tags: [], aliases: [], offers: [offer], sealedTeeSellers: 0, privateTeeSellers: 1 }
  page.buttons = []
  renderToStaticMarkup(cloneElement(page.details as ReactElement<{ model: object }>, { model }))
  const [pin, ...others] = page.buttons.filter(({ children }) => children === 'Pin')
  expect([pin!.disabled, others]).toEqual([false, []])
  pin!.onClick!()
  answeredBy('bb', secret('bb', 1))
  expect(page.sent!({ id: 'c', messages: [] }).body).toMatchObject({ peerId: 'bb', teeLevel: 'private' })
})

describe('what Auto would do next, in a chat whose earlier turns were sent at a level', () => {
  afterEach(() => { vi.unstubAllGlobals(); Object.assign(page, { level: undefined, dearer: null }) })

  it('is asked of the gateway at that level, and kept apart from the answer without one', async () => {
    const asked: string[] = []
    vi.stubGlobal('fetch', async (url: string) => { asked.push(new URL(url, 'https://gateway.example').searchParams.get('teeLevel') ?? 'none'); return new Response('{}', { headers: { 'content-type': 'application/json' } }) })
    const keys = []
    for (const level of [undefined, 'sealed', 'private']) {
      page.level = level
      answeredBy('aa', secret('aa', 1))
      keys.push(JSON.stringify(page.preview!.queryKey))
      await page.preview!.queryFn()
    }
    expect(asked).toEqual(['none', 'sealed', 'private'])
    expect(new Set(keys).size).toBe(3)
  })

  it('is quoted at the price of the seller\'s offer at that level, not of its cheapest', () => {
    Object.assign(page, { level: 'private', dearer: { ...seller('aa', 4), teeTier: 'private', teeUpstreams: ['tee.example'] } })
    Object.assign(page, { served: 'aa', candidates: [{ ...secret('aa', 1), inputUsdPerMillion: 4, outputUsdPerMillion: 4 }], answers: [] })
    const picker = renderToStaticMarkup(createElement(Chat)).split('aria-live')[0]!
    expect(picker).toMatch(/via Example aa<\/span><span[^>]*>\$4\.00 in/)
  })
})
