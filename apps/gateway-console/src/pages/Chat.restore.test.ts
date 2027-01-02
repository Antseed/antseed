import { isValidElement, type ReactElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

// The page's own state and effects, run without a DOM: it is called as a function, and its hooks are kept here from one call to the next.
const page = vi.hoisted(() => ({
  cells: [] as Array<{ value?: unknown; deps?: unknown[] | undefined }>, at: 0, effects: [] as Array<() => void>, changed: false,
  storage: {} as Record<string, unknown>,
  /** What each request for a saved conversation has come to. */
  threads: {} as Record<string, { data?: object; isError?: boolean }>, list: { data: [{ id: 'saved' }, { id: 'other' }] } as { data?: object[]; isError?: boolean },
  messages: [] as object[], sent: [] as unknown[], removed: [] as unknown[], refetched: [] as string[],
  prepare: null as null | ((options: object) => { body: object }),
}))
const changed = (deps: unknown[] | undefined, last: unknown[] | undefined) => !deps || !last || deps.some((dep, index) => !Object.is(dep, last[index]))
vi.mock('react', async (original) => {
  const cell = (first: () => object) => (page.cells[page.at++] ??= first())
  const memo = (make: () => unknown, deps?: unknown[]) => {
    const kept = cell(() => ({}))
    if (changed(deps, kept.deps)) Object.assign(kept, { value: make(), deps })
    return kept.value
  }
  const effect = (run: () => void, deps?: unknown[]) => {
    const kept = cell(() => ({}))
    if (changed(deps, kept.deps)) page.effects.push(run)
    kept.deps = deps ?? []
  }
  return {
    ...await original<object>(),
    useState: (initial: unknown) => {
      const kept = cell(() => ({ value: typeof initial === 'function' ? (initial as () => unknown)() : initial }))
      return [kept.value, (next: unknown) => {
        const value = typeof next === 'function' ? (next as (last: unknown) => unknown)(kept.value) : next
        if (!Object.is(value, kept.value)) { kept.value = value; page.changed = true }
      }]
    },
    useRef: (initial: unknown) => cell(() => ({ value: { current: initial } })).value,
    useMemo: memo, useCallback: (callback: unknown, deps?: unknown[]) => memo(() => callback, deps), useEffect: effect, useLayoutEffect: effect,
  }
})
vi.mock('../app/context', () => ({ useConsole: () => ({ workspace: { id: 'w' }, viewer: {}, me: { member: { id: 'm' } } }) }))
vi.mock('../lib/nav', () => ({ isOrgAdmin: () => false, isWorkspaceAdmin: () => false, canOpen: () => false }))
vi.mock('../lib/queries', async (original) => ({ ...await original<object>(), useModels: () => ({}), useWallet: () => ({}) }))
vi.mock('../lib/mutations', () => ({ useConsoleMutation: () => ({ mutate: () => {} }) }))
vi.mock('../lib/stored', () => ({
  loadStored: (key: string, fallback: unknown) => page.storage[key] ?? fallback,
  saveStored: (key: string, value: unknown) => { page.storage[key] = value },
}))
vi.mock('ai', async (original) => ({
  ...await original<object>(),
  DefaultChatTransport: class { constructor(options: { prepareSendMessagesRequest: NonNullable<typeof page.prepare> }) { page.prepare = options.prepareSendMessagesRequest } },
}))
vi.mock('@ai-sdk/react', () => ({ useChat: ({ id }: { id: string }) => {
  // What would go to the gateway, as the transport makes it.
  const send = () => { page.sent.push(page.prepare!({ id, messages: [] }).body) }
  return {
    messages: page.messages, status: 'ready', sendMessage: send, regenerate: send, stop: () => {}, clearError: () => {}, addToolApprovalResponse: send,
    setMessages: (next: object[]) => { page.messages = next; page.changed = true },
  }
} }))
vi.mock('@tanstack/react-query', async (original) => ({
  ...await original<object>(),
  useQueryClient: () => ({
    setQueryData: () => {}, invalidateQueries: async () => {},
    removeQueries: ({ queryKey }: { queryKey: string[] }) => { page.removed.push(queryKey.at(-1)) },
  }),
  useQuery: ({ queryKey, enabled = true }: { queryKey: string[]; enabled?: boolean }) => {
    if (queryKey[0] === 'chat-threads') return { ...page.list, refetch: () => { page.refetched.push('list') } }
    if (queryKey[0] === 'chat-thread') return enabled ? { ...page.threads[queryKey.at(-1)!], refetch: () => { page.refetched.push(queryKey.at(-1)!) } } : {}
    if (queryKey[0] === 'chat-models') return models
    return {}
  },
}))
const seller = { peerId: 'aa', name: 'Example aa', toolUse: true, teeTier: 'private', inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: null, reputation: null, freeTier: null }
const models = { data: [{ id: 'example-model', name: 'Example Model', toolUse: true, offers: 2, inputUsdPerMillion: 1, outputUsdPerMillion: 1, peers: [seller, { ...seller, peerId: 'bb' }] }] }
const answer = (teeLevel?: string) => ({ id: 'a1', role: 'assistant', parts: [], metadata: { model: 'example-model', peers: [{ peerId: 'aa', name: null }], costUsd: 0, ...(teeLevel ? { teeLevel } : {}) } })
const saved = (teeLevel?: string) => ({ id: 'saved', model: 'example-model', peerId: 'aa', messages: [answer(teeLevel)] })

const { default: Chat } = await import('./Chat')

/** The page once nothing changes any more: every element on it. */
function render(): ReactElement<Record<string, any>>[] {
  let root: unknown
  do {
    Object.assign(page, { at: 0, effects: [], changed: false })
    root = (Chat as () => unknown)()
    for (const run of page.effects) run()
  } while (page.changed)
  const all: ReactElement<Record<string, any>>[] = []
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!isValidElement<Record<string, any>>(node)) return
    all.push(node)
    Object.values(node.props).forEach(walk)
  }
  walk(root)
  return all
}
const having = (prop: string) => render().find(({ props }) => prop in props)?.props
const open = (id: string) => having('onOpen')!['onOpen'](id)
/** Every way to send from the page; whether each is there to use. */
function trySending(): void {
  render().find(({ props }) => 'onSubmit' in props)!.props['onSubmit']({ text: 'hello' })
  render().find(({ props }) => 'suggestion' in props)?.props['onClick']('a suggestion')
  ;(having('actions')?.['actions'] as { onTryAnother: (() => void) | null } | null | undefined)?.onTryAnother?.()
}
const submitOff = () => having('onStop')!['disabled']
const notice = () => render().find(({ props }) => JSON.stringify(props['children'] ?? null)?.includes('could not be loaded'))

