import { afterEach, describe, expect, it, vi } from 'vitest';
import plugin from './index.js';
import { anthropicModelReasoning, announceAnthropicReasoning } from '@antseed/provider-core';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function mockFetch(answer: (url: URL) => Response | Promise<Response>) {
  const fetchMock = vi.fn().mockImplementation(async (input: string) => answer(new URL(input)));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const yes = { supported: true };
const no = { supported: false };

/** A Models API entry, as documented; ids are placeholders. */
function model(id: string, effort: unknown, thinking: unknown = { supported: true, types: { adaptive: yes, between_tools: yes, disabled: yes, enabled: yes } }) {
  return {
    type: 'model',
    id,
    display_name: id,
    created_at: '2026-01-01T00:00:00Z',
    lifecycle: 'active',
    capabilities: { batch: yes, citations: yes, effort, image_input: yes, pdf_input: yes, structured_outputs: yes, thinking },
  };
}

const allLevels = { supported: true, low: yes, medium: yes, high: yes, max: yes, xhigh: yes };
const listing = (data: unknown[], more?: { has_more: boolean; last_id: string }) => ({
  data,
  first_id: (data[0] as { id?: string } | undefined)?.id ?? null,
  has_more: more?.has_more ?? false,
  last_id: more?.last_id ?? (data.at(-1) as { id?: string } | undefined)?.id ?? null,
});

/** Started as `antseed seller start` starts it: `init()`, then the capability fill. */
async function startedProvider(config: Record<string, string>) {
  const provider = plugin.createProvider({ ANTHROPIC_API_KEY: 'sk-ant-test', ...config });
  await provider.init?.();
  await provider.fillCapabilities?.();
  return provider;
}

describe('reasoning efforts from the Models API', () => {
  it('fills the supported levels with the relay key, version and base URL only', async () => {
    const fetchMock = mockFetch(() => json(listing([
      model('model-a', allLevels),
      model('model-b', { supported: true, low: yes, medium: yes, high: yes, max: yes, xhigh: null }),
    ])));
    const provider = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'alias-a,model-b',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"alias-a":"model-a"}',
    });
    expect(provider.serviceCapabilities?.['alias-a']).toEqual({ reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    expect(provider.serviceCapabilities?.['model-b']).toEqual({ reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'max'] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const [url, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe('https://api.anthropic.com/v1/models');
      expect(parsed.searchParams.get('limit')).toBe('1000');
      expect(init.headers).toEqual({ 'x-api-key': 'sk-ant-test', 'anthropic-version': '2023-06-01' });
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('fills nothing when effort is not supported, and leaves reasoning to thinking.supported', async () => {
    mockFetch(() => json(listing([
      model('no-effort', { supported: false, low: no, medium: no, high: no, max: no, xhigh: null }),
      model('no-thinking', { supported: true, low: yes, medium: no, high: yes, max: no, xhigh: null }, { supported: false }),
      model('no-capabilities', undefined),
    ])));
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'no-effort,no-thinking,no-capabilities' });
    expect(provider.serviceCapabilities?.['no-effort']).toBeUndefined();
    expect(provider.serviceCapabilities?.['no-thinking']).toEqual({ reasoningEfforts: ['low', 'high'] });
    expect(provider.serviceCapabilities?.['no-capabilities']).toBeUndefined();
  });

  it('keeps what the seller configured and never fills reasoning false', async () => {
    mockFetch(() => json(listing([model('model-a', allLevels)])));
    const provider = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'own,empty,off,other',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"own":"model-a","empty":"model-a","off":"model-a","other":"model-a"}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({
        own: { reasoningEfforts: ['high'] },
        empty: { reasoningEfforts: [] },
        off: { reasoning: false },
        other: { contextWindow: 200000 },
      }),
    });
    expect(provider.serviceCapabilities?.own).toEqual({ reasoningEfforts: ['high'] });
    expect(provider.serviceCapabilities?.empty).toEqual({ reasoningEfforts: [] });
    expect(provider.serviceCapabilities?.off).toEqual({ reasoning: false });
    expect(provider.serviceCapabilities?.other).toEqual({ contextWindow: 200000, reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
  });

  it('follows has_more and last_id, and stops once every model is found', async () => {
    const fetchMock = mockFetch((url) => {
      const after = url.searchParams.get('after_id');
      if (!after) return json(listing([model('newer', allLevels)], { has_more: true, last_id: 'newer' }));
      if (after === 'newer') return json(listing([model('older', { ...allLevels, xhigh: null })], { has_more: true, last_id: 'older' }));
      return json(listing([model('oldest', allLevels)]));
    });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'older' });
    expect(provider.serviceCapabilities?.older).toEqual({ reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'max'] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get('after_id')).toBe('newer');
  });

  it('stops after a few pages of a listing that never ends', async () => {
    let page = 0;
    const fetchMock = mockFetch((url) => {
      if (url.pathname !== '/v1/models') return json({ type: 'error', error: { type: 'not_found_error' } }, 404);
      page += 1;
      return json(listing([model(`model-${page}`, allLevels)], { has_more: true, last_id: `model-${page}` }));
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'missing' });
      expect(provider.serviceCapabilities?.missing).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
    // Five pages, then the model the pages did not reach is looked up on its own.
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(new URL(String(fetchMock.mock.calls[5]![0])).pathname).toBe('/v1/models/missing');
  });

  it('looks up a model the listing does not name by id, such as an alias', async () => {
    // The listing names models by id; only `GET /v1/models/{model_id}` resolves an alias.
    const fetchMock = mockFetch((url) => {
      if (url.pathname === '/v1/models') return json(listing([model('model-a-20260101', allLevels)]));
      if (url.pathname === '/v1/models/model-a') return json(model('model-a-20260101', { ...allLevels, xhigh: null }));
      return json({ type: 'error', error: { type: 'not_found_error' } }, 404);
    });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'model-a,model-a-20260101' });
    expect(provider.serviceCapabilities?.['model-a']).toEqual({ reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'max'] });
    expect(provider.serviceCapabilities?.['model-a-20260101']).toEqual({ reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(init.headers).toEqual({ 'x-api-key': 'sk-ant-test', 'anthropic-version': '2023-06-01' });
    expect(init.redirect).toBe('error');
  });

  it('logs the lookup it could not read, and looks nothing up when the listing failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockFetch((url) => url.pathname === '/v1/models'
        ? json(listing([model('model-a', allLevels)]))
        : json({ type: 'error', error: { type: 'not_found_error' } }, 404));
      const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'model-a,unknown' });
      expect(provider.serviceCapabilities?.['model-a']?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(provider.serviceCapabilities?.unknown).toBeUndefined();
      expect(warn.mock.calls.map((call) => String(call[0])))
        .toEqual(['reasoning efforts: could not read /v1/models/{model_id} for 1 model on api.anthropic.com; announcing no list']);

      warn.mockClear();
      const fetchMock = mockFetch(() => json({ type: 'error', error: { type: 'api_error' } }, 500));
      await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'model-a' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves capabilities unchanged and logs one line when the listing fails, is too large or times out', async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => json({ type: 'error', error: { type: 'authentication_error' } }, 401),
      () => new Response(new Uint8Array(4 * 1024 * 1024 + 1).fill(0x20)),
      () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
      () => Promise.reject(new TypeError('fetch failed')),
      () => new Response('<html>not json</html>'),
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const answer of answers) {
        warn.mockClear();
        mockFetch(answer);
        const provider = await startedProvider({
          ANTSEED_ALLOWED_SERVICES: 'model-a',
          ANTSEED_SERVICE_CAPABILITIES_JSON: '{"model-a":{"contextWindow":200000}}',
        });
        expect(provider.serviceCapabilities?.['model-a']).toEqual({ contextWindow: 200000 });
        const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('reasoning efforts:'));
        expect(lines).toEqual(['reasoning efforts: could not read /v1/models on api.anthropic.com; announcing no list']);
        expect(lines[0]).not.toContain('sk-ant-test');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('treats a page without a data array as a failed read: earlier pages kept, nothing looked up', async () => {
    const fetchMock = mockFetch((url) => (url.searchParams.get('after_id')
      ? json({ type: 'error' })
      : json(listing([model('model-a', allLevels)], { has_more: true, last_id: 'model-a' }))));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'model-a,model-b' });
      expect(provider.serviceCapabilities?.['model-a']?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(provider.serviceCapabilities?.['model-b']).toBeUndefined();
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual(['reasoning efforts: could not read /v1/models on api.anthropic.com; announcing no list']);
    } finally {
      warn.mockRestore();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('looks up a few models at a time', async () => {
    let inFlight = 0;
    let most = 0;
    const fetchMock = mockFetch(async (url) => {
      if (url.pathname === '/v1/models') return json(listing([]));
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return json(model(decodeURIComponent(url.pathname.split('/').at(-1)!), allLevels));
    });
    const services = Array.from({ length: 20 }, (_, i) => `alias-${i}`);
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: services.join(',') });
    expect(fetchMock).toHaveBeenCalledTimes(21);
    expect(most).toBe(4);
    for (const service of services) expect(provider.serviceCapabilities?.[service]?.reasoningEfforts).toHaveLength(5);
  });

  it('ends the whole read at one deadline, however many lookups are left', async () => {
    // Every lookup hangs until the read is aborted.
    const hang = vi.fn().mockImplementation(async (input: string, init: RequestInit) => {
      if (new URL(input).pathname === '/v1/models') return json(listing([]));
      return new Promise((_resolve, reject) => {
        if (init.signal?.aborted) reject(init.signal.reason);
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    const capabilities = {};
    const services = Array.from({ length: 12 }, (_, i) => `alias-${i}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    try {
      await announceAnthropicReasoning(
        'https://api.anthropic.com', {}, services, Object.fromEntries(services.map((s) => [s, ['anthropic-messages' as const]])),
        capabilities, (service) => service, hang as unknown as typeof fetch, 50,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      // The first four lookups were sent; the rest were not, once the deadline passed.
      expect(hang).toHaveBeenCalledTimes(5);
    } finally {
      warn.mockRestore();
    }
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(capabilities).toEqual({});
  });

  it('reads nothing at init: an older host that never calls fillCapabilities announces the configured capabilities', async () => {
    const fetchMock = mockFetch(() => json(listing([model('model-a', allLevels)])));
    const provider = plugin.createProvider({ ANTHROPIC_API_KEY: 'sk-ant-test', ANTSEED_ALLOWED_SERVICES: 'model-a' });
    await provider.init?.();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(provider.serviceCapabilities).toEqual({});
    await provider.fillCapabilities?.();
    expect(provider.serviceCapabilities?.['model-a']?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('makes no call when every list is configured', async () => {
    const fetchMock = mockFetch(() => json(listing([])));
    const provider = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'model-a',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"model-a":{"reasoningEfforts":["high"]}}',
    });
    expect(provider.serviceCapabilities?.['model-a']).toEqual({ reasoningEfforts: ['high'] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads only the documented levels', () => {
    expect(anthropicModelReasoning(null)).toBeNull();
    expect(anthropicModelReasoning({ capabilities: null })).toBeNull();
    expect(anthropicModelReasoning({ capabilities: { effort: { supported: 'yes', low: yes } } })).toBeNull();
    expect(anthropicModelReasoning({ capabilities: { effort: { supported: true, low: yes, ultra: yes, high: { supported: 'true' } } } }))
      .toEqual({ efforts: ['low'], reasons: false });
  });
});
