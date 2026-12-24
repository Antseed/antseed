import { assert, describe, expect, it } from 'vitest';
import { transformRequest, type ServiceApiProtocol } from '../src/index.js';
import { encodeJson, parseJsonObject } from '../src/utils.js';

const MESSAGES = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const PAIRS = [[CHAT, RESPONSES], [RESPONSES, CHAT], [CHAT, MESSAGES], [RESPONSES, MESSAGES], [MESSAGES, CHAT], [MESSAGES, RESPONSES]] as const;

type Fields = Record<string, unknown>;

const closed = (properties: Fields, extra: Fields = {}) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false, ...extra });
const text = { type: 'string' };
const schema = closed({ city: text });

/** The body a seller that speaks `to`, and announces structured output unless said otherwise, receives for a client request in `from` carrying `fields`. */
function translated(from: ServiceApiProtocol, to: ServiceApiProtocol, fields: Fields, announced: { structuredOutput?: boolean } = { structuredOutput: true }): Fields {
  const prompt = from === RESPONSES ? { input: 'Where? Answer in JSON.' } : { messages: [{ role: 'user', content: 'Where? Answer in JSON.' }] };
  const result = transformRequest({
    requestId: 'req-structured-outputs', method: 'POST', path: '/', headers: { 'content-type': 'application/json' },
    body: encodeJson({ model: 'example-model', ...prompt, ...fields }),
  }, { from, to, ...announced });
  const body = result && parseJsonObject(result.request.body);
  assert(body, `Expected a request translated from ${from} to ${to}`);
  return body;
}

/** The output format fields of a request in `protocol`, with `extra` beside the schema where the protocol has a place for it. */
function format(protocol: ServiceApiProtocol, own: unknown, extra: Fields = {}): Fields {
  if (protocol === MESSAGES) return { output_config: { format: { type: 'json_schema', schema: own } } };
  const named = { name: 'response', schema: own, ...extra };
  return protocol === CHAT ? { response_format: { type: 'json_schema', json_schema: named } } : { text: { format: { type: 'json_schema', ...named } } };
}

function tools(protocol: ServiceApiProtocol, own: unknown, extra: Fields = {}, count = 1): { tools: Fields[] } {
  return { tools: Array.from({ length: count }, (_, index) => {
    const name = `find_${index}`;
    if (protocol === MESSAGES) return { name, input_schema: own, ...extra };
    return protocol === CHAT ? { type: 'function', function: { name, parameters: own, ...extra } } : { type: 'function', name, parameters: own, ...extra };
  }) };
}

const JSON_MODE: Partial<Record<ServiceApiProtocol, Fields>> = { [CHAT]: { response_format: { type: 'json_object' } }, [RESPONSES]: { text: { format: { type: 'json_object' } } } };

const nullable = (node: unknown) => ({ anyOf: [node, { type: 'null' }], description: 'If any' });
/** Two fields with `count` enum values together, which is `count + 5` commas in all. */
const enums = (count: number) => closed(Object.fromEntries([497, count - 497].map((size, field) => [`field${field}`, { ...text, enum: Array.from({ length: size }, (_, i) => `v${i}`) }])));
const FITS = {
  'flat': schema,
  'nested': closed({ places: { type: 'array', items: closed({ tag: { type: ['string', 'null'], title: 'Tag' }, kind: { ...text, enum: ['a', 'b'] } }) }, home: nullable(schema) }),
  'empty properties': closed({}),
  'almost 1,000 enum values in two fields': enums(994),
};
const UNFIT = {
  'open object': { type: 'object', properties: { city: text }, required: ['city'] },
  'map': closed({ tags: { type: 'object', additionalProperties: text } }),
  'object without properties': { type: 'object', additionalProperties: false },
  'nested object without properties': closed({ place: { type: 'object', additionalProperties: false } }),
  'nested object without required': closed({ place: { type: 'object', properties: {}, additionalProperties: false } }),
  'more enum values than that': enums(995),
  '400 enum values of 40 characters': closed({ sku: { ...text, enum: Array.from({ length: 400 }, (_, i) => `${i}`.padStart(40, '0')) } }),
  'empty list of types': closed({ city: { type: [] } }),
  'list of types beside an enum': closed({ tag: { type: ['string', 'null'], enum: ['a', null] } }),
  'optional property': closed({ city: text, zip: text }, { required: ['city'] }),
  'nested optional property': closed({ places: { type: 'array', items: closed({ zip: text }, { required: [] }) } }),
  'required name that is no property': closed({ city: text }, { required: ['zip'] }),
  'number limit': closed({ floor: { type: 'integer', minimum: 0 } }),
  'reference': closed({ next: { $ref: '#/$defs/next' } }, { $defs: { next: schema } }),
  'allOf': closed({ place: { allOf: [schema] } }),
  'anyOf beside a type': closed({ city: { ...text, anyOf: [text] } }),
  'object in an enum': closed({ city: { ...text, enum: [{}] } }),
  'list without items': closed({ cities: { type: 'array' } }),
  'more than 10 levels': Array.from({ length: 10 }).reduce<Fields>((inner) => closed({ inner }), schema),
};

