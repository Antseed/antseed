import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Peer } from '../api/types'

// The panel is called as a function here: its state is kept from one call to the next, as over a refresh of the provider.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], next: 0 }))
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => {
    const slot = hooks.next++
    if (!(slot in hooks.values)) hooks.values[slot] = initial
    return [hooks.values[slot], (next: unknown) => { hooks.values[slot] = next }]
  },
}))
vi.mock('../app/context', () => ({}))
vi.mock('./Presets', () => ({ PresetForm: () => null }))
const { ProviderPanelBody } = await import('./ProviderDetail')

type Found = ReactElement<Record<string, unknown> & { children?: ReactNode }>
const elements = (node: ReactNode): Found[] => (Array.isArray(node) ? node.flatMap(elements)
  : isValidElement<{ children?: ReactNode }>(node) ? [node as Found, ...elements(node.props.children)] : [])

type Service = Pick<Peer['services'][number], 'provider' | 'service' | 'teeTier' | 'teeUpstreams'>
const plain: Service = { provider: 'relay', service: 'example-model', teeTier: 'none', teeUpstreams: [] }
const enclave = (teeTier: 'none' | 'private'): Service => ({ provider: 'enclave', service: 'example-model', teeTier, teeUpstreams: [] })

/** The panel on a provider with these services; `pick` chooses one in the list or in the API call. */
function panel(...services: Service[]) {
  hooks.next = 0
  const found = elements(ProviderPanelBody({ peer: { peerId: 'aa', displayName: 'Example', services } as unknown as Peer, peers: [], showReputation: false }))
  const named = (name: string) => found.find(({ type }) => typeof type === 'function' && type.name === name)!.props
  return {
    shown: [(named('TeeCard')['tee'] as Service).teeTier, named('ProviderModels')['selected'], named('Connect')['service']],
    pick: (from: 'ProviderModels' | 'Connect', service: Service) => (named(from)['onSelect'] as (service: Service) => void)(service),
  }
}

describe('ProviderPanelBody', () => {
  for (const from of ['ProviderModels', 'Connect'] as const) {
    it(`shows the model picked in ${from} as the provider's last refresh has it, and the first once it is gone`, () => {
      hooks.values = []
      expect(panel(plain, enclave('private')).shown).toEqual(['none', plain, plain])
      panel(plain, enclave('private')).pick(from, enclave('private'))
      expect(panel(plain, enclave('private')).shown).toEqual(['private', enclave('private'), enclave('private')])
      // It lost its level: no Private verdict is left on the card, in the list or in the example call.
      expect(panel(plain, enclave('none')).shown).toEqual(['none', enclave('none'), enclave('none')])
      expect(panel(plain).shown).toEqual(['none', plain, plain])
    })
  }
})
