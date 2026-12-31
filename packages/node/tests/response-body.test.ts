import { describe, expect, it } from 'vitest';
import { ExposedSseStream, exposedJsonBody, type SellerCost } from '../src/utils/response-body.js';
import { parseResponseUsage } from '../src/utils/response-usage.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '../src/types/http.js';

const encode = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
// $1 per million fresh input, $0.5 cached, $4 output.
const cost: SellerCost = (usage) => (usage.freshInputTokens * 1 + usage.cachedInputTokens * 0.5 + usage.outputTokens * 4) / 1_000_000;

const upstreamCompletion = {
  id: 'chatcmpl-1', model: 'm', provider: 'SomeHost', choices: [{ message: { content: 'ok' } }],
  usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 9e-7, cost: 0.0001, cost_details: { upstream_inference_cost: 0.0001 }, is_byok: false },
};

describe('exposedJsonBody', () => {
  it('replaces what the upstream says the request cost with the seller\'s price', () => {
    const body = JSON.parse(decode(exposedJsonBody(encode(upstreamCompletion), cost)));
    expect(body.usage).toEqual({ prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 });
    expect(body.provider).toBeUndefined();
    expect(body.choices[0].message.content).toBe('ok');
  });

  it('adds the seller\'s price where the upstream gave none', () => {
    const body = JSON.parse(decode(exposedJsonBody(encode({ usage: { input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 10 } }), cost)));
    expect(body.usage.estimated_cost).toBe(0.00024);
  });

  it('only drops the upstream cost when the price is not per token', () => {
    const body = JSON.parse(decode(exposedJsonBody(encode(upstreamCompletion))));
    expect(body.usage).toEqual({ prompt_tokens: 600, completion_tokens: 300 });
  });

  it('leaves bodies without usage byte for byte', () => {
    const plain = encode({ error: { message: 'x' } });
    expect(exposedJsonBody(plain, cost)).toBe(plain);
    const notJson = encode('not json "usage"');
    expect(exposedJsonBody(notJson, cost)).toBe(notJson);
  });
});

