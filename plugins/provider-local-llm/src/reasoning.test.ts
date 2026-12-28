import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import plugin from './index.js';
import { announceLocalReasoning, llamaCppReasoning, ollamaQuantization, ollamaReasoning } from './reasoning.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const notFound = () => new Response('404 page not found', { status: 404 });

/** Answers `/props` and `/api/show` by path; anything else is a 404. */
function mockServer(routes: { props?: (url: URL) => Response | Promise<Response>; show?: (model: string) => Response | Promise<Response> }) {
  const fetchMock = vi.fn().mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/props' && routes.props) return routes.props(url);
    if (url.pathname === '/api/show' && routes.show) return routes.show((JSON.parse(String(init?.body)) as { model: string }).model);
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
        const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('reasoning efforts:'));
        expect(lines).toEqual(['reasoning efforts: could not read /props or /api/show on localhost:11434; announcing no list for the services it would have filled']);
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
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual(['reasoning efforts: could not read /props or /api/show on localhost:8080; announcing no list for the services it would have filled']);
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
        expect(warn.mock.calls.filter((call) => String(call[0]).startsWith('reasoning efforts:'))).toEqual([]);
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
      expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('reasoning efforts:')))
        .toEqual(['reasoning efforts: could not read /props or /api/show on localhost:11434; announcing no list for the services it would have filled']);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a failed /api/show also when /props answers with JSON that is not llama.cpp\'s', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const lines = async (show: () => Response) => {
        warn.mockClear();
        mockServer({ props: () => json({ status: 'ok' }), show });
        const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
        expect(provider.serviceCapabilities?.example).toBeUndefined();
        return warn.mock.calls.map((call) => String(call[0]));
      };
      expect(await lines(() => json({ error: 'boom' }, 500)))
        .toEqual(['reasoning efforts: could not read /props or /api/show on localhost:11434; announcing no list for the services it would have filled']);
      // The server has no /api/show, so nothing failed.
      expect(await lines(notFound)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs nothing when the server answers without levels', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockServer({ show: () => json({ capabilities: ['completion'] }) });
      await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
      expect(warn.mock.calls.filter((call) => String(call[0]).startsWith('reasoning efforts:'))).toEqual([]);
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
    expect(ollamaQuantization(null)).toBeNull();
    expect(ollamaQuantization({ details: { quantization_level: 'unknown' } })).toBeNull();
    expect(ollamaQuantization({ details: { quantization_level: 'Q4_K_M' } })).toBe('q4_k_m');
  });
});

describe('quantization from Ollama /api/show', () => {
  it('fills quantization alongside reasoning efforts in the same probe and normalizes case', async () => {
    const fetchMock = mockServer({
      show: () => json({ ...ollamaShow, details: { quantization_level: 'Q4_K_M' } }),
    });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'example' });
    expect(provider.serviceCapabilities?.example).toEqual({
      reasoning: true,
      reasoningEfforts: ['low', 'medium', 'high'],
      quantization: 'q4_k_m',
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/show'))).toHaveLength(1);
  });

  it('probes only /api/show (skips /props) when reasoning is already settled and quantization is unset', async () => {
    const fetchMock = mockServer({
      show: () => json({ details: { quantization_level: 'Q8_0' } }),
    });
    const provider = await startedProvider({
      ANTSEED_ALLOWED_SERVICES: 'off,configured',
      ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({
        off: { reasoning: false },
        configured: { reasoning: false, quantization: 'bf16' },
      }),
    });
    expect(provider.serviceCapabilities?.off).toEqual({ reasoning: false, quantization: 'q8_0' });
    expect(provider.serviceCapabilities?.configured).toEqual({ reasoning: false, quantization: 'bf16' });
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/api/show']);
  });

  it('ignores unknown or invalid Ollama quantization_level values', async () => {
    mockServer({
      show: (model) => json({ details: { quantization_level: model === 'unk' ? 'unknown' : 'bad quant' } }),
    });
    const provider = await startedProvider({ ANTSEED_ALLOWED_SERVICES: 'unk,bad' });
    expect(provider.serviceCapabilities?.unk).toBeUndefined();
    expect(provider.serviceCapabilities?.bad).toBeUndefined();
  });

  it('logs a quantization warning naming /api/show when only quantization was pending and the read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockServer({ show: () => json({ error: 'boom' }, 500) });
      await startedProvider({
        ANTSEED_ALLOWED_SERVICES: 'example',
        ANTSEED_SERVICE_CAPABILITIES_JSON: '{"example":{"reasoning":false}}',
      });
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        'quantization: could not read /api/show on localhost:11434; announcing no quantization for the services it would have filled',
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
