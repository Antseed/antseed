import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServiceCapabilities } from '@antseed/node';
import plugin from './index.js';
import { announceLocalReasoning, llamaCppReasoning, llamaCppTokenLimits, ollamaReasoning, ollamaTokenLimits } from './reasoning.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const notFound = () => new Response('404 page not found', { status: 404 });

/** Answers `/props`, `/api/show` and `/v1/models` by path; anything else is a 404. */
function mockServer(routes: {
  props?: (url: URL) => Response | Promise<Response>;
  show?: (model: string) => Response | Promise<Response>;
  models?: () => Response | Promise<Response>;
}) {
  const fetchMock = vi.fn().mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/props' && routes.props) return routes.props(url);
    if (url.pathname === '/api/show' && routes.show) return routes.show((JSON.parse(String(init?.body)) as { model: string }).model);
    if (url.pathname === '/v1/models' && routes.models) return routes.models();
    return notFound();
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

/** Started as `antseed seller start` starts it: `init()`, then the capability fill. */
async function startedProvider(config: Record<string, string>) {
  const provider = await plugin.createProvider({ LOCAL_LLM_BASE_URL: 'http://localhost:11434', ...config });
  await provider.init?.();
  await provider.fillCapabilities?.();
  return provider;
}

// Ollama `/api/show` and llama.cpp `/props` shapes; model names are placeholders.
const ollamaShow = { capabilities: ['completion', 'thinking'], thinking: { values: ['low', 'medium', 'high'], default: 'medium' } };
const llamaProps = {
  model_path: '../models/example.gguf',
  chat_template_caps: { reasoning_effort_levels: ['none', 'low', 'medium', 'high', 'xhigh'], reasoning_effort_rejected: ['xhigh'] },
};

describe('reasoning efforts from Ollama', () => {
  it('fills the list from /api/show', async () => {
    const fetchMock = mockServer({ show: (model) => (model === 'example-model:20b' ? json(ollamaShow) : notFound()) });
    const provider = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'example',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"example":"example-model:20b"}',
    });
    expect(provider.serviceCapabilities?.example).toEqual({ reasoning: true, reasoningEfforts: ['low', 'medium', 'high'] });
    const show = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/show')) as [string, RequestInit];
    expect(show[1].method).toBe('POST');
    expect(show[1].redirect).toBe('error');
  });

  it('fills nothing for an on/off model, a model that cannot think, or one without thinking metadata', async () => {
    mockServer({
      show: (model) => json(model === 'onoff'
        ? { thinking: { values: [true, false], default: false } }
        : model === 'plain' ? { thinking: { values: [false], default: false } } : { capabilities: ['completion'] }),
    });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'onoff,plain,legacy' });
    expect(provider.serviceCapabilities?.onoff).toBeUndefined();
    expect(provider.serviceCapabilities?.plain).toBeUndefined();
    expect(provider.serviceCapabilities?.legacy).toBeUndefined();
  });

  it('keeps what the seller configured and never fills reasoning false', async () => {
    mockServer({ show: () => json(ollamaShow) });
    const provider = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'own,off,empty',
      ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({
        own: { reasoningEfforts: ['high'] },
        off: { reasoning: false },
        empty: { reasoningEfforts: [] },
      }),
    });
    expect(provider.serviceCapabilities?.own).toEqual({ reasoningEfforts: ['high'] });
    expect(provider.serviceCapabilities?.off).toEqual({ reasoning: false });
    expect(provider.serviceCapabilities?.empty).toEqual({ reasoningEfforts: [] });
  });

  it('drops a list with an invalid label, whole', async () => {
    mockServer({ show: () => json({ thinking: { values: ['low', 'very high', 3] } }) });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'bad-list' });
    expect(provider.serviceCapabilities?.['bad-list']).toBeUndefined();
  });
});

