import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AntseedNode } from '../src/node.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, getMetadataCodec, negotiateMetadataVersion, SERVED_METADATA_VERSIONS } from '../src/discovery/metadata-codec.js';
import { validateMetadata } from '../src/discovery/metadata-validator.js';
import { DATA_SERVICES_METADATA_VERSION, METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';
import { buildNetworkServiceOffers, dataOfferUsdPerRequest, selectLowestPricedNetworkServiceOffer } from '../src/discovery/service-catalog.js';
import { supportsHealthProbe } from '../src/health/model-health-checker.js';

const perCall = (priceUsd: number) => ({ version: 1 as const, components: [{ unit: 'completed_requests' as const, priceUsd }] });

/** A seller with a chat model and two data services, one of them free. */
function dataMetadata(): PeerMetadata {
  return {
    peerId: 'a'.repeat(40) as PeerMetadata['peerId'],
    version: METADATA_VERSION,
    region: 'us-east-1',
    timestamp: 1_700_000_000_000,
    signature: 'b'.repeat(130),
    providers: [{
      provider: 'api402',
      services: ['kimi-k3', 'flights', 'open-data'],
      defaultPricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.45 },
      serviceCategories: { flights: ['travel', 'search'], 'kimi-k3': ['chat'] },
      serviceApiProtocols: {
        'kimi-k3': ['openai-chat-completions'],
        flights: ['http-402'],
        'open-data': ['http-402'],
      },
      serviceUnitBillingModels: {
        flights: { 'http-402': perCall(0.005) },
        'open-data': { 'http-402': { version: 1, components: [] } },
      },
      maxConcurrency: 10,
      currentLoad: 0,
    }],
  };
}

