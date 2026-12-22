import { assert, describe, expect, it } from 'vitest';
import { transformRequest, untranslatableFormat, type ServiceApiProtocol } from '../src/index.js';
import { encodeJson, parseJsonObject } from '../src/utils.js';

const MESSAGES = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';

const schema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false };

function transform(from: ServiceApiProtocol, to: ServiceApiProtocol, fields: Record<string, unknown>) {
  const prompt = from === RESPONSES ? { input: 'Where?' } : { messages: [{ role: 'user', content: 'Where?' }] };
  return transformRequest({
    requestId: 'req-structured-outputs',
    method: 'POST',
    path: '/',
    headers: { 'content-type': 'application/json' },
    body: encodeJson({ model: 'example-model', ...prompt, ...fields }),
  }, { from, to });
}

/** The body a seller that speaks `to` receives for a client request in `from` carrying `fields`. */
function translated(from: ServiceApiProtocol, to: ServiceApiProtocol, fields: Record<string, unknown>): Record<string, unknown> {
  const result = transform(from, to, fields);
  assert(result, `Expected a request translated from ${from} to ${to}`);
  const body = parseJsonObject(result.request.body);
  assert(body, `Expected a JSON object from ${from} to ${to}`);
  return body;
}

/** The first tool definition of a translated request, wherever the protocol puts it. */
function toolOf(body: Record<string, unknown>): Record<string, unknown> {
  const [tool] = body.tools as Array<Record<string, unknown>>;
  return (tool!.function ?? tool) as Record<string, unknown>;
}

/** A one-tool request in each protocol, with `extra` on the tool definition. */
function withTool(protocol: ServiceApiProtocol, extra: Record<string, unknown> = {}): Record<string, unknown> {
  if (protocol === MESSAGES) return { tools: [{ name: 'find', input_schema: schema, ...extra }] };
  if (protocol === RESPONSES) return { tools: [{ type: 'function', name: 'find', parameters: schema, ...extra }] };
  return { tools: [{ type: 'function', function: { name: 'find', parameters: schema, ...extra } }] };
}

describe('JSON output format of a translated request', () => {
  const jsonSchema = { name: 'place', description: 'A place', schema, strict: true };
  const chatFormat = { response_format: { type: 'json_schema', json_schema: jsonSchema } };
  const responsesFormat = { text: { format: { type: 'json_schema', ...jsonSchema } } };

  it('preserves a JSON schema between the OpenAI protocols', () => {
    expect(translated(CHAT, RESPONSES, chatFormat).text).toEqual(responsesFormat.text);
    expect(translated(RESPONSES, CHAT, responsesFormat).response_format).toEqual(chatFormat.response_format);
  });

  it('preserves a JSON schema for a Messages seller, beside the effort', () => {
    const output_config = { effort: 'high', format: { type: 'json_schema', schema } };
    expect(translated(CHAT, MESSAGES, { ...chatFormat, reasoning_effort: 'high' }).output_config).toEqual(output_config);
    expect(translated(RESPONSES, MESSAGES, { ...responsesFormat, reasoning: { effort: 'high' } }).output_config).toEqual(output_config);
  });

  it('preserves a Messages schema for an OpenAI seller, as strict as Messages enforces it', () => {
    const fields = { output_config: { format: { type: 'json_schema', schema } } };
    const named = { name: 'response', schema, strict: true };
    expect(translated(MESSAGES, CHAT, fields).response_format).toEqual({ type: 'json_schema', json_schema: named });
    expect(translated(MESSAGES, RESPONSES, fields).text).toEqual({ format: { type: 'json_schema', ...named } });
  });

  it('preserves JSON mode between the OpenAI protocols and refuses it for Messages, which has none', () => {
    const format = { type: 'json_object' };
    expect(translated(CHAT, RESPONSES, { response_format: format }).text).toEqual({ format });
    expect(translated(RESPONSES, CHAT, { text: { format } }).response_format).toEqual(format);
    expect(transform(CHAT, MESSAGES, { response_format: format })).toBeNull();
    expect(transform(RESPONSES, MESSAGES, { text: { format } })).toBeNull();
    // Plain text, the default, is no format to refuse.
    expect(translated(CHAT, MESSAGES, { response_format: { type: 'text' } }).output_config).toBeUndefined();
  });

  it('says beforehand which targets it would refuse for the output format', () => {
    const skips = (from: ServiceApiProtocol | null, fields: unknown) => untranslatableFormat(from, { body: encodeJson(fields) })?.targets ?? [];
    const format = { type: 'json_object' };
    expect([skips(CHAT, { response_format: format }), skips(RESPONSES, { text: { format } })]).toEqual([[MESSAGES], [MESSAGES]]);
    expect(skips(MESSAGES, { output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } })).toEqual([CHAT, RESPONSES]);
    expect([skips(CHAT, chatFormat), skips(RESPONSES, responsesFormat), skips(CHAT, { response_format: { type: 'text' } }), skips(CHAT, {}),
      skips(RESPONSES, {}), skips(CHAT, []), skips(MESSAGES, { output_config: { format } }), skips(MESSAGES, { output_config: { format: { type: 'json_schema', schema } } }),
      skips('openai-images', { response_format: format }), skips(null, { response_format: format })])
      .toEqual(Array(10).fill([]));
  });
});

