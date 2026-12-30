import { expect, it, vi } from 'vitest'
import type { PeerInfo } from '@antseed/node'

// `router-local` installs this package beside a node of any version from 0.1.0 on.
vi.mock('@antseed/node', async (original) => ({ ...await original<object>(), routingOffers: undefined, routingProtocolOf: undefined }))

it('reads routing services beside a node without the helpers for it', async () => {
  const { ModelRoutingClient, routingProtocolOfTarget } = await import('./model-routing-client.js')
  const peerId = 'a'.repeat(40)
  const router = (provider: string) => ({
    provider, services: ['route'], defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, maxConcurrency: 1, currentLoad: 0,
    serviceApiProtocols: { route: ['irp-suggest'] },
  })
  const seller = (...providers: string[]) => ({ peerId, metadata: { providers: providers.map(router) } }) as unknown as PeerInfo
  const target = { peerId, provider: 'alpha', serviceId: 'route' }
  expect(routingProtocolOfTarget([seller('alpha')], target)).toBe('irp-suggest')
  expect(new ModelRoutingClient().adapterFor(target, [seller('alpha')]).protocol).toBe('irp-suggest')
  expect(() => new ModelRoutingClient().adapterFor(target, [seller('alpha', 'beta')])).toThrow('more than one irp-suggest routing service')
})