beforeEach(() => {
  Object.assign(page, { cells: [], storage: { }, threads: {}, list: { data: [{ id: 'saved' }, { id: 'other' }] }, messages: [], sent: [], removed: [], refetched: [] })
})

it('sends nothing in a saved conversation until its own model, seller and TEE level are in', () => {
  render()
  open('saved')
  expect(submitOff()).toBe(true)
  trySending()
  expect(page.sent).toEqual([])
  expect(notice()).toBeUndefined()

  page.threads['saved'] = { data: saved('private') }
  expect(submitOff()).toBe(false)
  trySending()
  expect(page.sent).toHaveLength(2)
  expect(page.sent[0]).toMatchObject({ id: 'saved', model: 'example-model', peerId: 'aa', teeLevel: 'private' })
  // Another seller's answer, at the same level.
  expect(page.sent[1]).toMatchObject({ id: 'saved', peerId: 'bb', teeLevel: 'private' })
})

it('does so each time one is opened, from what the gateway has of it by then', () => {
  page.threads['saved'] = { data: saved() }
  render()
  open('saved')
  render()
  open('other')
  page.threads['saved'] = {}
  render()
  open('saved')
  trySending()
  expect([page.sent, page.removed]).toEqual([[], ['saved', 'other', 'saved']])
  page.threads['saved'] = { data: saved('private') }
  trySending()
  expect(page.sent[0]).toMatchObject({ id: 'saved', teeLevel: 'private' })
})

