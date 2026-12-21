import { describe, expect, it } from 'vitest';
import { anthropicStrictSchemaCost } from '../src/anthropic-json-schema.js';
import {
  normalizeAnthropicMessagesRequestBody,
  normalizeOpenAIChatRequestBody,
  normalizeOpenAIResponsesRequestBody,
  renderCanonicalResponseToOpenAIResponsesBody,
} from '../src/canonical.js';
import {
  assessSchemaCompatibility,
  createSchemaCompatibilityChecker,
  createStreamingAdapter,
  renderRequestBodyAsOpenAIChat,
  selectTargetProtocolForRequest,
  transformRequest,
  transformRequestWithOutcome,
  transformResponseWithOutcome,
  type SchemaProblem,
} from '../src/index.js';
import { isOpenAIStrictSchema } from '../src/openai-json-schema.js';
import { parseSseBuffer } from '../src/utils.js';

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';
type LlmProtocol = typeof CHAT | typeof RESPONSES | typeof MESSAGES;
const paths: Record<LlmProtocol, string> = {
  [CHAT]: '/v1/chat/completions', [RESPONSES]: '/v1/responses', [MESSAGES]: '/v1/messages',
};
const schema = {
  type: 'object', additionalProperties: false, required: ['city'],
  properties: { city: { $ref: '#/$defs/name' } }, $defs: { name: { type: 'string' } },
};
const fields = { name: 'place', description: 'A location', schema, strict: true };
const chat = { response_format: { type: 'json_schema', json_schema: fields } };
const responses = { text: { format: { type: 'json_schema', ...fields } } };
const messages = { output_config: { format: { type: 'json_schema', schema } } };
const tool = { name: 'lookup', parameters: schema };
const chatTool = (parameters: object, strict?: boolean) => ({
  type: 'function',
  function: { name: 'lookup', parameters, ...(strict === undefined ? {} : { strict }) },
});

function translate(from: LlmProtocol, to: LlmProtocol, body: Record<string, unknown>) {
  const result = transformRequest({
    requestId: 'structured', method: 'POST', path: paths[from], headers: {},
    body: new TextEncoder().encode(JSON.stringify(body)),
  }, { from, to });
  return result && JSON.parse(new TextDecoder().decode(result.request.body));
}

function refused(from: LlmProtocol, to: LlmProtocol, body: Record<string, unknown>, param: string) {
  expect(translate(from, to, body)).toBeNull();
  const problem: SchemaProblem | null = assessSchemaCompatibility(body, from, to);
  expect(problem).toEqual({ param, message: expect.any(String) });
}

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, properties, required });
const chatFormat = (formatSchema: unknown) => ({ response_format: { type: 'json_schema', json_schema: { name: 'r', schema: formatSchema, strict: true } } });
const messagesFormat = (formatSchema: unknown) => ({ output_config: { format: { type: 'json_schema', schema: formatSchema } } });
/** An object whose properties all reference one shared definition. */
const sharedRefs = (count: number, shared: object, required = true) => {
  const properties = Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { $ref: '#/$defs/shared' }]));
  return { ...object(properties, required ? Object.keys(properties) : []), $defs: { shared } };
};

describe('structured output requests', () => {
  it('preserves schema metadata and JSON mode in both OpenAI directions', () => {
    expect(translate(CHAT, RESPONSES, chat)).toMatchObject(responses);
    expect(translate(RESPONSES, CHAT, responses)).toMatchObject(chat);
    const format = { type: 'json_object' };
    expect(translate(CHAT, RESPONSES, { response_format: format }).text.format).toEqual(format);
    expect(translate(RESPONSES, CHAT, { text: { format } }).response_format).toEqual(format);
    refused(CHAT, MESSAGES, { response_format: format }, 'response_format');
  });

  it('keeps explicit false, refuses malformed json_schema formats regardless of strict and never drops unsupported constraints', () => {
    const format = { ...responses.text.format, strict: false };
    expect(translate(RESPONSES, CHAT, { text: { format } }).response_format.json_schema.strict).toBe(false);
    // Missing or invalid schema on any explicit OpenAI json_schema format is refused regardless of strict,
    // while native passthrough stays untouched.
    const malformedChat = [
      { response_format: { type: 'json_schema' } },
      { response_format: { type: 'json_schema', json_schema: { name: 'r' } } },
      { response_format: { type: 'json_schema', json_schema: { name: 'r', strict: false, schema: [] } } },
      { response_format: { type: 'json_schema', json_schema: { strict: true } } },
    ];
    for (const body of malformedChat) {
      for (const to of [RESPONSES, MESSAGES] as const) refused(CHAT, to, body, 'response_format');
      expect(translate(CHAT, CHAT, body)).toEqual(body);
    }
    const malformedResponses = [
      { text: { format: { type: 'json_schema', name: 'r' } } },
      { text: { format: { type: 'json_schema', name: 'r', strict: false, schema: 'object' } } },
      { text: { format: { type: 'json_schema', name: 'r', strict: true } } },
    ];
    for (const body of malformedResponses) {
      for (const to of [CHAT, MESSAGES] as const) refused(RESPONSES, to, body, 'text.format');
      expect(translate(RESPONSES, RESPONSES, body)).toEqual(body);
    }
    for (const name of [{ $ref: '#/$defs/name' }, { $ref: '#/$defs/missing' }, { type: 'number', minimum: 0 }]) {
      const constrained = { ...format, schema: { ...schema, $defs: { name } } };
      refused(RESPONSES, MESSAGES, { text: { format: constrained } }, 'text.format');
      expect(translate(RESPONSES, CHAT, { text: { format: constrained } }).response_format.json_schema.schema)
        .toEqual(constrained.schema);
    }
  });

  it('merges a Messages schema with reasoning effort and preserves disabled thinking', () => {
    expect(translate(CHAT, MESSAGES, { ...chat, reasoning_effort: 'minimal' }).output_config)
      .toEqual({ ...messages.output_config, effort: 'low' });
    expect(translate(RESPONSES, MESSAGES, { ...responses, reasoning: { effort: 'none' } }))
      .toMatchObject({ ...messages, thinking: { type: 'disabled' } });
  });

  it('keeps the Messages output guarantee on both OpenAI targets', () => {
    const expected = { name: 'response', schema, strict: true };
    expect(translate(MESSAGES, CHAT, messages).response_format).toEqual({ type: 'json_schema', json_schema: expected });
    expect(translate(MESSAGES, RESPONSES, messages).text.format).toEqual({ type: 'json_schema', ...expected });
    const optional = { ...schema, required: [] };
    for (const to of [CHAT, RESPONSES] as const) {
      refused(MESSAGES, to, { output_config: { format: { type: 'json_schema', schema: optional } } }, 'output_config.format');
    }
  });

  it('refuses a Messages prefill using the last rendered turn, including after ignored items', () => {
    const input = [{ role: 'assistant', content: 'prefix' }, { type: 'reasoning' }];
    refused(RESPONSES, MESSAGES, { ...responses, input }, 'text.format');
    const body = { ...responses, input: [...input, { role: 'user', content: 'next' }] };
    expect(assessSchemaCompatibility(body, RESPONSES, MESSAGES)).toBeNull();
    expect(translate(RESPONSES, MESSAGES, body)).toMatchObject(messages);
  });
});

describe('function strictness', () => {
  it('preserves defaults and explicit overrides across APIs without emitting redundant strict: false on Chat/Messages', () => {
    const tools = [chatTool(schema), chatTool(schema, true), chatTool(schema, false)];
    expect(translate(CHAT, RESPONSES, { tools }).tools).toEqual([false, true, false].map(strict => ({ type: 'function', ...tool, strict })));
    const functions = [{ type: 'function', ...tool }, { type: 'function', ...tool, strict: true }, { type: 'function', ...tool, strict: false }];
    expect(translate(RESPONSES, CHAT, { tools: functions }).tools).toEqual([chatTool(schema, true), chatTool(schema, true), chatTool(schema)]);
    expect(translate(RESPONSES, MESSAGES, { tools: functions }).tools).toEqual([
      { name: 'lookup', input_schema: schema, strict: true },
      { name: 'lookup', input_schema: schema, strict: true },
      { name: 'lookup', input_schema: schema },
    ]);
    const plain = { name: 'lookup', input_schema: schema };
    expect(translate(MESSAGES, RESPONSES, { tools: [plain] }).tools[0].strict).toBe(false);
    const single = { tool_choice: { type: 'auto', disable_parallel_tool_use: true } };
    expect(translate(MESSAGES, CHAT, { tools: [{ ...plain, strict: true }], ...single }).tools).toEqual([chatTool(schema, true)]);
  });

  it('uses the source tool index for field errors', () => {
    const parameters = { ...schema, $defs: { name: { type: 'string', pattern: '^A' } } };
    const implicit = { type: 'function', name: 'lookup', parameters };
    refused(RESPONSES, MESSAGES, { tools: [{ type: 'web_search' }, implicit] }, 'tools[1].parameters');
    const nonObject = { type: 'array', items: { type: 'string' } };
    refused(CHAT, MESSAGES, { tools: [chatTool(nonObject, true)] }, 'tools[0].function.parameters');
    const composed = { ...schema, $defs: { name: { allOf: [{ type: 'string' }] } } };
    refused(MESSAGES, CHAT, { tools: [{ name: 'lookup', input_schema: composed, strict: true }] }, 'tools[0].input_schema');
  });

  it('retains implicit strictness through arrays and nested anyOf without counting each keyword as an object', () => {
    let nested: object = { type: 'string' };
    for (let i = 0; i < 4; i++) {
      nested = { type: 'object', additionalProperties: false, required: ['list'], properties: {
        list: { type: 'array', items: { anyOf: [nested, { type: 'null' }] } },
      } };
    }
    const body = { tools: [{ type: 'function', name: 'lookup', parameters: nested }] };
    expect(translate(RESPONSES, CHAT, body).tools[0].function.strict).toBe(true);
  });

  it('refuses incompatible strict tools without rewriting non-strict schemas or native requests', () => {
    const constrained = { ...schema, $defs: { name: { type: 'string', pattern: '^A' } } };
    const body = { tools: [chatTool(constrained, true)] };
    refused(CHAT, MESSAGES, body, 'tools[0].function.parameters');
    expect(assessSchemaCompatibility(body, CHAT, CHAT)).toBeNull();
    expect(translate(CHAT, CHAT, body)).toEqual(body);
    expect(translate(CHAT, MESSAGES, { tools: [chatTool(constrained, false)] }).tools[0])
      .toEqual({ name: 'lookup', input_schema: constrained });
    const optional = { ...schema, required: [] };
    refused(MESSAGES, RESPONSES, { tools: [{ name: 'lookup', input_schema: optional, strict: true }] }, 'tools[0].input_schema');
  });
});

describe('Messages schema limits', () => {
  it('counts the output format and strict tools together, including nested unions and optional fields', () => {
    const parameters = (count: number, union: boolean) => {
      const properties = Object.fromEntries(Array.from({ length: count }, (_, i) =>
        [`p${i}`, { type: union ? ['string', 'null'] : 'string' }]));
      return { type: 'object', additionalProperties: false, properties, required: union ? Object.keys(properties) : [] };
    };
    for (const [limit, union] of [[16, true], [24, false]] as const) {
      const format = (n: number) => ({ type: 'json_schema', json_schema: { name: 'result', schema: parameters(n, union) } });
      const nested = { ...schema, $defs: { name: { type: 'array', items: parameters(1, union) } } };
      const tools = [chatTool(nested, true)];
      const atLimit = { response_format: format(limit - 1), tools };
      expect(assessSchemaCompatibility(atLimit, CHAT, MESSAGES)).toBeNull();
      expect(translate(CHAT, MESSAGES, atLimit).tools[0].strict).toBe(true);
      refused(CHAT, MESSAGES, { response_format: format(limit), tools }, 'tools[0].function.parameters');
      refused(CHAT, MESSAGES, { response_format: format(limit + 1) }, 'response_format');
    }
  });

  it('allows 20 strict tools plus plain tools but refuses a 21st strict tool', () => {
    const tools = Array.from({ length: 20 }, (_, i) => ({ type: 'function', name: `tool_${i}`, parameters: schema, strict: true }));
    const plain = { type: 'function', name: 'plain', parameters: {}, strict: false };
    expect(translate(RESPONSES, MESSAGES, { tools: [...tools, plain] }).tools[20])
      .toEqual({ name: 'plain', input_schema: { type: 'object' } });
    refused(RESPONSES, MESSAGES, { tools: [...tools, { ...plain, parameters: schema, strict: true }] }, 'tools[20].parameters');
  });
});

describe('Messages output formats', () => {
  it('refuses a malformed output_config.format instead of translating plain text', () => {
    for (const format of [{ type: 'json_schema' }, { type: 'json_schema', schema: 'object' }, { type: 'json_schema', schema: [] },
      { type: 'text', schema }, { schema }, 'json_schema', []]) {
      for (const to of [CHAT, RESPONSES] as const) {
        refused(MESSAGES, to, { output_config: { format } }, 'output_config.format');
        refused(MESSAGES, to, { output_config: { format, effort: 'low' } }, 'output_config.format');
      }
    }
  });

  it('translates a valid legacy output_format and refuses malformed, incompatible or conflicting ones', () => {
    const legacy = { output_format: { type: 'json_schema', schema } };
    const expected = { name: 'response', schema, strict: true };
    expect(translate(MESSAGES, CHAT, legacy).response_format).toEqual({ type: 'json_schema', json_schema: expected });
    expect(translate(MESSAGES, RESPONSES, legacy).text.format).toEqual({ type: 'json_schema', ...expected });
    for (const to of [CHAT, RESPONSES] as const) {
      refused(MESSAGES, to, { output_format: { type: 'json_schema' } }, 'output_format');
      refused(MESSAGES, to, { output_format: 'json' }, 'output_format');
      refused(MESSAGES, to, { output_format: { type: 'json_schema', schema: { ...schema, required: [] } } }, 'output_format');
      refused(MESSAGES, to, { ...legacy, ...messages }, 'output_format');
    }
  });

  it('refuses a falsy malformed Messages output format on translation while passing absent or native fields', () => {
    for (const to of [CHAT, RESPONSES] as const) {
      for (const format of [false, 0, '']) refused(MESSAGES, to, { output_format: format }, 'output_format');
      refused(MESSAGES, to, { output_config: { format: false } }, 'output_config.format');
      for (const body of [{ output_format: null }, { output_format: undefined }, { tools: [] }, { output_config: { format: null } }]) {
        expect(assessSchemaCompatibility(body, MESSAGES, to)).toBeNull();
      }
    }
    for (const body of [{ tools: [] }, { response_format: null }]) expect(assessSchemaCompatibility(body, CHAT, MESSAGES)).toBeNull();
    expect(assessSchemaCompatibility({ output_format: false }, MESSAGES, MESSAGES)).toBeNull();
  });

  it('passes Messages and Responses formats through natively without checking them', () => {
    for (const body of [messages, { output_format: { type: 'json_schema' } }, messagesFormat({})]) {
      expect(assessSchemaCompatibility(body, MESSAGES, MESSAGES)).toBeNull();
      expect(translate(MESSAGES, MESSAGES, body)).toEqual(body);
    }
    const loose = { text: { format: { type: 'json_schema', name: 'r', schema: {}, strict: true } } };
    for (const body of [responses, loose]) expect(translate(RESPONSES, RESPONSES, body)).toEqual(body);
  });

  it('leaves the routing-service rendering of a request as it was', () => {
    expect(renderRequestBodyAsOpenAIChat(CHAT, chat)).toEqual(chat);
    expect(renderRequestBodyAsOpenAIChat(MESSAGES, messages)?.response_format)
      .toEqual({ type: 'json_schema', json_schema: { name: 'response', schema, strict: true } });
  });

  it('sets no responseFormat on a request without a format', () => {
    for (const request of [normalizeOpenAIChatRequestBody({ messages: [] }), normalizeOpenAIResponsesRequestBody({ input: 'hi' }),
      normalizeOpenAIResponsesRequestBody({ input: 'hi', text: { verbosity: 'low' } }), normalizeAnthropicMessagesRequestBody({ messages: [] })]) {
      expect(Object.hasOwn(request, 'responseFormat')).toBe(false);
    }
  });
});