describe.each([CHAT, RESPONSES] as const)('a %s schema for a Messages seller, which takes only closed objects', (from) => {
  const place = (extra: object = {}) => ({ type: 'object', properties: { city: { type: 'string' } }, ...extra });
  const closed = place({ additionalProperties: false });
  const fields = (own: unknown, strict = false) => {
    const jsonSchema = { name: 'place', schema: own, strict };
    return from === CHAT ? { response_format: { type: 'json_schema', json_schema: jsonSchema } } : { text: { format: { type: 'json_schema', ...jsonSchema } } };
  };
  const tool = (own: unknown, strict: boolean) => withTool(from, { parameters: own, strict });

  it('is closed wherever it says nothing of additional properties, in a copy', () => {
    const data = { type: 'object', additionalProperties: true };
    const nest = (node: unknown) => ({
      ...place({ additionalProperties: false }),
      properties: {
        one: node, list: { type: 'array', items: node }, either: { anyOf: [node, { type: 'null' }] }, all: { allOf: [node] },
        maybe: { ...(node as object), type: ['object', 'null'] }, ref: { $ref: '#/$defs/place' },
        // Names and values that only look like schema keywords.
        additionalProperties: { type: 'boolean' }, fixed: { enum: ['a', 'b'], default: data },
      },
      $defs: { place: node }, definitions: { place: node },
    });
    const sent = nest(place());
    const formatOf = (own: unknown) => translated(from, MESSAGES, fields(own)).output_config;
    expect(formatOf(sent)).toEqual({ format: { type: 'json_schema', schema: nest(closed) } });
    expect(formatOf(nest(closed))).toEqual({ format: { type: 'json_schema', schema: nest(closed) } });
    // The other OpenAI protocol gets the client's own schema.
    const other = translated(from, from === CHAT ? RESPONSES : CHAT, fields(sent));
    expect(JSON.stringify(other)).toContain(JSON.stringify(sent));
  });

  const open = {
    'allows any other key': place({ additionalProperties: true }),
    'is a map': { type: 'object', additionalProperties: { type: 'string' } },
    'holds a map': { ...closed, properties: { tags: { type: 'object', additionalProperties: { type: 'string' } } } },
    'has a list of maps': { ...closed, properties: { rows: { type: 'array', items: place({ additionalProperties: true }) } } },
    'has a map as a choice': { ...closed, properties: { tags: { anyOf: [place({ additionalProperties: {} }), { type: 'null' }] } } },
    'defines a map': { ...closed, $defs: { tags: place({ additionalProperties: true }) } },
    'is an object that lists no properties': { type: 'object' },
    'holds an object that lists no properties': { ...closed, properties: { tags: { type: ['object', 'null'], description: 'Any tags' } } },
  };
  it.each(Object.entries(open))('is refused when it %s, and a tool with it is sent as it is, not strict', (_label, own) => {
    expect(transform(from, MESSAGES, fields(own))).toBeNull();
    expect(untranslatableFormat(from, { body: encodeJson(fields(own)) })?.reason).toMatch(/additionalProperties/);
    const sent = toolOf(translated(from, MESSAGES, tool(own, true)));
    expect([sent.input_schema, 'strict' in sent]).toEqual([own, false]);
  });

  it('closes a strict tool the same way, and leaves a request without a format or a strict tool untouched', () => {
    expect(toolOf(translated(from, MESSAGES, tool(place(), true)))).toMatchObject({ input_schema: closed, strict: true });
    // An empty list of properties is a tool without arguments, not a free-form object.
    expect(toolOf(translated(from, MESSAGES, tool({ type: 'object', properties: {} }, true))))
      .toMatchObject({ input_schema: { type: 'object', properties: {}, additionalProperties: false }, strict: true });
    const body = translated(from, MESSAGES, tool(place(), false));
    expect([toolOf(body), body.output_config]).toEqual([{ name: 'find', input_schema: place() }, undefined]);
  });
});

