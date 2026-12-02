import { describe, expect, it } from 'vitest';
import { createJsonObjectPrefixReader } from '../src/json-prefix.js';
import { translateChatStream } from './chat-stream-support.js';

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