describe('object roots and untyped nodes', () => {
  it('refuses an empty or non-object output root and an untyped property in every direction', () => {
    const untyped = object({ x: {} });
    for (const rejected of [{}, { type: 'string' }, { anyOf: [object({})] }, untyped]) {
      refused(CHAT, MESSAGES, chatFormat(rejected), 'response_format');
      refused(MESSAGES, CHAT, messagesFormat(rejected), 'output_config.format');
      refused(MESSAGES, RESPONSES, messagesFormat(rejected), 'output_config.format');
      expect(isOpenAIStrictSchema(rejected as Record<string, unknown>)).toBe(false);
    }
    expect(anthropicStrictSchemaCost(untyped)).toBeNull();
    // Responses would enforce a function without `strict`, which strict mode cannot do here.
    const body = { tools: [{ type: 'function', name: 'lookup', parameters: untyped }] };
    refused(RESPONSES, CHAT, body, 'tools[0].parameters');
  });

  it('refuses non-object tool schemas for Messages instead of injecting an object type', () => {
    for (const parameters of [{ anyOf: [{ type: 'string' }, { type: 'number' }] }, { $ref: '#/$defs/name', $defs: schema.$defs },
      { enum: ['a'] }, { items: { type: 'string' } }]) {
      refused(CHAT, MESSAGES, { tools: [chatTool(parameters)] }, 'tools[0].function.parameters');
      refused(CHAT, MESSAGES, { tools: [chatTool(parameters, false)] }, 'tools[0].function.parameters');
    }
    const untyped = { properties: { a: { type: 'string' } } };
    expect(translate(CHAT, MESSAGES, { tools: [chatTool(untyped)] }).tools[0].input_schema).toEqual({ type: 'object', ...untyped });
  });
});

describe('Messages limits through shared definitions', () => {
  it('counts a shared definition at every reference', () => {
    const maybe = { type: ['string', 'null'] };
    expect(anthropicStrictSchemaCost(sharedRefs(20, maybe))).toEqual({ optionalParameters: 0, unionParameters: 20 });
    expect(assessSchemaCompatibility(chatFormat(sharedRefs(16, maybe)), CHAT, MESSAGES)).toBeNull();
    refused(CHAT, MESSAGES, chatFormat(sharedRefs(17, maybe)), 'response_format');
    refused(CHAT, MESSAGES, chatFormat(sharedRefs(20, maybe)), 'response_format');
    const optional = object({ a: { type: 'string' } }, []);
    expect(assessSchemaCompatibility(chatFormat(sharedRefs(24, optional)), CHAT, MESSAGES)).toBeNull();
    refused(CHAT, MESSAGES, chatFormat(sharedRefs(25, optional)), 'response_format');
  });

  it('checks unreferenced definitions without charging them', () => {
    const unions = object(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`u${i}`, { type: ['string', 'null'] }])), []);
    const unused = { ...schema, $defs: { ...schema.$defs, unused: unions } };
    expect(anthropicStrictSchemaCost(unused)).toEqual({ optionalParameters: 0, unionParameters: 0 });
    expect(translate(CHAT, MESSAGES, chatFormat(unused)).output_config.format.schema).toEqual(unused);
    const invalid = { ...schema, $defs: { ...schema.$defs, unused: { type: 'string', pattern: '^A' } } };
    refused(CHAT, MESSAGES, chatFormat(invalid), 'response_format');
  });

  it('visits chained shared definitions a bounded number of times and refuses when they multiply', () => {
    // 40 doublings: a walk of every reference would read the definitions 2^40 times, so it stops at the limit.
    let reads = 0;
    const counted = (definition: object) => new Proxy(definition, {
      get(target, key, receiver) {
        if (++reads > 10_000) throw new Error('Shared definitions were walked once per reference.');
        return Reflect.get(target, key, receiver);
      },
    });
    const $defs: Record<string, object> = { d0: counted({ type: ['string', 'null'] }) };
    for (let i = 1; i <= 40; i++) $defs[`d${i}`] = counted(object({ a: { $ref: `#/$defs/d${i - 1}` }, b: { $ref: `#/$defs/d${i - 1}` } }));
    const chained = { ...object({ root: { $ref: '#/$defs/d40' } }), $defs };
    expect(anthropicStrictSchemaCost(chained)?.unionParameters).toBeGreaterThan(16);
    expect(isOpenAIStrictSchema(chained)).toBe(false);
    refused(CHAT, MESSAGES, chatFormat(chained), 'response_format');
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(10_000);
  });
});

describe('OpenAI strict schemas', () => {
  const valid = object({ a: { type: 'string' }, list: { type: 'array', items: { type: 'integer' } } });
  const nest = (depth: number, leaf: object): object => depth ? object({ child: nest(depth - 1, leaf) }) : leaf;

  it('accepts supported, shared and recursive schemas', () => {
    expect(isOpenAIStrictSchema(valid)).toBe(true);
    expect(isOpenAIStrictSchema(schema)).toBe(true);
    expect(isOpenAIStrictSchema(object({ self: { anyOf: [{ $ref: '#' }, { type: 'null' }] } }))).toBe(true);
    const node = object({ next: { anyOf: [{ $ref: '#/$defs/node' }, { type: 'null' }] } });
    expect(isOpenAIStrictSchema({ ...object({ head: { $ref: '#/$defs/node' } }), $defs: { node } })).toBe(true);
    expect(isOpenAIStrictSchema({ ...nest(5, { $ref: '#/$defs/deep' }), $defs: { deep: nest(5, { type: 'string' }) } })).toBe(true);
    // RFC 6901 URI-fragment percent-encoding resolves local refs without rewriting outgoing schemas,
    // while malformed percent escapes are rejected cleanly without throwing.
    const encodedRef = { ...object({ a: { $ref: '#/$defs/a%20b' } }), $defs: { 'a b': { type: 'string' } } };
    expect(isOpenAIStrictSchema(encodedRef)).toBe(true);
    expect(anthropicStrictSchemaCost(encodedRef)).toEqual({ optionalParameters: 0, unionParameters: 0 });
    expect(translate(MESSAGES, CHAT, messagesFormat(encodedRef)).response_format.json_schema.schema).toEqual(encodedRef);
    expect(translate(CHAT, MESSAGES, chatFormat(encodedRef)).output_config.format.schema).toEqual(encodedRef);
    const badPercent = { ...object({ a: { $ref: '#/$defs/a%ZZ' } }), $defs: { 'a%ZZ': { type: 'string' } } };
    expect(isOpenAIStrictSchema(badPercent)).toBe(false);
    expect(anthropicStrictSchemaCost(badPercent)).toBeNull();
    refused(MESSAGES, CHAT, messagesFormat(badPercent), 'output_config.format');
    refused(CHAT, MESSAGES, chatFormat(badPercent), 'response_format');
  });

  it('rejects invalid required lists, references, arrays and open objects', () => {
    for (const rejected of [
      { ...valid, required: ['a', 'list', 'ghost'] },
      { ...valid, required: 'a' },
      { ...valid, required: ['a', 'list', 1] },
      { ...valid, required: ['a'] },
      { ...valid, required: ['a', 'list', 'a'] },
      object({ a: { $ref: '#/$defs/nope' } }),
      object({ a: { $ref: 'https://example.com/schema.json' } }),
      object({ a: { $ref: '#/properties/b' }, b: { type: 'string' } }),
      { ...nest(6, { $ref: '#/$defs/deep' }), $defs: { deep: nest(6, { type: 'string' }) } },
      object({ a: { type: 'array' } }),
      object({ a: { type: ['array', 'null'] } }),
      object({ a: { type: 'array', items: [{ type: 'string' }] } }),
      object({ a: { additionalProperties: true } }),
      object({ a: { type: 'string', additionalProperties: {} } }),
      object({ a: {} }),
      { type: 'string' },
      {},
    ]) {
      expect(isOpenAIStrictSchema(rejected as Record<string, unknown>)).toBe(false);
    }
  });

  it('enforces the total enum value limit, counting a shared definition once and an unreferenced one too', () => {
    const integers = (count: number) => ({ type: 'integer', enum: Array.from({ length: count }, (_, i) => i) });
    expect(isOpenAIStrictSchema(object({ a: integers(1_000) }))).toBe(true);
    expect(isOpenAIStrictSchema(object({ a: integers(1_001) }))).toBe(false);
    refused(MESSAGES, CHAT, messagesFormat(object({ a: integers(1_001) })), 'output_config.format');
    const shared = (inline: number, $defs: Record<string, unknown> = {}) => ({
      ...object({ a: { $ref: '#/$defs/e' }, b: { $ref: '#/$defs/e' }, c: integers(inline) }), $defs: { e: integers(500), ...$defs },
    });
    expect(isOpenAIStrictSchema(shared(500))).toBe(true);
    expect(isOpenAIStrictSchema(shared(501))).toBe(false);
    expect(isOpenAIStrictSchema(shared(499, { unused: integers(1) }))).toBe(true);
    expect(isOpenAIStrictSchema(shared(500, { unused: integers(1) }))).toBe(false);
  });

  it('enforces the total property limit', () => {
    const properties = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { type: 'string' }]));
    expect(isOpenAIStrictSchema(object(properties(5_000)))).toBe(true);
    expect(isOpenAIStrictSchema(object(properties(5_001)))).toBe(false);
  });

  it('enforces the total character limit across property names, definition names, enum and const values', () => {
    // One character for the property name `a`.
    const withConst = (length: number) => object({ a: { type: 'string', const: 'x'.repeat(length) } });
    expect(isOpenAIStrictSchema(withConst(119_999))).toBe(true);
    expect(isOpenAIStrictSchema(withConst(120_000))).toBe(false);
    const name = 'd/~'.repeat(100);
    const withDefinition = (length: number) => ({
      ...object({ a: { $ref: `#/$defs/${name.replace(/~/g, '~0').replace(/\//g, '~1')}` } }),
      $defs: { [name]: { type: 'string', enum: ['x'.repeat(length)] } },
    });
    expect(isOpenAIStrictSchema(withDefinition(119_699))).toBe(true);
    expect(isOpenAIStrictSchema(withDefinition(119_700))).toBe(false);
  });

  it('limits the characters of one string enum only above 250 values', () => {
    const values = (count: number, last: number) => [...Array.from({ length: count - 1 }, (_, i) => `${i}`.padStart(59, 'x')), 'y'.repeat(last)];
    expect(isOpenAIStrictSchema(object({ a: { type: 'string', enum: values(251, 250) } }))).toBe(true);
    expect(isOpenAIStrictSchema(object({ a: { type: 'string', enum: values(251, 251) } }))).toBe(false);
    expect(isOpenAIStrictSchema(object({ a: { type: 'string', enum: values(250, 1_000) } }))).toBe(true);
  });

  it('rejects keywords OpenAI strict mode does not support', () => {
    const keywords: Record<string, unknown> = {
      default: 'x', patternProperties: { '^x': { type: 'string' } }, minProperties: 1, maxProperties: 2,
      propertyNames: { type: 'string' }, dependentRequired: {}, dependentSchemas: {}, unevaluatedProperties: false,
      uniqueItems: true, contains: { type: 'string' }, minContains: 1, maxContains: 2, not: { type: 'null' },
      if: { type: 'string' }, then: { type: 'string' }, else: { type: 'string' }, oneOf: [{ type: 'string' }], allOf: [{ type: 'string' }],
    };
    for (const [key, value] of Object.entries(keywords)) {
      expect(isOpenAIStrictSchema(object({ a: { type: 'string', [key]: value } }))).toBe(false);
      refused(MESSAGES, CHAT, messagesFormat(object({ a: { type: 'string', [key]: value } })), 'output_config.format');
    }
  });

  it('refuses the string formats OpenAI strict mode does not support, as output and as tool schemas', () => {
    const withFormat = (format: unknown) => object({ a: { type: 'string', format } });
    const strictTool = (format: unknown) => ({
      tools: [{ name: 'lookup', input_schema: withFormat(format), strict: true }],
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    });
    for (const to of [CHAT, RESPONSES] as const) {
      for (const format of ['uri', 'made-up', 1]) {
        refused(MESSAGES, to, messagesFormat(withFormat(format)), 'output_config.format');
        refused(MESSAGES, to, strictTool(format), 'tools[0].input_schema');
      }
      for (const format of ['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']) {
        expect(translate(MESSAGES, to, messagesFormat(withFormat(format)))).not.toBeNull();
        expect(translate(MESSAGES, to, strictTool(format)).tools).toHaveLength(1);
      }
    }
    // Messages itself takes `uri`.
    expect(translate(CHAT, MESSAGES, chatFormat(withFormat('uri')))).toMatchObject(messagesFormat(withFormat('uri')));
  });
});

