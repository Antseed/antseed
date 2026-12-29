import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Provider } from '@antseed/node';
import plugin from './index.js';
import { modelEntryQuantization, modelEntryReasoning, modelsListingPath, modelsListingUrl, veniceModelTokenLimits } from './reasoning.js';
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
// Entries of Venice's text listing, trimmed to the reasoning and quantization fields:
// levels + fp8, reasoning without levels + not-available, no reasoning + fp16.
const veniceListing = {
  object: 'list',
  type: 'text',
  data: [
    { id: 'qwen3-5-397b-a17b', object: 'model', type: 'text', model_spec: { capabilities: { quantization: 'fp8', supportsFunctionCalling: true, supportsReasoning: true, supportsReasoningEffort: true, reasoningEffortOptions: ['none', 'low', 'medium', 'high'], defaultReasoningEffort: 'low' } } },
    { id: 'z-ai-glm-5-3', object: 'model', type: 'text', model_spec: { capabilities: { quantization: 'not-available', supportsFunctionCalling: true, supportsReasoning: true, supportsReasoningEffort: false } } },
    { id: 'venice-uncensored-1-2', object: 'model', type: 'text', model_spec: { capabilities: { quantization: 'fp16', supportsFunctionCalling: true, supportsReasoning: false, supportsReasoningEffort: false } } },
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
          'model capabilities: could not read the model listing (its path rewrite is not a path on the base URL) on upstream.example; announcing only the configured values for the services it would have filled',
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
      expect(lines).toEqual(['model capabilities: could not read the model listing on upstream.example; announcing only the configured values for the services it would have filled']);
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
    expect(provider.serviceCapabilities?.qwen).toEqual({ reasoning: true, reasoningEfforts: ['none', 'low', 'medium', 'high'], quantization: 'fp8' });
    expect(provider.serviceCapabilities?.['z-ai-glm-5-3']).toBeUndefined();
    expect(provider.serviceCapabilities?.['venice-uncensored-1-2']).toEqual({ quantization: 'fp16' });
    expect(provider.serviceCapabilities?.['venice-sd35']).toEqual(image);
  });

  it('fills only Chat Completions reasoning on Venice: a service that also offers Responses gets quantization only', async () => {
    mockFetch(() => json(veniceListing));
    const provider = await startedProvider({
      OPENAI_PROVIDER_FLAVOR: 'venice',
      ANTSEED_ALLOWED_SERVICES: 'qwen3-5-397b-a17b,with-responses',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"with-responses":"qwen3-5-397b-a17b"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"with-responses":["openai-responses"]}',
    });
    expect(provider.serviceCapabilities?.['qwen3-5-397b-a17b']?.reasoningEfforts).toEqual(['none', 'low', 'medium', 'high']);
    expect(provider.serviceCapabilities?.['with-responses']?.reasoningEfforts).toBeUndefined();
    expect(provider.serviceCapabilities?.['with-responses']?.quantization).toBe('fp8');
  });

  it('fills no levels for Chat Completions when the body injection turns Venice\'s thinking off, and still reads the rest', async () => {
    const fetchMock = mockFetch(() => json(veniceListing));
    const start = (inject: unknown, capabilities?: Record<string, unknown>) => startedProvider({
      OPENAI_PROVIDER_FLAVOR: 'venice',
      ANTSEED_ALLOWED_SERVICES: 'qwen3-5-397b-a17b',
      OPENAI_BODY_INJECT_JSON: JSON.stringify(inject),
      ...(capabilities ? { ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify(capabilities) } : {}),
    });
    const off = await start({ venice_parameters: { disable_thinking: true } });
    // The listing is read for the model's weights and token limits, which thinking does not change.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(off.serviceCapabilities?.['qwen3-5-397b-a17b']?.reasoningEfforts).toBeUndefined();
    expect(off.serviceCapabilities?.['qwen3-5-397b-a17b']?.reasoning).toBeUndefined();
    // When those are configured too, nothing needs the listing and it is not read.
    fetchMock.mockClear();
    const settled = await start({ venice_parameters: { disable_thinking: true } }, { 'qwen3-5-397b-a17b': { quantization: 'fp8', contextWindow: 1000, maxOutputTokens: 500 } });
    expect(settled.fillCapabilities).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    const on = await start({ venice_parameters: { disable_thinking: false, include_venice_system_prompt: false } });
    expect(on.serviceCapabilities?.['qwen3-5-397b-a17b']?.reasoningEfforts).toEqual(['none', 'low', 'medium', 'high']);
  });

  it('fills no levels when the body injection turns thinking off the way other upstreams do', async () => {
    const fetchMock = mockFetch(() => json(effortListing));
    const start = (inject: unknown, capabilities?: Record<string, unknown>) => startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      OPENAI_BODY_INJECT_JSON: JSON.stringify(inject),
      ...(capabilities ? { ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify(capabilities) } : {}),
    });
    for (const off of [
      { thinking: { type: 'disabled' } },
      { enable_thinking: false },
      { chat_template_kwargs: { enable_thinking: false } },
      { chat_template_kwargs: { thinking: false } },
    ]) {
      const provider = await start(off);
      expect(provider.serviceCapabilities?.['reasoner-c']?.reasoningEfforts, JSON.stringify(off)).toBeUndefined();
      // When the weights and token limits are configured too, no listing read is scheduled.
      fetchMock.mockClear();
      const settled = await start(off, { 'reasoner-c': { quantization: 'bf16', contextWindow: 1000, maxOutputTokens: 500 } });
      expect(settled.fillCapabilities, JSON.stringify(off)).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    }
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
        expect(lines).toEqual(index < 4 ? ['model capabilities: could not read the model listing on upstream.example; announcing only the configured values for the services it would have filled'] : []);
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

  it('makes no call when every limit, list and label is configured', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"reasoner-c":{"contextWindow":1000,"maxOutputTokens":500,"reasoning":false,"quantization":"fp8"}}',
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

  it('fills limits only from /v1/models, and only for a service none of whose formats a rewrite takes elsewhere', async () => {
    mockFetch(() => json(limitsListing));
    const limits = { contextWindow: 131072, maxOutputTokens: 32768 };
    const start = async (rewrite: Record<string, string>) => (await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'chat,mixed,configured',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"chat":"groq-style","mixed":"groq-style","configured":"groq-style"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"mixed":["openai-responses"],"configured":["openai-responses"]}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"configured":{"contextWindow":64000}}',
      OPENAI_PATH_REWRITE_JSON: JSON.stringify(rewrite),
    })).serviceCapabilities;
    const configured = { contextWindow: 64000 };

    // The relay sends a query no rewrite names to /v1, whose window may be smaller than the one another prefix lists.
    const both = { '/v1/chat/completions': '/v3/chat/completions', '/v1/responses': '/v3/responses' };
    for (const rewrite of [
      { '/v1/chat/completions': '/v3/chat/completions' },
      both,
      { ...both, '/v1/responses?compat=1': '/v3/responses' },
      { '/v1/chat/completions?api-version=1': '/v4/chat/completions' },
      { '/V1/chat/completions': '/v3/chat/completions' },
      { '/v1/models': '/catalog/models' },
    ]) expect(await start(rewrite), JSON.stringify(rewrite)).toEqual({ configured });

    // Responses goes elsewhere, for every request, one query or a path under it: only Chat Completions alone fills.
    for (const rewrite of [
      { '/v1/responses': '/beta/responses' },
      { '/v1/responses?preview=1': '/beta/responses' },
      { '/v1/responses?preview=1': '/v1/responses?deployment=preview' },
      { '/v1/responses/compact': '/beta/responses/compact' },
    ]) expect(await start(rewrite), JSON.stringify(rewrite)).toEqual({ chat: limits, configured });
  });

  it('fills no limit for a Messages service when a rewrite takes its /v1/complete path elsewhere', async () => {
    mockFetch(() => json(limitsListing));
    for (const from of ['/v1/complete', '/V1/Complete']) {
      const provider = await startedProvider({
        ...generic,
        ANTSEED_ALLOWED_SERVICES: 'messages',
        ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"messages":"groq-style"}',
        ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"messages":["anthropic-messages"]}',
        OPENAI_PATH_REWRITE_JSON: JSON.stringify({ [from]: '/v3/complete' }),
      });
      expect(provider.serviceCapabilities?.messages, from).toBeUndefined();
    }
  });

  it('keeps levels and limits when a rewrite only strips a query', async () => {
    mockFetch(() => json(limitsListing));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"reasoner-c":["openai-responses"]}',
      OPENAI_PATH_REWRITE_JSON: '{"/v1/responses?compat=1":"/v1/responses"}',
    });
    expect(provider.serviceCapabilities?.['reasoner-c']).toEqual({ reasoning: true, reasoningEfforts: ['low', 'high'], contextWindow: 200000, maxOutputTokens: 64000 });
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

  it('fills only the window when the body injection sets an output cap', async () => {
    mockFetch(() => json(limitsListing));
    for (const field of ['max_completion_tokens', 'max_tokens', 'max_output_tokens']) {
      const provider = await startedProvider({
        ...generic,
        ANTSEED_ALLOWED_SERVICES: 'model,own',
        ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"model":"reasoner-c","own":"reasoner-c"}',
        ANTSEED_SERVICE_CAPABILITIES_JSON: '{"model":{"reasoning":false},"own":{"reasoning":false,"maxOutputTokens":512}}',
        OPENAI_BODY_INJECT_JSON: JSON.stringify({ [field]: 512 }),
      });
      expect(provider.serviceCapabilities, field).toEqual({
        model: { reasoning: false, contextWindow: 200000 },
        own: { reasoning: false, maxOutputTokens: 512, contextWindow: 200000 },
      });
    }
  });

  it('reads nothing when only an output cap is unset and the injection sets one', async () => {
    const fetchMock = mockFetch(() => json(limitsListing));
    const provider = await startedProvider({
      ...generic,
      ANTSEED_ALLOWED_SERVICES: 'reasoner-c',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"reasoner-c":{"contextWindow":100000,"reasoning":false,"quantization":"fp8"}}',
      OPENAI_BODY_INJECT_JSON: '{"max_tokens":512}',
    });
    expect(provider.fillCapabilities).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fills no limit for image or speech services', async () => {
    const fetchMock = mockFetch(() => json({ data: [{ id: 'gpt-image-1', context_length: 32000 }, { id: 'tts-1', context_length: 4096 }] }));
    const provider = await startedProvider({ ...generic, ANTSEED_ALLOWED_SERVICES: 'gpt-image-1,tts-1' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(provider.serviceCapabilities?.['gpt-image-1']).toEqual({ outputs: ['image'] });
    expect(provider.serviceCapabilities?.['tts-1']).toEqual({ inputs: ['text'], outputs: ['audio'] });
  });

  it('reads Venice\'s model_spec.availableContextTokens and maxCompletionTokens, or its top-level context_length', async () => {
    const fetchMock = mockFetch(() => json({
      object: 'list',
      data: [
        { id: 'spec', type: 'text', context_length: 262144, model_spec: { availableContextTokens: 262144, maxCompletionTokens: 65536, capabilities: { supportsReasoning: false } } },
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
    expect(veniceModelTokenLimits({ model_spec: { availableContextTokens: 1024 }, context_length: 2048 })).toEqual({ contextWindow: 1024, maxOutputTokens: undefined });
  });

  it('logs one line when the listing fails, and leaves capabilities unchanged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockFetch(() => json({ error: 'unavailable' }, 503));
      const provider = await startedProvider({ ...generic, ANTSEED_ALLOWED_SERVICES: 'groq-style', ANTSEED_SERVICE_CAPABILITIES_JSON: '{"groq-style":{"reasoning":false}}' });
      expect(provider.serviceCapabilities?.['groq-style']).toEqual({ reasoning: false });
      expect(warn.mock.calls.map((call) => String(call[0])))
        .toEqual(['model capabilities: could not read the model listing on upstream.example; announcing only the configured values for the services it would have filled']);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('quantization from the upstream model listing', () => {
  it('fills top-level quantization and Venice model_spec.capabilities.quantization in the same listing read', async () => {
    const fetchMock = mockFetch(() => json({
      object: 'list',
      data: [
        { id: 'model-fp8', quantization: 'FP8', effort: { supported_levels: ['low', 'high'] } },
        { id: 'model-unknown', quantization: 'unknown' },
      ],
    }));
    const generic = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'model-fp8,model-unknown,override',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"override":"model-fp8"}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"override":{"quantization":"bf16"}}',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(generic.serviceCapabilities?.['model-fp8']).toEqual({
      reasoning: true,
      reasoningEfforts: ['low', 'high'],
      quantization: 'fp8',
    });
    expect(generic.serviceCapabilities?.['model-unknown']).toBeUndefined();
    expect(generic.serviceCapabilities?.override).toEqual({
      quantization: 'bf16',
      reasoning: true,
      reasoningEfforts: ['low', 'high'],
    });

    // Venice's real-shaped listing: fp8 kept, not-available ignored, fp16 kept.
    mockFetch(() => json(veniceListing));
    const venice = await startedProvider({
      OPENAI_PROVIDER_FLAVOR: 'venice',
      ANTSEED_ALLOWED_SERVICES: 'qwen3-5-397b-a17b,z-ai-glm-5-3,venice-uncensored-1-2',
    });
    expect(venice.serviceCapabilities?.['qwen3-5-397b-a17b']?.quantization).toBe('fp8');
    expect(venice.serviceCapabilities?.['z-ai-glm-5-3']).toBeUndefined();
    expect(venice.serviceCapabilities?.['venice-uncensored-1-2']).toEqual({ quantization: 'fp16' });
  });

  it('fills quantization for mixed-protocol text services and when thinking is disabled, while skipping fallback-served services', async () => {
    mockFetch(() => json({
      object: 'list',
      data: [{ id: 'model-fp8', quantization: 'fp8', effort: { supported_levels: ['low', 'high'] } }],
    }));
    const provider = await startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      ANTSEED_ALLOWED_SERVICES: 'primary-only,mixed,with-fallback',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"primary-only":"model-fp8","mixed":"model-fp8","with-fallback":"model-fp8"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"mixed":["anthropic-messages"]}',
      OPENAI_BODY_INJECT_JSON: '{"enable_thinking":false}',
      ANTSEED_FALLBACK_UPSTREAMS_JSON: JSON.stringify([{ baseUrl: 'https://backup.example', services: ['with-fallback'] }]),
    });
    expect(provider.serviceCapabilities?.['primary-only']).toEqual({ quantization: 'fp8' });
    expect(provider.serviceCapabilities?.mixed).toEqual({ quantization: 'fp8' });
    expect(provider.serviceCapabilities?.['with-fallback']).toBeUndefined();
  });

  it('skips inferred quantization when a service exposes Responses, or a path under it, on a different path prefix from the listing', async () => {
    mockFetch(() => json({
      object: 'list',
      data: [{ id: 'model-fp8', quantization: 'fp8' }],
    }));
    for (const rewrite of ['{"/v1/responses":"/v4/responses"}', '{"/v1/responses/compact":"/v4/responses/compact"}']) {
      const provider = await startedProvider({
        OPENAI_BASE_URL: 'https://upstream.example',
        OPENAI_PATH_REWRITE_JSON: rewrite,
        ANTSEED_ALLOWED_SERVICES: 'chat-only,split-responses,split-override',
        ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"chat-only":"model-fp8","split-responses":"model-fp8","split-override":"model-fp8"}',
        ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"split-responses":["openai-responses"],"split-override":["openai-responses"]}',
        ANTSEED_SERVICE_CAPABILITIES_JSON: '{"split-override":{"quantization":"bf16"}}',
      });
      expect(provider.serviceCapabilities?.['chat-only']).toEqual({ quantization: 'fp8' });
      expect(provider.serviceCapabilities?.['split-responses'], rewrite).toBeUndefined();
      expect(provider.serviceCapabilities?.['split-override']).toEqual({ quantization: 'bf16' });
    }
  });

  it('leaves quantization unset when the listing is not /v1/models or a rewrite takes a text path elsewhere', async () => {
    mockFetch(() => json({ object: 'list', data: [{ id: 'model-fp8', quantization: 'fp8' }] }));
    const start = (rewrite: Record<string, string>) => startedProvider({
      OPENAI_BASE_URL: 'https://upstream.example',
      OPENAI_PATH_REWRITE_JSON: JSON.stringify(rewrite),
      ANTSEED_ALLOWED_SERVICES: 'chat,messages,configured',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"chat":"model-fp8","messages":"model-fp8","configured":"model-fp8"}',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"messages":["anthropic-messages"]}',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"configured":{"quantization":"bf16"}}',
    });
    const quantization = async (rewrite: Record<string, string>) => {
      const { serviceCapabilities } = await start(rewrite);
      return ['chat', 'messages', 'configured'].map((service) => serviceCapabilities?.[service]?.quantization);
    };
    // The listing is read from /a, and every chat request goes to /b.
    expect(await quantization({ '/v1/models': '/a/models', '/v1/chat/completions': '/b/chat/completions' }))
      .toEqual([undefined, undefined, 'bf16']);
    // Only Messages goes elsewhere.
    expect(await quantization({ '/v1/messages': '/b/messages' })).toEqual(['fp8', undefined, 'bf16']);
    // The same other prefix for all of them: the relay still sends a query that no rewrite names to /v1.
    expect(await quantization({ '/v1/chat/completions': '/a/chat/completions', '/v1/messages': '/a/messages' }))
      .toEqual([undefined, undefined, 'bf16']);
    expect(await quantization({ '/v1/models': '/a/models', '/v1/chat/completions': '/a/chat/completions', '/v1/messages': '/a/messages' }))
      .toEqual([undefined, undefined, 'bf16']);
    // The bare path stays on /v1, and the relay sends the path with a query elsewhere.
    expect(await quantization({ '/v1/chat/completions?variant=alternate': '/b/chat/completions' }))
      .toEqual([undefined, undefined, 'bf16']);
    expect(await quantization({ '/v1/messages?beta=true': '/b/messages' })).toEqual(['fp8', undefined, 'bf16']);
    // Another query may pick another deployment.
    expect(await quantization({ '/v1/messages?beta=true': '/v1/messages?variant=alternate' })).toEqual(['fp8', undefined, 'bf16']);
    // A rewrite that stays on its path, or one of a path no service offers, changes nothing.
    expect(await quantization({ '/v1/chat/completions': '/v1/chat/completions', '/v1/messages?beta=true': '/v1/messages', '/v1/embeddings': '/b/embeddings' }))
      .toEqual(['fp8', 'fp8', 'bf16']);
    expect(await quantization({ '/v1/messages?beta=true': '/v1/messages?beta=true' })).toEqual(['fp8', 'fp8', 'bf16']);
  });

  it('logs one line when only quantization was pending and the listing fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockFetch(() => json({ error: 'unavailable' }, 503));
      await startedProvider({
        OPENAI_BASE_URL: 'https://upstream.example',
        ANTSEED_ALLOWED_SERVICES: 'model-a',
        ANTSEED_SERVICE_CAPABILITIES_JSON: '{"model-a":{"reasoning":false,"contextWindow":1000,"maxOutputTokens":500}}',
      });
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        'model capabilities: could not read the model listing on upstream.example; announcing only the configured values for the services it would have filled',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('recognises only valid quantization labels', () => {
    expect(modelEntryQuantization(null)).toBeNull();
    expect(modelEntryQuantization({ id: 'x', quantization: 'unknown' })).toBeNull();
    expect(modelEntryQuantization({ id: 'x', quantization: 'fp 8' })).toBeNull();
    expect(modelEntryQuantization({ id: 'x', quantization: 'BF16' })).toBe('bf16');
    expect(modelEntryQuantization({ id: 'x', model_spec: { capabilities: { quantization: 'FP8' } } })).toBe('fp8');
    expect(modelEntryQuantization({ id: 'x', model_spec: { capabilities: { quantization: 'not-available' } } })).toBeNull();
  });
});