describe('ExposedSseStream', () => {
  it('prices a usage event even when it is split across chunks', () => {
    const stream = new ExposedSseStream(cost);
    const text = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 9e-7 } })}\n\n` + 'data: [DONE]\n\n';
    const cut = text.indexOf('estimated');
    const out = decode(stream.push(encode(text.slice(0, cut)))) + decode(stream.push(encode(text.slice(cut)))) + decode(stream.flush());
    expect(out).toBe('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 } })}\n\n` + 'data: [DONE]\n\n');
  });

  it('prices an Anthropic stream on its running totals', () => {
    const stream = new ExposedSseStream(cost);
    const start = `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 1 } } })}\n`;
    const delta = `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 10 } })}\n`;
    const events = decode(stream.push(encode(start + delta))).split('\n').filter(Boolean).map((line) => JSON.parse(line.slice(6)));
    expect(events[1].usage.estimated_cost).toBe(0.00024);
  });

  it('shows the billed price when only the last report has the cache hits', () => {
    const report = (usage: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, ...usage } })}\n\n`;
    const out = decode(new ExposedSseStream(cost).push(encode(report({ completion_tokens: 1 }) + report({ completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 } }))));
    const shown = [...out.matchAll(/"estimated_cost":([\d.e-]+)/g)].map((match) => Number(match[1]));
    expect(shown).toEqual([0.001004, 0.00068]);
    expect(shown.at(-1)).toBe(cost(parseResponseUsage(encode(out))));
  });

  it('prices an event whose JSON spans several data lines, split across chunks', () => {
    const stream = new ExposedSseStream(cost);
    const text = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + 'event: usage\ndata: {"choices":[],"provider":"SomeHost","usage":\ndata: {"prompt_tokens":600,"completion_tokens":300,"cost":0.01}}\n\n'
      + 'data: [DONE]\n\n';
    const out = [text.indexOf('"usage"'), text.indexOf('"cost"')].concat(text.length)
      .reduce<{ at: number; out: string }>((acc, cut) => ({ at: cut, out: acc.out + decode(stream.push(encode(text.slice(acc.at, cut)))) }), { at: 0, out: '' })
      .out + decode(stream.flush());
    expect(out).toBe('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + `event: usage\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 } })}\n\n`
      + 'data: [DONE]\n\n');
  });

  it('prices an event whose JSON spans several data lines next to [DONE]', () => {
    const report = 'data: {"choices":[],"usage":\ndata: {"prompt_tokens":600,"completion_tokens":300,"cost":0.01}}\n';
    const priced = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 } })}\n`;
    for (const [text, expected] of [[`${report}data: [DONE]\n\n`, `${priced}data: [DONE]\n\n`], [`data: [DONE]\n${report}\n`, `data: [DONE]\n${priced}\n`]] as const) {
      const stream = new ExposedSseStream(cost);
      expect(decode(stream.push(encode(text))) + decode(stream.flush())).toBe(expected);
    }
  });

  it.each(['\n', '\r\n', '\r'])('prices a report next to a data line that is not JSON as it is billed (line end %j)', (eol) => {
    const sentEol = eol === '\r' ? '\r\n' : eol;
    const start = '{"type":"message_start","message":{"usage":{"input_tokens":1000,"cache_read_input_tokens":200,"output_tokens":1,"cost":0.5}}}';
    const end = 'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":20}}\n\n';
    for (const lines of [['note', start], ['note', start, 'more'], ['note', '{"type":"ping"}', start], ['note', start, '[DONE]']]) {
      const text = `event: message_start\n${lines.map((line) => `data: ${line}\n`).join('')}\n${end}`.replaceAll('\n', eol);
      for (const size of [text.length, 7]) {
        const stream = new ExposedSseStream(cost);
        const out: string[] = [];
        const bytes = encode(text);
        for (let i = 0; i < bytes.length; i += size) out.push(decode(stream.push(bytes.slice(i, i + size))));
        out.push(decode(stream.flush()));
        const sent = out.join('');
        const billed = parseResponseUsage(encode(sent));
        expect(billed).toMatchObject({ freshInputTokens: 1000, cachedInputTokens: 200, outputTokens: 20 });
        const shown = [...sent.matchAll(/"estimated_cost":([\d.e-]+)/g)].map(([, value]) => Number(value));
        expect(shown).toHaveLength(2);
        expect(shown.at(-1)).toBeCloseTo(cost(billed), 12);
        // Everything else arrives as it was, without the upstream's own cost.
        expect(sent).not.toContain('"cost"');
        for (const line of lines.filter((each) => each !== start)) expect(sent).toContain(`data: ${line}${sentEol}`);
        expect(sent.split(sentEol)).toHaveLength(text.split(eol).length);
      }
    }
  });

  it.each(['\n', '\r\n', '\r'])('bills the same before and after pricing, however an event groups its lines (line end %j)', (eol) => {
    const usage = ['{"choices":[],"usage":', '{"prompt_tokens":200,"completion_tokens":10,"cost":0.5}}'];
    const pretty = JSON.stringify({ choices: [], usage: { prompt_tokens: 200, completion_tokens: 10, cost: 0.5 } }, null, 1).split('\n');
    // A buyer already released splits lines at LF only, and reads JSON that spans lines only if it is all of its event.
    const released = (text: string) => parseResponseUsage(encode(text.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('data:')).join('\n\n')));
    for (const lines of [
      ['{"choices":[]}', ...usage, '[DONE]'], ['note', ...usage], ['note', ...usage, 'more', '[DONE]'], ['{"choices":[]}', 'note', ...pretty], ['note {', ...pretty, '}'], [...usage, '{"choices":[]}'], ['', ...usage, '[DONE]'], usage,
    ]) {
      const text = `${lines.map((line) => `data: ${line}\n`).join('')}\ndata: [DONE]\n\n`.replaceAll('\n', eol);
      for (const size of [text.length, 7, 1]) {
        const stream = new ExposedSseStream(cost);
        const out: string[] = [];
        for (let i = 0; i < text.length; i += size) out.push(decode(stream.push(encode(text.slice(i, i + size)))));
        const sent = out.join('') + decode(stream.flush());
        const billed = { inputTokens: 200, freshInputTokens: 200, cachedInputTokens: 0, outputTokens: 10 };
        expect(parseResponseUsage(encode(text)), 'before').toEqual(billed);
        expect(parseResponseUsage(encode(sent)), 'after').toEqual(billed);
        expect(released(sent), 'by a released buyer').toEqual(billed);
        expect(sent).not.toContain('"cost"');
        expect([...sent.matchAll(/"estimated_cost":([\d.e-]+)/g)].map(([, value]) => Number(value))).toEqual([cost(billed)]);
      }
    }
  });

  it('reads a long event that is no JSON in time that grows with its length', () => {
    const lines = Array.from({ length: 60_000 }, (_, index) => `data: ${index < 30_000 ? '{' : '}'}\n`).join('');
    const started = Date.now();
    expect(parseResponseUsage(encode(`${lines}\n`)).inputTokens).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('sends a held event of any length, ended by a blank line or by the end of the stream', () => {
    const text = `data: note\n${'data: x\n'.repeat(200_000)}`;
    for (const end of ['\n', '']) {
      const stream = new ExposedSseStream(cost);
      expect(decode(stream.push(encode(text + end))) + decode(stream.flush()) === text + end).toBe(true);
    }
  });

  describe('a held event with several usage reports', () => {
    const report = (output: number, more = {}) => ({ usage: { prompt_tokens: 1000, completion_tokens: output, ...more } });
    const priced = (output: number, total = output) => `data: ${JSON.stringify(report(output, { estimated_cost: cost({ inputTokens: 1000, freshInputTokens: 1000, cachedInputTokens: 0, outputTokens: total }) }))}`;
    const line = (output: number) => `data: ${JSON.stringify(report(output, { cost: 0.5 }))}`;
    const split = (output: number) => [`data: {"usage":{"prompt_tokens":1000,`, `data: "completion_tokens":${output},"cost":0.5}}`];
    const sent = (text: string, size = text.length) => {
      const stream = new ExposedSseStream(cost);
      const bytes = encode(text);
      let out = '';
      for (let at = 0; at < bytes.length; at += size) out += decode(stream.push(bytes.slice(at, at + size)));
      return out + decode(stream.flush());
    };

    it('sends each report in the place of its first line, priced on the total up to it, and all other lines as they came', () => {
      const [first, second] = [split(30), split(20)];
      const lines = ['event: message', 'data: note', line(10), ': a comment', first[0]!, 'id: 7', first[1]!, 'data: {"type":"ping"}', '', line(40)].filter(Boolean);
      const expected = ['event: message', 'data: note', priced(10), ': a comment', priced(30), 'id: 7', 'data: {"type":"ping"}', priced(40)];
      // A later, smaller report leaves the total as it was.
      const [more, moreExpected] = [[...second, 'data: more', 'data: [DONE]'], [priced(20, 40), 'data: more', 'data: [DONE]']];
      for (const eol of ['\n', '\r\n']) {
        const text = [...lines, ...more, '', ''].join(eol);
        for (const size of [text.length, 5, 1]) expect(sent(text, size)).toBe([...expected, ...moreExpected, '', ''].join(eol));
      }
    });

    it('ends a report\'s line as its first line did if another line follows it, else as its last line did', () => {
      const [head, tail] = split(20);
      const start = `data: note\n${line(10)}\r\n`;
      const startSent = `data: note\n${priced(10)}\r\n`;
      for (const [text, expected] of [
        [`${start}${head}\r\n${tail}\n\n`, `${startSent}${priced(20)}\n\n`],
        [`${start}${head}\r\n${tail}`, `${startSent}${priced(20)}`],
        [`${start}${head}\r\n${tail}\n: end\n\n`, `${startSent}${priced(20)}\r\n: end\n\n`],
        [`${start}${head}\r\n: inside\n${tail}\n\n`, `${startSent}${priced(20)}\r\n: inside\n\n`],
        [`${start}${head}\r\n${tail}\n${line(30)}\n\n`, `${startSent}${priced(20)}\r\n${priced(30)}\n\n`],
      ] as const) {
        expect(sent(text)).toBe(expected);
        expect(parseResponseUsage(encode(expected))).toEqual(parseResponseUsage(encode(text)));
      }
    });

    it('rewrites very many reports in time that grows with their number', () => {
      const count = 20_000;
      const reports = Array.from({ length: count }, (_, index) => index + 1);
      const text = `data: note\n${reports.map((output) => `${line(output)}\n`).join('')}\n`;
      const started = performance.now();
      const out = sent(text);
      expect(performance.now() - started).toBeLessThan(2_000);
      const lines = out.split('\n');
      expect(lines).toHaveLength(count + 3);
      expect(lines[1]).toBe(priced(1));
      expect(lines[count]).toBe(priced(count));
    }, 60_000);
  });

  it('sends a single-line event as soon as its line ends', () => {
    const stream = new ExposedSseStream(cost);
    expect(decode(stream.push(encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n')))).toBe('data: {"choices":[{"delta":{"content":"ok"}}]}\n');
  });

  it('leaves multi-line events that are not JSON as they were', () => {
    const stream = new ExposedSseStream(cost);
    const text = 'data: first\ndata: second\n\ndata: [DONE]\n\n';
    expect(decode(stream.push(encode(text))) + decode(stream.flush())).toBe(text);
  });

  it('rewrites a held event that the stream ends without a blank line', () => {
    const stream = new ExposedSseStream(cost);
    const out = decode(stream.push(encode('data: {"usage":\n'))) + decode(stream.push(encode('data: {"prompt_tokens":600,"completion_tokens":300,"cost":0.01}}'))) + decode(stream.flush());
    expect(out).toBe(`data: ${JSON.stringify({ usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 } })}`);
  });

  it('handles CR, LF and CRLF line endings, a CRLF split across chunks included', () => {
    const usage = (key: string) => JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, [key]: key === 'cost' ? 0.01 : 0.0018 } });
    for (const eol of ['\r', '\n', '\r\n']) {
      const text = `data: {"choices":[]}${eol}${eol}data: ${usage('cost')}${eol}${eol}data: [DONE]${eol}${eol}`;
      // Buyers already released end a line at LF only, so a bare CR is sent as CRLF.
      const expected = text.replace(usage('cost'), usage('estimated_cost')).replaceAll(eol, eol === '\r' ? '\r\n' : eol);
      for (let cut = 1; cut < text.length; cut++) {
        const stream = new ExposedSseStream(cost);
        const first = decode(stream.push(encode(text.slice(0, cut))));
        const out = first + decode(stream.push(encode(text.slice(cut)))) + decode(stream.flush());
        expect(out).toBe(expected);
      }
      // Whole CR-only events are sent as soon as they arrive, not at the end.
      expect(decode(new ExposedSseStream(cost).push(encode(text)))).toBe(expected);
    }
  });

  it('never drops a final line it could not parse', () => {
    const stream = new ExposedSseStream(cost);
    expect(decode(stream.push(encode('data: {"partial":')))).toBe('');
    expect(decode(stream.flush())).toBe('data: {"partial":');
  });

  it('keeps a character split across chunks intact while other streams decode in between', () => {
    const [a, b] = [new ExposedSseStream(cost), new ExposedSseStream(cost)];
    const textA = 'data: {"choices":[{"delta":{"content":"héllo"}}]}\n';
    const textB = 'data: {"choices":[{"delta":{"content":"wörld"}}]}\n';
    const [bytesA, bytesB] = [encode(textA), encode(textB)];
    // Cut both streams inside their two-byte character.
    const cutA = textA.indexOf('é') + 1;
    const cutB = textB.indexOf('ö') + 1;
    let outA = decode(a.push(bytesA.slice(0, cutA)));
    let outB = decode(b.push(bytesB.slice(0, cutB)));
    exposedJsonBody(encode(upstreamCompletion), cost);
    outB += decode(b.push(bytesB.slice(cutB))) + decode(b.flush());
    outA += decode(a.push(bytesA.slice(cutA))) + decode(a.flush());
    expect(outA).toBe(textA);
    expect(outB).toBe(textB);
  });
});