describe('data services in peer metadata', () => {
  it('is v21, served to buyers that ask for it', () => {
    expect(METADATA_VERSION).toBe(21);
    expect(DATA_SERVICES_METADATA_VERSION).toBe(21);
    expect(SERVED_METADATA_VERSIONS).toContain(21);
    expect(negotiateMetadataVersion(21)).toBe(21);
    expect(negotiateMetadataVersion(20)).toBe(20);
    expect(negotiateMetadataVersion(19)).toBe(19);
    expect(negotiateMetadataVersion(18)).toBe(18);
    expect(negotiateMetadataVersion(17)).toBe(17);
  });

  it('round-trips data services and re-encodes to the same signed bytes', () => {
    const original = dataMetadata();
    expect(validateMetadata(original)).toEqual([]);
    const decoded = decodeMetadata(encodeMetadata(original));
    expect(decoded.version).toBe(21);
    expect(decoded.providers[0]!.serviceApiProtocols?.['flights']).toEqual(['http-402']);
    const price = decoded.providers[0]!.serviceUnitBillingModels!['flights']!['http-402']!.components[0]!;
    expect(price.unit).toBe('completed_requests');
    expect(price.priceUsd).toBeCloseTo(0.005, 8);
    expect(encodeMetadataForSigning(decoded)).toEqual(encodeMetadataForSigning(original));
  });

  for (const version of [12, 13, 14, 15, 16, 17, 18, 19, 20]) {
    it(`leaves data services out of the v${version} document so older buyers keep the rest of the seller`, () => {
      const older = getMetadataCodec(version).fromLatest(dataMetadata());
      expect(older.version).toBe(version);
      const provider = older.providers[0]!;
      expect(provider.services).toEqual(['kimi-k3']);
      expect(Object.keys(provider.serviceApiProtocols ?? {})).toEqual(['kimi-k3']);
      expect(provider.serviceUnitBillingModels).toBeUndefined();
      expect(Object.keys(provider.serviceCategories ?? {})).toEqual(['kimi-k3']);
      expect(validateMetadata({ ...older, signature: 'b'.repeat(130) })).toEqual([]);
      expect(decodeMetadata(encodeMetadata(older)).providers[0]!.services).toEqual(['kimi-k3']);
    });
  }

  it('drops a provider that only offers data from older documents', () => {
    const latest = dataMetadata();
    const provider = latest.providers[0]!;
    latest.providers = [{
      ...provider,
      services: ['flights'],
      serviceApiProtocols: { flights: ['http-402'] },
      serviceUnitBillingModels: { flights: provider.serviceUnitBillingModels!['flights']! },
      serviceCategories: undefined,
    }];
    expect(getMetadataCodec(20).fromLatest(latest).providers).toEqual([]);
  });

  it('refuses the data protocol in documents older than v21', () => {
    const older = { ...dataMetadata(), version: 20 };
    const messages = validateMetadata(older).map((error) => error.message);
    expect(messages).toContain('Service API protocol "http-402" requires metadata version 21');
  });

  it('lists data services as data offers priced per completed request', () => {
    const offers = buildNetworkServiceOffers([{
      peerId: 'a'.repeat(40),
      providers: ['api402'],
      providerServiceApiProtocols: { api402: { services: { flights: ['http-402'], 'open-data': ['http-402'] } } },
      providerServiceCategories: { api402: { services: { flights: ['travel'] } } },
      providerServiceUnitBillingModels: { api402: { services: { flights: { 'http-402': perCall(0.005) }, 'open-data': { 'http-402': { version: 1, components: [] } } } } },
      providerPricing: { api402: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
    }]);
    expect(offers.map((offer) => offer.serviceId).sort()).toEqual(['flights', 'open-data']);
    const flights = offers.find((offer) => offer.serviceId === 'flights')!;
    expect(flights).toMatchObject({ type: 'data', protocol: 'http-402', categories: ['travel'] });
    // Priced per request, never per token.
    expect(flights.inputUsdPerMillion).toBeUndefined();
    expect(dataOfferUsdPerRequest(flights)).toBe(0.005);
    expect(dataOfferUsdPerRequest(offers.find((offer) => offer.serviceId === 'open-data')!)).toBe(0);
    expect(selectLowestPricedNetworkServiceOffer(offers)?.serviceId).toBe('open-data');
  });

  it('still leaves routers and other completed-request services out of the catalog', () => {
    const offers = buildNetworkServiceOffers([{
      peerId: 'a'.repeat(40),
      providers: ['irp-router', 'other'],
      providerServiceApiProtocols: { 'irp-router': { services: { router: ['irp-suggest'] } }, other: { services: { odd: ['openai-chat-completions'] } } },
      providerServiceUnitBillingModels: {
        'irp-router': { services: { router: { 'irp-suggest': perCall(0.001) } } },
        other: { services: { odd: { 'openai-chat-completions': perCall(0.001) } } },
      },
    }]);
    expect(offers).toEqual([]);
  });

  it('refuses a service that announces http-402 with another protocol, naming the service and both protocols', () => {
    const mixed = dataMetadata();
    mixed.providers[0]!.serviceApiProtocols!['flights'] = ['openai-chat-completions', 'http-402'];
    const errors = validateMetadata(mixed);
    expect(errors).toContainEqual({
      field: 'providers[0].serviceApiProtocols.flights',
      message: 'Service "flights" announces http-402 with openai-chat-completions: a data service announces http-402 only, so serve the other protocols under another service name',
    });
  });

  it('refuses a data price announced without its data protocol, and in a document older than v21', () => {
    const billingOnly = dataMetadata();
    delete billingOnly.providers[0]!.serviceApiProtocols!['flights'];
    expect(validateMetadata(billingOnly)).toContainEqual({
      field: 'providers[0].serviceApiProtocols.flights',
      message: 'Service "flights" lists a http-402 price but does not announce http-402: announce http-402 as its only service API protocol',
    });
    // The same with no protocol map at all, in an older document: the price's protocol is too new for it.
    const older = { ...dataMetadata(), version: 20 };
    delete older.providers[0]!.serviceApiProtocols;
    const messages = validateMetadata(older).map((error) => `${error.field}: ${error.message}`);
    expect(messages).toContain('providers[0].serviceUnitBillingModels.flights.http-402: Service API protocol "http-402" requires metadata version 21');
    expect(messages).toContain('providers[0].serviceApiProtocols.flights: Service "flights" lists a http-402 price but does not announce http-402: announce http-402 as its only service API protocol');
  });

  it('refuses a data service with no price, more than one price, a price for some calls only, or a name no path can carry', () => {
    const errorsFor = (edit: (provider: PeerMetadata['providers'][number]) => void): string[] => {
      const metadata = dataMetadata();
      edit(metadata.providers[0]!);
      return validateMetadata(metadata).map((error) => error.message);
    };
    expect(errorsFor((p) => { delete p.serviceUnitBillingModels!['flights']; }))
      .toContain('Service "flights" on http-402 lists no per-request price: set its http-402 unit billing model (no components for a free service)');
    expect(errorsFor((p) => {
      p.serviceUnitBillingModels!['flights'] = { 'http-402': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }, { unit: 'completed_requests', priceUsd: 0.01 }] } };
    })).toContain('Service "flights": http-402 has one price per service: at most one completed_requests component');
    expect(errorsFor((p) => {
      p.serviceUnitBillingModels!['flights'] = { 'http-402': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001, match: { model: 'flights' } }] } };
    })).toContain('Service "flights": http-402 prices every call alike: a component cannot have match');
    for (const name of ['acme/flights', 'acme\\flights', '..', ' flights']) {
      const messages = errorsFor((p) => {
        p.services = ['kimi-k3', name, 'open-data'];
        p.serviceApiProtocols = { 'kimi-k3': ['openai-chat-completions'], [name]: ['http-402'], 'open-data': ['http-402'] };
        p.serviceUnitBillingModels = { [name]: { 'http-402': perCall(0.005) }, 'open-data': { 'http-402': { version: 1, components: [] } } };
        p.serviceCategories = undefined;
      });
      expect(messages.some((message) => message.startsWith(`Service "${name}" cannot be named in a /v1/data/ path`)), name).toBe(true);
    }
    const peerId = 'ab'.repeat(20);
    for (const [name, rule] of [
      ['טיסות', 'is not printable ASCII'],
      ['flights\u00e9', 'is not printable ASCII'],
      [`${peerId}@flights`, 'reads as a seller pin'],
      [`0x${peerId.toUpperCase()}@flights`, 'reads as a seller pin'],
    ] as const) {
      const messages = errorsFor((p) => {
        p.services = [name];
        p.serviceApiProtocols = { [name]: ['http-402'] };
        p.serviceUnitBillingModels = { [name]: { 'http-402': perCall(0.005) } };
        p.serviceCategories = undefined;
      });
      expect(messages.some((message) => message.startsWith(`Service "${name}" ${rule}`)), name).toBe(true);
    }
    // An "@" alone, a short hex prefix, or a name with no model key is a plain name.
    for (const name of ['flights@v2', 'abcdef@flights', '~~']) {
      const messages = errorsFor((p) => {
        p.services = [name];
        p.serviceApiProtocols = { [name]: ['http-402'] };
        p.serviceUnitBillingModels = { [name]: { 'http-402': perCall(0.005) } };
        p.serviceCategories = undefined;
      });
      expect(messages, name).toEqual([]);
    }
  });

  it('lists a data price only when every call pays it', () => {
    const offer = (components: Array<{ unit: 'completed_requests'; priceUsd: number; match?: Record<string, string> }>) =>
      buildNetworkServiceOffers([{
        peerId: 'a'.repeat(40),
        providers: ['api402'],
        providerServiceApiProtocols: { api402: { services: { flights: ['http-402'] } } },
        providerServiceUnitBillingModels: { api402: { services: { flights: { 'http-402': { version: 1, components } } } } },
      }])[0]!;
    expect(dataOfferUsdPerRequest(offer([{ unit: 'completed_requests', priceUsd: 0.005 }]))).toBe(0.005);
    expect(dataOfferUsdPerRequest(offer([]))).toBe(0);
    expect(dataOfferUsdPerRequest(offer([{ unit: 'completed_requests', priceUsd: 0.005, match: { model: 'flights' } }]))).toBeNull();
  });

  it('does not probe data services: an operation is the seller\'s own and may cost it per call', () => {
    expect(supportsHealthProbe('http-402')).toBe(false);
  });
});

