import { describe, expect, it } from 'vitest';
import { anthropicStrictSchemaCost } from '../src/anthropic-json-schema.js';
import {
  normalizeAnthropicMessagesRequestBody,
  normalizeOpenAIChatRequestBody,
  normalizeOpenAIResponsesRequestBody,
} from '../src/canonical.js';
import {
  assessSchemaCompatibility,
  renderRequestBodyAsOpenAIChat,
  transformRequest,
  type SchemaProblem,
} from '../src/index.js';
import { isOpenAIStrictSchema } from '../src/openai-json-schema.js';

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
const chatTool = (parameters: object, strict?: boolean) => ({ type: 'function', function: { name: 'lookup', parameters, strict } });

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

  it('keeps explicit false, refuses malformed strict formats and never drops unsupported constraints', () => {
    const format = { ...responses.text.format, strict: false };
    expect(translate(RESPONSES, CHAT, { text: { format } }).response_format.json_schema.strict).toBe(false);
    refused(CHAT, RESPONSES, { response_format: { type: 'json_schema', json_schema: { strict: true } } }, 'response_format');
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
  it('preserves defaults and explicit overrides across APIs', () => {
    const tools = [chatTool(schema), chatTool(schema, true), chatTool(schema, false)];
    expect(translate(CHAT, RESPONSES, { tools }).tools).toEqual([false, true, false].map(strict => ({ type: 'function', ...tool, strict })));
    const functions = [{ type: 'function', ...tool }, { type: 'function', ...tool, strict: false }];
    expect(translate(RESPONSES, CHAT, { tools: functions }).tools).toEqual([chatTool(schema, true), chatTool(schema, false)]);
    expect(translate(RESPONSES, MESSAGES, { tools: functions }).tools).toEqual([true, false].map(strict => ({ name: 'lookup', input_schema: schema, strict })));
    const plain = { name: 'lookup', input_schema: schema };
    expect(translate(MESSAGES, RESPONSES, { tools: [plain] }).tools[0].strict).toBe(false);
    expect(translate(MESSAGES, CHAT, { tools: [{ ...plain, strict: true }] }).tools).toEqual([chatTool(schema, true)]);
  });

  it('uses the source tool index and distinguishes implicit strictness from optional parameters', () => {
    const parameters = { ...schema, $defs: { name: { type: 'string', pattern: '^A' } } };
    const implicit = { type: 'function', name: 'lookup', parameters };
    refused(RESPONSES, MESSAGES, { tools: [{ type: 'web_search' }, implicit] }, 'tools[1].parameters');
    const optional = { ...implicit, parameters: { ...parameters, required: [] } };
    expect(translate(RESPONSES, MESSAGES, { tools: [optional] }).tools[0]).not.toHaveProperty('strict');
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
      .toMatchObject({ input_schema: constrained, strict: false });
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
      .toMatchObject({ input_schema: { type: 'object' }, strict: false });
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
      expect(anthropicStrictSchemaCost(rejected as Record<string, unknown>) === null || rejected.type !== 'object').toBe(true);
      expect(isOpenAIStrictSchema(rejected as Record<string, unknown>)).toBe(false);
    }
    expect(anthropicStrictSchemaCost(untyped)).toBeNull();
    // Responses infers no strictness for a function it cannot enforce.
    const body = { tools: [{ type: 'function', name: 'lookup', parameters: untyped }] };
    expect(translate(RESPONSES, CHAT, body).tools[0].function).not.toHaveProperty('strict');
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

  it('stays fast and refuses when chained shared definitions multiply', () => {
    const $defs: Record<string, object> = { d0: { type: ['string', 'null'] } };
    for (let i = 1; i <= 40; i++) $defs[`d${i}`] = object({ a: { $ref: `#/$defs/d${i - 1}` }, b: { $ref: `#/$defs/d${i - 1}` } });
    const chained = { ...object({ root: { $ref: '#/$defs/d40' } }), $defs };
    const started = Date.now();
    expect(anthropicStrictSchemaCost(chained)?.unionParameters).toBeGreaterThan(16);
    expect(isOpenAIStrictSchema(chained)).toBe(false);
    refused(CHAT, MESSAGES, chatFormat(chained), 'response_format');
    expect(Date.now() - started).toBeLessThan(1000);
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
  });

  it('rejects invalid required lists, references, arrays and open objects', () => {
    for (const rejected of [
      { ...valid, required: ['a', 'list', 'ghost'] },
      { ...valid, required: 'a' },
      { ...valid, required: ['a', 'list', 1] },
      { ...valid, required: ['a'] },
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
});