describe('seller response bodies', () => {
  const request: SerializedHttpRequest = { requestId: 'r1', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array(0) };
  const execute = (provider: Partial<Provider>, callbacks?: ProviderStreamCallbacks, req = request) =>
    (Object.create(SellerRequestHandler.prototype) as { _executeRequest: (p: Partial<Provider>, r: SerializedHttpRequest, c?: SellerCost, s?: ProviderStreamCallbacks) => Promise<SerializedHttpResponse> })
      ._executeRequest(provider, req, cost, callbacks);

  it('carry the seller\'s price in a JSON response', async () => {
    const response = await execute({ handleRequest: async () => ({ requestId: 'r1', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encode(upstreamCompletion) }) });
    expect(JSON.parse(decode(response.body)).usage.estimated_cost).toBe(0.0018);
  });

  it('carry it in a stream, and return exactly the bytes the buyer was sent', async () => {
    const usageEvent = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 9e-7 } })}\n\n`;
    const parts = ['data: {"choices":[]}\n', '\n' + usageEvent.slice(0, 20), usageEvent.slice(20) + 'data: [DONE]\n\n'];
    const sent: SerializedHttpResponseChunk[] = [];
    const response = await execute({
      handleRequest: async () => { throw new Error('unused'); },
      handleRequestStream: async (_request, callbacks) => {
        const start = { requestId: 'r1', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        parts.forEach((part, index) => callbacks.onResponseChunk({ requestId: 'r1', data: encode(part), done: index === parts.length - 1 }));
        return { ...start, body: encode(parts.join('')) };
      },
    }, { onResponseStart: () => {}, onResponseChunk: (chunk) => { sent.push(chunk); } });
    const delivered = sent.map((chunk) => decode(chunk.data)).join('');
    expect(delivered).toContain('"estimated_cost":0.0018');
    expect(delivered).not.toContain('9e-7');
    expect(sent.at(-1)?.done).toBe(true);
    expect(decode(response.body)).toBe(delivered);
  });

  it('carry it in a stream without a content type that the request or the provider marks as events', async () => {
    const usageEvent = `data: ${JSON.stringify({ choices: [], provider: 'SomeHost', usage: { prompt_tokens: 600, completion_tokens: 300, cost: 0.0001, estimated_cost: 9e-7 } })}\n\n`;
    const sent: SerializedHttpResponseChunk[] = [];
    const stream = (headers: Record<string, string>) => async (_request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
      const start = { requestId: 'r1', statusCode: 200, headers, body: new Uint8Array(0) };
      callbacks.onResponseStart(start);
      callbacks.onResponseChunk({ requestId: 'r1', data: encode(usageEvent), done: true });
      return { ...start, body: encode(usageEvent) };
    };
    const callbacks: ProviderStreamCallbacks = { onResponseStart: () => {}, onResponseChunk: (chunk) => { sent.push(chunk); } };
    const streamed = { ...request, body: encode({ stream: true }) };
    const cases: [SerializedHttpRequest, Record<string, string>][] = [
      // The buyer asked for events.
      [{ ...streamed, headers: { Accept: 'text/event-stream' } }, {}],
      // The provider asked its upstream for events (HttpRelay marks the response as streaming).
      [streamed, { 'x-antseed-streaming': '1' }],
    ];
    for (const [req, headers] of cases) {
      sent.length = 0;
      const response = await execute({ handleRequest: async () => { throw new Error('unused'); }, handleRequestStream: stream(headers) }, callbacks, req);
      const delivered = sent.map((chunk) => decode(chunk.data)).join('');
      expect(delivered).toContain('"estimated_cost":0.0018');
      expect(delivered).not.toContain('"cost":');
      expect(delivered).not.toContain('SomeHost');
      expect(decode(response.body)).toBe(delivered);
    }

    // A typeless stream nobody marked as events passes through byte for byte.
    sent.length = 0;
    await execute({ handleRequest: async () => { throw new Error('unused'); }, handleRequestStream: stream({}) }, callbacks);
    expect(decode(sent[0]!.data)).toBe(usageEvent);
  });

  it('carry it in JSON a provider streams, sent whole instead of streamed', async () => {
    const bytes = encode(upstreamCompletion);
    const sent: SerializedHttpResponseChunk[] = [];
    let started = false;
    const response = await execute({
      handleRequest: async () => { throw new Error('unused'); },
      handleRequestStream: async (_request, callbacks) => {
        const start = { requestId: 'r1', statusCode: 200, headers: { 'content-type': 'application/json', 'X-Antseed-Streaming': '1' }, body: bytes.slice(0, 10) };
        callbacks.onResponseStart(start);
        callbacks.onResponseChunk({ requestId: 'r1', data: bytes.slice(10), done: true });
        return { ...start, body: bytes };
      },
    }, { onResponseStart: () => { started = true; }, onResponseChunk: (chunk) => { sent.push(chunk); } });
    expect(started).toBe(false);
    expect(sent).toEqual([]);
    // Sent whole, so the buyer must not wait for stream chunks.
    expect(response.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(decode(response.body)).usage).toEqual({ prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 });
  });

  it('carry it in a whole event stream a provider returns', async () => {
    const usageEvent = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, cost: 0.0001 } })}\n\ndata: [DONE]\n\n`;
    const response = await execute({ handleRequest: async () => ({ requestId: 'r1', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encode(usageEvent) }) });
    expect(decode(response.body)).toBe(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 } })}\n\ndata: [DONE]\n\n`);
  });

  it('carry it in an event stream whose start already holds events', async () => {
    const usageEvent = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 300, cost: 0.0001 } })}\n\n`;
    let startBody = '';
    const sent: SerializedHttpResponseChunk[] = [];
    const response = await execute({
      handleRequest: async () => { throw new Error('unused'); },
      handleRequestStream: async (_request, callbacks) => {
        const start = { requestId: 'r1', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encode(usageEvent) };
        callbacks.onResponseStart(start);
        callbacks.onResponseChunk({ requestId: 'r1', data: encode('data: [DONE]\n\n'), done: true });
        return { ...start, body: encode(usageEvent + 'data: [DONE]\n\n') };
      },
    }, { onResponseStart: (start) => { startBody = decode(start.body); }, onResponseChunk: (chunk) => { sent.push(chunk); } });
    expect(startBody).toContain('"estimated_cost":0.0018');
    expect(startBody).not.toContain('"cost":');
    expect(decode(response.body)).toBe(startBody + sent.map((chunk) => decode(chunk.data)).join(''));
  });

  it('carry it even when the buyer marks a normal request as a video download', async () => {
    const marked = { ...request, headers: { 'x-antseed-video-download': 'video-stream-v1' } };
    const response = await execute({ handleRequest: async () => ({ requestId: 'r1', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encode(upstreamCompletion) }) }, undefined, marked);
    const body = JSON.parse(decode(response.body));
    expect(body.usage).toEqual({ prompt_tokens: 600, completion_tokens: 300, estimated_cost: 0.0018 });
    expect(body.provider).toBeUndefined();
  });
});