describe('reasoning efforts from llama.cpp', () => {
  it('fills the levels the template accepts and asks for the model without loading it', async () => {
    const fetchMock = mockServer({ props: () => json(llamaProps) });
    const provider = await startedProvider({ LOCAL_LLM_BASE_URL: 'http://127.0.0.1:8080/', ANTSEED_ALLOWED_SERVICES: 'example' });
    expect(provider.serviceCapabilities?.example).toEqual({ reasoning: true, reasoningEfforts: ['none', 'low', 'medium', 'high'] });
    const props = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(props.origin + props.pathname).toBe('http://127.0.0.1:8080/props');
    expect(props.searchParams.get('model')).toBe('example');
    expect(props.searchParams.get('autoload')).toBe('false');
    // Recognised from the first answer: Ollama's endpoint is not tried.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fills nothing from a template without levels', async () => {
    mockServer({ props: () => json({ chat_template_caps: {} }) });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
    expect(provider.serviceCapabilities?.example).toBeUndefined();
  });

  it('sends the key the relay uses', async () => {
    const fetchMock = mockServer({ props: () => json(llamaProps) });
    await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example', LOCAL_LLM_API_KEY: 'local-key' });
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toEqual({ authorization: 'Bearer local-key' });
  });
});

describe('a local server that does not answer', () => {
  it('leaves capabilities unchanged and starts when both endpoints fail, are too large or time out', async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => json({ error: 'boom' }, 500),
      () => new Response(new Uint8Array(4 * 1024 * 1024 + 1).fill(0x20)),
      () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
      () => Promise.reject(new TypeError('fetch failed')),
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const answer of answers) {
        warn.mockClear();
        mockServer({ props: answer, show: answer });
        const provider = await startedProvider({
          ANTSEED_ALLOWED_SERVICES: 'example,second',
          ANTSEED_SERVICE_CAPABILITIES_JSON: '{"example":{"contextWindow":32000}}',
          LOCAL_LLM_API_KEY: 'local-key',
        });
        expect(provider.serviceCapabilities?.example).toEqual({ contextWindow: 32000 });
        // One line for the server however many models failed, with the host only.
        const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('model capabilities:'));
        expect(lines).toEqual(['model capabilities: could not read /props or /api/show on localhost:11434; announcing no reasoning efforts or token limits for the services it would have filled']);
        expect(lines[0]).not.toContain('local-key');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('never logs the configured base path, which can hold a key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Every request under the base path fails, so the read is reported.
      globalThis.fetch = vi.fn().mockImplementation(async () => json({ error: 'boom' }, 500)) as unknown as typeof fetch;
      await startedProvider({ LOCAL_LLM_BASE_URL: 'http://localhost:8080/key-sk-path-secret', ANTSEED_ALLOWED_SERVICES: 'example' });
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual(['model capabilities: could not read /props or /api/show on localhost:8080; announcing no reasoning efforts or token limits for the services it would have filled']);
    } finally {
      warn.mockRestore();
    }
  });

  it('reads nothing at init: an older host that never calls fillCapabilities announces the configured capabilities', async () => {
    const fetchMock = mockServer({ props: () => json(llamaProps) });
    const provider = await plugin.createProvider({ LOCAL_LLM_BASE_URL: 'http://localhost:11434', ANTSEED_ALLOWED_SERVICES: 'example' });
    await provider.init?.();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(provider.serviceCapabilities).toEqual({});
    await provider.fillCapabilities?.();
    expect(provider.serviceCapabilities?.example?.reasoningEfforts).toEqual(['none', 'low', 'medium', 'high']);
  });

  it('logs nothing for a server with neither endpoint (vLLM, SGLang): both answer 404 or 405', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const missing of [notFound, () => new Response('Method Not Allowed', { status: 405 })]) {
        warn.mockClear();
        mockServer({ props: missing, show: missing });
        const provider = await startedProvider({
          ANTSEED_ALLOWED_SERVICES: 'example',
          ANTSEED_SERVICE_CAPABILITIES_JSON: '{"example":{"contextWindow":32000}}',
        });
        expect(provider.serviceCapabilities?.example).toEqual({ contextWindow: 32000 });
        expect(warn.mock.calls.filter((call) => String(call[0]).startsWith('model capabilities:'))).toEqual([]);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('still logs when one endpoint is missing and the other fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockServer({ props: notFound, show: () => json({ error: 'boom' }, 500) });
      await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
      expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('model capabilities:')))
        .toEqual(['model capabilities: could not read /props or /api/show on localhost:11434; announcing no reasoning efforts or token limits for the services it would have filled']);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs nothing when the server answers without levels', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockServer({ show: () => json({ capabilities: ['completion'] }) });
      await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
      expect(warn.mock.calls.filter((call) => String(call[0]).startsWith('model capabilities:'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('filters llama.cpp levels in one pass', () => {
    // Large arrays that never match: a scan of the rejected list per level would take seconds.
    const levels = Array.from({ length: 50_000 }, (_, i) => `l${i}`);
    const rejected = Array.from({ length: 50_000 }, (_, i) => `r${i}`);
    const started = Date.now();
    const result = llamaCppReasoning({ chat_template_caps: { reasoning_effort_levels: levels, reasoning_effort_rejected: rejected } });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result?.efforts).toEqual(levels);
    expect(llamaCppReasoning({ chat_template_caps: { reasoning_effort_levels: ['a', 'b', 'c'], reasoning_effort_rejected: ['b'] } })?.efforts).toEqual(['a', 'c']);
  });

  it('asks about a few models at a time, and ends the whole read at one deadline', async () => {
    let inFlight = 0;
    let most = 0;
    const fetchMock = mockServer({
      show: async (model) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return json({ thinking: { values: ['low', model === 'm-0' ? 'high' : 'medium'] } });
      },
    });
    const services = Array.from({ length: 12 }, (_, i) => `m-${i}`);
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: services.join(',') });
    expect(most).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(24);
    expect(provider.serviceCapabilities?.['m-0']?.reasoningEfforts).toEqual(['low', 'high']);

    // Model a answers; every other model hangs until the read is aborted.
    const hang = vi.fn().mockImplementation(async (input: string, init: RequestInit) => {
      if (new URL(input).pathname === '/api/show' && String(init.body).includes('"a"')) return json(ollamaShow);
      if (new URL(input).searchParams.get('model') === 'a') return notFound();
      return new Promise((_resolve, reject) => {
        if (init.signal?.aborted) reject(init.signal.reason);
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    const capabilities: Record<string, { reasoningEfforts?: string[] }> = {};
    const many = ['a', ...services];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    try {
      await announceLocalReasoning('http://localhost:11434', {}, many, Object.fromEntries(many.map((m) => [m, ['openai-chat-completions' as const]])),
        capabilities, (service) => service, hang as unknown as typeof fetch, 50);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    expect(Date.now() - started).toBeLessThan(2_000);
    // The answer that came in is kept; the models that did not answer stay unfilled.
    expect(Object.keys(capabilities)).toEqual(['a']);
  });

  it('imports only types from @antseed/node, so it links against older node releases', () => {
    for (const file of ['index.ts', 'reasoning.ts']) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      for (const [, names] of source.matchAll(/import \{([^}]*)\} from '@antseed\/node'/g)) {
        const values = names!.split(',').map((name) => name.trim()).filter((name) => name && !name.startsWith('type '));
        expect(values, file).toEqual([]);
      }
    }
  });

  it('parses only the documented shapes', () => {
    expect(ollamaReasoning(null)).toBeNull();
    expect(ollamaReasoning({ thinking: { values: 'low' } })).toBeNull();
    expect(llamaCppReasoning({ chat_template_caps: { reasoning_effort_levels: 'low' } })).toBeNull();
    expect(llamaCppReasoning({ default_generation_settings: {} })).toBeNull();
  });
});