describe('strict tools of a translated request', () => {
  const strictOf = (body: Record<string, unknown>) => toolOf(body).strict;
  const pairs = [[CHAT, RESPONSES], [CHAT, MESSAGES], [RESPONSES, CHAT], [RESPONSES, MESSAGES], [MESSAGES, CHAT], [MESSAGES, RESPONSES]] as const;

  it.each(pairs)('preserves strict: true from %s to %s, and demands it of no tool that left it out', (from, to) => {
    expect(strictOf(translated(from, to, withTool(from, { strict: true })))).toBe(true);
    // Responses alone tries strict mode by default, so there a tool that is not strict has to say so.
    expect(strictOf(translated(from, to, withTool(from)))).toBe(to === RESPONSES ? false : undefined);
  });
});

describe('a Messages schema OpenAI strict mode would refuse', () => {
  const closed = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
    ({ type: 'object', properties, required, additionalProperties: false });
  const optional = closed({ city: { type: 'string' }, zip: { type: 'string' } }, ['city']);
  const refused = {
    'an optional property': optional,
    'an optional property in a nested object': closed({ place: optional }),
    'an optional property in a list item': closed({ places: { type: 'array', items: optional } }),
    'an open object': { type: 'object', properties: {} },
    'an anyOf': closed({ zip: { anyOf: [{ type: 'string' }, optional] } }),
    'an anyOf at the root': { anyOf: [closed({ city: { type: 'string' } })] },
    'an anyOf beside the root object': { ...closed({}), anyOf: [closed({})] },
    'an empty anyOf': closed({ zip: { anyOf: [] } }),
    'a $ref': { ...closed({ place: { $ref: '#/$defs/place' } }), $defs: { place: optional } },
    'a definition nothing refers to': { ...closed({}), $defs: { place: optional } },
    'a $ref to no definition': closed({ place: { $ref: '#/$defs/place' } }),
    'a $ref outside the schema': closed({ place: { $ref: 'https://example.com/place.json' } }),
    'a $ref with a keyword beside it': closed({ place: { $ref: '#', description: 'A place' } }),
    'a list at the root': { type: 'array', items: { type: 'string' } },
    'a required name that is no property': closed({ city: { type: 'string' } }, ['city', 'zip']),
    'an allOf': closed({ city: { type: 'string', allOf: [{ type: 'string' }] } }),
    'a default': closed({ city: { type: 'string', default: 'Rome' } }),
    'a format of Messages only': closed({ site: { type: 'string', format: 'uri' } }),
  };
  const nullable = (node: unknown) => ({ anyOf: [node, { type: 'null' }], description: 'If any' });
  const node = closed({ value: { type: 'number', minimum: 0 }, next: nullable({ $ref: '#/$defs/node' }) });
  const accepted = {
    'a nested anyOf': closed({ place: nullable(closed({ city: { type: 'string', format: 'email' } })) }),
    'a $ref to $defs': { $schema: 'http://json-schema.org/draft-07/schema#', ...closed({ places: { type: 'array', items: { $ref: '#/$defs/place' } } }), $defs: { place: closed({ city: { const: 'Rome', type: 'string' } }) } },
    'a $ref to definitions': { ...closed({ place: { $ref: '#/definitions/place' } }), definitions: { place: closed({}) } },
    'a definition that refers to itself': { ...closed({ list: { $ref: '#/$defs/node' } }), $defs: { node } },
    'a root that refers to itself': closed({ children: { type: 'array', items: { $ref: '#' } } }),
  };
  const formatOf = (own: unknown) => ({ output_config: { format: { type: 'json_schema', schema: own } } });
  const strictTool = (own: unknown) => ({ tools: [{ name: 'find', input_schema: own, strict: true }] });
  const strictness = (own: unknown) => ([CHAT, RESPONSES] as const).flatMap((to) => {
    const body = translated(MESSAGES, to, { ...formatOf(own), ...strictTool(own) });
    const { json_schema: format } = (body.response_format ?? { json_schema: (body.text as Record<string, unknown>).format }) as { json_schema: Record<string, unknown> };
    const tool = toolOf(body);
    expect([format.schema, tool.parameters]).toEqual([own, own]);
    return [format.strict, tool.strict ?? false];
  });

  it.each(Object.entries(refused))('is refused as an output format, and sent unchanged and not strict as a tool, for %s', (_label, own) => {
    for (const to of [CHAT, RESPONSES] as const) {
      expect(transform(MESSAGES, to, formatOf(own))).toBeNull();
      const tool = toolOf(translated(MESSAGES, to, strictTool(own)));
      expect([tool.parameters, tool.strict ?? false]).toEqual([own, false]);
    }
  });

  it.each(Object.entries(accepted))('stays strict with %s', (_label, own) => {
    expect(strictness(own)).toEqual([true, true, true, true]);
  });

  it('leaves a nested schema that fits strict', () => {
    const tag = { type: ['string', 'null'], enum: ['a', null], description: 'A tag' };
    expect(strictness(closed({ places: { type: 'array', items: closed({ tag }) } }))).toEqual([true, true, true, true]);
  });
});

