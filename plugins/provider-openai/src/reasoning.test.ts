import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider } from '@antseed/node';
import plugin from './index.js';
import { injectsOutputCap, modelEntryReasoning, modelsListingPath, modelsListingUrl, tokenLimitProtocols, veniceModelTokenLimits } from './reasoning.js';
import { VeniceImageEditProvider } from './venice-image-edit.js';

// The node's own start check, which refuses same-name providers that disagree on a shared service.
// It is internal to @antseed/node, so the test loads it from the workspace build.
const { assertSameNameUpstreamsAgree } = await import(
  new URL('../../../packages/node/dist/seller-request-handler.js', import.meta.url).href
) as { assertSameNameUpstreamsAgree: (providers: readonly Provider[]) => void };

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(answer: () => Response | Promise<Response>) {
  const fetchMock = vi.fn().mockImplementation(async () => answer());
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Shapes of the vendors' own model listings; ids and hosts are placeholders, except Venice's.
const xaiListing = {
  object: 'list',
  data: [
    { id: 'reasoner-a', object: 'model', capabilities: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'], default_reasoning_effort: 'high' } },
    { id: 'plain-b', object: 'model', capabilities: { reasoning_effort: null } },
  ],
};
const effortListing = {
  object: 'list',
  data: [{ id: 'reasoner-c', object: 'model', owned_by: 'example', effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } }],
};
// Entries of Venice's text listing, trimmed to the reasoning fields: levels, reasoning without levels, no reasoning.
const veniceListing = {
  object: 'list',
  type: 'text',
  data: [
    { id: 'qwen3-5-397b-a17b', object: 'model', type: 'text', model_spec: { capabilities: { supportsFunctionCalling: true, supportsReasoning: true, supportsReasoningEffort: true, reasoningEffortOptions: ['none', 'low', 'medium', 'high'], defaultReasoningEffort: 'low' } } },
    { id: 'z-ai-glm-5-3', object: 'model', type: 'text', model_spec: { capabilities: { supportsFunctionCalling: true, supportsReasoning: true, supportsReasoningEffort: false } } },
    { id: 'venice-uncensored-1-2', object: 'model', type: 'text', model_spec: { capabilities: { supportsFunctionCalling: true, supportsReasoning: false, supportsReasoningEffort: false } } },
  ],
};

/** Started as `antseed seller start` starts it: `init()`, then the capability fill. */
async function startedProvider(config: Record<string, string>) {
  const provider = await plugin.createProvider({ OPENAI_API_KEY: 'sk-test-key', ...config });
  await provider.init?.();
  await provider.fillCapabilities?.();
  return provider;
}

describe('reasoning efforts from the upstream model listing', () => {
  it('fills the list and reasoning from capabilities.reasoning_effort', async () => {
    const fetchMock = mockFetch(() => json(xaiListing));
    const provider = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'grok,plain-b',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"grok":"reasoner-a"}',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://upstream.example/v1/models');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-test-key');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(provider.serviceCapabilities?.grok).toEqual({ reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] });
    expect(provider.serviceCapabilities?.['plain-b']).toBeUndefined();
  });

  it('fills from effort.supported_levels', async () => {
    mockFetch(() => json(effortListing));
    const provider = await startedProvider({ OPENAI_BASE_URL: 'https://upstream.example', ANTSEED_ALLOWED_SERVICES: 'reasoner-c' });
    expect(provider.serviceCapabilities?.['reasoner-c']).toEqual({ reasoning: true, reasoningEfforts: ['low', 'high', 'max'] });
  });

  it('reads the listing next to a rewritten chat path', async () => {
    const fetchMock = mockFetch(() => json(effortListing));
    const provider = await startedProvider({
      OPENAI_BASE_URL: 'https://rewrite.example/api',
      OPENAI_PATH_REWRITE_JSON: '{"/v1/chat/completions":"/v3/chat/completions"}',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
    });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://rewrite.example/api/v3/models');
    expect(provider.serviceCapabilities?.['reasoner-c']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(modelsListingPath({ '/v1/models': '/custom/models' })).toBe('/custom/models');
    expect(modelsListingPath({ '/v1/chat/completions': '/chat/completions' })).toBe('/models');
    expect(modelsListingPath(undefined)).toBe('/v1/models');
  });

  it('fills nothing when a rewritten chat path has no listing next to it', async () => {
    const fetchMock = mockFetch(() => json(effortListing));
    const chat = { '/v1/chat/completions': '/v3/chat/completions?deployment=preview' };
    const start = (rewrite: Record<string, string>) => startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      OPENAI_PATH_REWRITE_JSON: JSON.stringify(rewrite),
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
    });
    const unlisted = await start(chat);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(unlisted.serviceCapabilities).toBeUndefined();
    expect(unlisted.fillCapabilities).toBeUndefined();
    expect(modelsListingPath(chat)).toBeNull();
    // The seller names the listing for that deployment.
    const listed = await start({ ...chat, '/v1/models': '/v3/models' });
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual(['https://upstream.example/v3/models']);
    expect(listed.serviceCapabilities?.['reasoner-c']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
  });

  it('ignores a rewrite that is not a string, and init still resolves', async () => {
    expect(modelsListingPath({ '/v1/chat/completions': 4 } as unknown as Record<string, string>)).toBe('/v1/models');
    expect(modelsListingPath({ '/v1/models': null, '/v1/chat/completions': '/v3/chat/completions' } as unknown as Record<string, string>)).toBe('/v3/models');
    const fetchMock = mockFetch(() => json(effortListing));
    const provider = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      OPENAI_PATH_REWRITE_JSON: '{"/v1/chat/completions": 4}',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
    });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://upstream.example/v1/models');
    expect(provider.serviceCapabilities?.['reasoner-c']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
  });

  it('sends the extra headers the relay sends, filtered as the relay filters them', async () => {
    const fetchMock = mockFetch(() => json(effortListing));
    await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      OPENAI_EXTRA_HEADERS_JSON: '{"x-example-org":"org-1","x-internal-route":"r1","content-length":"12","host":"other.example"}',
      OPENAI_STRIP_HEADER_PREFIXES: 'x-internal-',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
    });
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toEqual({ authorization: 'Bearer sk-test-key', 'x-example-org': 'org-1' });
  });

  it('sends nothing when the listing path would leave the base URL, and keeps the base path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const rewrite of ['@evil.example/v1/models', 'evil.example/v1/models', '//evil.example/v1/models', 'https://evil.example/v1/models', '/v1/models?x=1', '/v1\\models']) {
        warn.mockClear();
        const fetchMock = mockFetch(() => json(effortListing));
        const provider = await startedProvider({
          OPENAI_BASE_URL: 'https://upstream.example',
          OPENAI_PATH_REWRITE_JSON: JSON.stringify({ '/v1/models': rewrite }),
          ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(provider.serviceCapabilities?.['reasoner-c']).toBeUndefined();
        expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
          'model capabilities: could not read the model listing (its path rewrite is not a path on the base URL) on upstream.example; announcing no reasoning efforts or token limits for the services it would have filled',
        ]);
      }
    } finally {
      warn.mockRestore();
    }
    expect(modelsListingUrl('https://upstream.example/api/', '/custom/models')).toBe('https://upstream.example/api/custom/models');
    expect(modelsListingUrl('not a url', '/v1/models')).toBeNull();
  });

  it('logs the host only, never a key in the base path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockFetch(() => json({ error: 'unauthorized' }, 401));
      await startedProvider({ OPENAI_BASE_URL: 'https://upstream.example/key-sk-path-secret', ANTSEED_ALLOWED_SERVICES: 'reasoner-c' });
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines).toEqual(['model capabilities: could not read the model listing on upstream.example; announcing no reasoning efforts or token limits for the services it would have filled']);
    } finally {
      warn.mockRestore();
    }
  });

  it('fills nothing for a service a fallback upstream may serve, or whose model the body injection replaces', async () => {
    const fetchMock = mockFetch(() => json(effortListing));
    const withFallback = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c,primary-only',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"primary-only":"reasoner-c"}',
      ANTSEED_FALLBACK_UPSTREAMS_JSON: JSON.stringify([{ baseUrl: 'https://backup.example', services: ['Reasoner-C'] }]),
    });
    expect(withFallback.serviceCapabilities?.['reasoner-c']).toBeUndefined();
    expect(withFallback.serviceCapabilities?.['primary-only']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    const everyService = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      ANTSEED_FALLBACK_UPSTREAMS_JSON: JSON.stringify([{ baseUrl: 'https://backup.example' }]),
    });
    expect(everyService.serviceCapabilities).toBeUndefined();
    const injected = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      OPENAI_BODY_INJECT_JSON: '{"model":"other-model"}',
    });
    expect(injected.serviceCapabilities).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fills nothing for a format whose effort field the body injection sets, or whose path leaves the listing\'s prefix', async () => {
    mockFetch(() => json(effortListing));
    const services = {
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c,with-responses',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"with-responses":"reasoner-c"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"with-responses":["openai-responses"]}',
    };
    const filled = (provider: Provider) => Object.keys(provider.serviceCapabilities ?? {}).sort();
    const start = (config: Record<string, string>) => startedProvider({ OPENAI_BASE_URL: 'https://upstream.example', ...services, ...config });
    expect(filled(await start({}))).toEqual(['reasoner-c', 'with-responses']);
    expect(filled(await start({ OPENAI_BODY_INJECT_JSON: '{"reasoning_effort":"high"}' }))).toEqual([]);
    expect(filled(await start({ OPENAI_BODY_INJECT_JSON: '{"reasoning":{"effort":"high"}}' }))).toEqual(['reasoner-c']);
    // Deep-merged: a summary setting keeps the buyer's effort.
    expect(filled(await start({ OPENAI_BODY_INJECT_JSON: '{"reasoning":{"summary":"auto"}}' }))).toEqual(['reasoner-c', 'with-responses']);
    // Responses elsewhere than next to the listing.
    expect(filled(await start({ OPENAI_PATH_REWRITE_JSON: '{"/v1/chat/completions":"/v3/chat/completions"}' }))).toEqual(['reasoner-c']);
    expect(filled(await start({ OPENAI_PATH_REWRITE_JSON: '{"/v1/responses":"/beta/responses"}' }))).toEqual(['reasoner-c']);
    expect(filled(await start({ OPENAI_PATH_REWRITE_JSON: '{"/v1/chat/completions":"/v3/chat/completions","/v1/responses":"/v3/responses"}' })))
      .toEqual(['reasoner-c', 'with-responses']);
    // A listing the seller named: Chat Completions is filled from it, Responses only when it sits next to it.
    expect(filled(await start({ OPENAI_PATH_REWRITE_JSON: '{"/v1/models":"/custom/models"}' }))).toEqual(['reasoner-c']);
    expect(filled(await start({ OPENAI_PATH_REWRITE_JSON: '{"/v1/models":"/custom/models","/v1/responses":"/custom/responses"}' })))
      .toEqual(['reasoner-c', 'with-responses']);
  });

  it('reads nothing at init: an older host that never calls fillCapabilities announces the configured capabilities', async () => {
    // Two same-name upstreams: one lists levels, the other fails.
    const fetchMock = vi.fn().mockImplementation(async (url: string) =>
      url.startsWith('https://lists.example') ? json(effortListing) : json({ error: 'unavailable' }, 503));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const configured = { ANTSEED_ALLOWED_SERVICES: 'reasoner-c', ANTSEED_SERVICE_CAPABILITIES_JSON: '{"reasoner-c":{"contextWindow":64000}}' };
    const a = await plugin.createProvider({ OPENAI_API_KEY: 'sk-test-key', OPENAI_BASE_URL: 'https://lists.example', ...configured });
    const b = await plugin.createProvider({ OPENAI_API_KEY: 'sk-test-key', OPENAI_BASE_URL: 'https://fails.example', ...configured });
    await a.init?.();
    await b.init?.();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(a.serviceCapabilities?.['reasoner-c']).toEqual({ contextWindow: 64000 });
    expect(() => assertSameNameUpstreamsAgree([a, b])).not.toThrow();
    // The fill is the host's step.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await a.fillCapabilities?.();
      await b.fillCapabilities?.();
    } finally {
      warn.mockRestore();
    }
    expect(a.serviceCapabilities?.['reasoner-c']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(b.serviceCapabilities?.['reasoner-c']).toEqual({ contextWindow: 64000 });
  });

  it('keeps the fill on a provider the Venice image edit wrapper wraps', async () => {
    const delegate = await plugin.createProvider({ OPENAI_API_KEY: 'sk-test-key', OPENAI_BASE_URL: 'https://upstream.example', ANTSEED_ALLOWED_SERVICES: 'reasoner-c' });
    mockFetch(() => json(effortListing));
    const wrapped = new VeniceImageEditProvider(delegate, {});
    await wrapped.fillCapabilities?.();
    expect(wrapped.serviceCapabilities?.['reasoner-c']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
  });

  it('fills Venice chat services from its model listing, through the image edit wrapper, and leaves image services alone', async () => {
    const fetchMock = mockFetch(() => json(veniceListing));
    const provider = await plugin.createProvider({
      OPENAI_API_KEY: 'sk-test-key',
      OPENAI_PROVIDER_FLAVOR: 'venice',
      ANTSEED_ALLOWED_SERVICES: 'qwen,z-ai-glm-5-3,venice-uncensored-1-2,venice-sd35',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"qwen":"qwen3-5-397b-a17b"}',
    });
    expect(provider).toBeInstanceOf(VeniceImageEditProvider);
    expect(provider.fillCapabilities).toBeTypeOf('function');
    await provider.init?.();
    const image = structuredClone(provider.serviceCapabilities?.['venice-sd35']);
    await provider.fillCapabilities?.();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.venice.ai/api/v1/models');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-test-key');
    expect(provider.serviceCapabilities?.qwen).toEqual({ reasoning: true, reasoningEfforts: ['none', 'low', 'medium', 'high'] });
    expect(provider.serviceCapabilities?.['z-ai-glm-5-3']).toBeUndefined();
    expect(provider.serviceCapabilities?.['venice-uncensored-1-2']).toBeUndefined();
    expect(provider.serviceCapabilities?.['venice-sd35']).toEqual(image);
  });

  it('fills only Chat Completions on Venice: a service that also offers Responses is left alone', async () => {
    mockFetch(() => json(veniceListing));
    const provider = await startedProvider({
      OPENAI_PROVIDER_FLAVOR: 'venice',
      ANTSEED_ALLOWED_SERVICES: 'qwen3-5-397b-a17b,with-responses',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"with-responses":"qwen3-5-397b-a17b"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"with-responses":["openai-responses"]}',
    });
    expect(provider.serviceCapabilities?.['qwen3-5-397b-a17b']?.reasoningEfforts).toEqual(['none', 'low', 'medium', 'high']);
    expect(provider.serviceCapabilities?.['with-responses']).toBeUndefined();
  });

  it('fills no levels for Chat Completions when the body injection turns Venice\'s thinking off, and still reads token limits', async () => {
    const fetchMock = mockFetch(() => json(veniceListing));
    const start = (inject: unknown) => startedProvider({
      OPENAI_PROVIDER_FLAVOR: 'venice',
      ANTSEED_ALLOWED_SERVICES: 'qwen3-5-397b-a17b',
      OPENAI_BODY_INJECT_JSON: JSON.stringify(inject),
    });
    const off = await start({ venice_parameters: { disable_thinking: true } });
    // The listing is read for the model's window and output cap, which thinking does not change.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(off.serviceCapabilities?.['qwen3-5-397b-a17b']).toBeUndefined();
    const on = await start({ venice_parameters: { disable_thinking: false, include_venice_system_prompt: false } });
    expect(on.serviceCapabilities?.['qwen3-5-397b-a17b']?.reasoningEfforts).toEqual(['none', 'low', 'medium', 'high']);
  });

  it('fills no levels when the body injection turns thinking off the way other upstreams do', async () => {
    const fetchMock = mockFetch(() => json(effortListing));
    const start = (inject: unknown) => startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      OPENAI_BODY_INJECT_JSON: JSON.stringify(inject),
    });
    const offs = [
      { thinking: { type: 'disabled' } },
      { enable_thinking: false },
      { chat_template_kwargs: { enable_thinking: false } },
      { chat_template_kwargs: { thinking: false } },
    ];
    for (const off of offs) {
      const provider = await start(off);
      expect(provider.serviceCapabilities?.['reasoner-c'], JSON.stringify(off)).toBeUndefined();
    }
    // Read once each for token limits, which thinking does not change; the listing names none here.
    expect(fetchMock).toHaveBeenCalledTimes(offs.length);
    const on = await start({ thinking: { type: 'enabled' }, enable_thinking: true, chat_template_kwargs: { enable_thinking: true } });
    expect(on.serviceCapabilities?.['reasoner-c']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
  });

  it('keeps what the seller configured and never fills reasoning false', async () => {
    mockFetch(() => json(effortListing));
    const provider = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'own,off,own-other',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"own":"reasoner-c","off":"reasoner-c","own-other":"reasoner-c"}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({
        own: { reasoningEfforts: ['adaptive'] },
        off: { reasoning: false },
        'own-other': { contextWindow: 64000 },
      }),
    });
    expect(provider.serviceCapabilities?.own).toEqual({ reasoningEfforts: ['adaptive'] });
    expect(provider.serviceCapabilities?.off).toEqual({ reasoning: false });
    expect(provider.serviceCapabilities?.['own-other']).toEqual({ contextWindow: 64000, reasoning: true, reasoningEfforts: ['low', 'high', 'max'] });
  });

  it('drops a list with an invalid label or a duplicate, whole', async () => {
    mockFetch(() => json({
      data: [
        { id: 'bad-label', effort: { supported_levels: ['low', 'very high'] } },
        { id: 'duplicate', capabilities: { reasoning_effort: ['low', 'low'] } },
      ],
    }));
    const provider = await startedProvider({ OPENAI_BASE_URL: 'https://upstream.example', ANTSEED_ALLOWED_SERVICES: 'bad-label,duplicate' });
    expect(provider.serviceCapabilities?.['bad-label']).toBeUndefined();
    expect(provider.serviceCapabilities?.duplicate).toBeUndefined();
  });

  it('leaves capabilities unchanged when the listing fails, is too large or times out', async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => json({ error: 'unauthorized' }, 401),
      () => new Response(new Uint8Array(4 * 1024 * 1024 + 1).fill(0x20)),
      () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
      () => new Response('<html>not json</html>'),
      () => json({ data: [{ id: 'reasoner-c', model_spec: { capabilities: { supportsReasoning: true } } }] }),
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [index, answer] of answers.entries()) {
        warn.mockClear();
        mockFetch(answer);
        const provider = await startedProvider({
          OPENAI_BASE_URL: 'https://upstream.example',
          ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
          ANTSEED_SERVICE_CAPABILITIES_JSON: '{"reasoner-c":{"contextWindow":64000}}',
        });
        expect(provider.serviceCapabilities?.['reasoner-c']).toEqual({ contextWindow: 64000 });
        // A read that failed says so in one line, with the host only; an answer without levels is not a failure.
        const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('model capabilities:'));
        expect(lines).toEqual(index < 4 ? ['model capabilities: could not read the model listing on upstream.example; announcing no reasoning efforts or token limits for the services it would have filled'] : []);
        expect(lines.join('\n')).not.toContain('sk-test-key');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('does not read the OpenRouter catalogue, nor list image services', async () => {
    const fetchMock = mockFetch(() => json(effortListing));
    expect((await plugin.createProvider({ OPENAI_API_KEY: 'sk-test-key', OPENAI_PROVIDER_FLAVOR: 'openrouter', ANTSEED_ALLOWED_SERVICES: 'reasoner-c' })).fillCapabilities).toBeUndefined();
    const openrouter = await startedProvider({ OPENAI_BASE_URL: 'https://openrouter.ai/api', ANTSEED_ALLOWED_SERVICES: 'reasoner-c' });
    expect(openrouter.fillCapabilities).toBeUndefined();
    expect(openrouter.serviceCapabilities).toBeUndefined();
    const images = await startedProvider({ OPENAI_BASE_URL: 'https://upstream.example', ANTSEED_ALLOWED_SERVICES: 'gpt-image-1' });
    expect(images.serviceCapabilities?.['gpt-image-1']).toEqual({ outputs: ['image'] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fills nothing for a service that also offers a format the listing does not describe', async () => {
    mockFetch(() => json(effortListing));
    const provider = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c,both,with-responses',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"both":"reasoner-c","with-responses":"reasoner-c"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"both":["anthropic-messages"],"with-responses":["openai-responses"]}',
    });
    // `/v1/models` describes Chat Completions and Responses, not `output_config.effort` on Messages.
    expect(provider.serviceCapabilities?.both).toBeUndefined();
    expect(provider.serviceCapabilities?.['with-responses']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(provider.serviceCapabilities?.['reasoner-c']?.reasoningEfforts).toEqual(['low', 'high', 'max']);
  });

  it('recognises only the documented entry shapes', () => {
    expect(modelEntryReasoning(null)).toBeNull();
    expect(modelEntryReasoning({ id: 'x' })).toBeNull();
    expect(modelEntryReasoning({ id: 'x', capabilities: { reasoning_effort: null } })).toBeNull();
    expect(modelEntryReasoning({ id: 'x', effort: {} })).toBeNull();
    expect(modelEntryReasoning({ id: 'x', effort: { supported_levels: ['none'] } })).toEqual({ efforts: ['none'], reasons: false });
  });

  it('reads Venice\'s model_spec.capabilities.reasoningEffortOptions, and whether the model reasons from supportsReasoning', () => {
    const [levels, noLevels, plain] = veniceListing.data;
    expect(modelEntryReasoning(levels)).toEqual({ efforts: ['none', 'low', 'medium', 'high'], reasons: true });
    expect(modelEntryReasoning(noLevels)).toBeNull();
    expect(modelEntryReasoning(plain)).toBeNull();
    expect(modelEntryReasoning({ id: 'x', model_spec: { capabilities: { reasoningEffortOptions: ['low'] } } })).toEqual({ efforts: ['low'], reasons: false });
    expect(modelEntryReasoning({ id: 'x', model_spec: { capabilities: { supportsReasoning: true, reasoningEffortOptions: null } } })).toBeNull();
  });

  it('reads no Venice levels when the entry says the model takes no reasoning effort', () => {
    const capabilities = { supportsReasoning: true, supportsReasoningEffort: false, reasoningEffortOptions: ['low', 'high'] };
    expect(modelEntryReasoning({ id: 'x', model_spec: { capabilities } })).toBeNull();
  });
});

