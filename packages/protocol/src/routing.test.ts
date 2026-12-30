import { describe, expect, it } from 'vitest';
import {
  findRoutingService,
  listRoutingServices,
  routingOffers,
  routingProtocolForPath,
  routingProtocolOf,
  routingRequestOf,
  withinRouterPricing,
} from './routing.js';
import { ROUTING_PROTOCOLS, WELL_KNOWN_SERVICE_API_PROTOCOLS } from './service-api.js';

describe('routing protocols', () => {
  it('lists every routing protocol as a service API protocol, appended after video', () => {
    expect(ROUTING_PROTOCOLS).toEqual(['irp-suggest']);
    expect(WELL_KNOWN_SERVICE_API_PROTOCOLS.indexOf('irp-suggest')).toBe(8);
  });

  it('classifies routing requests by protocol', () => {
    expect(routingRequestOf('GET', '/v1/routing/models')).toEqual({ protocol: 'irp-suggest', action: 'catalog' });
    expect(routingRequestOf('POST', '/v1/routing/rank?x=1')).toEqual({ protocol: 'irp-suggest', action: 'rank' });
    expect(routingRequestOf('POST', '/v1/chat/completions')).toBeNull();
    expect(routingProtocolForPath('/v1/routing/rank')).toBe('irp-suggest');
    expect(routingProtocolForPath('/v1/responses')).toBeNull();
  });

  it('finds a peer\'s routing services per protocol', () => {
    const matrix = { alpha: { services: { route: ['irp-suggest'], chat: ['openai-chat-completions'] } } };
    expect(listRoutingServices(matrix)).toEqual([{ provider: 'alpha', serviceId: 'route', protocol: 'irp-suggest' }]);
    expect(findRoutingService(matrix, 'irp-suggest')).toEqual({ provider: 'alpha', serviceId: 'route' });
    expect(findRoutingService({ ...matrix, beta: { services: { other: ['irp-suggest'] } } }, 'irp-suggest')).toBeNull();
    expect(findRoutingService(undefined, 'irp-suggest')).toBeNull();
  });

  it('reads protocols in any spelling, and only from a list of the service itself', () => {
    expect(routingProtocolOf([' IRP-SUGGEST '])).toBe('irp-suggest');
    for (const odd of ['irp-suggest', {}, Object, null, [12, null], undefined]) expect(routingProtocolOf(odd as never)).toBeNull();
  });

  describe('routingOffers', () => {
    const irp = (...services: string[]) => Object.fromEntries(services.map((service) => [service, ['irp-suggest']]));
    const entry = (provider: string, services: unknown, serviceApiProtocols: object) => ({ provider, services: services as string[], serviceApiProtocols });
    const read = (...providers: unknown[]) => routingOffers(providers as ReturnType<typeof entry>[])
      .map(({ provider, serviceId, addressable }) => `${provider.provider}/${serviceId} ${addressable}`);
    const route = entry('alpha', ['route'], irp('route'));

    it('offers a seller\'s only service of the protocol, whatever else it lists', () => {
      expect(read(route, entry('openai', ['chat', 'constructor', '__proto__', 'toString'], { chat: ['openai-chat-completions'] }))).toEqual(['alpha/route true']);
      expect(read(entry('alpha', ['route'], { route: [' IRP-SUGGEST '] }))).toEqual(['alpha/route true']);
      // A provider with a service list offers nothing else it describes.
      expect(read(entry('alpha', ['route'], irp('route', 'dormant')))).toEqual(['alpha/route true']);
    });

    it.each([
      ['the same service twice', entry('alpha', ['route'], irp('route')), 'alpha/route'],
      ['another spelling of the protocol', entry('beta', ['other'], { other: [' IRP-SUGGEST '] }), 'beta/other'],
      ['a name buyers cannot match', entry('beta', ['other '], irp('other ')), 'beta/other '],
      ['a service that is only described', entry('beta', [], irp('other')), 'beta/other'],
      ['services that are not a list', entry('beta', 'other', irp('other')), 'beta/other'],
      ['a list that holds more than names', entry('beta', [12, 'other'], irp('other')), 'beta/other'],
    ])('offers neither when there is a second one: %s', (_label, second, name) => {
      expect(read(route, second)).toEqual(['alpha/route false', `${name} false`]);
    });

    it('does not offer a single service no request can be sent for', () => {
      expect(read(entry('alpha', [], irp('route')))).toEqual(['alpha/route false']);
      expect(read(entry('alpha', ['route '], irp('route ')))).toEqual(['alpha/route  false']);
      expect(read(entry('al,pha', ['route'], irp('route')))).toEqual(['al,pha/route false']);
      expect(read(route, entry('Alpha', ['chat'], {}))).toEqual(['alpha/route false']);
    });

    it('reads a listing that is not one as empty', () => {
      for (const providers of [undefined, null, 'x', {}, [null, 12]]) expect(routingOffers(providers as never)).toEqual([]);
    });
  });

  it('applies router price limits field by field', () => {
    const pricing = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 4 };
    expect(withinRouterPricing(pricing, undefined)).toBe(true);
    expect(withinRouterPricing(pricing, { outputUsdPerMillion: 4 })).toBe(true);
    expect(withinRouterPricing(pricing, { inputUsdPerMillion: 0.5 })).toBe(false);
  });
});