describe('Responses default strictness', () => {
  const loose = {
    type: 'object', required: ['city'],
    properties: { city: { type: 'string' }, note: { type: 'object', properties: { text: { type: 'string' } } } },
  };
  const strictLoose = {
    ...loose, additionalProperties: false, required: ['city', 'note'],
    properties: { ...loose.properties, note: { ...loose.properties.note, additionalProperties: false, required: ['text'] } },
  };
  const fn = (parameters: object, strict?: boolean) => ({ type: 'function', name: 'lookup', parameters, ...(strict === undefined ? {} : { strict }) });

  it('sends a tool without strict as strict to Chat and Messages, as Responses would enforce it', () => {
    expect(translate(RESPONSES, CHAT, { tools: [fn(loose)] }).tools).toEqual([chatTool(strictLoose, true)]);
    expect(translate(RESPONSES, MESSAGES, { tools: [fn(loose)] }).tools).toEqual([{ name: 'lookup', input_schema: strictLoose, strict: true }]);
  });

  it('checks the strict schema against Messages limits while preserving OpenAI string length bounds', () => {
    const constrained = { ...loose, properties: { ...loose.properties, city: { type: 'string', pattern: '^A' } } };
    expect(translate(RESPONSES, CHAT, { tools: [fn(constrained)] }).tools[0].function)
      .toMatchObject({ strict: true, parameters: { additionalProperties: false, required: ['city', 'note'] } });
    refused(RESPONSES, MESSAGES, { tools: [fn(constrained)] }, 'tools[0].parameters');

    const lengthBound = { type: 'object', required: ['city'], properties: { city: { type: 'string', minLength: 1, maxLength: 50 } } };
    expect(isOpenAIStrictSchema({ ...lengthBound, additionalProperties: false })).toBe(true);
    expect(translate(RESPONSES, CHAT, { tools: [fn(lengthBound)] }).tools).toEqual([
      chatTool({ ...lengthBound, additionalProperties: false }, true),
    ]);
    refused(RESPONSES, MESSAGES, { tools: [fn(lengthBound)] }, 'tools[0].parameters');
  });

  it('refuses a tool without strict that strict mode cannot enforce while leaving explicit strict: false untouched', () => {
    for (const parameters of [object({ x: {} }), { ...loose, additionalProperties: true },
      object({ x: { type: 'string', default: 'x' } }), { ...loose, required: ['ghost'] }, { ...object({ a: { type: 'string' } }), required: ['a', 'a'] }]) {
      for (const to of [CHAT, MESSAGES] as const) refused(RESPONSES, to, { tools: [{ type: 'web_search' }, fn(parameters)] }, 'tools[1].parameters');
      expect(translate(RESPONSES, RESPONSES, { tools: [fn(parameters)] })).toEqual({ tools: [fn(parameters)] });
      expect(translate(RESPONSES, CHAT, { tools: [fn(parameters, false)] }).tools).toEqual([chatTool(parameters)]);
      expect(translate(RESPONSES, MESSAGES, { tools: [fn(parameters, false)] }).tools).toEqual([{ name: 'lookup', input_schema: parameters }]);
    }
  });
});

describe('malformed Responses tool parameters', () => {
  const fn = (parameters?: unknown) => ({ type: 'function', name: 'lookup', ...(parameters === undefined ? {} : { parameters }) });

  it('refuses parameters that are no schema object when strict is omitted, instead of sending an empty strict tool', () => {
    for (const parameters of [[], 'invalid']) {
      for (const to of [CHAT, MESSAGES] as const) refused(RESPONSES, to, { tools: [fn(parameters)] }, 'tools[0].parameters');
    }
  });

  it('refuses explicitly strict parameters that are no schema object, keeping native requests and empty tools', () => {
    const responsesTool = (parameters: unknown) => ({ ...fn(parameters), strict: true });
    const strictChatTool = (parameters: unknown) => ({ type: 'function', function: { name: 'lookup', parameters, strict: true } });
    for (const parameters of [[], 'invalid']) {
      refused(RESPONSES, CHAT, { tools: [responsesTool(parameters)] }, 'tools[0].parameters');
      refused(CHAT, RESPONSES, { tools: [strictChatTool(parameters)] }, 'tools[0].function.parameters');
      refused(MESSAGES, CHAT, { tools: [{ name: 'lookup', input_schema: parameters, strict: true }] }, 'tools[0].input_schema');
      expect(assessSchemaCompatibility({ tools: [responsesTool(parameters)] }, RESPONSES, CHAT)?.message).toBe('A strict tool requires a schema object.');
      expect(translate(CHAT, CHAT, { tools: [strictChatTool(parameters)] })).toEqual({ tools: [strictChatTool(parameters)] });
    }
    // A strict tool without parameters takes no arguments: a closed empty schema every strict target accepts.
    const empty = { type: 'object', properties: {}, additionalProperties: false, required: [] };
    for (const parameters of [undefined, null]) {
      expect(translate(CHAT, RESPONSES, { tools: [strictChatTool(parameters)] }).tools).toEqual([{ type: 'function', name: 'lookup', parameters: empty, strict: true }]);
      expect(translate(CHAT, MESSAGES, { tools: [strictChatTool(parameters)] }).tools).toEqual([{ name: 'lookup', input_schema: empty, strict: true }]);
    }
  });

  it('keeps a tool with no parameters as an empty strict tool', () => {
    const empty = { type: 'object', properties: {}, additionalProperties: false, required: [] };
    for (const parameters of [undefined, null]) {
      expect(translate(RESPONSES, CHAT, { tools: [fn(parameters)] }).tools).toEqual([chatTool(empty, true)]);
      expect(translate(RESPONSES, MESSAGES, { tools: [fn(parameters)] }).tools).toEqual([{ name: 'lookup', input_schema: empty, strict: true }]);
    }
  });
});

describe('parallel tool calls', () => {
  const strictFunction = { type: 'function', ...tool, strict: true };
  const strictChatTool = chatTool(schema, true);

  it('keeps the setting between Chat and Responses, and only beside tools', () => {
    for (const parallel of [false, true]) {
      expect(translate(RESPONSES, CHAT, { tools: [strictFunction], parallel_tool_calls: parallel }).parallel_tool_calls).toBe(parallel);
      expect(translate(CHAT, RESPONSES, { tools: [strictChatTool], parallel_tool_calls: parallel }).parallel_tool_calls).toBe(parallel);
    }
    expect(translate(RESPONSES, CHAT, { tools: [], parallel_tool_calls: false })).not.toHaveProperty('parallel_tool_calls');
    expect(translate(CHAT, RESPONSES, { messages: [], parallel_tool_calls: false })).not.toHaveProperty('parallel_tool_calls');
  });

  it('turns the opt-out into disable_parallel_tool_use on every Messages tool choice but none', () => {
    const cases: Array<[unknown, unknown]> = [
      [undefined, { type: 'auto', disable_parallel_tool_use: true }],
      ['auto', { type: 'auto', disable_parallel_tool_use: true }],
      ['required', { type: 'any', disable_parallel_tool_use: true }],
      [{ type: 'function', function: { name: 'lookup' } }, { type: 'tool', name: 'lookup', disable_parallel_tool_use: true }],
      ['none', { type: 'none' }],
    ];
    for (const [choice, expected] of cases) {
      expect(translate(CHAT, MESSAGES, { tools: [strictChatTool], tool_choice: choice, parallel_tool_calls: false }).tool_choice).toEqual(expected);
    }
    expect(translate(RESPONSES, MESSAGES, { tools: [strictFunction], tool_choice: { type: 'function', name: 'lookup' }, parallel_tool_calls: false }).tool_choice)
      .toEqual({ type: 'tool', name: 'lookup', disable_parallel_tool_use: true });
    expect(translate(RESPONSES, MESSAGES, { tools: [strictFunction], parallel_tool_calls: true })).not.toHaveProperty('tool_choice');
  });

  it('carries disable_parallel_tool_use from Messages to both OpenAI APIs', () => {
    const body = { tools: [{ name: 'lookup', input_schema: schema, strict: true }], tool_choice: { type: 'any', disable_parallel_tool_use: true } };
    for (const to of [CHAT, RESPONSES] as const) {
      expect(translate(MESSAGES, to, body)).toMatchObject({ tool_choice: 'required', parallel_tool_calls: false });
    }
  });

  it('refuses strict Messages tools on both OpenAI APIs while parallel calls are possible', () => {
    const strict = { name: 'lookup', input_schema: schema, strict: true };
    for (const to of [CHAT, RESPONSES] as const) {
      for (const choice of [undefined, { type: 'auto' }, { type: 'any' }, { type: 'tool', name: 'lookup' }, { type: 'auto', disable_parallel_tool_use: false }]) {
        const body = { tools: [strict], tool_choice: choice };
        refused(MESSAGES, to, body, 'tool_choice');
        expect(assessSchemaCompatibility(body, MESSAGES, MESSAGES)).toBeNull();
        expect(translate(MESSAGES, to, { ...body, tools: [{ ...strict, strict: false }] }).tools).toHaveLength(1);
      }
      for (const choice of [{ type: 'none' }, { type: 'auto', disable_parallel_tool_use: true }, { type: 'tool', name: 'lookup', disable_parallel_tool_use: true }]) {
        expect(translate(MESSAGES, to, { tools: [strict], tool_choice: choice }).tools).toHaveLength(1);
      }
      // A schema no setting can carry is named ahead of the parallel calls the client could turn off.
      refused(MESSAGES, to, { tools: [strict, { ...strict, input_schema: { ...schema, required: [] } }] }, 'tools[1].input_schema');
    }
  });

  it('applies the OpenAI parallel-tool guard only when a strict tool can actually be called', () => {
    const strictLookup = { name: 'lookup', input_schema: schema, strict: true };
    const nonStrictSearch = { name: 'search', input_schema: schema, strict: false };
    for (const to of [CHAT, RESPONSES] as const) {
      // Forcing the non-strict tool means the strict tool cannot be called on this turn.
      expect(translate(MESSAGES, to, {
        tools: [strictLookup, nonStrictSearch],
        tool_choice: { type: 'tool', name: 'search' },
      }).tools).toHaveLength(2);
      // Forcing the strict tool itself still requires parallel tool calls to be disabled.
      refused(MESSAGES, to, {
        tools: [strictLookup, nonStrictSearch],
        tool_choice: { type: 'tool', name: 'lookup' },
      }, 'tool_choice');
      // Declared strict tool schemas are still validated even when another tool is forced.
      refused(MESSAGES, to, {
        tools: [{ ...strictLookup, input_schema: { ...schema, required: [] } }, nonStrictSearch],
        tool_choice: { type: 'tool', name: 'search' },
      }, 'tools[0].input_schema');
    }
  });
});

describe('pre-selection compatibility helpers', () => {
  const encoder = new TextEncoder();

  it('selectTargetProtocolForRequest bypasses canTranslateTo for native matches and filters fallbacks', () => {
    const calls: string[] = [];
    const rejectAll = (target: string) => { calls.push(target); return false; };
    expect(selectTargetProtocolForRequest(CHAT, [CHAT], rejectAll))
      .toEqual({ targetProtocol: CHAT, requiresTransform: false });
    expect(calls).toEqual([]);
    expect(selectTargetProtocolForRequest(CHAT, [MESSAGES, RESPONSES], (target) => target === RESPONSES))
      .toEqual({ targetProtocol: RESPONSES, requiresTransform: true });
    expect(selectTargetProtocolForRequest(CHAT, [MESSAGES], rejectAll)).toBeNull();
  });

  it('createSchemaCompatibilityChecker caches per target and transformRequestWithOutcome distinguishes schema refusals', () => {
    const request = {
      requestId: 'r',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {},
      body: encoder.encode(JSON.stringify({ model: 'example-model', messages: [], response_format: { type: 'json_object' } })),
    };
    const check = createSchemaCompatibilityChecker(CHAT, request);
    expect(check(CHAT)).toBeNull();
    const first = check(MESSAGES);
    expect(first).toEqual({ param: 'response_format', message: 'Anthropic Messages requires a schema for JSON output.' });
    expect(check(MESSAGES)).toBe(first);
    expect(check(RESPONSES)).toBeNull();

    expect(transformRequestWithOutcome(request, { from: CHAT, to: MESSAGES }))
      .toEqual({ kind: 'schema-incompatible', problem: first });
    expect(transformRequestWithOutcome(request, { from: CHAT, to: RESPONSES }).kind).toBe('transformed');
    expect(transformRequestWithOutcome({ ...request, body: encoder.encode('not json') }, { from: CHAT, to: MESSAGES }))
      .toEqual({ kind: 'unsupported' });
  });
});