describe('token limits from the upstream model listing', () => {
  // Entries named by the fields vLLM, Together and Groq use; ids and hosts are placeholders.
  const limitsListing = {
    object: 'list',
    data: [
      { id: 'together-style', object: 'model', context_length: 131072, max_tokens: 999999999 },
      { id: 'groq-style', object: 'model', context_window: 131072, max_completion_tokens: 32768 },
      { id: 'vllm-style', object: 'model', max_model_len: 32768 },
      { id: 'output-only', object: 'model', max_output_tokens: 8192 },
      { id: 'bare-max-tokens', object: 'model', max_tokens: 131072 },
      { id: 'contradicts', object: 'model', context_length: 8192, max_completion_tokens: 16384 },
      { id: 'reasoner-c', object: 'model', context_length: 200000, max_completion_tokens: 64000, effort: { supported_levels: ['low', 'high'] } },
    ],
  };
  const generic = { OPENAI_BASE_URL: 'https://upstream.example' };

  it('reads only fields that name a window or an output cap, never a bare max_tokens', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const provider = await startedProvider({ ...generic, ANTSEED_ALLOWED_SERVICES: 'together-style,groq-style,vllm-style,output-only,bare-max-tokens,contradicts' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(provider.serviceCapabilities).toEqual({
      'together-style': { contextWindow: 131072 },
      'groq-style': { contextWindow: 131072, maxOutputTokens: 32768 },
      'vllm-style': { contextWindow: 32768 },
      'output-only': { maxOutputTokens: 8192 },
      contradicts: { contextWindow: 8192 },
    });
  });

  it('fills the limits and reasoning levels from the one read', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const provider = await startedProvider({ ...generic, ANTSEED_ALLOWED_SERVICES: 'alias', ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"alias":"reasoner-c"}' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(provider.serviceCapabilities?.alias).toEqual({ reasoning: true, reasoningEfforts: ['low', 'high'], contextWindow: 200000, maxOutputTokens: 64000 });
  });

  it('fills limits for reasoning false, a configured list, an injected effort or thinking switch, and every text format', async () => {
    mockFetch(() => json(limitsListing));
    const limits = { contextWindow: 200000, maxOutputTokens: 64000 };
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'off,own,formats',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"off":"reasoner-c","own":"reasoner-c","formats":"reasoner-c"}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ off: { reasoning: false }, own: { reasoningEfforts: ['adaptive'] } }),
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"formats":["openai-responses","anthropic-messages"]}',
      OPENAI_BODY_INJECT_JSON: '{"reasoning_effort":"high","chat_template_kwargs":{"enable_thinking":false}}',
    });
    expect(provider.serviceCapabilities).toEqual({
      off: { reasoning: false, ...limits },
      own: { reasoningEfforts: ['adaptive'], ...limits },
      formats: limits,
    });
  });

  it('keeps the limits the seller configured', async () => {
    mockFetch(() => json(limitsListing));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'tier,small,both',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"tier":"reasoner-c","small":"reasoner-c","both":"reasoner-c"}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({
        tier: { contextWindow: 100000, reasoning: false },
        small: { contextWindow: 32000, reasoning: false },
        both: { contextWindow: 64000, maxOutputTokens: 4000, reasoning: false },
      }),
    });
    expect(provider.serviceCapabilities?.tier).toEqual({ contextWindow: 100000, reasoning: false, maxOutputTokens: 64000 });
    // An output cap larger than the configured window is dropped.
    expect(provider.serviceCapabilities?.small).toEqual({ contextWindow: 32000, reasoning: false });
    expect(provider.serviceCapabilities?.both).toEqual({ contextWindow: 64000, maxOutputTokens: 4000, reasoning: false });
  });

  it('makes no call when every limit and list is configured', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"reasoner-c":{"contextWindow":1000,"maxOutputTokens":500,"reasoning":false}}',
    });
    expect(provider.fillCapabilities).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fills no limit for a service a fallback upstream may serve, whose model the injection replaces, or without a listing', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const withFallback = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'groq-style,primary-only',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"primary-only":"groq-style"}',
      ANTSEED_FALLBACK_UPSTREAMS_JSON: JSON.stringify([{ baseUrl: 'https://backup.example', services: ['groq-style'] }]),
    });
    // The backup may have a smaller window.
    expect(withFallback.serviceCapabilities?.['groq-style']).toBeUndefined();
    expect(withFallback.serviceCapabilities?.['primary-only']).toEqual({ contextWindow: 131072, maxOutputTokens: 32768 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    for (const config of [
      { ANTSEED_FALLBACK_UPSTREAMS_JSON: JSON.stringify([{ baseUrl: 'https://backup.example' }]) },
      { OPENAI_BODY_INJECT_JSON: '{"model":"other-model"}' },
      { OPENAI_PATH_REWRITE_JSON: '{"/v1/chat/completions":"/v3/chat/completions?deployment=preview"}' },
    ]) {
      const provider = await startedProvider({ ...generic, ANTSEED_ALLOWED_SERVICES: 'groq-style', ...config });
      expect(provider.fillCapabilities, JSON.stringify(config)).toBeUndefined();
      expect(provider.serviceCapabilities, JSON.stringify(config)).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fills a shared limit only when every format of the service is sent next to the listing', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const services = {
      ANTSEED_ALLOWED_SERVICES: 'chat,mixed,configured',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"chat":"groq-style","mixed":"groq-style","configured":"groq-style"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"mixed":["openai-responses"],"configured":["openai-responses"]}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"configured":{"contextWindow":64000}}',
    };
    const limits = { contextWindow: 131072, maxOutputTokens: 32768 };
    // Chat Completions and Responses rewritten to different prefixes: /v3/models describes the Chat deployment only,
    // so a service that also offers Responses gets no limit from it, and keeps the one the seller set.
    const split = await startedProvider({
      ...generic,
      ...services,
      OPENAI_PATH_REWRITE_JSON: '{"/v1/chat/completions":"/v3/chat/completions","/v1/responses":"/beta/responses"}',
    });
    expect(split.serviceCapabilities).toEqual({ chat: limits, configured: { contextWindow: 64000 } });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['https://upstream.example/v3/models']);

    // The same prefix, or no rewrite at all: the listing describes both formats.
    for (const rewrite of ['{"/v1/chat/completions":"/v3/chat/completions","/v1/responses":"/v3/responses"}', undefined]) {
      const provider = await startedProvider({ ...generic, ...services, ...(rewrite ? { OPENAI_PATH_REWRITE_JSON: rewrite } : {}) });
      expect(provider.serviceCapabilities, rewrite).toEqual({ chat: limits, mixed: limits, configured: { contextWindow: 64000, maxOutputTokens: 32768 } });
    }

    // An explicit listing describes only the formats sent next to it: here Chat Completions, not the unrewritten Responses.
    const explicit = await startedProvider({
      ...generic,
      ...services,
      OPENAI_PATH_REWRITE_JSON: '{"/v1/models":"/catalog/models","/v1/chat/completions":"/catalog/chat/completions"}',
    });
    expect(explicit.serviceCapabilities).toEqual({ chat: limits, configured: { contextWindow: 64000 } });
    // Nor Chat Completions when the explicit listing sits elsewhere: a service awaiting only limits reads nothing.
    fetchMock.mockClear();
    const elsewhere = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'groq-style',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"groq-style":{"reasoning":false}}',
      OPENAI_PATH_REWRITE_JSON: '{"/v1/models":"/catalog/models"}',
    });
    expect(elsewhere.fillCapabilities).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a format with a query-keyed rewrite as sent elsewhere, since the relay matches the path with its query', async () => {
    const messagesWithQuery = {
      '/v1/chat/completions': '/v3/chat/completions',
      '/v1/messages': '/v3/messages',
      '/v1/messages?beta=true': '/legacy/messages?beta=true',
    };
    expect(tokenLimitProtocols(messagesWithQuery)).toEqual(['openai-chat-completions']);
    const chatWithQuery = { '/v1/chat/completions?api-version=1': '/v4/chat/completions?api-version=2' };
    expect(tokenLimitProtocols(chatWithQuery)).not.toContain('openai-chat-completions');

    // A service offering Chat Completions and Messages gets no limit: `?beta=true` Messages requests go to another deployment.
    mockFetch(() => json(limitsListing));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'chat,mixed',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"chat":"groq-style","mixed":"groq-style"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"mixed":["anthropic-messages"]}',
      OPENAI_PATH_REWRITE_JSON: JSON.stringify(messagesWithQuery),
    });
    expect(provider.serviceCapabilities).toEqual({ chat: { contextWindow: 131072, maxOutputTokens: 32768 } });
  });

  it('gives a service offering Chat Completions and Responses the smaller of the output caps the listing gives each', async () => {
    mockFetch(() => json({ data: [{ id: 'two-caps', context_length: 131072, max_completion_tokens: 16384, max_output_tokens: 4096 }] }));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'chat,both,configured',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"chat":"two-caps","both":"two-caps","configured":"two-caps"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"both":["openai-responses"],"configured":["openai-responses"]}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"configured":{"maxOutputTokens":8192}}',
    });
    expect(provider.serviceCapabilities).toEqual({
      chat: { contextWindow: 131072, maxOutputTokens: 16384 },
      both: { contextWindow: 131072, maxOutputTokens: 4096 },
      configured: { contextWindow: 131072, maxOutputTokens: 8192 },
    });
  });

  it('does not read the OpenRouter catalogue, whose window is the largest across its hosts', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    for (const config of [{ OPENAI_PROVIDER_FLAVOR: 'openrouter' }, { OPENAI_BASE_URL: 'https://openrouter.ai/api' }]) {
      const provider = await startedProvider({ ...config, ANTSEED_ALLOWED_SERVICES: 'groq-style' });
      expect(provider.fillCapabilities).toBeUndefined();
      expect(provider.serviceCapabilities).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fills only the window of a service whose format gets an injected output cap', async () => {
    mockFetch(() => json(limitsListing));
    const start = (inject: Record<string, unknown>) => startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'chat,mixed,own',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"chat":"reasoner-c","mixed":"reasoner-c","own":"reasoner-c"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"mixed":["openai-responses"],"own":["openai-responses"]}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"chat":{"reasoning":false},"mixed":{"reasoning":false},"own":{"reasoning":false,"maxOutputTokens":512}}',
      OPENAI_BODY_INJECT_JSON: JSON.stringify(inject),
    });
    const both = { reasoning: false, contextWindow: 200000, maxOutputTokens: 64000 };
    const windowOnly = { reasoning: false, contextWindow: 200000 };
    const own = { reasoning: false, maxOutputTokens: 512, contextWindow: 200000 };
    // Responses' cap: only the service that also offers Responses loses the model's own output cap.
    expect((await start({ max_output_tokens: 512 })).serviceCapabilities).toEqual({ chat: both, mixed: windowOnly, own });
    // Chat Completions' caps reach both services, since both offer Chat Completions.
    for (const inject of [{ max_completion_tokens: 512 }, { max_tokens: 512 }]) {
      expect((await start(inject)).serviceCapabilities, JSON.stringify(inject)).toEqual({ chat: windowOnly, mixed: windowOnly, own });
    }
    expect(injectsOutputCap(['anthropic-messages'], { max_tokens: 1 })).toBe(true);
    expect(injectsOutputCap(['anthropic-messages'], { max_completion_tokens: 1 })).toBe(false);
    expect(injectsOutputCap(['openai-chat-completions'], { max_output_tokens: 1 })).toBe(false);
    expect(injectsOutputCap(undefined, { max_tokens: 1 })).toBe(false);
  });

  it('reads nothing for a service whose only missing limit is an output cap the injection sets', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"reasoner-c":{"contextWindow":100000,"reasoning":false}}',
      OPENAI_BODY_INJECT_JSON: '{"max_tokens":512}',
    });
    expect(provider.fillCapabilities).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(provider.serviceCapabilities?.['reasoner-c']).toEqual({ contextWindow: 100000, reasoning: false });
  });

  it('fills no limit for a fallback service named __proto__, alone or beside another', async () => {
    mockFetch(() => json({ data: [{ id: '__proto__', context_length: 8192 }, { id: 'other', context_length: 8192 }, { id: 'primary', context_length: 8192 }] }));
    for (const services of [['__proto__'], ['__proto__', 'other']]) {
      const provider = await startedProvider({
        ...generic,
        ANTSEED_ALLOWED_SERVICES: '__proto__,other,primary',
        ANTSEED_FALLBACK_UPSTREAMS_JSON: JSON.stringify([{ baseUrl: 'https://backup.example', services }]),
      });
      const caps = provider.serviceCapabilities ?? {};
      expect(Object.hasOwn(caps, '__proto__'), services.join()).toBe(false);
      expect(caps.primary, services.join()).toEqual({ contextWindow: 8192 });
      expect(Object.hasOwn(caps, 'other'), services.join()).toBe(services.length === 1);
    }
  });

  it('reads nothing at all on an OpenRouter base URL with Venice flavor, for text and speech services', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const provider = await plugin.createProvider({
      OPENAI_API_KEY: 'sk-test-key',
      OPENAI_BASE_URL: 'https://openrouter.ai/api',
      OPENAI_PROVIDER_FLAVOR: 'venice',
      ANTSEED_ALLOWED_SERVICES: 'groq-style,tts-1',
    });
    expect(provider.serviceApiProtocols?.['tts-1']).toEqual(['openai-audio-speech']);
    await provider.init?.();
    await provider.fillCapabilities?.();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads no catalogue on an OpenRouter base URL, whatever the flavor', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    for (const flavor of ['venice', 'generic']) {
      const provider = await startedProvider({ OPENAI_BASE_URL: 'https://openrouter.ai/api', OPENAI_PROVIDER_FLAVOR: flavor, ANTSEED_ALLOWED_SERVICES: 'groq-style' });
      expect(provider.fillCapabilities, flavor).toBeUndefined();
      expect(provider.serviceCapabilities, flavor).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('classifies and fills services named __proto__ and constructor by their own entries', async () => {
    mockFetch(() => json({ data: [{ id: 'model-p', context_length: 8192 }, { id: 'constructor', context_length: 4096 }] }));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: '__proto__,constructor,other',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"__proto__":"model-p","other":"model-o"}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"__proto__":{"maxOutputTokens":1024}}',
    });
    expect(Object.hasOwn(provider.serviceApiProtocols ?? {}, '__proto__')).toBe(true);
    expect(provider.serviceApiProtocols?.constructor).toEqual(['openai-chat-completions']);
    const caps = provider.serviceCapabilities!;
    expect(Object.getPrototypeOf(caps)).toBe(Object.prototype);
    expect(Object.hasOwn(caps, '__proto__') && caps['__proto__']).toEqual({ maxOutputTokens: 1024, contextWindow: 8192 });
    expect(caps.constructor).toEqual({ contextWindow: 4096 });
  });

  it('fills no limit for image or speech services', async () => {
    const fetchMock = mockFetch(() => json({ data: [{ id: 'gpt-image-1', context_length: 32000 }, { id: 'tts-1', context_length: 4096 }] }));
    const provider = await startedProvider({ ...generic, ANTSEED_ALLOWED_SERVICES: 'gpt-image-1,tts-1' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(provider.serviceCapabilities?.['gpt-image-1']).toEqual({ outputs: ['image'] });
    expect(provider.serviceCapabilities?.['tts-1']).toEqual({ inputs: ['text'], outputs: ['audio'] });
  });

  it('reads Venice\'s model_spec.availableContextTokens and maxCompletionTokens, else its top-level context_length', async () => {
    const fetchMock = mockFetch(() => json({
      object: 'list',
      data: [
        { id: 'spec', type: 'text', context_length: 1, model_spec: { availableContextTokens: 262144, maxCompletionTokens: 65536, capabilities: { supportsReasoning: false } } },
        { id: 'top-level', type: 'text', context_length: 131072, model_spec: { capabilities: {} } },
        // Venice's field, not the generic ones: a generic name on a Venice entry is not read.
        { id: 'generic-names', type: 'text', max_completion_tokens: 4096, model_spec: { capabilities: {} } },
      ],
    }));
    const provider = await startedProvider({ OPENAI_PROVIDER_FLAVOR: 'venice', ANTSEED_ALLOWED_SERVICES: 'spec,top-level,generic-names,venice-sd35' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.venice.ai/api/v1/models');
    expect(provider.serviceCapabilities?.spec).toEqual({ contextWindow: 262144, maxOutputTokens: 65536 });
    expect(provider.serviceCapabilities?.['top-level']).toEqual({ contextWindow: 131072 });
    expect(provider.serviceCapabilities?.['generic-names']).toBeUndefined();
    expect(provider.serviceCapabilities?.['venice-sd35']).toEqual({ outputs: ['image'], inputs: ['text'] });
    expect(veniceModelTokenLimits(null)).toBeNull();
    expect(veniceModelTokenLimits({ model_spec: { availableContextTokens: null }, context_length: 2048 })).toEqual({ contextWindow: 2048, maxOutputTokens: undefined });
  });

  it('logs one line when the listing fails, and leaves capabilities unchanged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockFetch(() => json({ error: 'unavailable' }, 503));
      const provider = await startedProvider({ ...generic, ANTSEED_ALLOWED_SERVICES: 'groq-style', ANTSEED_SERVICE_CAPABILITIES_JSON: '{"groq-style":{"reasoning":false}}' });
      expect(provider.serviceCapabilities?.['groq-style']).toEqual({ reasoning: false });
      expect(warn.mock.calls.map((call) => String(call[0])))
        .toEqual(['model capabilities: could not read the model listing on upstream.example; announcing no reasoning efforts or token limits for the services it would have filled']);
    } finally {
      warn.mockRestore();
    }
  });
});