describe('a tool without parameters', () => {
  const parametersOf = (extra: Record<string, unknown>) =>
    toolOf(translated(CHAT, RESPONSES, { tools: [{ type: 'function', function: { name: 'now', ...extra } }] })).parameters;

  it('gets the closed schema strict mode requires, only when it is strict, and never in place of its own', () => {
    expect(parametersOf({ strict: true })).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    expect(parametersOf({})).toEqual({ type: 'object', properties: {} });
    expect(parametersOf({ strict: true, parameters: { type: 'object' } })).toEqual({ type: 'object' });
  });
});

describe('a client that allows one tool call at a time', () => {
  const off = { parallel_tool_calls: false };

  it('preserves the choice between the OpenAI protocols', () => {
    expect(translated(CHAT, RESPONSES, { ...withTool(CHAT), ...off }).parallel_tool_calls).toBe(false);
    expect(translated(RESPONSES, CHAT, { ...withTool(RESPONSES), ...off }).parallel_tool_calls).toBe(false);
  });

  it.each([CHAT, RESPONSES] as const)('preserves the choice of a %s client in the Messages tool_choice', (from) => {
    const choice = (fields: Record<string, unknown>) => translated(from, MESSAGES, { ...withTool(from), ...off, ...fields }).tool_choice;
    expect(choice({})).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(choice({ tool_choice: 'required' })).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect(choice({ tool_choice: 'none' })).toEqual({ type: 'none' });
  });

  it.each([CHAT, RESPONSES] as const)('preserves the choice of a Messages client for a %s seller', (to) => {
    const body = translated(MESSAGES, to, { ...withTool(MESSAGES), tool_choice: { type: 'any', disable_parallel_tool_use: true } });
    expect(body.tool_choice).toBe('required');
    expect(body.parallel_tool_calls).toBe(false);
  });
});
