import { describe, expect, it } from 'vitest';
import { createJsonObjectPrefixReader } from '../src/json-prefix.js';
import { sseEvents, translateChatBody, translateChatStream } from './chat-stream-support.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { plainJsonNumber } from '../src/utils.js';
import { transformRequest } from '../src/request-transform.js';

const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

const call = (args: string[]): string[] => [
  chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '' } }] }),
  ...args.map((piece) => chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] })),
  chunk({}, 'tool_calls'),
];

/** Each prefix of the tool input a Messages client got, as its SDK reads it after every delta. */
function toolInputPrefixes(args: string[]): string[] {
  let json = '';
  const prefixes: string[] = [];
  for (const event of translateChatStream('anthropic-messages', call(args))) {
    if (event.data.delta?.type !== 'input_json_delta') continue;
    json += event.data.delta.partial_json;
    prefixes.push(json);
  }
  return prefixes;
}

/** Whether `text` can begin a JSON object (the check a Messages SDK's partial parser makes, done independently here). */
function canBeginObject(text: string): boolean {
  const reader = createJsonObjectPrefixReader();
  return reader.feed(text) === text.length;
}

describe('a streamed tool call\'s arguments reach a Messages client only as one JSON object', () => {
  it('passes arguments that make one object as they come', () => {
    expect(toolInputPrefixes(['{"city":', '"Paris"', '}'])).toEqual(['{"city":', '{"city":"Paris"', '{"city":"Paris"}']);
  });

  it.each([
    ['an array', ['[1, ', '2]']],
    ['a string', ['"Paris"']],
    ['a number', ['42']],
    ['plain text', ['look up Paris']],
  ])('sends no input for %s, so the client reads an empty object', (_name, args) => {
    expect(toolInputPrefixes(args)).toEqual([]);
  });

  it('stops at what follows the whole object', () => {
    const prefixes = toolInputPrefixes(['{"city":"Paris"}', '}', ' {"x":1}']);
    expect(prefixes.at(-1)).toBe('{"city":"Paris"}');
    expect(JSON.parse(prefixes.at(-1)!)).toEqual({ city: 'Paris' });
  });

  it('keeps the part of a piece that continues the object and drops the rest', () => {
    const prefixes = toolInputPrefixes(['{"city":"Paris"', ', bad}']);
    expect(prefixes).toEqual(['{"city":"Paris"', '{"city":"Paris", ']);
  });

  it('never sends a prefix that cannot begin an object', () => {
    for (const prefix of toolInputPrefixes(['{"a":[1,2,{"b":"x\\u00e9"}],"c":tru', 'e,"d":-1.5e3,"e":null}', 'junk'])) {
      expect(canBeginObject(prefix)).toBe(true);
    }
  });
});

describe('the JSON object prefix reader', () => {
  it.each(['{', '{"a"', '{"a":', '{"a":1', '{"a":-', '{"a":1.', '{"a":1e', '{"a":"x\\', '{"a":"x\\u00', '{"a":[', '{"a":[1,', '{"a":tr', '{"a":{}}', '  {"a":1} '])(
    'reads %s as the start of an object',
    (text) => {
      expect(createJsonObjectPrefixReader().feed(text)).toBe(text.length);
    },
  );

  it.each([['[1]', 0], ['"a"', 0], ['{"a":1}}', 7], ['{a', 1], ['{"a":01', 6], ['{"a":tx', 6], ['{"a":1,}', 7], ['{"a"1', 4], ['{"a":"\\x"', 7]])(
    'stops %s where it can no longer be one',
    (text, read) => {
      expect(createJsonObjectPrefixReader().feed(text)).toBe(read);
    },
  );

  it('says when the object is whole', () => {
    const reader = createJsonObjectPrefixReader();
    reader.feed('{"a":[1,{"b":2}]');
    expect(reader.whole()).toBe(false);
    reader.feed('} ');
    expect(reader.whole()).toBe(true);
  });
});

describe('a Chat seller\'s tool call ids reach a Messages client as Messages ids', () => {
  const MESSAGES_ID = /^[a-zA-Z0-9_-]+$/;
  const SELLER_IDS = ['functions.get_weather:0', 'call 1/2'];
  const answer = {
    id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: SELLER_IDS.map((id) => ({ id, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } })) } }],
  };
  const streamFrames = [
    chunk({ role: 'assistant', content: null, tool_calls: SELLER_IDS.map((id, index) => ({ index, id, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } })) }),
    chunk({}, 'tool_calls'),
  ];

  /** The Chat request a Messages client's next turn becomes, sending back `ids` with their results. */
  function nextTurnToChat(ids: string[]): Record<string, any> {
    const result = transformRequest({
      requestId: 'r2', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'example-model', max_tokens: 64,
        messages: [
          { role: 'user', content: 'weather?' },
          { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'get_weather', input: { city: 'Oslo' } })) },
          { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'cold' })) },
        ],
      })),
    }, { from: 'anthropic-messages', to: 'openai-chat-completions' });
    expect(result).not.toBeNull();
    return JSON.parse(new TextDecoder().decode(result!.request.body)) as Record<string, any>;
  }

  it('in a buffered answer, and the next turn gives the seller its own ids back', () => {
    const body = JSON.parse(new TextDecoder().decode(translateChatBody('anthropic-messages', answer))) as Record<string, any>;
    const ids = body.content.filter((block: { type: string }) => block.type === 'tool_use').map((block: { id: string }) => block.id);
    expect(ids.length).toBe(2);
    for (const id of ids) expect(id).toMatch(MESSAGES_ID);
    const chat = nextTurnToChat(ids);
    expect(chat.messages[1].tool_calls.map((call: { id: string }) => call.id)).toEqual(SELLER_IDS);
    expect(chat.messages.filter((m: { role: string }) => m.role === 'tool').map((m: { tool_call_id: string }) => m.tool_call_id)).toEqual(SELLER_IDS);
  });

  it('in a streamed answer, and the next turn gives the seller its own ids back', () => {
    const ids = translateChatStream('anthropic-messages', streamFrames)
      .filter((event) => event.data.type === 'content_block_start' && event.data.content_block.type === 'tool_use')
      .map((event) => event.data.content_block.id as string);
    expect(ids.length).toBe(2);
    for (const id of ids) expect(id).toMatch(MESSAGES_ID);
    const chat = nextTurnToChat(ids);
    expect(chat.messages[1].tool_calls.map((call: { id: string }) => call.id)).toEqual(SELLER_IDS);
  });
});