it('sends nothing in one that could not be loaded, says so, and loads it again when asked', () => {
  render()
  open('saved')
  page.threads['saved'] = { isError: true }
  trySending()
  expect([page.sent, submitOff()]).toEqual([[], true])
  expect(notice()).toBeDefined()
  render().filter(({ type, props }) => type === 'button' && props['children'] === 'Try again')[0]!.props['onClick']()
  expect(page.refetched).toEqual(['saved'])
  page.threads['saved'] = { data: saved('private') }
  trySending()
  expect([page.sent[0], notice()]).toEqual([expect.objectContaining({ teeLevel: 'private' }), undefined])
})

it('keeps a conversation at the highest level it was sent at on Auto, with another model and with another seller, and a new one at none', () => {
  const last = () => page.sent.at(-1)
  const submit = () => render().find(({ props }) => 'onSubmit' in props)!.props['onSubmit']({ text: 'hello' })
  const picker = (prop: string) => render().find(({ props }) => prop in props && 'onChange' in props)!.props['onChange'] as (...args: unknown[]) => void
  // Its last turn was sent at less, by an earlier version.
  const mixed = { ...saved('private'), messages: [answer('private'), { ...answer('sealed'), id: 'a2' }, { ...answer(), id: 'a3' }] }
  const ways: Record<string, () => void> = {
    'Auto in the seller menu': () => picker('unfunded')(null),
    'another model': () => picker('models')('other-model'),
    'a seller\'s cheaper offer': () => picker('unfunded')('bb', 'none'),
    'Use Auto, where its seller is gone': () => render().find(({ type, props }) => type === 'button' && props['children'] === 'Use Auto')!.props['onClick'](),
  }
  const sent: Record<string, unknown[]> = {}
  for (const [name, act] of Object.entries(ways)) {
    Object.assign(page, { cells: [], storage: {}, messages: [], sent: [], threads: { saved: { data: name.startsWith('Use Auto') ? { ...mixed, peerId: 'gone' } : mixed } } })
    render()
    open('saved')
    render()
    act()
    submit()
    const { peerId, teeLevel } = last() as { peerId: string | null; teeLevel: string }
    sent[name] = [peerId, teeLevel]
    ;(render().find(({ props }) => props['children'] && JSON.stringify(props['children']).includes('New chat') && 'onClick' in props)!.props['onClick'] as () => void)()
    submit()
    sent[name]!.push((last() as { teeLevel: string }).teeLevel)
  }
  expect(sent).toEqual({
    'Auto in the seller menu': [null, 'private', 'none'],
    'another model': [null, 'private', 'none'],
    'a seller\'s cheaper offer': ['bb', 'private', 'none'],
    'Use Auto, where its seller is gone': [null, 'private', 'none'],
  })
})

it('a new chat after a saved one on Auto asks for no level of its own', () => {
  const submit = () => render().find(({ props }) => 'onSubmit' in props)!.props['onSubmit']({ text: 'hello' })
  page.threads['saved'] = { data: { ...saved('private'), peerId: null } }
  render()
  open('saved')
  submit()
  expect(page.sent[0]).toMatchObject({ peerId: null, teeLevel: 'private' })
  ;(render().find(({ props }) => props['children'] && JSON.stringify(props['children']).includes('New chat') && 'onClick' in props)!.props['onClick'] as () => void)()
  submit()
  expect(page.sent.at(-1)).toMatchObject({ peerId: null, teeLevel: 'none' })
})

it('waits for the conversation kept from the last visit too, but not for one never sent, nor a new one', () => {
  page.storage['antseed-console-chat:chat:w:m'] = 'saved'
  const kept = Object.keys(page.storage)[0]!
  page.list = {}
  trySending()
  page.list = { isError: true }
  trySending()
  expect([page.sent, Boolean(notice())]).toEqual([[], true])
  page.list = { data: [{ id: 'saved' }] }
  trySending()
  expect(page.sent).toEqual([])
  // The list is in and doesn't have it: no message of it was ever saved.
  page.list = { data: [] }
  trySending()
  expect(page.sent[0]).toMatchObject({ id: page.storage[kept] })

  Object.assign(page, { cells: [], storage: {}, list: {}, sent: [] })
  trySending()
  expect(page.sent.length).toBeGreaterThan(0)
})