describe('token limits from a local server', () => {
  /** Ollama's `/api/show`: `parameters` is the Modelfile's parameters, one `name value` per line. */
  const ollamaShowWith = (parameters: string | undefined, contextLength = 131072) => ({
    ...(parameters === undefined ? {} : { parameters }),
    model_info: { 'general.architecture': 'example', 'example.context_length': contextLength },
    capabilities: ['completion'],
  });

  it('fills the window from llama.cpp\'s slot context, with the levels from the same answer', async () => {
    const fetchMock = mockServer({ props: () => json({ ...llamaProps, default_generation_settings: { n_ctx: 65536, params: { n_predict: -1 } } }) });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
    expect(provider.serviceCapabilities?.example).toEqual({ reasoning: true, reasoningEfforts: ['none', 'low', 'medium', 'high'], contextWindow: 65536 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('recognises llama.cpp by its generation settings alone, without asking Ollama\'s endpoint', async () => {
    const fetchMock = mockServer({ props: () => json({ default_generation_settings: { n_ctx: 8192 } }) });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
    expect(provider.serviceCapabilities?.example).toEqual({ contextWindow: 8192 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fills Ollama\'s window only from an explicit num_ctx, the last one winning', async () => {
    mockServer({
      show: (model) => json(model === 'explicit'
        ? ollamaShowWith('num_ctx                        16384\nstop                           "<|end|>"')
        : model === 'twice' ? ollamaShowWith('num_ctx 4096\nPARAMETER num_ctx 32768\nnum_ctx not-a-number')
          : model === 'other-params' ? ollamaShowWith('temperature 0.7\nnum_ctx_extra 9999')
            : ollamaShowWith(undefined)),
    });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'explicit,twice,other-params,default' });
    expect(provider.serviceCapabilities?.explicit).toEqual({ contextWindow: 16384 });
    expect(provider.serviceCapabilities?.twice).toEqual({ contextWindow: 32768 });
    // Without num_ctx Ollama runs its default context, so the trained length in model_info is not announced.
    expect(provider.serviceCapabilities?.['other-params']).toBeUndefined();
    expect(provider.serviceCapabilities?.default).toBeUndefined();
  });

  it('bounds an Ollama num_ctx by the trained length in model_info, and the shared rule refuses one out of range', async () => {
    // A num_ctx above the trained length runs at the trained length, so that is announced.
    expect(ollamaTokenLimits(ollamaShowWith('num_ctx 262144', 131072))).toEqual({ contextWindow: 131072 });
    // One at or below it is announced as written.
    expect(ollamaTokenLimits(ollamaShowWith('num_ctx 65536', 131072))).toEqual({ contextWindow: 65536 });
    expect(ollamaTokenLimits(ollamaShowWith('num_ctx 131072', 131072))).toEqual({ contextWindow: 131072 });
    // Without num_ctx Ollama runs its own default context, so the trained length alone announces nothing.
    expect(ollamaTokenLimits(ollamaShowWith(undefined, 131072))).toBeNull();
    // The smallest valid trained length bounds it; a length that is not a positive integer is skipped.
    expect(ollamaTokenLimits({
      parameters: 'num_ctx 262144',
      model_info: { 'a.context_length': 200000, 'b.context_length': 100000, 'c.context_length': 0, 'd.context_length': '50000', context_length: 1.5, 'e.context_length_extra': 1 },
    })).toEqual({ contextWindow: 100000 });
    // Without a trained length num_ctx is announced as written.
    expect(ollamaTokenLimits({ parameters: 'num_ctx 262144' })).toEqual({ contextWindow: 262144 });
    expect(ollamaTokenLimits({ parameters: 'num_ctx 262144', model_info: { 'example.context_length': null } })).toEqual({ contextWindow: 262144 });
    const huge = '9'.repeat(400); // Number() gives Infinity
    mockServer({
      show: (model) => json(model === 'over-trained' ? ollamaShowWith('num_ctx 262144')
        : model === 'within' ? ollamaShowWith('num_ctx 65536')
          : model === 'unset' ? ollamaShowWith(undefined)
            // With model_info too, so the trained length cannot hide an overflowing num_ctx.
            : model === 'overflow' ? ollamaShowWith(`num_ctx ${huge}`)
              : { parameters: model === 'max' ? 'num_ctx 1000000000' : 'num_ctx 1000000001' }),
    });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'over-trained,within,unset,max,over,overflow' });
    expect(provider.serviceCapabilities?.['over-trained']).toEqual({ contextWindow: 131072 });
    expect(provider.serviceCapabilities?.within).toEqual({ contextWindow: 65536 });
    expect(provider.serviceCapabilities?.unset).toBeUndefined();
    expect(provider.serviceCapabilities?.max).toEqual({ contextWindow: 1_000_000_000 });
    expect(provider.serviceCapabilities?.over).toBeUndefined();
    expect(provider.serviceCapabilities?.overflow).toBeUndefined();
    expect(ollamaTokenLimits({ parameters: `num_ctx ${huge}` })).toEqual({ contextWindow: Number.POSITIVE_INFINITY });
    expect(ollamaTokenLimits(ollamaShowWith(`num_ctx ${huge}`))).toEqual({ contextWindow: Number.POSITIVE_INFINITY });
    expect(ollamaTokenLimits(ollamaShowWith('num_ctx 0'))).toEqual({ contextWindow: 0 });
    expect(ollamaTokenLimits({ parameters: 42 })).toBeNull();
    expect(ollamaTokenLimits(null)).toBeNull();
    expect(llamaCppTokenLimits({ default_generation_settings: { n_ctx: 4096 } })).toEqual({ contextWindow: 4096 });
    expect(llamaCppTokenLimits({ chat_template_caps: {} })).toBeNull();
  });

  it('fills from the listing only a model whose endpoints are both missing, never one whose probe failed', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/v1/models') return json({ data: [{ id: 'missing', max_model_len: 32768 }, { id: 'failed', max_model_len: 65536 }] });
      if (url.pathname === '/api/show' && (JSON.parse(String(init?.body)) as { model: string }).model === 'failed') return json({ error: 'boom' }, 500);
      return notFound();
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = await startedProvider({
        ANTSEED_ALLOWED_SERVICES: 'missing,failed',
        ANTSEED_SERVICE_CAPABILITIES_JSON: '{"failed":{"toolUse":true}}',
      });
      expect(provider.serviceCapabilities).toEqual({ missing: { contextWindow: 32768 }, failed: { toolUse: true } });
      expect(warn.mock.calls.map((call) => String(call[0])))
        .toEqual(['model capabilities: could not read /props or /api/show on localhost:11434; announcing no reasoning efforts or token limits for the services it would have filled']);
    } finally {
      warn.mockRestore();
    }
  });

  it('reads nothing at all on an OpenRouter base URL', async () => {
    const fetchMock = mockServer({ props: () => json(llamaProps), show: () => json(ollamaShow), models: () => json({ data: [{ id: 'example', context_length: 1_000_000 }] }) });
    const provider = await startedProvider({ LOCAL_LLM_BASE_URL: 'https://openrouter.ai/api', ANTSEED_ALLOWED_SERVICES: 'example' });
    expect(provider.fillCapabilities).toBeUndefined();
    expect(provider.serviceCapabilities).toBeUndefined();
    // Called directly too, the read asks nothing.
    await announceLocalReasoning('https://openrouter.ai/api', {}, ['example'], { example: ['openai-chat-completions'] }, {}, (s) => s, fetchMock as unknown as typeof fetch);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads vLLM\'s or SGLang\'s /v1/models once, when the server has neither endpoint', async () => {
    const fetchMock = mockServer({
      models: () => json({ object: 'list', data: [
        { id: 'org/model-a', object: 'model', max_model_len: 32768 },
        { id: 'org/model-b', object: 'model', max_model_len: 131072, max_tokens: 1 },
      ] }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = await startedProvider({
        ANTSEED_ALLOWED_SERVICES: 'a,b,c',
        ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"a":"org/model-a","b":"org/model-b","c":"org/unlisted"}',
      });
      expect(provider.serviceCapabilities).toEqual({ a: { contextWindow: 32768 }, b: { contextWindow: 131072 } });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    // `/props` and `/api/show` for each of the three models, then the listing once.
    expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url)).pathname === '/v1/models')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('gives each service the output cap of its own formats when the /v1/models listing gives two', async () => {
    const fetchMock = mockServer({
      models: () => json({ data: [{ id: 'example', max_model_len: 131072, max_completion_tokens: 16384, max_output_tokens: 4096 }] }),
    });
    const capabilities: Record<string, ServiceCapabilities> = { configured: { maxOutputTokens: 8192 } };
    await announceLocalReasoning(
      'http://localhost:11434',
      {},
      ['chat', 'responses', 'both', 'configured'],
      {
        chat: ['openai-chat-completions'],
        responses: ['openai-responses'],
        both: ['openai-chat-completions', 'openai-responses'],
        configured: ['openai-chat-completions', 'openai-responses'],
      },
      capabilities,
      () => 'example',
      fetchMock as unknown as typeof fetch,
    );
    expect(capabilities).toEqual({
      chat: { contextWindow: 131072, maxOutputTokens: 16384 },
      responses: { contextWindow: 131072, maxOutputTokens: 4096 },
      both: { contextWindow: 131072, maxOutputTokens: 4096 },
      configured: { contextWindow: 131072, maxOutputTokens: 8192 },
    });
  });

  it('reads no listing for Ollama or llama.cpp, nor when every limit is configured', async () => {
    const fetchMock = mockServer({ show: () => json(ollamaShowWith('num_ctx 4096')), models: () => json({ data: [{ id: 'example', max_model_len: 1 }] }) });
    await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/props', '/api/show']);

    fetchMock.mockClear();
    const configured = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'example',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"example":{"contextWindow":2048,"maxOutputTokens":512,"reasoningEfforts":[]}}',
    });
    expect(configured.fillCapabilities).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the window the seller configured, and still reads levels and the rest', async () => {
    mockServer({ props: () => json({ ...llamaProps, default_generation_settings: { n_ctx: 65536 } }), models: () => json({ data: [] }) });
    const provider = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'example',
      ANTSEED_SERVICE_CAPABILITIES_JSON: '{"example":{"contextWindow":16000}}',
    });
    expect(provider.serviceCapabilities?.example).toEqual({ contextWindow: 16000, reasoning: true, reasoningEfforts: ['none', 'low', 'medium', 'high'] });

    // `reasoning: false` still gets its window.
    mockServer({ show: () => json(ollamaShowWith('num_ctx 8192')) });
    const off = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example', ANTSEED_SERVICE_CAPABILITIES_JSON: '{"example":{"reasoning":false}}' });
    expect(off.serviceCapabilities?.example).toEqual({ reasoning: false, contextWindow: 8192 });
  });

  it('logs a /v1/models that fails, and nothing for one that is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockServer({ models: () => json({ error: 'boom' }, 500) });
      await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
      expect(warn.mock.calls.map((call) => String(call[0])))
        .toEqual(['model capabilities: could not read /v1/models (read for token limits, as the server has neither /props nor /api/show) on localhost:11434; announcing no reasoning efforts or token limits for the services it would have filled']);
      warn.mockClear();
      mockServer({});
      await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('reads no listing after the deadline has passed', async () => {
    // Both endpoints answer 404 only after the deadline.
    const fetchMock = vi.fn().mockImplementation(async (input: string) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return new URL(input).pathname === '/v1/models' ? json({ data: [{ id: 'm', max_model_len: 1024 }] }) : notFound();
    });
    const capabilities = {};
    await announceLocalReasoning('http://localhost:8000', {}, ['m'], { m: ['openai-chat-completions'] }, capabilities, (s) => s, fetchMock as unknown as typeof fetch, 50);
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).not.toContain('/v1/models');
    expect(capabilities).toEqual({});
  });
});