describe('numbers in exponent form in a tool call\'s arguments reach a Messages client with their value', () => {
  const ARGUMENTS = ['{"t":1e-7}', '{"t":1E-7}', '{"t":2.5e-8}', '{"t":1e21}', '{"t":1.2345678901234567e-7}', '{"a":-3.5E+2,"b":[0e0,7e1],"s":"1e-7"}'];

  /** Whether JSON text holds an `e` or `E` outside its strings: a partial-JSON reader takes one for a letter. */
  function exponentOutsideStrings(json: string): boolean {
    let inString = false;
    let escape = false;
    for (const ch of json) {
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === 'e' || ch === 'E') return true;
    }
    return false;
  }

  /** A Responses seller's stream of one function call whose arguments come one character at a time. */
  function responsesCallStream(args: string): string[] {
    const event = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' };
    return [
      event('response.created', { response: { id: 'resp_1', model: 'example-model', status: 'in_progress', output: [] } }),
      event('response.output_item.added', { output_index: 0, item }),
      ...[...args].map((ch) => event('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_1', delta: ch })),
      event('response.function_call_arguments.done', { output_index: 0, item_id: 'fc_1', arguments: args }),
      event('response.output_item.done', { output_index: 0, item: { ...item, arguments: args, status: 'completed' } }),
      event('response.completed', { response: { id: 'resp_1', model: 'example-model', status: 'completed', output: [{ ...item, arguments: args, status: 'completed' }], usage: { input_tokens: 1, output_tokens: 1 } } }),
    ];
  }

  function translateResponsesStream(frames: string[]): Array<Record<string, any>> {
    const adapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    let sse = '';
    for (const frame of frames) for (const out of adapter.adaptChunk({ requestId: 'r', data: new TextEncoder().encode(frame), done: false })) sse += new TextDecoder().decode(out.data);
    for (const out of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) sse += new TextDecoder().decode(out.data);
    return sseEvents(sse).map((event) => event.data);
  }

  function partialJson(events: Array<Record<string, any>>): string {
    return events.filter((data) => data.delta?.type === 'input_json_delta').map((data) => data.delta.partial_json as string).join('');
  }

  it.each(ARGUMENTS)('from a Chat seller streaming %s a character at a time', (args) => {
    const joined = partialJson(translateChatStream('anthropic-messages', call([...args])).map((event) => event.data));
    expect(exponentOutsideStrings(joined)).toBe(false);
    expect(JSON.parse(joined)).toEqual(JSON.parse(args));
  });

  it.each(ARGUMENTS)('from a Responses seller streaming %s a character at a time', (args) => {
    const joined = partialJson(translateResponsesStream(responsesCallStream(args)));
    expect(exponentOutsideStrings(joined)).toBe(false);
    expect(JSON.parse(joined)).toEqual(JSON.parse(args));
  });

  it.each(ARGUMENTS)('from a Chat seller\'s whole answer %s, streamed to the client', (args) => {
    const answer = {
      id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model',
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: args } }] } }],
    };
    const joined = partialJson(sseEvents(new TextDecoder().decode(translateChatBody('anthropic-messages', answer, true))).map((event) => event.data));
    expect(exponentOutsideStrings(joined)).toBe(false);
    expect(JSON.parse(joined)).toEqual(JSON.parse(args));
  });
});

describe('a number in exponent form written without one', () => {
  it.each([
    ['1e-7', '0.0000001'], ['1E-7', '0.0000001'], ['2.5e-8', '0.000000025'], ['1e21', '1000000000000000000000'],
    ['0.5e1', '5'], ['-0.5e-1', '-0.05'], ['12.34e1', '123.4'], ['0e0', '0'], ['-3.5E+2', '-350'], ['1e-999', '0'],
    ['1e999', '1e999'], ['42', '42'], ['-1.5', '-1.5'],
  ])('writes %s as %s, the same value', (token, plain) => {
    expect(plainJsonNumber(token)).toBe(plain);
    if (plain !== token) expect(JSON.parse(plain)).toBe(JSON.parse(token));
  });
});
