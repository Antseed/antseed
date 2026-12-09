import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { controlClient, newToken, startControlServer } from '../lib/control.mjs';
import { longWriteFile, MAX_LONG_WRITE_TOKENS, MOCK_USAGE, startMock } from '../lib/mock.mjs';
import { createTestbenchApi, parseSse } from '../lib/tb.mjs';

describe('mock upstream', () => {
  it('answers every configured model: models, chat, streaming, images', async () => {
    const mock = await startMock({ models: ['m1', 'm2'], label: 'seller s1' });
    try {
      assert.match(mock.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const models = await (await fetch(`${mock.url}/v1/models`)).json();
      assert.deepEqual(models.data.map((entry) => entry.id).sort(), ['m1', 'm2']);

      const post = (path, body) => fetch(`${mock.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const chat = await (await post('/v1/chat/completions', { model: 'm2', messages: [{ role: 'user', content: 'hi' }] })).json();
      assert.match(chat.choices[0].message.content, /seller s1.*m2/);
      assert.deepEqual(chat.usage, MOCK_USAGE);

      const stream = await post('/v1/chat/completions', { model: 'm1', stream: true, stream_options: { include_usage: true }, messages: [] });
      assert.match(stream.headers.get('content-type'), /text\/event-stream/);
      const parsed = parseSse(await stream.text());
      assert.equal(parsed.done, true);
      assert.match(parsed.content, /m1/);
      assert.deepEqual(parsed.usage, MOCK_USAGE);

      const image = await (await post('/v1/images/generations', { model: 'm1', prompt: 'x' })).json();
      assert.equal(Buffer.from(image.data[0].b64_json, 'base64').subarray(1, 4).toString(), 'PNG');

      const missing = await post('/v1/chat/completions', { model: 'nope', messages: [] });
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).error.code, 'model_not_found');
      assert.equal(mock.chatCount(), 3);
    } finally {
      await mock.stop();
    }
  });

  it('writes SSE lines with no space after the colon when asked', async () => {
    const mock = await startMock({ models: ['m'], compactSse: true });
    try {
      const stream = await fetch(`${mock.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', stream: true, stream_options: { include_usage: true }, messages: [] }) });
      const text = await stream.text();
      const lines = text.split('\n').filter((line) => line.length > 0);
      assert.ok(lines.length >= 4, text);
      assert.ok(lines.every((line) => line.startsWith('data:') && !line.startsWith('data: ')), text);
      assert.equal(lines.at(-1), 'data:[DONE]');
      const parsed = parseSse(text);
      assert.equal(parsed.done, true);
      assert.match(parsed.content, /Hello from/);
      assert.deepEqual(parsed.usage, MOCK_USAGE);
    } finally {
      await mock.stop();
    }
  });

  it('lists reasoning levels only for the models given, and records the effort a chat asks for', async () => {
    const plain = await startMock({ models: ['m1'] });
    try {
      const listed = await (await fetch(`${plain.url}/v1/models`)).json();
      assert.deepEqual(listed.data, [{ id: 'm1', object: 'model', owned_by: 'antseed-testbench' }], 'no levels unless asked for');
    } finally {
      await plain.stop();
    }
    const mock = await startMock({ models: ['m1', 'm2'], reasoningEfforts: { m1: ['low', 'medium', 'high'] } });
    try {
      const listed = await (await fetch(`${mock.url}/v1/models`)).json();
      assert.deepEqual(listed.data.find((entry) => entry.id === 'm1').capabilities, { reasoning_effort: ['low', 'medium', 'high'] });
      assert.equal(listed.data.find((entry) => entry.id === 'm2').capabilities, undefined);
      const post = (body) => fetch(`${mock.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal((await post({ model: 'm1', reasoning_effort: 'high', messages: [] })).status, 200);
      assert.equal((await post({ model: 'm2', messages: [] })).status, 200);
      const chats = mock.state.requests.filter((entry) => entry.path === '/v1/chat/completions');
      assert.deepEqual(chats.map((entry) => [entry.model, entry.reasoningEffort]), [['m1', 'high'], ['m2', null]]);
    } finally {
      await mock.stop();
    }
  });

  it('cuts a long write at max_tokens, making only what it sends, and ignores a marker over the maximum', async () => {
    const mock = await startMock({ models: ['m'] });
    try {
      const write = (tokens) => fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'm', stream: true, max_tokens: 100,
          tools: [{ type: 'function', function: { name: 'write', parameters: {} } }],
          messages: [{ role: 'user', content: `[long-write:${tokens}] write it` }],
        }),
      });
      const cut = parseSse(await (await write(MAX_LONG_WRITE_TOKENS)).text());
      assert.equal(cut.toolArguments.length, 400);
      assert.ok(cut.toolArguments.startsWith(`{"path":${JSON.stringify(longWriteFile(MAX_LONG_WRITE_TOKENS))},"content":"`), cut.toolArguments.slice(0, 80));
      assert.equal(cut.finishReason, 'length');

      const over = parseSse(await (await write(MAX_LONG_WRITE_TOKENS + 1)).text());
      assert.equal(over.done, true);
      assert.match(over.content, /m/);
    } finally {
      await mock.stop();
    }
  });

  it('applies configurable latency', async () => {
    const mock = await startMock({ models: ['m'], latencyMs: 150 });
    try {
      const started = Date.now();
      await fetch(`${mock.url}/v1/models`);
      assert.ok(Date.now() - started >= 140);
      mock.setLatency(0);
      const fast = Date.now();
      await fetch(`${mock.url}/v1/models`);
      assert.ok(Date.now() - fast < 140);
    } finally {
      await mock.stop();
    }
  });
});

describe('control API', () => {
  it('requires the bearer token and routes with params', async () => {
    const token = newToken();
    const server = await startControlServer({
      token,
      routes: {
        'GET /status': () => ({ hello: 'world' }),
        'POST /sellers/:id/stop': ({ params, body }) => ({ id: params.id, body }),
        'POST /sellers/:id/start': ({ params, body }) => ({ id: params.id, body }),
        'POST /sellers/:id/pricing': ({ params, body }) => ({ id: params.id, body }),
        'POST /fail': () => { throw Object.assign(new Error('bad input'), { statusCode: 400 }); },
      },
    });
    try {
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal((await fetch(`${server.url}/status`)).status, 401);
      assert.equal((await fetch(`${server.url}/status`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
      const client = controlClient({ url: server.url, token });
      assert.equal((await client.status()).hello, 'world');
      assert.deepEqual(await client.stopSeller('s-1'), { ok: true, id: 's-1', body: {} });
      assert.deepEqual(await client.startSeller('s-1'), { ok: true, id: 's-1', body: {} });
      assert.deepEqual(await client.startSeller('s-1', { refreshBuyer: false }), { ok: true, id: 's-1', body: { refreshBuyer: false } });
      const change = { provider: 'p', defaults: { inputUsdPerMillion: 3 } };
      assert.deepEqual(await client.setSellerPricing('s-1', change), { ok: true, id: 's-1', body: change });
      const missing = await fetch(`${server.url}/nope`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(missing.status, 404);
      const failed = await fetch(`${server.url}/fail`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      assert.equal(failed.status, 400);
      assert.throws(() => controlClient({ url: 'http://example.com:1', token }), /owned http/);
    } finally {
      await server.stop();
    }
  });
});

describe('scenario api', () => {
  const manifest = {
    proxyUrl: 'http://127.0.0.1:9', rpcUrl: 'http://127.0.0.1:9', buyer: { address: '0x0' },
    sellers: [{ id: 's', peerId: 'a'.repeat(40), address: '0x1', models: ['m'] }],
    topology: { sellers: [{ id: 's', providers: { p: { plugin: 'openai', defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { m: {}, pricey: { pricing: { inputUsdPerMillion: 100, outputUsdPerMillion: 200 } } } } } }] },
  };
  const chain = { depositsContractAddress: '0x' + '1'.repeat(40), usdcContractAddress: '0x' + '2'.repeat(40), channelsContractAddress: '0x' + '3'.repeat(40) };

  it('records checks, known issues and mock pricing', async () => {
    const tb = createTestbenchApi({ manifest, control: {}, eventsPath: '/dev/null', chain });
    try {
      tb.check('ok', true);
      assert.throws(() => tb.check('bad', false, { x: 1 }), /bad/);
      tb.knownIssue('tracked', false, { a: 1 }, 'bug-123');
      assert.equal(tb.mockCostPerChat('s', 'm'), 18n);
      assert.equal(tb.mockCostPerChat('s', 'pricey'), 2600n);
      const summary = tb.summary();
      assert.deepEqual(summary.checks.map((entry) => [entry.name, entry.ok]), [['ok', true], ['bad', false]]);
      assert.deepEqual(summary.knownIssues, [{ name: 'tracked', ok: false, issue: 'bug-123', detail: { a: 1 } }]);
    } finally {
      await tb.dispose();
    }
  });

  it('starts a seller with or without a buyer refresh, and reprices a stopped one', async () => {
    const calls = [];
    const control = {
      startSeller: async (id, options) => { calls.push(['start', id, options]); return { started: true }; },
      setSellerPricing: async (id, change) => { calls.push(['pricing', id, change]); return { pricing: {} }; },
    };
    const tb = createTestbenchApi({ manifest, control, eventsPath: '/dev/null', chain });
    try {
      await tb.startSeller('s');
      await tb.startSeller('s', { refreshBuyer: false });
      await tb.setSellerPricing('s', { provider: 'p', defaults: { inputUsdPerMillion: 3 } });
      assert.deepEqual(calls, [['start', 's', {}], ['start', 's', { refreshBuyer: false }], ['pricing', 's', { provider: 'p', defaults: { inputUsdPerMillion: 3 } }]]);
    } finally {
      await tb.dispose();
    }
  });

  it('known issues fail the run under --strict', async () => {
    const tb = createTestbenchApi({ manifest, control: {}, eventsPath: '/dev/null', chain, strict: true });
    try {
      assert.throws(() => tb.knownIssue('tracked', false, {}, 'bug-123'), /known issue: bug-123/);
      assert.doesNotThrow(() => tb.knownIssue('fixed', true, {}, 'bug-123'));
    } finally {
      await tb.dispose();
    }
  });

  it('refuses a non-loopback proxy', () => {
    assert.throws(() => createTestbenchApi({ manifest: { ...manifest, proxyUrl: 'http://10.0.0.1:1' }, control: {}, eventsPath: '/dev/null', chain }), /owned http/);
  });

  it('parses SSE text', () => {
    const text = 'data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":3}}\n\ndata: [DONE]\n\n';
    assert.deepEqual(parseSse(text), { content: 'hello', toolArguments: '', finishReason: null, usage: { total_tokens: 3 }, done: true });
  });
});
