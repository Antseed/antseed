import { createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The page as it is, on a saved answer: only its data and the message list around the answers are stand-ins.
const page = vi.hoisted(() => ({ served: '', mixedCase: false, modelAllowed: true, candidates: [] as object[], answers: [] as unknown[], sent: null as null | ((options: object) => { body: { peerId: string | null } }), regenerate: () => {} }))
vi.mock('../app/context', () => ({ useConsole: () => ({ workspace: { id: 'w' }, viewer: {}, me: { member: { id: 'm' } } }) }))
vi.mock('../lib/nav', () => ({ isOrgAdmin: () => false, isWorkspaceAdmin: () => false, canOpen: () => false }))
vi.mock('../lib/queries', async (original) => ({ ...await original<object>(), useModels: () => ({ isLoading: false }), useWallet: () => ({}) }))
vi.mock('../lib/mutations', () => ({ useConsoleMutation: () => ({ mutate: () => {} }) }))
vi.mock('../lib/stored', () => ({ loadStored: (key: string, fallback: unknown) => (key.includes(':model:') ? 'example-model' : fallback), saveStored: () => {} }))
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
vi.mock('@antseed/ui', async (original) => ({ ...await original<object>(), Drawer: () => null }))
vi.mock('@/chat/components/ui/button', plain)
vi.mock('@/chat/components/ai-elements/conversation', plain)
vi.mock('@/chat/components/ai-elements/model-selector', async (original) => ({
  ...await plain(original),
  ModelSelectorItem: ({ value, disabled }: { value: string; disabled?: boolean }) => createElement('i', { 'data-choice': value, 'data-disabled': String(disabled ?? false) }),
}))
vi.mock('@/chat/components/ai-elements/prompt-input', plain)
vi.mock('@ai-sdk/react', () => ({ useChat: () => ({
  messages: [{ id: '1', role: 'assistant', parts: [], metadata: { peers: [{ peerId: page.served, name: null }], costUsd: 0 } }],
  status: 'ready', regenerate: () => page.regenerate(), clearError: () => {},
}) }))
vi.mock('@tanstack/react-query', async (original) => ({
  ...await original<object>(),
  useQueryClient: () => ({}),
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => ({ isLoading: false, data: queryKey[0] === 'chat-route-preview'
    ? { model: 'example-model', policy: { requireTee: true, teeLevel: 'private' }, sources: [], modelAllowed: page.modelAllowed, candidates: page.candidates }
    : JSON.stringify(queryKey).includes('odels')
      ? [{ id: 'example-model', name: 'Example Model', toolUse: true, inputUsdPerMillion: 0, outputUsdPerMillion: 0, offers: 2, peers: [seller('aa', 0), seller('bb', 7), ...(page.candidates.length > 2 ? [seller('cc', 8)] : [])] }]
      : undefined }),
}))
vi.mock('@/chat/components/ai-elements/message', () => ({
  Message: ({ children }: { children: ReactNode }) => { page.answers.push(children); return createElement('div', {}, children) }, MessageContent: () => null, MessageResponse: () => null,
}))
const seller = (peerId: string, usd: number) => ({ peerId: page.mixedCase ? peerId.replace(/^./, (letter) => letter.toUpperCase()) : peerId, name: `Example ${peerId}`, toolUse: true, inputUsdPerMillion: usd, outputUsdPerMillion: usd, cachedInputUsdPerMillion: null, reputation: null, freeTier: null })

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