describe('JSON output format of a translated request', () => {
  it.each(PAIRS)('is kept from %s to %s for a schema both APIs enforce', (from, to) => {
    for (const own of Object.values(FITS)) {
      expect(translated(from, to, format(from, own, { strict: true }))).toMatchObject(format(to, own, { strict: true }));
    }
  });

  it.each(PAIRS.slice(0, 2))('passes as it is from %s to %s', (from, to) => {
    const extra = { description: 'A place', strict: false };
    expect(translated(from, to, format(from, UNFIT.map, extra))).toMatchObject(format(to, UNFIT.map, extra));
    expect(translated(from, to, JSON_MODE[from]!)).toMatchObject(JSON_MODE[to]!);
  });

  it('is left out for Responses without the schema it requires there', () => {
    expect(translated(CHAT, RESPONSES, format(CHAT, undefined, { description: 'A city' }))).toEqual(translated(CHAT, RESPONSES, {}));
  });

  it.each(PAIRS)('is left out from %s to %s, as strict on tools is, unless the seller announces structured output', (from, to) => {
    const strictTools = tools(from, schema, { strict: true });
    const nonStrictTools = tools(from, schema, from === RESPONSES ? { strict: false } : {});
    for (const own of [format(from, schema, { strict: true }), JSON_MODE[from] ?? {}]) {
      for (const announced of [{ structuredOutput: false }, {}]) {
        expect(translated(from, to, { ...strictTools, ...own }, announced)).toEqual(translated(from, to, nonStrictTools));
      }
    }
  });

  it.each([CHAT, RESPONSES] as const)('is left out for Messages when a %s client says it need not be enforced', (from) => {
    expect(translated(from, MESSAGES, format(from, schema, { strict: false }))).toEqual(translated(from, MESSAGES, {}));
    expect(translated(from, MESSAGES, format(from, schema))).toMatchObject(format(MESSAGES, schema));
  });

  it('is kept beside the effort of a Messages request', () => {
    expect(translated(CHAT, MESSAGES, { ...format(CHAT, schema), reasoning_effort: 'high' }).output_config)
      .toEqual({ effort: 'high', format: { type: 'json_schema', schema } });
  });
});

describe('strict tools of a translated request', () => {
  it.each(PAIRS)('stay strict from %s to %s, and no other tool becomes strict', (from, to) => {
    for (const own of Object.values(FITS)) expect(translated(from, to, tools(from, own, { strict: true })).tools).toEqual(tools(to, own, { strict: true }).tools);
    // Responses alone tries strict mode by itself, so there a tool that is not strict has to say so.
    const nonStrict = from === RESPONSES ? { strict: false } : {};
    expect(translated(from, to, tools(from, schema, nonStrict)).tools).toEqual(tools(to, schema, to === RESPONSES ? { strict: false } : {}).tools);
  });

  it.each([CHAT, MESSAGES] as const)('preserve Responses implicit strictness toward %s when the schema fits, and honor strict: false', (to) => {
    expect(translated(RESPONSES, to, tools(RESPONSES, schema)).tools).toEqual(tools(to, schema, { strict: true }).tools);
    expect(translated(RESPONSES, to, tools(RESPONSES, schema, { strict: null })).tools).toEqual(tools(to, schema, { strict: true }).tools);
    expect(translated(RESPONSES, to, tools(RESPONSES, schema, { strict: false })).tools).toEqual(tools(to, schema).tools);
    expect(translated(RESPONSES, to, tools(RESPONSES, UNFIT['open object'])).tools).toEqual(tools(to, UNFIT['open object']).tools);
    expect(translated(RESPONSES, to, tools(RESPONSES, schema), { structuredOutput: false }).tools).toEqual(tools(to, schema).tools);
  });

  it('get the closed schema strict mode requires when they have none', () => {
    expect(translated(CHAT, RESPONSES, tools(CHAT, undefined, { strict: true })).tools).toEqual(tools(RESPONSES, closed({}), { strict: true }).tools);
  });
});

