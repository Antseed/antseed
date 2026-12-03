import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { controlClient, newToken, startControlServer } from '../lib/control.mjs';
import { longWriteFile, MAX_LONG_WRITE_TOKENS, MOCK_MESSAGES_KEPT, MOCK_USAGE, SCRIPTED, pauseMarker, scriptMarker, startMock } from '../lib/mock.mjs';
import { createTestbenchApi, parseSse } from '../lib/tb.mjs';
import { readToolHistory, readUpstreamRequest } from '../lib/mock-apis.mjs';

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

  it('answers a scripted request as Anthropic Messages and as OpenAI Responses, whole and streamed', async () => {
    const mock = await startMock({ models: ['m'], pricing: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } });
    try {
      const post = (path, body) => fetch(`${mock.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const events = (text) => text.split('\n\n').filter(Boolean).map((block) => ({ event: block.match(/^event: ?(.*)$/m)?.[1], data: JSON.parse(block.match(/^data: ?(.*)$/m)[1]) }));
      const tools = [{ name: 'get_weather', input_schema: { type: 'object' } }];
      const whole = await (await post('/v1/messages', { model: 'm', max_tokens: 64, tools, messages: [{ role: 'user', content: `${scriptMarker('tool')} [req:mt]` }] })).json();
      assert.equal(whole.stop_reason, 'tool_use');
      assert.deepEqual(whole.content, [{ type: 'tool_use', id: 'toolu_scripted_0', name: 'get_weather', input: { city: 'Paris' } }]);
      assert.deepEqual(whole.usage, { input_tokens: 10, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
      const cached = await (await post('/v1/messages', { model: 'm', max_tokens: 64, messages: [{ role: 'user', content: `${scriptMarker('cached')} [req:mc]` }] })).json();
      // Messages counts cached input apart from input_tokens.
      assert.deepEqual([cached.usage.input_tokens, cached.usage.cache_read_input_tokens], [MOCK_USAGE.prompt_tokens - SCRIPTED.cachedTokens, SCRIPTED.cachedTokens]);
      const stream = events(await (await post('/v1/messages', { model: 'm', max_tokens: 64, stream: true, messages: [{ role: 'user', content: `${scriptMarker('length')} [req:ms]` }] })).text());
      assert.deepEqual(stream.map((entry) => entry.event), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
      assert.equal(stream.filter((entry) => entry.event === 'content_block_delta').map((entry) => entry.data.delta.text).join(''), SCRIPTED.partialText);
      assert.equal(stream.at(-2).data.delta.stop_reason, 'max_tokens');

      // The Codex backend path of the openai-responses plugin, and the API's own.
      const responses = events(await (await post('/codex/responses', { model: 'm', max_output_tokens: 64, stream: true, input: `${scriptMarker('filter')} [req:rs]` })).text());
      assert.equal(responses.at(-1).event, 'response.incomplete');
      assert.deepEqual(responses.at(-1).data.response.incomplete_details, { reason: 'content_filter' });
      assert.equal(responses.filter((entry) => entry.event === 'response.output_text.delta').map((entry) => entry.data.delta).join(''), SCRIPTED.partialText);
      assert.deepEqual(responses.map((entry) => entry.data.sequence_number), responses.map((_, index) => index));
      const capped = await (await post('/v1/responses', { model: 'm', max_output_tokens: 64, tools: [{ type: 'function', name: 'get_weather', parameters: {} }], input: [{ role: 'user', content: [{ type: 'input_text', text: `${scriptMarker('capped-tool')} [req:rj]` }] }] })).json();
      // A cut call its seller called finished: completed, with the whole cap as output.
      assert.equal(capped.status, 'completed');
      assert.deepEqual(capped.output.map((item) => [item.type, item.status, item.arguments]), [['function_call', 'completed', SCRIPTED.cutToolArguments.join('')]]);
      assert.equal(capped.usage.output_tokens, 64);
      assert.equal(mock.deliveries().byTag.rj.cost, '74');

      // Each request is recorded in the same terms whatever its API.
      const recorded = Object.fromEntries(mock.state.requests.map((entry) => [entry.api, entry]));
      assert.deepEqual([recorded.messages.limitField, recorded.responses.limitField], ['max_tokens', 'max_output_tokens']);
      assert.equal(recorded.responses.prompt, `${scriptMarker('capped-tool')} [req:rj]`);
      assert.deepEqual(recorded.responses.toolsOffered, [{ name: 'get_weather', schema: {} }]);
    } finally {
      await mock.stop();
    }
  });

  it('answers an upstream error in each API\'s shape, and pauses a stream mid-answer when asked', async () => {
    const mock = await startMock({ models: ['m'] });
    try {
      const post = (path, body) => fetch(`${mock.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const limited = await post('/v1/messages', { model: 'm', max_tokens: 8, messages: [{ role: 'user', content: `${scriptMarker('rate-limited')} [req:e1]` }] });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '1');
      assert.deepEqual((await limited.json()).error.type, 'rate_limit_error');
      const broken = await post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: `${scriptMarker('server-error')} [req:e2]` }] });
      assert.equal(broken.status, 500);
      assert.equal((await broken.json()).error.type, 'server_error');
      assert.deepEqual([mock.deliveries().byTag.e1.status, mock.deliveries().byTag.e2.started], ['429', false]);
      const started = Date.now();
      const paused = await (await post('/v1/chat/completions', { model: 'm', stream: true, messages: [{ role: 'user', content: `${scriptMarker('text')} ${pauseMarker(300)} [req:p]` }] })).text();
      assert.ok(Date.now() - started >= 290);
      assert.equal(parseSse(paused).content, SCRIPTED.text);
    } finally {
      await mock.stop();
    }
  });

  it('reads a request\'s tool calls and results, and its prompt, the same way in every API', () => {
    const args = '{"city":"Paris"}';
    const expected = [{ kind: 'call', id: 'c1', name: 'f', arguments: args }, { kind: 'result', id: 'c1', text: 'Sunny.' }];
    assert.deepEqual(readToolHistory('chat', { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: args } }] }, { role: 'tool', tool_call_id: 'c1', content: 'Sunny.' }] }), expected);
    const messages = { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'f', input: { city: 'Paris' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'Sunny.' }] }] }] };
    assert.deepEqual(readToolHistory('messages', messages), expected);
    // The tool results' user turn is not the prompt.
    assert.equal(readUpstreamRequest('messages', messages).prompt, 'q');
    assert.deepEqual(readToolHistory('responses', { input: [{ role: 'user', content: 'q' }, { type: 'function_call', call_id: 'c1', name: 'f', arguments: args }, { type: 'function_call_output', call_id: 'c1', output: 'Sunny.' }] }), expected);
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

  it('keeps the messages of only the latest requests, so a long run does not hold every prompt', async () => {
    const mock = await startMock({ models: ['m'] });
    try {
      const total = MOCK_MESSAGES_KEPT + 3;
      for (let i = 0; i < total; i += 1) {
        await (await fetch(`${mock.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: `turn ${i}` }] }) })).json();
      }
      const requests = mock.state.requests;
      assert.equal(requests.length, total);
      assert.deepEqual(requests.slice(0, 3).map((entry) => 'messages' in entry), [false, false, false]);
      assert.deepEqual(requests.slice(3).map((entry) => entry.messages?.[0]?.content), Array.from({ length: MOCK_MESSAGES_KEPT }, (_, i) => `turn ${i + 3}`));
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

  it('answers a scripted prompt with its scripted reply, streamed and not', async () => {
    const mock = await startMock({ models: ['m'] });
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
    const ask = (script, stream) => fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream, ...(stream ? { stream_options: { include_usage: true } } : {}), tools, messages: [{ role: 'user', content: `${scriptMarker(script)} [req:${script}-${stream}] go` }] }),
    });
    /** The data of each frame of a stream, `[DONE]` as the string. */
    const frames = (text) => text.split('\n\n').filter(Boolean).map((block) => {
      const data = block.replace(/^data: ?/, '');
      return data === '[DONE]' ? data : JSON.parse(data);
    });
    const finishOf = (list) => list.flatMap((frame) => frame.choices ?? []).map((choice) => choice.finish_reason).filter(Boolean);
    try {
      const tool = await (await ask('tool', false)).json();
      assert.equal(tool.choices[0].finish_reason, 'tool_calls');
      assert.deepEqual(tool.choices[0].message.tool_calls, [{ id: 'call_scripted_0', type: 'function', function: { name: 'lookup', arguments: SCRIPTED.toolArguments[0] } }]);

      const parallel = frames(await (await ask('parallel', true)).text());
      const indexes = parallel.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls ?? []).filter((call) => call.id).map((call) => call.index);
      assert.deepEqual(indexes, [0, 1]);
      assert.deepEqual(finishOf(parallel), ['tool_calls']);

      const cutTool = frames(await (await ask('length-tool', true)).text());
      const args = cutTool.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls ?? []).map((call) => call.function.arguments).join('');
      assert.equal(args, SCRIPTED.cutToolArguments.join(''));
      assert.deepEqual(finishOf(cutTool), ['length']);

      const capped = await (await fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', max_completion_tokens: 32, tools, messages: [{ role: 'user', content: `${scriptMarker('capped-tool')} [req:capped] go` }] }),
      })).json();
      assert.equal(capped.choices[0].finish_reason, 'tool_calls');
      assert.equal(capped.choices[0].message.tool_calls[0].function.arguments, SCRIPTED.cutToolArguments.join(''));
      assert.equal(capped.usage.completion_tokens, 32);
      assert.equal(mock.deliveries().byTag.capped.completion, 32);

      assert.equal((await (await ask('odd-finish', false)).json()).choices[0].finish_reason, SCRIPTED.oddFinishReason);
      assert.equal((await (await ask('filter', false)).json()).choices[0].finish_reason, 'content_filter');
      assert.equal((await (await ask('think', false)).json()).choices[0].message.content, SCRIPTED.thinkText);
      const cached = frames(await (await ask('cached', true)).text());
      assert.equal(cached.find((frame) => frame.usage)?.usage.prompt_tokens_details.cached_tokens, SCRIPTED.cachedTokens);

      const noFinish = await (await ask('no-finish', true)).text();
      assert.deepEqual(finishOf(frames(noFinish)), []);
      assert.ok(!noFinish.includes('[DONE]'), noFinish);

      const compact = (await (await ask('compact', true)).text()).split('\n').filter(Boolean);
      assert.ok(compact.every((line) => line.startsWith('data:') && !line.startsWith('data: ')), compact.join('\n'));
      assert.equal(compact.at(-1), 'data:[DONE]');

      // A dropped connection: the reader fails after the text that came before the drop.
      const failed = await ask('fail', true);
      const reader = failed.body.getReader();
      let received = '';
      await assert.rejects(async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          received += Buffer.from(value).toString('utf8');
        }
      });
      assert.ok(received.includes(SCRIPTED.partialText.slice(0, 5)), received);
      await assert.rejects((await ask('fail', false)).text());

      // Structured output: the scripted JSON answer, and the request's response_format and output limit on record.
      const format = { type: 'json_schema', json_schema: { name: 'weather', schema: { type: 'object' }, strict: true } };
      const structured = await (await fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', max_tokens: 40, response_format: format, messages: [{ role: 'user', content: `${scriptMarker('structured')} [req:structured] go` }] }),
      })).json();
      assert.equal(structured.choices[0].finish_reason, 'stop');
      assert.deepEqual(JSON.parse(structured.choices[0].message.content), JSON.parse(SCRIPTED.structured));
      const asked = mock.state.requests.find((entry) => JSON.stringify(entry.messages).includes('[req:structured]'));
      assert.deepEqual(asked.responseFormat, format);
      assert.equal(asked.maxTokens, 40);
      // Which field carried the limit, and the tools offered, as sent.
      assert.equal(asked.limitField, 'max_tokens');
      assert.equal(asked.tools, null);
      const askedTool = mock.state.requests.find((entry) => JSON.stringify(entry.messages).includes('[req:tool-false]'));
      assert.equal(askedTool.responseFormat, null);
      assert.deepEqual(askedTool.tools, tools);
      assert.equal(askedTool.limitField, null);
      assert.equal(mock.state.requests.find((entry) => JSON.stringify(entry.messages).includes('[req:capped]')).limitField, 'max_completion_tokens');

      const { byTag } = mock.deliveries();
      assert.equal(byTag['fail-true'].status, 'disconnect');
      assert.equal(byTag['no-finish-true'].status, 'no-finish');
      assert.equal(byTag['tool-false'].script, 'tool');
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