describe('a seller registering data services', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-data-services-'));
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));
  const provider = (serviceApiProtocols: Provider['serviceApiProtocols']): Provider => ({
    name: 'api402',
    services: ['flights', 'chat'],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    serviceApiProtocols,
    serviceUnitBillingModels: { flights: { 'http-402': perCall(0.005) } },
    maxConcurrency: 1,
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: async (request) => ({ requestId: request.requestId, statusCode: 200, headers: {}, body: new Uint8Array() }),
  });

  it('refuses a service on http-402 and another protocol before serving it, naming both', () => {
    const node = new AntseedNode({ role: 'seller', dataDir });
    expect(() => node.registerProvider(provider({ flights: ['openai-chat-completions', 'http-402'] })))
      .toThrow('Provider "api402" cannot serve its data services: Service "flights" announces http-402 with openai-chat-completions');
  });

  it('refuses a data price whose service does not announce the data protocol', () => {
    const node = new AntseedNode({ role: 'seller', dataDir });
    expect(() => node.registerProvider(provider({ chat: ['openai-chat-completions'] })))
      .toThrow('Provider "api402" cannot serve its data services: Service "flights" lists a http-402 price but does not announce http-402');
    expect(() => node.registerProvider(provider(undefined)))
      .toThrow('Service "flights" lists a http-402 price but does not announce http-402');
  });

  it('serves a chat service and a data service side by side under two names', () => {
    const node = new AntseedNode({ role: 'seller', dataDir });
    expect(() => node.registerProvider(provider({ flights: ['http-402'], chat: ['openai-chat-completions'] }))).not.toThrow();
  });
});