describe('a request main accepts is not refused for a schema the other API would not enforce', () => {
  const PLAIN = { [CHAT]: translated(CHAT, MESSAGES, {}), [RESPONSES]: translated(RESPONSES, MESSAGES, {}) };

  it.each(Object.entries(UNFIT))('%s', (_label, own) => {
    for (const from of [CHAT, RESPONSES] as const) {
      expect(translated(from, MESSAGES, format(from, own, { strict: true }))).toEqual(PLAIN[from]);
      expect(translated(from, MESSAGES, tools(from, own, { strict: true })).tools).toEqual(tools(MESSAGES, own).tools);
    }
    for (const to of [CHAT, RESPONSES] as const) {
      expect(translated(MESSAGES, to, format(MESSAGES, own))).toMatchObject(format(to, own, { strict: false }));
      expect(translated(MESSAGES, to, tools(MESSAGES, own, { strict: true })).tools).toEqual(tools(to, own, to === RESPONSES ? { strict: false } : {}).tools);
    }
  });

  it('JSON mode and a list at the root, which the other API does not have', () => {
    for (const from of [CHAT, RESPONSES] as const) {
      expect(translated(from, MESSAGES, JSON_MODE[from]!)).toEqual(PLAIN[from]);
      expect(translated(MESSAGES, from, format(MESSAGES, { type: 'array', items: text }))).toEqual(translated(MESSAGES, from, {}));
    }
  });

  it('JSON mode when translation drops the only place that says JSON, which OpenAI requires', () => {
    const dropped = { input: [
      { type: 'message', role: 'user', content: 'Where?' },
      { type: 'local_shell_call_output', call_id: 'call_1', output: 'Return JSON.' },
    ] };
    const kept = { input: [
      { type: 'message', role: 'user', content: 'Where?' },
      { type: 'function_call', call_id: 'call_1', name: 'rules', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'Return Json.' },
    ] };
    expect(translated(RESPONSES, CHAT, { ...dropped, ...JSON_MODE[RESPONSES] })).toEqual(translated(RESPONSES, CHAT, dropped));
    expect(translated(RESPONSES, CHAT, { ...kept, ...JSON_MODE[RESPONSES] })).toMatchObject(JSON_MODE[CHAT]!);
    expect(translated(RESPONSES, CHAT, { ...dropped, ...format(RESPONSES, schema) })).toMatchObject(format(CHAT, schema));

    const messages = [{ role: 'user', content: 'Where?' }, { role: 'function', name: 'rules', content: 'Return JSON.' }];
    expect(translated(CHAT, RESPONSES, { messages, ...JSON_MODE[CHAT] })).toEqual(translated(CHAT, RESPONSES, { messages }));
    expect(translated(CHAT, RESPONSES, { messages, ...format(CHAT, schema) })).toMatchObject(format(RESPONSES, schema));
  });

  it('more strict tools or unions than Messages takes, or a prefilled answer', () => {
    const strictTools = (own: unknown, count: number) => (translated(CHAT, MESSAGES, tools(CHAT, own, { strict: true }, count)).tools as Fields[]).filter((tool) => tool.strict).length;
    expect([strictTools(schema, 20), strictTools(schema, 21)]).toEqual([20, 0]);
    // The output format is not one of the 20.
    const full = { ...tools(CHAT, schema, { strict: true }, 20), ...format(CHAT, schema) };
    expect(translated(CHAT, MESSAGES, full)).toMatchObject({ ...format(MESSAGES, schema), ...tools(MESSAGES, schema, { strict: true }, 20) });
    expect([strictTools(FITS.nested, 8), strictTools(FITS.nested, 9)]).toEqual([8, 0]);
    // A property literally named `anyOf` is not a union, while a real `anyOf` node is.
    expect([strictTools(closed({ anyOf: text }), 17), strictTools(closed({ city: nullable(text) }), 17)]).toEqual([17, 0]);
    const messages = [{ role: 'user', content: 'Where? Answer in JSON.' }, { role: 'assistant', content: '{' }];
    expect(translated(CHAT, MESSAGES, { messages, ...format(CHAT, schema) })).toEqual(translated(CHAT, MESSAGES, { messages }));
  });
});

describe('a client that allows one tool call at a time', () => {
  const off = { parallel_tool_calls: false };
  const oneCall = { disable_parallel_tool_use: true };
  it.each([
    [CHAT, RESPONSES, off, off],
    [RESPONSES, CHAT, off, off],
    ...([CHAT, RESPONSES] as const).flatMap((openAI) => [
      [openAI, MESSAGES, off, { tool_choice: { type: 'auto', ...oneCall } }],
      [openAI, MESSAGES, { ...off, tool_choice: 'required' }, { tool_choice: { type: 'any', ...oneCall } }],
      [openAI, MESSAGES, { ...off, tool_choice: 'none' }, { tool_choice: { type: 'none' } }],
      [MESSAGES, openAI, { tool_choice: { type: 'any', ...oneCall } }, { ...off, tool_choice: 'required' }],
    ] as const),
  ] as const)('keeps the choice from %s to %s: %j', (from, to, fields, expected) => {
    const { tool_choice, parallel_tool_calls } = translated(from, to, { ...tools(from, schema), ...fields });
    expect({ tool_choice, parallel_tool_calls }).toEqual({ tool_choice: undefined, parallel_tool_calls: undefined, ...expected });
  });
});