describe('refusals', () => {
  const REFUSAL = 'I cannot help with that.';
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Json = Record<string, any>;
  const events = (sse: string): Json[] => parseSseBuffer(sse).events.filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data));

  /** A whole answer translated to another API, as JSON or, asked for as a stream, as its events. */
  function answer(from: LlmProtocol, to: LlmProtocol, body: Json, streamRequested = false, structuredOutput?: boolean) {
    const result = transformResponseWithOutcome(
      { requestId: 'r', statusCode: 200, headers: {}, body: encoder.encode(JSON.stringify(body)) },
      { from, to, streamRequested, structuredOutput },
    );
    const text = decoder.decode(result?.response.body);
    return { noAnswer: result?.noAnswer, json: streamRequested ? {} : JSON.parse(text) as Json, events: streamRequested ? events(text) : [] };
  }

  /** A stream translated to another API: its events and how it ended. */
  function stream(from: LlmProtocol, to: LlmProtocol, sse: string, structuredOutput?: boolean) {
    const adapter = createStreamingAdapter({ from, to, structuredOutput });
    const out = (adapter?.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true }) ?? []).map((chunk) => decoder.decode(chunk.data)).join('');
    return { outcome: adapter?.outcome?.(), events: events(out), done: out.includes('data: [DONE]') };
  }

  const responsesBody = {
    id: 'resp_1', object: 'response', model: 'example-model', status: 'completed', output_text: '',
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: REFUSAL }] }],
  };
  const chatBody = {
    id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model',
    choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: REFUSAL }, finish_reason: 'stop' }],
  };
  const messagesBody = {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model',
    content: [{ type: 'text', text: REFUSAL }], stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 1 },
  };
  const chatChunk = (delta: Json, finishReason: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  const chatStream = chatChunk({ role: 'assistant' }) + chatChunk({ refusal: 'I cannot ' }) + chatChunk({ refusal: 'help with that.' })
    + chatChunk({}, 'stop') + 'data: [DONE]\n\n';
  const responsesEvent = (data: Json) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
  /** `true` streams the refusal as a delta; a string streams that delta and ends with that prefix on the refusal. */
  const responsesStream = (deltas: boolean | string) => {
    const prefix = typeof deltas === 'string' ? deltas : '';
    const message = { ...responsesBody.output[0], content: [{ type: 'refusal', refusal: prefix + REFUSAL }] };
    return [
      responsesEvent({ type: 'response.created', response: { id: 'resp_1', model: 'example-model', status: 'in_progress', output: [] } }),
      ...(deltas ? [
        responsesEvent({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } }),
        responsesEvent({ type: 'response.refusal.delta', output_index: 0, item_id: 'msg_1', content_index: 0, delta: deltas === true ? REFUSAL : deltas }),
      ] : []),
      responsesEvent({ type: 'response.completed', response: { ...responsesBody, output: [message] } }),
    ].join('');
  };
  const chatContent = (chunks: Json[]) => chunks.map((chunk) => chunk.choices?.[0]?.delta?.content ?? '').join('');
  const chatRefusal = (chunks: Json[]) => chunks.map((chunk) => chunk.choices?.[0]?.delta?.refusal ?? '').join('');
  const stopReason = (messagesEvents: Json[]) => messagesEvents.find((event) => event.type === 'message_delta')?.delta.stop_reason;
  const filtered = { status: 'incomplete', incomplete_details: { reason: 'content_filter' } };
  const refusalMessage = { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: REFUSAL }] };

  it('keeps a refusal out of Chat content, buffered and streamed', () => {
    for (const [from, body, structuredOutput] of [[RESPONSES, responsesBody, undefined], [MESSAGES, messagesBody, true]] as const) {
      const buffered = answer(from, CHAT, body, false, structuredOutput);
      expect(buffered.json.choices[0]).toMatchObject({ message: { content: null, refusal: REFUSAL }, finish_reason: 'stop' });
      expect(buffered.noAnswer).toBe(false);
      const chunks = answer(from, CHAT, body, true, structuredOutput).events;
      expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '' });
      expect([chatContent(chunks), chatRefusal(chunks), finishReasons(chunks)]).toEqual(['', REFUSAL, ['stop']]);
    }
    // Deltas, the terminal response alone, and a whitespace delta the terminal refusal repeats.
    for (const deltas of [true, false, ' ']) {
      const streamed = stream(RESPONSES, CHAT, responsesStream(deltas));
      expect([chatContent(streamed.events), chatRefusal(streamed.events), streamed.outcome])
        .toEqual(['', deltas === ' ' ? ` ${REFUSAL}` : REFUSAL, 'completed']);
    }
  });

  it('keeps unstructured Messages refusals consistent across buffered and streamed Chat and Responses', () => {
    const messagesStream = messagesFrames([REFUSAL], 'refusal').join('');
    const chat = stream(MESSAGES, CHAT, messagesStream).events;
    expect([chatContent(chat), chatRefusal(chat), finishReasons(chat)]).toEqual([REFUSAL, '', ['content_filter']]);
    expect(answer(MESSAGES, CHAT, messagesBody).json.choices[0]).toMatchObject({
      message: { content: REFUSAL },
      finish_reason: 'content_filter',
    });
    expect(answer(MESSAGES, CHAT, messagesBody).json.choices[0].message.refusal).toBeUndefined();
    const responses = stream(MESSAGES, RESPONSES, messagesStream);
    const completed = { status: 'completed', output_text: REFUSAL };
    expect(responses.events.at(-1)).toMatchObject({ type: 'response.completed', response: completed });
    expect(responses.events.at(-1)?.response.incomplete_details ?? null).toBeNull();
    expect(responses.events.find((event) => event.type === 'response.output_item.done')?.item)
      .toMatchObject({ type: 'message', status: 'completed', content: [{ type: 'output_text', text: REFUSAL }] });
    expect(responses.outcome).toBe('completed');
    expect(answer(MESSAGES, RESPONSES, messagesBody).json).toMatchObject({
      status: 'completed',
      output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: REFUSAL }] }],
      output_text: REFUSAL,
    });
  });

  it('ends a Messages refusal with no text with content_filter on Chat and Responses', () => {
    const messagesStream = messagesFrames([], 'refusal').join('');
    const chat = stream(MESSAGES, CHAT, messagesStream).events;
    expect([chatContent(chat), chatRefusal(chat), finishReasons(chat)]).toEqual(['', '', ['content_filter']]);
    const responses = stream(MESSAGES, RESPONSES, messagesStream);
    expect(responses.events.at(-1)).toMatchObject({ type: 'response.incomplete', response: { ...filtered, output_text: '' } });
    expect(responses.outcome).toBe('incomplete');
    const empty = { ...messagesBody, content: [] };
    expect(answer(MESSAGES, RESPONSES, empty).json).toMatchObject({ ...filtered, output: [], output_text: '' });
    expect(answer(MESSAGES, RESPONSES, empty, true).events.at(-1)).toMatchObject({ type: 'response.incomplete', response: filtered });
    expect(answer(MESSAGES, CHAT, empty).json.choices[0].finish_reason).toBe('content_filter');
    expect(finishReasons(answer(MESSAGES, CHAT, empty, true).events)).toEqual(['content_filter']);
  });

  it('keeps a content filter stop apart from a refusal', () => {
    const chatFiltered = { ...chatBody, choices: [{ index: 0, message: { role: 'assistant', content: 'Partly.' }, finish_reason: 'content_filter' }] };
    expect(answer(CHAT, RESPONSES, chatFiltered).json).toMatchObject(filtered);
    expect(stream(CHAT, RESPONSES, chatChunk({ content: 'Partly.' }) + chatChunk({}, 'content_filter')).events.at(-1))
      .toMatchObject({ type: 'response.incomplete', response: filtered });
    const responsesFiltered = { ...responsesBody, ...filtered };
    expect(answer(RESPONSES, CHAT, responsesFiltered).json.choices[0].finish_reason).toBe('content_filter');
    expect(finishReasons(stream(RESPONSES, CHAT, responsesEvent({ type: 'response.incomplete', response: responsesFiltered })).events)).toEqual(['content_filter']);
  });

  it('keeps the order of a Responses answer that refuses before its text, buffered and streamed', () => {
    const content = [{ type: 'refusal', refusal: 'No.' }, { type: 'output_text', text: 'Try instead.' }];
    const body = { ...responsesBody, output: [{ ...responsesBody.output[0], content }] };
    const messagesText = (chunks: Json[]) => chunks.map((event) => event.delta?.text ?? '').join('');
    expect(answer(RESPONSES, MESSAGES, body).json)
      .toMatchObject({ content: [{ type: 'text', text: 'No.' }, { type: 'text', text: 'Try instead.' }], stop_reason: 'refusal' });
    expect(messagesText(answer(RESPONSES, MESSAGES, body, true).events)).toBe('No.Try instead.');
    // Only the terminal response carries the content.
    const streamed = stream(RESPONSES, MESSAGES, responsesEvent({ type: 'response.completed', response: body })).events;
    expect([messagesText(streamed), stopReason(streamed)]).toEqual(['No.Try instead.', 'refusal']);

    const usage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };
    expect(renderCanonicalResponseToOpenAIResponsesBody({
      id: 'r', model: 'example-model', stopReason: 'stop', usage, output: [{ type: 'refusal', refusal: 'No.' }, { type: 'text', text: 'Try instead.' }],
    })).toMatchObject({ output: [{ content }], output_text: 'Try instead.' });
  });

  it('keeps text and refusal as separate Responses parts in their order, buffered and streamed', () => {
    const content = [{ type: 'output_text', text: 'Partly.', annotations: [] }, { type: 'refusal', refusal: REFUSAL }];
    const body = { ...chatBody, choices: [{ index: 0, message: { role: 'assistant', content: 'Partly.', refusal: REFUSAL }, finish_reason: 'stop' }] };
    const done = { output: [{ type: 'message', content }], output_text: 'Partly.' };
    expect(answer(CHAT, RESPONSES, body).json).toMatchObject(done);
    const sse = chatChunk({ role: 'assistant' }) + chatChunk({ content: 'Partly.' }) + chatChunk({ refusal: REFUSAL }) + chatChunk({}, 'stop') + 'data: [DONE]\n\n';
    for (const replayed of [answer(CHAT, RESPONSES, body, true).events, stream(CHAT, RESPONSES, sse).events]) {
      expect(replayed.filter((event) => event.type === 'response.content_part.added').map((event) => [event.content_index, event.part.type]))
        .toEqual([[0, 'output_text'], [1, 'refusal']]);
      expect(replayed.at(-1)).toMatchObject({ type: 'response.completed', response: done });
    }
  });

  it('joins the text blocks of a buffered Messages answer without adding a newline, as Chat does', () => {
    const body = { ...messagesBody, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hello, ' }, { type: 'text', text: 'world.' }] };
    expect(answer(MESSAGES, CHAT, body).json.choices[0].message.content).toBe('Hello, world.');
    expect(answer(MESSAGES, RESPONSES, body).json)
      .toMatchObject({ output: [{ content: [{ type: 'output_text', text: 'Hello, world.' }] }], output_text: 'Hello, world.' });
  });

  const mixedContent = [{ type: 'output_text', text: 'A' }, { type: 'refusal', refusal: 'No' }, { type: 'output_text', text: 'B' }];

  it('keeps text that resumes after a refusal as a third Responses part, buffered and streamed', () => {
    const sse = chatChunk({ content: 'A' }) + chatChunk({ refusal: 'No' }) + chatChunk({ content: 'B' }) + chatChunk({}, 'stop') + 'data: [DONE]\n\n';
    const { events: out } = stream(CHAT, RESPONSES, sse);
    for (const type of ['response.content_part.added', 'response.content_part.done']) {
      expect(out.filter((event) => event.type === type).map((event) => [event.content_index, event.part.type]))
        .toEqual([[0, 'output_text'], [1, 'refusal'], [2, 'output_text']]);
    }
    expect(out.filter((event) => /^response\.(output_text|refusal)\.delta$/.test(event.type)).map((event) => [event.content_index, event.delta]))
      .toEqual([[0, 'A'], [1, 'No'], [2, 'B']]);
    expect(out.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [{ content: mixedContent }], output_text: 'AB' } });

    const usage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };
    expect(renderCanonicalResponseToOpenAIResponsesBody({
      id: 'r', model: 'example-model', stopReason: 'stop', usage,
      output: [{ type: 'text', text: 'A' }, { type: 'refusal', refusal: 'No' }, { type: 'text', text: 'B' }],
    })).toMatchObject({ output: [{ content: mixedContent }], output_text: 'AB' });
  });

  const delta = (type: 'output_text' | 'refusal', value: string) => responsesEvent({ type: `response.${type}.delta`, output_index: 0, delta: value });
  /** A Responses stream of these deltas, ending with a message of this content, translated to Chat or Messages. */
  const replayed = (content: Json[], deltas: string[], terminal = 'response.completed', to: LlmProtocol = CHAT) =>
    stream(RESPONSES, to, deltas.join('') + responsesEvent({ type: terminal, response: { ...responsesBody, output: [{ ...responsesBody.output[0], content }] } }));
  const replay = (content: Json[], deltas: string[], terminal = 'response.completed') =>
    replayed(content, deltas, terminal).events.flatMap((chunk) => {
      const { content: text, refusal } = chunk.choices?.[0]?.delta ?? {};
      return text ? [['text', text]] : refusal ? [['refusal', refusal]] : [];
    });

  it('sends what a Responses stream left out of its deltas, in order and only once', () => {
    const all = [['text', 'A'], ['refusal', 'No'], ['text', 'B']];
    const [a, no, b] = [delta('output_text', 'A'), delta('refusal', 'No'), delta('output_text', 'B')];
    for (const streamed of [[], [a], [a, no], [a, no, b]]) expect(replay(mixedContent, streamed)).toEqual(all);
    // A streamed whitespace prefix is not repeated, nor does it hide the refusal before its text.
    expect(replay([{ type: 'output_text', text: '\nA' }, ...mixedContent.slice(1)], [delta('output_text', '\n')])).toEqual([['text', '\n'], ...all]);
    expect(replay(mixedContent.slice(1), [delta('output_text', '\n'), no])).toEqual([['text', '\n'], ['refusal', 'No'], ['text', 'B']]);
    // Two streamed parts of one kind are one run: the finished answer does not send them again.
    expect(replay([{ type: 'output_text', text: 'A' }, { type: 'output_text', text: 'B' }], [a, b])).toEqual([['text', 'A'], ['text', 'B']]);
  });

  it('keeps a trailing text part that only the finished Responses answer holds, after adjacent streamed parts', () => {
    const texts = (...values: string[]) => values.map((text) => ({ type: 'output_text', text }));
    const no = { type: 'refusal', refusal: 'No' };
    const streamed = [delta('output_text', 'A'), delta('refusal', 'No'), delta('output_text', 'B'), delta('output_text', 'C')];
    const sent = [['text', 'A'], ['refusal', 'No'], ['text', 'B'], ['text', 'C']];
    expect(replay([...texts('A'), no, ...texts('B', 'C', 'D')], streamed)).toEqual([...sent, ['text', 'D']]);
    // Nothing was left out: nothing is sent again.
    expect(replay([...texts('A'), no, ...texts('B', 'C')], streamed)).toEqual(sent);
  });

  it('replays terminal Responses parts in order against what streamed, never repeating or reordering it', () => {
    const at = (type: 'output_text' | 'refusal', value: string, contentIndex: number) =>
      responsesEvent({ type: `response.${type}.delta`, output_index: 0, content_index: contentIndex, delta: value });
    const [a, b] = [delta('output_text', 'A'), delta('output_text', 'B')];
    // Both text parts streamed, the refusal only in the terminal answer: Chat gets `AB` and the refusal, never `ABB`.
    const both = [['text', 'A'], ['text', 'B'], ['refusal', 'No']];
    expect(replay(mixedContent, [at('output_text', 'A', 0), at('output_text', 'B', 2)])).toEqual(both);
    expect(replay(mixedContent, [a, b])).toEqual(both);
    for (const terminal of ['response.completed', 'response.incomplete']) {
      expect(replay(mixedContent, [at('output_text', 'A', 0), at('output_text', 'B', 2)], terminal)).toEqual(both);
    }
    // Only the later text streamed: the earlier text cannot go out ahead of it, and is not appended after it,
    // so the answer ends with an error rather than as complete.
    expect(replay(mixedContent, [at('output_text', 'B', 2)])).toEqual([['text', 'B'], ['refusal', 'No']]);
    expect(replayed(mixedContent, [at('output_text', 'B', 2)]).outcome).toBe('error');
    // Streamed text that differs from the finished text only in whitespace still lets the next part follow.
    const texts = [{ type: 'output_text', text: 'A' }, { type: 'output_text', text: 'C' }];
    expect(replay(texts, [at('output_text', 'A ', 0)])).toEqual([['text', 'A '], ['text', 'C']]);
    expect(replayed(texts, [at('output_text', 'A ', 0)]).outcome).toBe('completed');
    // A part's missing tail goes out when nothing later has streamed.
    expect(replay(mixedContent, [at('output_text', 'A', 0), at('refusal', 'N', 1)])).toEqual([['text', 'A'], ['refusal', 'N'], ['refusal', 'o'], ['text', 'B']]);
  });

  it('never sends a terminal-only part into Messages text after a later part already went out', () => {
    const at = (type: 'output_text' | 'refusal', value: string, contentIndex: number) =>
      responsesEvent({ type: `response.${type}.delta`, output_index: 0, content_index: contentIndex, delta: value });
    const [a, no, n, b] = [at('output_text', 'A', 0), at('refusal', 'No', 1), at('refusal', 'N', 1), at('output_text', 'B', 2)];
    const messagesText = (events: Json[]) => events.map((event) => event.delta?.text ?? '').join('');
    /** What a Messages client gets, and whether the stream ended with an error instead of a stop. */
    const messages = (content: Json[], deltas: string[]) => {
      const { events: out, outcome } = replayed(content, deltas, 'response.completed', MESSAGES);
      const failed = outcome === 'error' && out.some((event) => event.type === 'error') && !out.some((event) => event.type === 'message_stop');
      return [messagesText(out), failed ? 'error' : stopReason(out)];
    };
    // Both text parts streamed, the refusal between them only in the terminal answer: Messages shows text and
    // refusals in one block, so `No` cannot follow `B`; Chat keeps them in separate fields and completes.
    for (const streamed of [[a, b], [delta('output_text', 'A'), delta('output_text', 'B')]]) {
      expect(messages(mixedContent, streamed)).toEqual(['AB', 'error']);
      const chat = replayed(mixedContent, streamed);
      expect([chatContent(chat.events), chatRefusal(chat.events), chat.outcome]).toEqual(['AB', 'No', 'completed']);
    }
    expect(messages(mixedContent, [no])).toEqual(['NoB', 'error']);
    expect(messages(mixedContent, [b])).toEqual(['B', 'error']);
    expect(messages(mixedContent, [a, n, b])).toEqual(['ANB', 'error']);
    // Whatever is missing comes after everything that streamed: it goes out in order and the answer completes.
    for (const streamed of [[], [a], [a, no], [a, n], [a, no, b]]) expect(messages(mixedContent, streamed)).toEqual(['ANoB', 'refusal']);
    // Text and a refusal with the same value are never mistaken for each other.
    const same = [{ type: 'output_text', text: 'A' }, { type: 'refusal', refusal: 'B' }, { type: 'output_text', text: 'B' }];
    for (const streamed of [[a, b], [delta('output_text', 'A'), delta('output_text', 'B')]]) expect(messages(same, streamed)).toEqual(['AB', 'error']);
    // The tail of an earlier part cannot follow a later part either.
    expect(messages([{ type: 'output_text', text: 'AX' }, { type: 'refusal', refusal: 'No' }], [a, no])).toEqual(['ANo', 'error']);
    // Plain text the stream left out after a streamed refusal keeps its parts on separate lines.
    const refusalFirst = [{ type: 'refusal', refusal: 'No' }, { type: 'output_text', text: 'A' }, { type: 'output_text', text: 'B' }];
    expect(messages(refusalFirst, [at('refusal', 'No', 0)])).toEqual(['NoA\nB', 'refusal']);
    // Plain text whitespace that never streamed before a later part loses nothing a reader sees.
    const textThenRefusal = (value: string) => [{ type: 'output_text', text: value }, { type: 'refusal', refusal: 'No' }];
    expect(messages(textThenRefusal('A\n'), [a, no])).toEqual(['ANo', 'refusal']);
    expect(messages(textThenRefusal('\n'), [no])).toEqual(['No', 'refusal']);
    expect(messages([{ type: 'output_text', text: 'A' }, { type: 'refusal', refusal: 'No ' }, { type: 'output_text', text: 'B' }], [a, no, b]))
      .toEqual(['ANoB', 'refusal']);
    // Streamed text whose whitespace differs from the finished parts still places them, so `No` cannot follow `B`.
    const unindexed = (value: string) => delta('output_text', value);
    const divergent: Array<[string[], string]> = [
      [[a, at('output_text', ' ', 2), b], 'A B'],
      [[unindexed('A'), unindexed(' '), unindexed('B')], 'A B'],
      [[a, at('output_text', '\nB', 2)], 'A\nB'],
      [[unindexed('A'), unindexed('\nB')], 'A\nB'],
      [[unindexed('\nA'), unindexed('B')], '\nAB'],
    ];
    for (const [streamed, text] of divergent) {
      expect(messages(mixedContent, streamed)).toEqual([text, 'error']);
      const chat = replayed(mixedContent, streamed);
      expect([chatContent(chat.events), chatRefusal(chat.events), chat.outcome]).toEqual([text, 'No', 'completed']);
    }
    // Only whitespace streamed of the later text: everything missing still follows in order.
    expect(messages(mixedContent, [a, at('output_text', ' ', 2)])).toEqual(['A NoB', 'refusal']);
    expect(messages(mixedContent, [at('output_text', '\n', 0), no])).toEqual(['\nNoB', 'error']);
  });

  it('finishes a partly streamed later part, and ends with an error when earlier text never streamed', () => {
    const at = (value: string, contentIndex: number) =>
      responsesEvent({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: contentIndex, delta: value });
    const texts = (...values: string[]) => values.map((text) => ({ type: 'output_text', text }));
    const messagesText = (chunks: Json[]) => chunks.map((event) => event.delta?.text ?? '').join('');
    const cases = [
      // [finished parts, streamed deltas, what the client gets, whether earlier text is missing]
      [texts('A', 'BC'), [at('B', 1)], 'BC', true],
      [texts('A', 'AB'), [at('A', 1)], 'AB', true],
      [texts('AX', 'BC'), [at('A', 0), at('B', 1)], 'ABC', true],
      [texts('A', 'BC'), [at('A', 0), at('B', 1)], 'ABC', false],
    ] as const;
    for (const [content, deltas, text, missing] of cases) {
      const chat = replayed([...content], [...deltas]);
      expect(chatContent(chat.events)).toBe(text);
      expect(chat.outcome).toBe(missing ? 'error' : 'completed');
      expect(chat.events.some((chunk) => chunk.error !== undefined)).toBe(missing);
      expect(finishReasons(chat.events)).toEqual(missing ? [] : ['stop']);
      expect(chat.done).toBe(!missing);
      const messages = replayed([...content], [...deltas], 'response.completed', MESSAGES);
      expect(messagesText(messages.events)).toBe(text);
      expect(messages.outcome).toBe(missing ? 'error' : 'completed');
      expect(messages.events.some((event) => event.type === 'error')).toBe(missing);
      expect([stopReason(messages.events), messages.events.some((event) => event.type === 'message_stop')])
        .toEqual(missing ? [undefined, false] : ['end_turn', true]);
    }
  });

  it('errors without replaying a later suffix when earlier streamed text contradicts the terminal answer', () => {
    const at = (value: string, contentIndex: number) =>
      responsesEvent({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: contentIndex, delta: value });
    const unindexed = (value: string) =>
      responsesEvent({ type: 'response.output_text.delta', delta: value });
    const content = [{ type: 'output_text', text: 'AY' }, { type: 'output_text', text: 'BC' }];
    const messagesText = (chunks: Json[]) => chunks.map((event) => event.delta?.text ?? '').join('');
    for (const deltas of [[at('AX', 0), at('B', 1)], [unindexed('AX'), unindexed('B')]]) {
      const chat = replayed(content, deltas);
      expect(chatContent(chat.events)).toBe('AXB');
      expect(chat.outcome).toBe('error');
      expect(chat.events.some((chunk) => chunk.error !== undefined)).toBe(true);
      expect(finishReasons(chat.events)).toEqual([]);
      expect(chat.done).toBe(false);
      const messages = replayed(content, deltas, 'response.completed', MESSAGES);
      expect(messagesText(messages.events)).toBe('AXB');
      expect(messages.outcome).toBe('error');
      expect(messages.events.some((event) => event.type === 'error')).toBe(true);
      expect([stopReason(messages.events), messages.events.some((event) => event.type === 'message_stop')]).toEqual([undefined, false]);
    }
  });

  describe('terminal Responses replay whatever the output and content indices', () => {
    const at = (type: 'output_text' | 'refusal', value: string, outputIndex: number, contentIndex: number) =>
      responsesEvent({ type: `response.${type}.delta`, output_index: outputIndex, content_index: contentIndex, delta: value });
    const message = (...content: Json[]) => ({ ...responsesBody.output[0], content });
    const text = (value: string) => ({ type: 'output_text', text: value });
    const refusal = (value: string) => ({ type: 'refusal', refusal: value });
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] };
    const replayStream = (output: Json[], deltas: string[], to: LlmProtocol = CHAT, structuredOutput?: boolean) =>
      stream(RESPONSES, to, deltas.join('') + responsesEvent({ type: 'response.completed', response: { ...responsesBody, output } }), structuredOutput);
    const replayOutput = (output: Json[], deltas: string[], to: LlmProtocol = CHAT, structuredOutput?: boolean) =>
      replayStream(output, deltas, to, structuredOutput).events;
    const messagesText = (events: Json[]) => events.map((event) => event.delta?.text ?? '').join('');
    /** A text delta at this position, with this item id or none. */
    const atItem = (value: string, itemId: string | undefined, outputIndex: number, contentIndex: number) => responsesEvent({
      type: 'response.output_text.delta', output_index: outputIndex, content_index: contentIndex, delta: value, ...(itemId ? { item_id: itemId } : {}),
    });
    const withId = (id: string | undefined, ...content: Json[]) => ({ ...message(...content), id });
    const sent = (chunks: Json[]) => [chatContent(chunks), chatRefusal(chunks)];

    it('sends a part streamed before the terminal output shifted it once', () => {
      expect(sent(replayOutput([reasoning, message(text('Hello'))], [at('output_text', 'Hello', 0, 0)]))).toEqual(['Hello', '']);
      expect(sent(replayOutput([reasoning, message(refusal('No'))], [at('refusal', 'No', 0, 0)]))).toEqual(['', 'No']);
    });

    it('completes a part the terminal output moved to an earlier index', () => {
      expect(sent(replayOutput([message(text('AB'))], [at('output_text', 'A', 1, 0)]))).toEqual(['AB', '']);
    });

    it('sends parts streamed at one content index once', () => {
      expect(sent(replayOutput([message(text('A'), text('B'))], [at('output_text', 'A', 0, 0), at('output_text', 'B', 0, 0)]))).toEqual(['AB', '']);
    });

    it('ignores empty deltas, losing no text and inventing no refusal', () => {
      expect(sent(replayOutput([message(text('AA2'), text('B'))], [at('output_text', 'A', 0, 0), at('output_text', '', 0, 1)]))).toEqual(['AA2B', '']);
      // No text streamed, so the finished plain-text parts go out on separate lines.
      expect(sent(replayOutput([message(text('A')), message(text('B'))], [at('output_text', '', 1, 0)]))).toEqual(['A\nB', '']);
      const deltas = [at('refusal', '', 0, 0), at('output_text', 'Hi', 0, 1)];
      expect(sent(replayOutput([message(text('Hi'))], deltas))).toEqual(['Hi', '']);
      const messages = replayOutput([message(text('Hi'))], deltas, MESSAGES);
      expect(messages.map((event) => event.delta?.text ?? '').join('')).toBe('Hi');
      expect(stopReason(messages)).toBe('end_turn');
    });

    it('keeps whitespace parts of JSON split across parts', () => {
      const split = message(text('{"city":"New'), text(' '), text('York"}'));
      expect(sent(replayOutput([split], [], CHAT, true))).toEqual(['{"city":"New York"}', '']);
      expect(sent(replayOutput([split], [at('output_text', '{"city":"New', 0, 0)], CHAT, true))).toEqual(['{"city":"New York"}', '']);
    });

    it('ends JSON with an error when the stream skipped a whitespace part before a part it sent', () => {
      const split = message(text('{"city":"New'), text(' '), text('York"}'));
      const deltas = [at('output_text', '{"city":"New', 0, 0), at('output_text', 'York', 0, 2)];
      const chat = replayStream([split], deltas, CHAT, true);
      expect([chatContent(chat.events), chat.outcome]).toEqual(['{"city":"NewYork"}', 'error']);
      const messages = replayStream([split], deltas, MESSAGES, true);
      expect([messagesText(messages.events), messages.outcome]).toEqual(['{"city":"NewYork"}', 'error']);
      // Whitespace around plain text that the stream left out changes nothing a reader sees.
      const plain = replayStream([message(text('Hello'), text(' world'))], [at('output_text', '\n\nHello world', 0, 0)]);
      expect([chatContent(plain.events), plain.outcome]).toEqual(['\n\nHello world', 'completed']);
      // In Messages a whitespace part left before a streamed refusal is lost: an error for JSON, nothing for plain text.
      const beforeRefusal = message(text('A'), text(' '), refusal('No'));
      const beforeRefusalDeltas = [at('output_text', 'A', 0, 0), at('refusal', 'No', 0, 2)];
      const json = replayStream([beforeRefusal], beforeRefusalDeltas, MESSAGES, true);
      expect([messagesText(json.events), json.outcome]).toEqual(['ANo', 'error']);
      const plainRefusal = replayStream([beforeRefusal], beforeRefusalDeltas, MESSAGES);
      expect([messagesText(plainRefusal.events), plainRefusal.outcome]).toEqual(['ANo', 'completed']);
    });

    it('puts plain-text parts sent only by the finished answer on separate lines, and joins JSON as it is', () => {
      const plain = [message(text('# Summary'), text('- Item'))];
      expect(sent(replayOutput(plain, []))).toEqual(['# Summary\n- Item', '']);
      expect(messagesText(replayOutput(plain, [], MESSAGES))).toBe('# Summary\n- Item');
      expect(sent(replayOutput(plain, [], CHAT, true))).toEqual(['# Summary- Item', '']);
      expect(sent(replayOutput([message(text('{"a":"x'), text('y"}'))], [], CHAT, true))).toEqual(['{"a":"xy"}', '']);
      // Once text has streamed the parts join as they are, and no newline crosses a refusal.
      expect(sent(replayOutput(plain, [at('output_text', '# Summary', 0, 0)]))).toEqual(['# Summary- Item', '']);
      expect(sent(replayOutput([message(text('A'), refusal('No'), text('B'))], []))).toEqual(['AB', 'No']);
    });

    it('keeps one run at one position however the item id changes between its deltas', () => {
      // A different id on every delta: the run is still one, and the finished text is sent once.
      const changing = [atItem('**', 'a', 0, 0), atItem('Done', 'b', 0, 0), atItem('**', 'c', 0, 0)];
      for (const id of [undefined, 'c']) {
        const chat = replayStream([withId(id, text('**Done**'))], changing);
        expect([chatContent(chat.events), chat.outcome]).toEqual(['**Done**', 'completed']);
      }
      // An id that disappears or appears partway still names the run's item.
      for (const ids of [['msg_1', undefined], [undefined, 'msg_1']]) {
        const deltas = ids.map((id) => atItem('A', id, 0, 0));
        const chat = replayStream([withId('msg_1', text('AA'), text('B'))], deltas);
        expect([chatContent(chat.events), chat.outcome]).toEqual(['AAB', 'completed']);
      }
    });

    it('reconciles a part boundary the finished answer moved, and ends JSON that differs from it with an error', () => {
      const unindexed = (value: string) => responsesEvent({ type: 'response.output_text.delta', delta: value });
      const cases = [
        // [finished parts, the two streamed deltas, JSON, what the client gets, whether it ends with an error]
        [['{"s":"a', 'aa"}'], ['{"s":"aa', 'a'], true, '{"s":"aaa"}', false],
        [['{"s":"a', 'aa"}'], ['{"s":"aa', 'a'], false, '{"s":"aaa"}', false],
        // An earlier byte the stream sent differently, and a byte the finished answer does not hold.
        [['{"a":"z', 'y"}'], ['{"a":"x', 'y'], true, '{"a":"xy', true],
        [['{"s":"a', 'aa"}'], ['{"s":"aaa', 'a'], true, '{"s":"aaaa', true],
      ] as const;
      for (const [parts, [first, second], json, client, error] of cases) {
        const output = [message(...parts.map(text))];
        for (const deltas of [[at('output_text', first, 0, 0), at('output_text', second, 0, 1)], [unindexed(first), unindexed(second)]]) {
          const chat = replayStream(output, deltas, CHAT, json);
          expect([chatContent(chat.events), chat.outcome]).toEqual([client, error ? 'error' : 'completed']);
          const messages = replayStream(output, deltas, MESSAGES, json);
          expect([messagesText(messages.events), messages.outcome]).toEqual([client, error ? 'error' : 'completed']);
        }
      }
    });

    it('completes JSON that streamed with whitespace around it, and still ends JSON altered inside with an error', () => {
      const unindexed = (value: string) => responsesEvent({ type: 'response.output_text.delta', delta: value });
      const cases = [
        // [streamed text, the finished JSON, whether it ends with an error]
        ['{"a":1}\n', '{"a":1}', false],
        ['\n{"a":1}', '{"a":1}', false],
        ['{"a":"x y"}', '{"a":"x  y"}', true],
        ['{"a":2}', '{"a":1}', true],
        ['{"a":12}', '{"a":1}', true],
      ] as const;
      for (const [streamedText, finished, error] of cases) {
        const output = [message(text(finished))];
        for (const deltas of [[at('output_text', streamedText, 0, 0)], [unindexed(streamedText)]]) {
          for (const to of [CHAT, MESSAGES]) {
            const result = replayStream(output, deltas, to, true);
            expect([to, streamedText, result.outcome]).toEqual([to, streamedText, error ? 'error' : 'completed']);
          }
        }
      }
      // Partial JSON with leading padding different from the finished copy still replays only the missing suffix.
      const partialCases: Array<[string[], string[], string]> = [
        [['\n{"ok":'], ['{"ok":true}'], '\n{"ok":true}'],
        [['  \n{"ok":'], ['{"ok":', 'true}'], '  \n{"ok":true}'],
        [['{"ok":'], ['\n{"ok":true}'], '{"ok":true}'],
        [['\n{"s":"aa', 'a'], ['{"s":"a', 'aa"}'], '\n{"s":"aaa"}'],
      ];
      for (const [sentDeltas, finishedParts, expectedClient] of partialCases) {
        const output = [message(...finishedParts.map(text))];
        const indexed = sentDeltas.map((value, idx) => at('output_text', value, 0, idx));
        const plain = sentDeltas.map(unindexed);
        for (const deltas of [indexed, plain]) {
          const chat = replayStream(output, deltas, CHAT, true);
          expect([chatContent(chat.events), chat.outcome]).toEqual([expectedClient, 'completed']);
          const messages = replayStream(output, deltas, MESSAGES, true);
          expect([messagesText(messages.events), messages.outcome]).toEqual([expectedClient, 'completed']);
        }
      }
    });

    it('ends Messages with an error when a text part boundary moved across a streamed refusal', () => {
      const unindexed = (type: 'output_text' | 'refusal', value: string) => responsesEvent({ type: `response.${type}.delta`, delta: value });
      const output = [message(text('{"s":"aa'), refusal('No'), text('aa"}'))];
      const indexed = [at('output_text', '{"s":"a', 0, 0), at('refusal', 'No', 0, 1), at('output_text', 'aa', 0, 2)];
      const plain = [unindexed('output_text', '{"s":"a'), unindexed('refusal', 'No'), unindexed('output_text', 'aa')];
      for (const json of [true, false]) {
        for (const deltas of [indexed, plain]) {
          const messages = replayStream(output, deltas, MESSAGES, json);
          expect(messages.outcome).toBe('error');
          expect(messages.events.some((event) => event.type === 'error')).toBe(true);
          expect(messages.events.some((event) => event.type === 'message_stop')).toBe(false);
        }
        // A part placed by its index continues where its run stopped: the text the stream sent is not repeated.
        expect(messagesText(replayStream(output, indexed, MESSAGES, json).events)).toBe('{"s":"aNoaa"}');
      }
    });

    it('places a run by its item id before its output index', () => {
      // The finished answer moved the streamed item to index 1 and put an item without an id at index 0.
      const output = [withId(undefined, text('A')), { ...withId('msg_2', text('AB')) }];
      const chat = replayStream(output, [atItem('A', 'msg_2', 0, 0)]);
      expect([chatContent(chat.events), chat.outcome]).toEqual(['AB', 'error']);
    });
  });

  it('joins buffered Responses parts as they are for JSON, on separate lines for plain text, and falls back to output_text only without message content', () => {
    const body = (output: Json[], outputText = '') => ({ ...responsesBody, output, output_text: outputText });
    const message = (content: Json[]) => ({ ...responsesBody.output[0], content });
    const parts = (...values: string[]) => body([message(values.map((text) => ({ type: 'output_text', text })))]);
    const messagesText = (chunks: Json[]) => chunks.map((event) => event.delta?.text ?? '').join('');
    const cases = [
      [parts('# Summary', '- Item'), undefined, '# Summary\n- Item'],
      [parts('{"a":"x', 'y"}'), true, '{"a":"xy"}'],
      [parts('{"city":"New', ' ', 'York"}'), true, '{"city":"New York"}'],
    ] as const;
    for (const [split, structuredOutput, text] of cases) {
      expect(answer(RESPONSES, CHAT, split, false, structuredOutput).json.choices[0].message.content).toBe(text);
      expect(answer(RESPONSES, MESSAGES, split, false, structuredOutput).json.content).toEqual([{ type: 'text', text }]);
      expect(chatContent(answer(RESPONSES, CHAT, split, true, structuredOutput).events)).toBe(text);
      expect(messagesText(answer(RESPONSES, MESSAGES, split, true, structuredOutput).events)).toBe(text);
    }
    expect(answer(RESPONSES, CHAT, body([], '{"a":1}')).json.choices[0].message.content).toBe('{"a":1}');
    expect(answer(RESPONSES, CHAT, body([message([{ type: 'output_text', text: 'Hi' }])], 'Hi')).json.choices[0].message.content).toBe('Hi');
    expect(answer(RESPONSES, CHAT, body(responsesBody.output, 'Other')).json.choices[0].message).toMatchObject({ content: null, refusal: REFUSAL });
  });

  it('keeps Responses commentary out of structured answer text while preserving final JSON, untagged text, refusals and tool calls', () => {
    const json = '{"ok":true}';
    const msg = (id: string, phase: 'commentary' | 'final_answer' | undefined, content: Json[]) => ({
      type: 'message', id, role: 'assistant', status: 'completed', content, ...(phase ? { phase } : {}),
    });
    const outText = (value: string) => ({ type: 'output_text', text: value });
    const commentary = msg('msg_1', 'commentary', [outText('Checking.')]);
    const finalJson = msg('msg_2', 'final_answer', [outText(json)]);
    const untaggedJson = msg('msg_2', undefined, [outText(json)]);
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{}', status: 'completed' };
    const body = (output: Json[], outputText = '') => ({ ...responsesBody, output, output_text: outputText });
    const messagesText = (chunks: Json[]) => chunks.map((event) => event.delta?.text ?? '').join('');
    const streamChunked = (to: LlmProtocol, frames: string[], structuredOutput?: boolean) => {
      const adapter = createStreamingAdapter({ from: RESPONSES, to, structuredOutput });
      const perFrame = frames.map((frame, index) => events((adapter?.adaptChunk({
        requestId: 'r', data: encoder.encode(frame), done: index === frames.length - 1,
      }) ?? []).map((chunk) => decoder.decode(chunk.data)).join('')));
      return { perFrame, all: perFrame.flat(), outcome: adapter?.outcome?.() };
    };
    const itemAdded = (outputIndex: number, id: string, phase?: 'commentary' | 'final_answer') => responsesEvent({
      type: 'response.output_item.added', output_index: outputIndex, item: { type: 'message', id, role: 'assistant', content: [], ...(phase ? { phase } : {}) },
    });
    const itemDone = (outputIndex: number, item: Json) => responsesEvent({ type: 'response.output_item.done', output_index: outputIndex, item });
    const textDelta = (outputIndex: number, itemId: string, delta: string) => responsesEvent({
      type: 'response.output_text.delta', output_index: outputIndex, item_id: itemId, content_index: 0, delta,
    });
    const completed = (output: Json[], outputText = '') => responsesEvent({ type: 'response.completed', response: body(output, outputText) });

    // Buffered JSON and buffered-to-SSE: commentary + final_answer (or untagged) delivers only JSON.
    for (const second of [finalJson, untaggedJson]) {
      const reply = body([commentary, second], `Checking.${json}`);
      expect(answer(RESPONSES, CHAT, reply, false, true).json.choices[0].message.content).toBe(json);
      expect(answer(RESPONSES, MESSAGES, reply, false, true).json.content).toEqual([{ type: 'text', text: json }]);
      expect(chatContent(answer(RESPONSES, CHAT, reply, true, true).events)).toBe(json);
      expect(messagesText(answer(RESPONSES, MESSAGES, reply, true, true).events)).toBe(json);
    }

    // Plain (unstructured) replies still keep commentary as before.
    const plain = body([commentary, finalJson]);
    expect(answer(RESPONSES, CHAT, plain).json.choices[0].message.content).toBe(`Checking.${json}`);
    expect(answer(RESPONSES, MESSAGES, plain).json.content).toEqual([{ type: 'text', text: 'Checking.' }, { type: 'text', text: json }]);

    // Live SSE: commentary tagged on output_item.added, output_item.done, or response.completed
    // (even after an unphased done) leaks zero commentary and delivers final JSON cleanly.
    const liveCases: string[][] = [
      [itemAdded(0, 'msg_1', 'commentary'), textDelta(0, 'msg_1', 'Checking.'), itemDone(0, commentary),
        itemAdded(1, 'msg_2', 'final_answer'), textDelta(1, 'msg_2', '{"ok":'), textDelta(1, 'msg_2', 'true}'), itemDone(1, finalJson),
        completed([commentary, finalJson], `Checking.${json}`)],
      [itemAdded(0, 'msg_1'), textDelta(0, 'msg_1', 'Checking.'), itemDone(0, commentary),
        itemAdded(1, 'msg_2', 'final_answer'), textDelta(1, 'msg_2', '{"ok":'), textDelta(1, 'msg_2', 'true}'), itemDone(1, finalJson),
        completed([commentary, finalJson], `Checking.${json}`)],
      [itemAdded(0, 'msg_1'), textDelta(0, 'msg_1', 'Checking.'), itemDone(0, msg('msg_1', undefined, [outText('Checking.')])),
        itemAdded(1, 'msg_2', 'final_answer'), textDelta(1, 'msg_2', json), completed([commentary, finalJson], `Checking.${json}`)],
      [itemAdded(0, 'msg_1', 'commentary'), textDelta(0, 'msg_1', 'Checking.'), itemDone(0, commentary),
        itemAdded(0, 'msg_2'), textDelta(0, 'msg_2', '{"ok":'), textDelta(0, 'msg_2', 'true}'), itemDone(0, untaggedJson),
        completed([untaggedJson], json)],
      [completed([commentary, finalJson], `Checking.${json}`)],
    ];
    for (const frames of liveCases) {
      const chat = streamChunked(CHAT, frames, true);
      expect([chatContent(chat.all), chat.outcome]).toEqual([json, 'completed']);
      const messages = streamChunked(MESSAGES, frames, true);
      expect([messagesText(messages.all), messages.outcome]).toEqual([json, 'completed']);
    }

    // Explicitly tagged final_answer streams live chunk by chunk, while untagged text waits for completion.
    const phasedLive = [
      itemAdded(0, 'msg_2', 'final_answer'),
      textDelta(0, 'msg_2', '{"ok":'),
      textDelta(0, 'msg_2', 'true}'),
      itemDone(0, finalJson),
      completed([finalJson], json),
    ];
    const chatLive = streamChunked(CHAT, phasedLive, true);
    expect([chatContent(chatLive.perFrame[1] ?? []), chatContent(chatLive.perFrame[2] ?? []), chatLive.outcome])
      .toEqual(['{"ok":', 'true}', 'completed']);
    const messagesLive = streamChunked(MESSAGES, phasedLive, true);
    expect([messagesText(messagesLive.perFrame[1] ?? []), messagesText(messagesLive.perFrame[2] ?? []), messagesLive.outcome])
      .toEqual(['{"ok":', 'true}', 'completed']);

    // On Messages, the tool call waits behind the unclassified text until completion
    // (dropping late-tagged commentary without failing the tool turn); structured Chat drops the preamble.
    const untaggedToolFrames = [
      itemAdded(0, 'msg_1'),
      textDelta(0, 'msg_1', 'Checking.'),
      itemDone(0, msg('msg_1', undefined, [outText('Checking.')])),
      responsesEvent({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' } }),
      responsesEvent({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', call_id: 'call_1', delta: '{}' }),
      itemDone(1, call),
      completed([msg('msg_1', undefined, [outText('Checking.')]), call]),
    ];
    const messagesTool = streamChunked(MESSAGES, untaggedToolFrames, true);
    const blockStarts = messagesTool.all.filter((event) => event.type === 'content_block_start').map((event) => event.content_block.type);
    expect([blockStarts, messagesText(messagesTool.all), stopReason(messagesTool.all), messagesTool.outcome])
      .toEqual([['text', 'tool_use'], 'Checking.', 'tool_use', 'completed']);
    const chatTool = streamChunked(CHAT, untaggedToolFrames, true);
    expect([chatContent(chatTool.all), finishReasons(chatTool.all), chatTool.outcome]).toEqual(['', ['tool_calls'], 'completed']);

    const lateCommentaryToolFrames = [
      ...untaggedToolFrames.slice(0, -1),
      completed([commentary, call], 'Checking.'),
    ];
    const messagesLateCommentary = streamChunked(MESSAGES, lateCommentaryToolFrames, true);
    const lateBlockStarts = messagesLateCommentary.all.filter((event) => event.type === 'content_block_start').map((event) => event.content_block.type);
    const lateToolJson = messagesLateCommentary.all.map((event) => event.delta?.partial_json ?? '').join('');
    expect([lateBlockStarts, messagesText(messagesLateCommentary.all), lateToolJson, stopReason(messagesLateCommentary.all), messagesLateCommentary.outcome])
      .toEqual([['tool_use'], '', '{}', 'tool_use', 'completed']);

    // Explicit `final_answer` JSON alongside a tool call stays intact on structured Chat in both orders
    // (buffered, buffered-to-SSE, and streamed — including late `final_answer` tagging), while retroactive
    // `commentary` on already-streamed live text still fails closed.
    for (const pair of [[finalJson, call], [call, finalJson]] as const) {
      expect(answer(RESPONSES, CHAT, body([...pair], json), false, true).json.choices[0].message)
        .toMatchObject({ content: json, tool_calls: [{ function: { name: 'lookup', arguments: '{}' } }] });
      const replayed = answer(RESPONSES, CHAT, body([...pair], json), true, true).events;
      expect([chatContent(replayed), finishReasons(replayed)]).toEqual([json, ['tool_calls']]);
    }
    const callAdded = (outputIndex: number) => responsesEvent({
      type: 'response.output_item.added', output_index: outputIndex, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' },
    });
    const callArgs = (outputIndex: number) => responsesEvent({
      type: 'response.function_call_arguments.delta', output_index: outputIndex, item_id: 'fc_1', call_id: 'call_1', delta: '{}',
    });
    const finalWithToolStreams: string[][] = [
      [itemAdded(0, 'msg_2', 'final_answer'), textDelta(0, 'msg_2', json), itemDone(0, finalJson),
        callAdded(1), callArgs(1), itemDone(1, call), completed([finalJson, call], json)],
      [callAdded(0), callArgs(0), itemDone(0, call),
        itemAdded(1, 'msg_2', 'final_answer'), textDelta(1, 'msg_2', json), itemDone(1, finalJson), completed([call, finalJson], json)],
      [itemAdded(0, 'msg_2'), textDelta(0, 'msg_2', json), callAdded(1), callArgs(1), completed([finalJson, call], json)],
      [callAdded(0), callArgs(0), itemAdded(1, 'msg_2'), textDelta(1, 'msg_2', json), completed([call, finalJson], json)],
    ];
    for (const frames of finalWithToolStreams) {
      const streamed = streamChunked(CHAT, frames, true);
      expect([chatContent(streamed.all), finishReasons(streamed.all), streamed.outcome]).toEqual([json, ['tool_calls'], 'completed']);
      expect(streamed.all.some((chunk) => chunk.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === 'lookup')).toBe(true);
    }
    const retroactiveCommentary = [
      itemAdded(0, 'msg_1', 'final_answer'),
      textDelta(0, 'msg_1', 'Checking.'),
      completed([commentary], 'Checking.'),
    ];
    const leakedAdapter = createStreamingAdapter({ from: RESPONSES, to: CHAT, structuredOutput: true });
    const leakedOut = retroactiveCommentary.flatMap((frame, index) => leakedAdapter?.adaptChunk({
      requestId: 'r', data: encoder.encode(frame), done: index === retroactiveCommentary.length - 1,
    }) ?? []).map((chunk) => decoder.decode(chunk.data)).join('');
    expect(leakedAdapter?.outcome?.()).toBe('error');
    expect(finishReasons(events(leakedOut))).toEqual([]);
    expect(leakedOut.includes('data: [DONE]')).toBe(false);

    // Commentary-only with mirrored output_text yields no answer and never leaks commentary (even when tagged only at completed);
    // an empty untagged message with aggregate output_text still falls back to it.
    const onlyCommentary = body([commentary], 'Checking.');
    expect(answer(RESPONSES, CHAT, onlyCommentary, false, true)).toMatchObject({ noAnswer: true, json: { choices: [{ message: { content: null } }] } });
    expect(answer(RESPONSES, MESSAGES, onlyCommentary, false, true)).toMatchObject({ noAnswer: true, json: { content: [] } });
    for (const frames of [
      [itemAdded(0, 'msg_1', 'commentary'), textDelta(0, 'msg_1', 'Checking.'), completed([commentary], 'Checking.')],
      [itemAdded(0, 'msg_1'), textDelta(0, 'msg_1', 'Checking.'), completed([commentary], 'Checking.')],
    ]) {
      const only = streamChunked(CHAT, frames, true);
      expect([chatContent(only.all), only.outcome]).toEqual(['', 'no_answer']);
    }
    const emptyUntagged = body([msg('msg_1', undefined, [])], json);
    expect(answer(RESPONSES, CHAT, emptyUntagged, false, true).json.choices[0].message.content).toBe(json);
    expect(chatContent(streamChunked(CHAT, [completed([msg('msg_1', undefined, [])], json)], true).all)).toBe(json);

    // Refusals inside commentary and tool calls beside commentary are preserved without the commentary text.
    const commentaryRefusal = msg('msg_1', 'commentary', [outText('Checking.'), { type: 'refusal', refusal: REFUSAL }]);
    expect(answer(RESPONSES, CHAT, body([commentaryRefusal]), false, true).json.choices[0].message)
      .toMatchObject({ content: null, refusal: REFUSAL });
    const commentaryWithTool = body([commentary, call]);
    expect(answer(RESPONSES, CHAT, commentaryWithTool, false, true).json.choices[0].message)
      .toMatchObject({ content: null, tool_calls: [{ function: { name: 'lookup', arguments: '{}' } }] });
    const liveRefusal = streamChunked(CHAT, [
      itemAdded(0, 'msg_1', 'commentary'),
      textDelta(0, 'msg_1', 'Checking.'),
      responsesEvent({ type: 'response.refusal.delta', output_index: 0, item_id: 'msg_1', content_index: 1, delta: REFUSAL }),
      completed([commentaryRefusal]),
    ], true);
    expect([chatContent(liveRefusal.all), chatRefusal(liveRefusal.all), liveRefusal.outcome]).toEqual(['', REFUSAL, 'completed']);
  });

  it('ends a structured Responses stream with an error when a terminal refusal replaces streamed JSON', () => {
    const refusalOnly = [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: REFUSAL }] }];
    for (const phase of ['final_answer', undefined] as const) {
      const sse = [
        responsesEvent({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [], ...(phase ? { phase } : {}) } }),
        responsesEvent({ type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', content_index: 0, delta: '{"ok":true}' }),
        responsesEvent({ type: 'response.completed', response: { ...responsesBody, output: refusalOnly } }),
      ].join('');
      for (const to of [CHAT, MESSAGES] as const) {
        const adapter = createStreamingAdapter({ from: RESPONSES, to, structuredOutput: true });
        const out = (adapter?.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true }) ?? [])
          .map((chunk) => decoder.decode(chunk.data)).join('');
        const parsed = events(out);
        expect(adapter?.outcome?.()).toBe('error');
        if (to === CHAT) {
          expect(finishReasons(parsed)).toEqual([]);
          expect(out.includes('data: [DONE]')).toBe(false);
          expect(parsed.some((chunk) => chunk.error !== undefined)).toBe(true);
        } else {
          expect(parsed.some((event) => event.type === 'error')).toBe(true);
          expect(parsed.some((event) => event.type === 'message_stop')).toBe(false);
        }
      }
    }
  });

  it('keeps a refusal out of Responses output_text, buffered and streamed', () => {
    for (const [from, body, structuredOutput] of [[CHAT, chatBody, undefined], [MESSAGES, messagesBody, true]] as const) {
      const buffered = answer(from, RESPONSES, body, false, structuredOutput);
      expect(buffered.json).toMatchObject({ status: 'completed', output: [refusalMessage], output_text: '' });
      expect(buffered.noAnswer).toBe(false);
      const replayed = answer(from, RESPONSES, body, true, structuredOutput).events;
      expect(replayed.find((event) => event.type === 'response.refusal.done')).toMatchObject({ refusal: REFUSAL });
      expect(replayed.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [refusalMessage], output_text: '' } });
    }
    const streamed = stream(CHAT, RESPONSES, chatStream);
    expect(streamed.outcome).toBe('completed');
    expect(streamed.events.some((event) => event.type === 'response.output_text.delta')).toBe(false);
    expect(streamed.events.filter((event) => event.type === 'response.refusal.delta').map((event) => event.delta).join('')).toBe(REFUSAL);
    expect(streamed.events.find((event) => event.type === 'response.content_part.added')?.part).toEqual({ type: 'refusal', refusal: '' });
    expect(streamed.events.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [refusalMessage], output_text: '' } });
  });

  it('ends a refusal translated to Messages with the refusal stop reason', () => {
    for (const [from, body] of [[CHAT, chatBody], [RESPONSES, responsesBody]] as const) {
      expect(answer(from, MESSAGES, body).json).toMatchObject({ content: [{ type: 'text', text: REFUSAL }], stop_reason: 'refusal' });
      expect(stopReason(answer(from, MESSAGES, body, true).events)).toBe('refusal');
    }
    expect(stopReason(stream(CHAT, MESSAGES, chatStream).events)).toBe('refusal');
    expect(stopReason(stream(RESPONSES, MESSAGES, responsesStream(true)).events)).toBe('refusal');
  });

  it('lets the output limit and tool calls outrank a refusal when ending a Messages answer', () => {
    const call = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
    for (const [finishReason, toolCalls, expected] of [['length', [], 'max_tokens'], ['tool_calls', [call], 'tool_use']] as const) {
      const message = { role: 'assistant', content: null, refusal: REFUSAL, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) };
      const body = { ...chatBody, choices: [{ index: 0, message, finish_reason: finishReason }] };
      expect(answer(CHAT, MESSAGES, body).json.stop_reason).toBe(expected);
      expect(stopReason(answer(CHAT, MESSAGES, body, true).events)).toBe(expected);
      const sse = chatChunk({ role: 'assistant' }) + chatChunk({ refusal: REFUSAL })
        + toolCalls.map((toolCall, index) => chatChunk({ tool_calls: [{ index, ...toolCall }] })).join('')
        + chatChunk({}, finishReason) + 'data: [DONE]\n\n';
      expect(stopReason(stream(CHAT, MESSAGES, sse).events)).toBe(expected);
    }
  });

  const messagesFrames = (texts: string[], stop: string) => [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...texts.map((text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(responsesEvent);

  /** A Messages stream fed one frame per chunk: what each frame produced, everything, and how it ended. */
  function streamFrames(to: LlmProtocol, frames: string[], structuredOutput: boolean | undefined, includeReasoning = false) {
    const adapter = createStreamingAdapter({ from: MESSAGES, to, structuredOutput, includeReasoning });
    const perFrame = frames.map((frame, index) => events((adapter?.adaptChunk({
      requestId: 'r', data: encoder.encode(frame), done: index === frames.length - 1,
    }) ?? []).map((chunk) => decoder.decode(chunk.data)).join('')));
    return { perFrame, all: perFrame.flat(), outcome: adapter?.outcome?.() };
  }
  const finishReasons = (chunks: Json[]) => chunks.map((chunk) => chunk.choices?.[0]?.finish_reason).filter(Boolean);

  it('keeps streamed Messages refusal text out of a JSON client\'s answer', () => {
    const frames = messagesFrames(['I cannot ', 'help with that.'], 'refusal');
    const chat = streamFrames(CHAT, frames, true).all;
    expect([chatContent(chat), chatRefusal(chat)]).toEqual(['', REFUSAL]);
    expect(finishReasons(chat)).toEqual(['stop']);
    const responses = streamFrames(RESPONSES, frames, true).all;
    expect(responses.some((event) => event.type === 'response.output_text.delta')).toBe(false);
    expect(responses.filter((event) => event.type === 'response.refusal.delta').map((event) => event.delta).join('')).toBe(REFUSAL);
    expect(responses.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [refusalMessage], output_text: '' } });
  });

  it('classifies a streamed Messages refusal by the request it answers', () => {
    const messages = [{ role: 'user', content: 'Where?' }];
    for (const [to, plain, structured] of [
      [CHAT, { messages }, { messages, ...chat }], [RESPONSES, { input: messages }, { input: messages, ...responses }],
    ] as const) {
      const structuredOutput = (body: Json) => transformRequest({
        requestId: 'r', method: 'POST', path: paths[to], headers: {}, body: encoder.encode(JSON.stringify(body)),
      }, { from: to, to: MESSAGES })?.structuredOutput;
      const textOf = (chunks: Json[]) => chatContent(chunks)
        + chunks.map((event) => (event.type === 'response.output_text.delta' ? event.delta : '')).join('');
      const refusalOf = (chunks: Json[]) => chatRefusal(chunks)
        + chunks.map((event) => (event.type === 'response.refusal.delta' ? event.delta : '')).join('');

      const held = structuredOutput(structured);
      expect(held).toBe(true);
      const { all } = streamFrames(to, messagesFrames(['I cannot ', 'help with that.'], 'refusal'), held);
      expect([textOf(all), refusalOf(all)]).toEqual(['', REFUSAL]);
      if (to === CHAT) expect(finishReasons(all)).toEqual(['stop']);
      else expect(all.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [refusalMessage], output_text: '' } });

      const live = structuredOutput(plain);
      expect(live).toBe(false);
      // Frames 2 and 3 are the text deltas, before message_delta.
      const { perFrame } = streamFrames(to, messagesFrames(['Par', 'is.'], 'end_turn'), live);
      expect([textOf(perFrame[2] ?? []), textOf(perFrame[3] ?? [])]).toEqual(['Par', 'is.']);
    }
  });

  it('sends a JSON client\'s streamed Messages answer once the stop reason arrives, and streams others as they come', () => {
    const json = ['{"city":', '"Paris"}'];
    const frames = messagesFrames(json, 'end_turn');
    const held = streamFrames(CHAT, frames, true);
    // Frames 0-4 run from message_start to content_block_stop, before the stop reason.
    expect(chatContent(held.perFrame.slice(0, 5).flat())).toBe('');
    expect([chatContent(held.all), chatRefusal(held.all), finishReasons(held.all)]).toEqual([json.join(''), '', ['stop']]);
    expect(streamFrames(RESPONSES, frames, true).all.at(-1)).toMatchObject({ type: 'response.completed', response: { output_text: json.join('') } });
    const live = streamFrames(CHAT, frames, false).perFrame;
    expect([chatContent(live[2] ?? []), chatContent(live[3] ?? [])]).toEqual(json);
  });

  it('keeps a refusal a client replays from a Responses answer translated to Chat', () => {
    const replayed = answer(RESPONSES, CHAT, responsesBody).json.choices[0].message;
    expect(replayed).toEqual({ role: 'assistant', content: null, refusal: REFUSAL });
    const turns = [{ role: 'user', content: 'Where?' }, replayed];
    const next = { messages: [...turns, { role: 'user', content: 'Try again.' }] };
    expect(translate(CHAT, RESPONSES, next).input[1]).toEqual(refusalMessage);
    expect(translate(CHAT, MESSAGES, next).messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: REFUSAL }] });
    // As the last turn it is a Messages prefill, which a structured output cannot follow.
    refused(CHAT, MESSAGES, { ...chat, messages: turns }, 'response_format');
  });

  it('keeps a refusal a client replays from a Chat answer translated to Responses', () => {
    const replayed = answer(CHAT, RESPONSES, chatBody).json.output[0];
    expect(replayed).toMatchObject(refusalMessage);
    const next = { input: [{ role: 'user', content: 'Where?' }, replayed, { role: 'user', content: 'Try again.' }] };
    expect(translate(RESPONSES, CHAT, next).messages[1]).toEqual({ role: 'assistant', content: null, refusal: REFUSAL });
    expect(translate(RESPONSES, MESSAGES, next).messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: REFUSAL }] });
  });

  // Messages stream frames: index 0 is the first block.
  const start = messagesFrames([], 'end_turn')[0] ?? '';
  const block = (index: number, type: 'text' | 'thinking') =>
    responsesEvent({ type: 'content_block_start', index, content_block: type === 'text' ? { type, text: '' } : { type, thinking: '' } });
  const text = (index: number, value: string) => responsesEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: value } });
  const thinking = (index: number, value: string) => responsesEvent({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: value } });
  const blockStop = (index: number) => responsesEvent({ type: 'content_block_stop', index });
  const messageDelta = (delta: Json) => responsesEvent({ type: 'message_delta', delta, usage: { output_tokens: 1 } });
  const messageStop = responsesEvent({ type: 'message_stop' });
  const refusalBlock = [block(0, 'text'), text(0, 'I cannot '), text(0, 'help with that.'), blockStop(0)];

  it('holds a JSON client\'s streamed Messages text through a usage-only message_delta', () => {
    for (const usageOnly of [{ stop_reason: null }, {}]) {
      const frames = [start, ...refusalBlock, messageDelta(usageOnly), messageDelta({ stop_reason: 'refusal' }), messageStop];
      const chat = streamFrames(CHAT, frames, true).all;
      expect([chatContent(chat), chatRefusal(chat)]).toEqual(['', REFUSAL]);
      expect(streamFrames(RESPONSES, frames, true).all.at(-1))
        .toMatchObject({ type: 'response.completed', response: { output: [refusalMessage], output_text: '' } });
    }
  });

  it('drops thinking that follows a JSON client\'s held text instead of moving it ahead of the message', () => {
    const json = '{"city":"Paris"}';
    const frames = [start, block(0, 'text'), text(0, json), blockStop(0), block(1, 'thinking'), thinking(1, 'Late.'), blockStop(1),
      messageDelta({ stop_reason: 'end_turn' }), messageStop];
    const responses = streamFrames(RESPONSES, frames, true, true).all;
    expect(responses.some((event) => String(event.type).startsWith('response.reasoning'))).toBe(false);
    expect(responses.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [{ type: 'message' }], output_text: json } });
    expect(responses.at(-1)?.response.output).toHaveLength(1);
  });

  it('keeps thinking ahead of a JSON client\'s held refusal', () => {
    const frames = [start, block(0, 'thinking'), thinking(0, 'Considering.'), blockStop(0),
      ...[block(1, 'text'), text(1, REFUSAL), blockStop(1)], messageDelta({ stop_reason: 'refusal' }), messageStop];
    const chat = streamFrames(CHAT, frames, true, true).all;
    expect([chatContent(chat), chatRefusal(chat)]).toEqual(['', REFUSAL]);
    expect(chat.map((chunk) => chunk.choices?.[0]?.delta?.reasoning_content ?? '').join('')).toBe('Considering.');
    const done = streamFrames(RESPONSES, frames, true, true).all.at(-1);
    expect(done?.response.output.map((item: Json) => item.type)).toEqual(['reasoning', 'message']);
    expect(done).toMatchObject({ response: { output: [{}, refusalMessage], output_text: '' } });
  });

  it('omits tool-turn prose preambles on structured Chat and Responses targets while keeping unstructured turns intact', () => {
    const toolFrames = [start, block(0, 'text'), text(0, 'Checking.'), blockStop(0),
      responsesEvent({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }),
      responsesEvent({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      blockStop(1), messageDelta({ stop_reason: 'tool_use' }), messageStop];

    // Live Messages -> Chat & Responses: structured omits prose preamble, keeps tool call; unstructured keeps prose.
    const structuredChat = streamFrames(CHAT, toolFrames, true);
    expect([chatContent(structuredChat.all), chatRefusal(structuredChat.all), finishReasons(structuredChat.all), structuredChat.outcome])
      .toEqual(['', '', ['tool_calls'], 'completed']);
    expect(structuredChat.all.some((chunk) => chunk.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === 'lookup')).toBe(true);
    const plainChat = streamFrames(CHAT, toolFrames, false);
    expect([chatContent(plainChat.all), finishReasons(plainChat.all)]).toEqual(['Checking.', ['tool_calls']]);

    const structuredResponses = streamFrames(RESPONSES, toolFrames, true);
    expect(structuredResponses.all.some((event) => event.type === 'response.output_text.delta')).toBe(false);
    expect(structuredResponses.all.at(-1)).toMatchObject({
      type: 'response.completed',
      response: { output: [{ type: 'function_call', name: 'lookup', arguments: '{}' }], output_text: '' },
    });
    const plainResponses = streamFrames(RESPONSES, toolFrames, false);
    expect(plainResponses.all.at(-1)).toMatchObject({
      type: 'response.completed',
      response: { output: [{ type: 'message', phase: 'commentary' }, { type: 'function_call', name: 'lookup' }], output_text: 'Checking.' },
    });

    // Buffered & buffered-to-SSE Messages -> Chat & Responses.
    const messagesToolBody = {
      ...messagesBody,
      content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }],
      stop_reason: 'tool_use',
    };
    expect(answer(MESSAGES, CHAT, messagesToolBody, false, true).json.choices[0].message)
      .toMatchObject({ content: null, tool_calls: [{ function: { name: 'lookup', arguments: '{}' } }] });
    expect(chatContent(answer(MESSAGES, CHAT, messagesToolBody, true, true).events)).toBe('');
    expect(answer(MESSAGES, CHAT, messagesToolBody, false, false).json.choices[0].message.content).toBe('Checking.');
    expect(answer(MESSAGES, RESPONSES, messagesToolBody, false, true).json)
      .toMatchObject({ output: [{ type: 'function_call', name: 'lookup', arguments: '{}' }], output_text: '' });
    expect(answer(MESSAGES, RESPONSES, messagesToolBody, true, true).events.some((event) => event.type === 'response.output_text.delta')).toBe(false);
    expect(answer(MESSAGES, RESPONSES, messagesToolBody, false, false).json.output_text).toBe('Checking.');

    // Buffered, buffered-to-SSE & live Chat -> Responses with prose preamble + tool call (and refusal preserved).
    const chatToolBody = {
      ...chatBody,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
        finish_reason: 'tool_calls',
      }],
    };
    expect(answer(CHAT, RESPONSES, chatToolBody, false, true).json)
      .toMatchObject({ output: [{ type: 'function_call', name: 'lookup', arguments: '{}' }], output_text: '' });
    expect(answer(CHAT, RESPONSES, chatToolBody, true, true).events.some((event) => event.type === 'response.output_text.delta')).toBe(false);
    expect(answer(CHAT, RESPONSES, chatToolBody, false, false).json)
      .toMatchObject({ output: [{ type: 'message', phase: 'commentary' }, { type: 'function_call', name: 'lookup' }], output_text: 'Checking.' });

    const chatToolStream = chatChunk({ role: 'assistant' })
      + chatChunk({ content: 'Checking.' })
      + chatChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] })
      + chatChunk({}, 'tool_calls')
      + 'data: [DONE]\n\n';
    const liveChatToResponses = stream(CHAT, RESPONSES, chatToolStream, true);
    expect(liveChatToResponses.outcome).toBe('completed');
    expect(liveChatToResponses.events.some((event) => event.type === 'response.output_text.delta')).toBe(false);
    expect(liveChatToResponses.events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: { output: [{ type: 'function_call', name: 'lookup', arguments: '{}' }], output_text: '' },
    });
    const plainChatToResponses = stream(CHAT, RESPONSES, chatToolStream, false);
    expect(plainChatToResponses.events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: { output: [{ type: 'message', phase: 'commentary' }, { type: 'function_call', name: 'lookup' }], output_text: 'Checking.' },
    });
    // Structured Chat -> Responses without tool calls still delivers JSON text cleanly, preserves
    // text-then-refusal order, and keeps refusals before tool calls while omitting prose preambles.
    const chatJsonStream = chatChunk({ role: 'assistant' }) + chatChunk({ content: '{"ok":true}' }) + chatChunk({}, 'stop') + 'data: [DONE]\n\n';
    expect(stream(CHAT, RESPONSES, chatJsonStream, true).events.at(-1))
      .toMatchObject({ type: 'response.completed', response: { output_text: '{"ok":true}' } });
    const chatTextThenRefusalStream = chatChunk({ role: 'assistant' })
      + chatChunk({ content: 'Partly.' })
      + chatChunk({ refusal: REFUSAL })
      + chatChunk({}, 'stop')
      + 'data: [DONE]\n\n';
    expect(stream(CHAT, RESPONSES, chatTextThenRefusalStream, true).events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Partly.' }, { type: 'refusal', refusal: REFUSAL }] }],
        output_text: 'Partly.',
      },
    });
    const chatRefusalToolStream = chatChunk({ role: 'assistant' })
      + chatChunk({ content: 'Checking.', refusal: REFUSAL })
      + chatChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] })
      + chatChunk({}, 'tool_calls')
      + 'data: [DONE]\n\n';
    expect(stream(CHAT, RESPONSES, chatRefusalToolStream, true).events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: { output: [refusalMessage, { type: 'function_call', name: 'lookup', arguments: '{}' }], output_text: '' },
    });
  });

  it('streams structured Chat-to-Responses text live when tool calls are disabled, and holds it when tools may be called', () => {
    const reqMeta = (body: Json) => transformRequest({
      requestId: 'r', method: 'POST', path: paths[RESPONSES], headers: {}, body: encoder.encode(JSON.stringify(body)),
    }, { from: RESPONSES, to: CHAT });
    const toolDef = { type: 'function', ...tool };
    expect(reqMeta({ input: 'hi', ...responses })?.mayCallTools).toBe(false);
    expect(reqMeta({ input: 'hi', ...responses, tools: [toolDef], tool_choice: 'none' })?.mayCallTools).toBe(false);
    expect(reqMeta({ input: 'hi', ...responses, tools: [toolDef] })?.mayCallTools).toBe(true);

    const frames = [
      chatChunk({ role: 'assistant' }),
      chatChunk({ content: '{"ok":' }),
      chatChunk({ content: 'true}' }),
      chatChunk({}, 'stop'),
      'data: [DONE]\n\n',
    ];
    const run = (mayCallTools: boolean) => {
      const adapter = createStreamingAdapter({ from: CHAT, to: RESPONSES, structuredOutput: true, mayCallTools });
      const perFrame = frames.map((frame, index) => events((adapter?.adaptChunk({
        requestId: 'r', data: encoder.encode(frame), done: index === frames.length - 1,
      }) ?? []).map((chunk) => decoder.decode(chunk.data)).join('')));
      const textOf = (chunkEvents: Json[]) => chunkEvents
        .filter((event) => event.type === 'response.output_text.delta')
        .map((event) => event.delta).join('');
      return { perFrame, textOf, outcome: adapter?.outcome?.() };
    };
    const live = run(false);
    expect([live.textOf(live.perFrame[1] ?? []), live.textOf(live.perFrame[2] ?? []), live.outcome]).toEqual(['{"ok":', 'true}', 'completed']);
    const held = run(true);
    expect([held.textOf(held.perFrame[1] ?? []), held.textOf(held.perFrame[2] ?? []), held.textOf(held.perFrame[4] ?? []), held.outcome])
      .toEqual(['', '', '{"ok":true}', 'completed']);
  });

  it('never sends a JSON client\'s held text as an answer when the stream fails, is cut, or closes without a stop reason', () => {
    const failure = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const cases: Array<[string[], 'error' | 'cut_off']> = [
      [[start, ...refusalBlock, failure], 'error'],
      [[start, ...refusalBlock], 'cut_off'],
      [[start, ...refusalBlock, messageDelta({}), messageStop], 'error'],
      [[start, ...refusalBlock, messageDelta({ stop_reason: null }), messageStop], 'error'],
    ];
    for (const [frames, expectedOutcome] of cases) {
      for (const to of [CHAT, RESPONSES] as const) {
        const { all, outcome } = streamFrames(to, frames, true);
        expect(chatContent(all)).toBe('');
        expect(all.some((event) => event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta')).toBe(false);
        expect(outcome).toBe(expectedOutcome);
        if (to === CHAT) {
          expect(finishReasons(all)).toEqual([]);
          expect(all.some((chunk) => chunk.error !== undefined)).toBe(true);
        } else {
          expect(all.some((event) => event.type === 'response.completed')).toBe(false);
          expect(all.some((event) => event.type === 'response.failed')).toBe(true);
        }
      }
    }
  });

  it('keeps a Chat refusal part beside tool calls and text through Responses and back', () => {
    const call = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
    const roundTrip = (message: Json) => {
      const input = translate(CHAT, RESPONSES, { messages: [{ role: 'user', content: 'Where?' }, message, { role: 'user', content: 'Try again.' }] }).input;
      return { input, messages: translate(RESPONSES, CHAT, { input }).messages };
    };
    const withTools = roundTrip({ role: 'assistant', content: [{ type: 'refusal', refusal: REFUSAL }], tool_calls: [call] });
    expect(withTools.input[1]).toEqual(refusalMessage);
    expect(withTools.messages[1]).toMatchObject({ role: 'assistant', content: null, refusal: REFUSAL, tool_calls: [{ function: { name: 'lookup' } }] });
    const mixed = roundTrip({ role: 'assistant', content: [{ type: 'text', text: 'Partly.' }, { type: 'refusal', refusal: REFUSAL }] });
    expect(mixed.input[1]).toEqual({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partly.' }, { type: 'refusal', refusal: REFUSAL }] });
    expect(mixed.messages[1]).toEqual({ role: 'assistant', content: 'Partly.', refusal: REFUSAL });
  });
});
