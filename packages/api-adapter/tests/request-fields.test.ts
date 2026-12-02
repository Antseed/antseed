import { describe, expect, it } from 'vitest';
import { transformRequest, type ServiceApiProtocol } from '../src/index.js';

const MESSAGES = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';

const PATHS: Record<string, string> = {
  [MESSAGES]: '/v1/messages',
  [CHAT]: '/v1/chat/completions',
  [RESPONSES]: '/v1/responses',
};

/** Whether a client request in `from` carrying `fields` is refused for a seller that speaks `to`. */
function refused(from: ServiceApiProtocol, to: ServiceApiProtocol, fields: Record<string, unknown>): boolean {
  const prompt = from === RESPONSES
    ? { input: 'List three colours.' }
    : { messages: [{ role: 'user', content: 'List three colours.' }] };
  return transformRequest({
    requestId: 'req-request-fields',
    method: 'POST',
    path: PATHS[from]!,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'example-model', ...(from === MESSAGES ? { max_tokens: 1024 } : {}), ...prompt, ...fields })),
  }, { from, to }) === null;
}

/** The request a seller that speaks `to` receives for a client request in `from` carrying `fields`. */
function translated(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const prompt = from === RESPONSES
    ? { input: 'List three colours.' }
    : { messages: [{ role: 'user', content: 'List three colours.' }] };
  const result = transformRequest({
    requestId: 'req-request-fields',
    method: 'POST',
    path: PATHS[from]!,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({
      model: 'example-model',
      ...(from === MESSAGES ? { max_tokens: 1024 } : {}),
      ...prompt,
      ...fields,
    })),
  }, { from, to });
  expect(result).not.toBeNull();
  return JSON.parse(new TextDecoder().decode(result!.request.body)) as Record<string, unknown>;
}

const SCHEMA = {
  type: 'object',
  properties: { colours: { type: 'array', items: { type: 'string' } } },
  required: ['colours'],
  additionalProperties: false,
};

describe('stop sequences toward a Responses seller', () => {
  it('refuses stop sequences, which Responses does not have, from a Chat Completions or Messages client', () => {
    expect(refused(CHAT, RESPONSES, { stop: ['END'] })).toBe(true);
    expect(refused(CHAT, RESPONSES, { stop: 'END' })).toBe(true);
    expect(refused(MESSAGES, RESPONSES, { stop_sequences: ['END'] })).toBe(true);
  });

  it('still carries them to the protocols that have them', () => {
    expect(translated(MESSAGES, CHAT, { stop_sequences: ['END'] }).stop).toEqual(['END']);
    expect(translated(CHAT, MESSAGES, { stop: 'END' }).stop_sequences).toEqual(['END']);
  });

  it('sends a Chat Completions seller no stop list for an empty Messages stop_sequences, as Chat takes a list of 1 to 4', () => {
    expect('stop' in translated(MESSAGES, CHAT, { stop_sequences: [] })).toBe(false);
    expect(translated(MESSAGES, CHAT, { stop_sequences: ['END'] }).stop).toEqual(['END']);
  });
});

describe('store toward a Responses seller', () => {
  it('asks a Responses seller not to store a translated request', () => {
    expect(translated(CHAT, RESPONSES, {}).store).toBe(false);
    expect(translated(MESSAGES, RESPONSES, {}).store).toBe(false);
  });

  it('refuses a Chat Completions client that asked to store its completion, which a translated request never is', () => {
    expect(refused(CHAT, RESPONSES, { store: true })).toBe(true);
    expect(translated(CHAT, RESPONSES, { store: false }).store).toBe(false);
  });

  it('adds no store field toward the other protocols', () => {
    expect(translated(CHAT, MESSAGES, {})).not.toHaveProperty('store');
    expect(translated(RESPONSES, CHAT, {})).not.toHaveProperty('store');
    expect(translated(RESPONSES, MESSAGES, {})).not.toHaveProperty('store');
  });
});

describe('structured output between the three protocols', () => {
  const chatFormat = {
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'colour_list', description: 'Three colours', schema: SCHEMA, strict: true },
    },
  };
  const responsesFormat = {
    text: { format: { type: 'json_schema', name: 'colour_list', description: 'Three colours', schema: SCHEMA, strict: true } },
  };
  const messagesFormat = { output_config: { format: { type: 'json_schema', schema: SCHEMA } } };

  it('carries a Chat Completions json_schema to Responses text.format, with its name, description and strict', () => {
    expect(translated(CHAT, RESPONSES, chatFormat).text).toEqual(responsesFormat.text);
  });

  it('carries a Responses text.format json_schema to Chat Completions response_format', () => {
    expect(translated(RESPONSES, CHAT, responsesFormat).response_format).toEqual(chatFormat.response_format);
  });

  it('carries an OpenAI json_schema to Messages output_config.format, which holds only the schema', () => {
    expect(translated(CHAT, MESSAGES, chatFormat).output_config).toEqual(messagesFormat.output_config);
    expect(translated(RESPONSES, MESSAGES, responsesFormat).output_config).toEqual(messagesFormat.output_config);
  });

  // A Messages format is a guarantee ("constrained decoding"), as OpenAI's `strict: true` is ("the model will always
  // follow the exact schema"): it goes strict wherever strict mode takes its schema.
  it('carries a Messages output_config.format to OpenAI as a strict json_schema named response, where strict mode takes the schema', () => {
    expect(translated(MESSAGES, CHAT, messagesFormat).response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'response', schema: SCHEMA, strict: true },
    });
    expect(translated(MESSAGES, RESPONSES, messagesFormat).text).toEqual({
      format: { type: 'json_schema', name: 'response', schema: SCHEMA, strict: true },
    });
  });

  it('carries a Messages output_config.format with strict unset where strict mode does not take the schema', () => {
    const optional = { ...SCHEMA, properties: { ...SCHEMA.properties, mood: { type: 'string' } } };
    const allOf = { ...SCHEMA, properties: { colours: { allOf: [{ type: 'array', items: { type: 'string' } }] } } };
    for (const schema of [optional, allOf]) {
      const fields = { output_config: { format: { type: 'json_schema', schema } } };
      expect(translated(MESSAGES, CHAT, fields).response_format).toEqual({ type: 'json_schema', json_schema: { name: 'response', schema } });
      expect(translated(MESSAGES, RESPONSES, fields).text).toEqual({ format: { type: 'json_schema', name: 'response', schema } });
    }
  });

  it('sends a strict Messages tool whose schema has allOf, which OpenAI strict mode refuses, as non-strict', () => {
    const tool = { name: 'pick', strict: true, input_schema: { ...SCHEMA, properties: { colours: { allOf: [{ type: 'array', items: { type: 'string' } }] } } } };
    const chat = translated(MESSAGES, CHAT, { tools: [tool] }) as Record<string, any>;
    expect(chat.tools[0].function.strict).toBe(false);
    const responses = translated(MESSAGES, RESPONSES, { tools: [tool] }) as Record<string, any>;
    expect(responses.tools[0].strict).toBe(false);
    const plain = translated(MESSAGES, CHAT, { tools: [{ ...tool, input_schema: SCHEMA }] }) as Record<string, any>;
    expect(plain.tools[0].function.strict).toBe(true);
  });

  it('keeps both the effort and the format in one Messages output_config', () => {
    expect(translated(CHAT, MESSAGES, { ...chatFormat, reasoning_effort: 'high' }).output_config)
      .toEqual({ effort: 'high', format: { type: 'json_schema', schema: SCHEMA } });
    expect(translated(RESPONSES, MESSAGES, { ...responsesFormat, reasoning: { effort: 'minimal' } }).output_config)
      .toEqual({ effort: 'low', format: { type: 'json_schema', schema: SCHEMA } });
  });

  it('keeps thinking disabled beside a format toward Messages', () => {
    const body = translated(CHAT, MESSAGES, { ...chatFormat, reasoning_effort: 'none' });
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.output_config).toEqual(messagesFormat.output_config);
  });

  it('carries the effort and the format of a Messages output_config to an OpenAI seller', () => {
    const fields = { output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } } };
    const chat = translated(MESSAGES, CHAT, fields);
    expect(chat.reasoning_effort).toBe('high');
    expect(chat.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'response', schema: SCHEMA, strict: true } });
    const responses = translated(MESSAGES, RESPONSES, fields);
    expect(responses.reasoning).toEqual({ effort: 'high' });
    expect(responses.text).toEqual({ format: { type: 'json_schema', name: 'response', schema: SCHEMA, strict: true } });
  });

  it('carries JSON mode (json_object) between the OpenAI protocols', () => {
    expect(translated(CHAT, RESPONSES, { response_format: { type: 'json_object' } }).text).toEqual({ format: { type: 'json_object' } });
    expect(translated(RESPONSES, CHAT, { text: { format: { type: 'json_object' } } }).response_format).toEqual({ type: 'json_object' });
  });

  it('refuses JSON mode toward Messages, which has no schema-less JSON output', () => {
    expect(refused(CHAT, MESSAGES, { response_format: { type: 'json_object' } })).toBe(true);
    expect(refused(RESPONSES, MESSAGES, { text: { format: { type: 'json_object' } } })).toBe(true);
    expect(refused(CHAT, MESSAGES, { response_format: { type: 'json_object' }, reasoning_effort: 'high' })).toBe(true);
  });

  it('sends no format for plain text or for a json_schema without a schema object', () => {
    for (const body of [
      translated(CHAT, RESPONSES, { response_format: { type: 'text' } }),
      translated(CHAT, RESPONSES, { response_format: { type: 'json_schema', json_schema: { name: 'x' } } }),
      translated(RESPONSES, CHAT, { text: { format: { type: 'text' } } }),
      translated(MESSAGES, CHAT, { output_config: { format: { type: 'json_schema' } } }),
    ]) {
      expect(body).not.toHaveProperty('text');
      expect(body).not.toHaveProperty('response_format');
    }
  });
});

describe('structured output toward a Messages seller, only as Anthropic accepts it', () => {
  /** The Messages request for a Chat Completions and a Responses client that ask for `schema`. */
  const toMessages = (schema: Record<string, unknown>, strict = true, extra: Record<string, unknown> = {}): Record<string, unknown>[] => [
    translated(CHAT, MESSAGES, { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema, strict } }, ...extra }),
    translated(RESPONSES, MESSAGES, { text: { format: { type: 'json_schema', name: 'answer', schema, strict } }, ...extra }),
  ];
  const object = (properties: Record<string, unknown>, more: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false, ...more,
  });

  /** Whether a Chat Completions and a Responses client that ask for `schema` are each refused toward Messages. */
  const refusedToMessages = (schema: Record<string, unknown>, strict = true, extra: Record<string, unknown> = {}): boolean[] => [
    refused(CHAT, MESSAGES, { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema, strict } }, ...extra }),
    refused(RESPONSES, MESSAGES, { text: { format: { type: 'json_schema', name: 'answer', schema, strict } }, ...extra }),
  ];

  it('refuses a schema with constraints Anthropic refuses, which OpenAI strict mode accepts', () => {
    const constrained = object({
      score: { type: 'number', minimum: 0, maximum: 10 },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    });
    expect(refusedToMessages(constrained, true, { reasoning_effort: 'high', reasoning: { effort: 'high' } })).toEqual([true, true]);
  });

  it('refuses a non-strict schema whose objects do not set additionalProperties to false', () => {
    const open = { type: 'object', properties: { colours: { type: 'array', items: { type: 'string' } } } };
    expect(refusedToMessages(open, false)).toEqual([true, true]);
  });

  it('refuses any schema that uses a keyword outside Anthropic\'s supported subset', () => {
    const word = { type: 'string' };
    for (const [what, schema] of [
      ['minLength', object({ word: { type: 'string', minLength: 1 } })],
      ['multipleOf', object({ n: { type: 'integer', multipleOf: 2 } })],
      ['minItems above 1', object({ list: { type: 'array', items: word, minItems: 2 } })],
      ['oneOf', object({ v: { oneOf: [word, { type: 'number' }] } })],
      ['not', object({ v: { not: word } })],
      ['anyOf beside type', object({ v: { type: 'string', anyOf: [word, { type: 'number' }] } })],
      ['allOf with conflicting types', object({ v: { allOf: [word, { type: 'number' }] } })],
      ['additionalProperties as a schema', { ...object({ word }), additionalProperties: word }],
      ['a nested object without additionalProperties false', object({ inner: { type: 'object', properties: { word } } })],
      ['an unsupported string format', object({ when: { type: 'string', format: 'iso-week' } })],
      ['an object in an enum', object({ v: { enum: [{ a: 1 }] } })],
      ['a recursive schema', object({ node: { $ref: '#/$defs/node' } }, { $defs: { node: object({ child: { $ref: '#/$defs/node' } }) } })],
      ['a reference to the root', object({ node: { $ref: '#' } })],
      ['an external reference', object({ node: { $ref: 'https://example.com/schema.json' } })],
      ['a reference to a missing definition', object({ node: { $ref: '#/$defs/missing' } })],
      ['a pattern', object({ code: { type: 'string', pattern: '^[A-Z]{3}$' } })],
    ] as const) {
      expect(refusedToMessages(schema as Record<string, unknown>), what).toEqual([true, true]);
    }
  });

  it('refuses a format beside a final assistant turn, which Anthropic takes as a prefill', () => {
    const messages = [{ role: 'user', content: 'List three colours.' }, { role: 'assistant', content: '{"colours": [' }];
    expect(refused(CHAT, MESSAGES, { messages, response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: SCHEMA, strict: true } } })).toBe(true);
    const input = [{ role: 'user', content: 'List three colours.' }, { role: 'assistant', content: '{"colours": [' }];
    expect(refused(RESPONSES, MESSAGES, { input, text: { format: { type: 'json_schema', name: 'answer', schema: SCHEMA } } })).toBe(true);
  });

  it('keeps a schema that stays inside the supported subset', () => {
    const colour = { type: 'string', enum: ['red', 'green', 'blue'], description: 'A colour' };
    const schema = object({
      colours: { type: 'array', items: { $ref: '#/$defs/colour' }, minItems: 1 },
      kind: { const: 'palette', title: 'Kind' },
      note: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'An optional note' },
      when: { type: 'string', format: 'date-time' },
      size: { type: ['integer', 'null'], default: null },
      both: { allOf: [object({ a: { type: 'string' } })] },
    }, { title: 'Palette', $defs: { colour }, definitions: { unused: { type: 'boolean' } } });
    for (const body of toMessages(schema)) {
      expect(body.output_config).toEqual({ format: { type: 'json_schema', schema } });
    }
  });
});

describe('Anthropic typed tools toward an OpenAI seller', () => {
  const custom = { name: 'lookup', description: 'Look up a word', input_schema: { type: 'object', properties: { word: { type: 'string' } } } };
  const typedCustom = { type: 'custom', name: 'define', input_schema: { type: 'object', properties: {} } };
  const serverTools = [
    { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
    { type: 'bash_20250124', name: 'bash' },
    { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' },
  ];

  it('drops typed tools and keeps custom ones for a Chat Completions seller', () => {
    const body = translated(MESSAGES, CHAT, { tools: [...serverTools, custom, typedCustom] });
    expect((body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name)).toEqual(['lookup', 'define']);
  });

  it('drops typed tools and keeps custom ones for a Responses seller', () => {
    const body = translated(MESSAGES, RESPONSES, { tools: [...serverTools, custom, typedCustom] });
    expect((body.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(['lookup', 'define']);
  });

  it('refuses a tool_choice that forces a dropped tool', () => {
    for (const to of [CHAT, RESPONSES] as const) {
      expect(refused(MESSAGES, to, { tools: [...serverTools, custom], tool_choice: { type: 'tool', name: 'web_search' } })).toBe(true);
    }
  });

  it('keeps a tool_choice that names a kept tool', () => {
    expect(translated(MESSAGES, CHAT, { tools: [...serverTools, custom], tool_choice: { type: 'tool', name: 'lookup' } }).tool_choice)
      .toEqual({ type: 'function', function: { name: 'lookup' } });
  });

  it('sends no tools and no tool_choice when every tool was typed, and refuses a forced call to one of them', () => {
    for (const to of [CHAT, RESPONSES] as const) {
      const body = translated(MESSAGES, to, { tools: serverTools, tool_choice: { type: 'auto' } });
      expect(body).not.toHaveProperty('tools');
      expect(body).not.toHaveProperty('tool_choice');
      expect(refused(MESSAGES, to, { tools: serverTools, tool_choice: { type: 'any' } })).toBe(true);
    }
  });
});

describe('request metadata', () => {
  it('copies to an OpenAI seller only string values that fit, never null', () => {
    const metadata = { trace: 'abc', count: 5, empty: null, nested: { a: 'b' }, long: 'x'.repeat(513), [`k${'y'.repeat(64)}`]: 'v' };
    expect(translated(CHAT, RESPONSES, { metadata }).metadata).toEqual({ trace: 'abc' });
    expect(translated(RESPONSES, CHAT, { metadata }).metadata).toEqual({ trace: 'abc' });
  });

  it('copies at most 16 entries to an OpenAI seller', () => {
    const metadata = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`key${i}`, `value${i}`]));
    const sent = translated(CHAT, RESPONSES, { metadata }).metadata as Record<string, string>;
    expect(Object.keys(sent)).toEqual(Array.from({ length: 16 }, (_, i) => `key${i}`));
  });

  it('sends no metadata to an OpenAI seller when nothing in it fits', () => {
    expect(translated(CHAT, RESPONSES, { metadata: { count: 5, empty: null } })).not.toHaveProperty('metadata');
    expect(translated(RESPONSES, CHAT, { metadata: { empty: null } })).not.toHaveProperty('metadata');
  });

  it('sends a Messages seller only user_id, the one field Messages metadata has', () => {
    expect(translated(CHAT, MESSAGES, { metadata: { trace: 'abc' }, user: 'user-123' }).metadata).toEqual({ user_id: 'user-123' });
    expect(translated(RESPONSES, MESSAGES, { metadata: { trace: 'abc' }, user: 'user-123' }).metadata).toEqual({ user_id: 'user-123' });
    expect(translated(CHAT, MESSAGES, { metadata: { trace: 'abc' } })).not.toHaveProperty('metadata');
  });

  it('sends a Messages seller no user_id longer than Messages takes', () => {
    expect(translated(CHAT, MESSAGES, { user: 'u'.repeat(513) })).not.toHaveProperty('metadata');
  });

  it('keeps metadata at OpenAI\'s limits: a 64-character key and a 512-character value', () => {
    const metadata = { [`k${'y'.repeat(63)}`]: 'v'.repeat(512) };
    expect(translated(CHAT, RESPONSES, { metadata }).metadata).toEqual(metadata);
    expect(translated(RESPONSES, CHAT, { metadata }).metadata).toEqual(metadata);
  });

  it('keeps a user_id of 512 characters, the most Messages takes', () => {
    expect(translated(CHAT, MESSAGES, { user: 'u'.repeat(512) }).metadata).toEqual({ user_id: 'u'.repeat(512) });
  });

  it('sends a Responses seller none of a Messages client\'s metadata', () => {
    const body = translated(MESSAGES, RESPONSES, { metadata: { user_id: 'user-123', extra: 'x' } });
    expect(body).not.toHaveProperty('metadata');
    expect(body).not.toHaveProperty('user');
  });

  it('writes no null and no Messages-only field from a Messages client to a Chat Completions seller', () => {
    const nullUser = translated(MESSAGES, CHAT, { metadata: { user_id: null } });
    expect(nullUser).not.toHaveProperty('metadata');
    expect(nullUser).not.toHaveProperty('user');
    const body = translated(MESSAGES, CHAT, { metadata: { user_id: 'user-123', extra: 'x' } });
    expect(body).not.toHaveProperty('metadata');
    expect(body.user).toBe('user-123');
    expect(body.prompt_cache_key).toBe('user-123');
  });
});

describe('a request in the seller\'s own protocol', () => {
  it('passes byte for byte, with every field this translation filters or adds', () => {
    const schema = { type: 'object', properties: { n: { type: 'number', minimum: 0 } } };
    const bodies: Array<[ServiceApiProtocol, Record<string, unknown>]> = [
      [CHAT, {
        model: 'example-model', messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: '{' }], store: true, stop: ['END'],
        metadata: { count: 5, nested: { a: 'b' } }, response_format: { type: 'json_schema', json_schema: { name: 'x', schema, strict: true } },
      }],
      [RESPONSES, {
        model: 'example-model', input: 'Hi', store: true, stop: ['END'], metadata: { long: 'x'.repeat(600) },
        text: { format: { type: 'json_schema', name: 'x', schema } },
      }],
      [MESSAGES, {
        model: 'example-model', max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }], stop_sequences: ['END'],
        metadata: { user_id: 'u', extra: 'x' }, tools: [{ type: 'web_search_20250305', name: 'web_search' }, { type: 'bash_20250124', name: 'bash' }],
        output_config: { effort: 'high', format: { type: 'json_schema', schema } },
      }],
    ];
    for (const [protocol, fields] of bodies) {
      const body = new TextEncoder().encode(JSON.stringify(fields));
      const request = { requestId: 'req-passthrough', method: 'POST', path: PATHS[protocol]!, headers: { 'content-type': 'application/json' }, body };
      const result = transformRequest(request, { from: protocol, to: protocol });
      expect(result, protocol).not.toBeNull();
      expect(result!.request, protocol).toBe(request);
      expect(result!.request.body, protocol).toBe(body);
    }
  });
});

/** The request a seller that speaks `to` receives for a whole client body in `from`. */
function translatedBody(from: ServiceApiProtocol, to: ServiceApiProtocol, body: Record<string, unknown>): Record<string, any> {
  const result = transformRequest({
    requestId: 'req-request-fields', method: 'POST', path: PATHS[from]!, headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'example-model', ...(from === MESSAGES ? { max_tokens: 1024 } : {}), ...body })),
  }, { from, to });
  expect(result).not.toBeNull();
  return JSON.parse(new TextDecoder().decode(result!.request.body)) as Record<string, any>;
}

describe('request fidelity between the three APIs', () => {
  const fn = (name: string) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });
  const rfn = (name: string) => ({ type: 'function', name, parameters: { type: 'object', properties: {} } });

  it('carries allowed_tools between the OpenAI APIs, and offers Messages only the allowed tools (AR1)', () => {
    const chat = { messages: [{ role: 'user', content: 'go' }], tools: [fn('read'), fn('write')], tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'required', tools: [{ type: 'function', function: { name: 'read' } }] } } };
    const responses = translatedBody(CHAT, RESPONSES, chat);
    expect(responses.tool_choice).toEqual({ type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'read' }] });
    const messages = translatedBody(CHAT, MESSAGES, chat);
    expect(messages.tools.map((tool: { name: string }) => tool.name)).toEqual(['read']);
    expect(messages.tool_choice).toEqual({ type: 'any' });
    const back = translatedBody(RESPONSES, CHAT, { input: 'go', tools: [rfn('read'), rfn('write')], tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'write' }] } });
    expect(back.tool_choice).toEqual({ type: 'allowed_tools', allowed_tools: { mode: 'auto', tools: [{ type: 'function', function: { name: 'write' } }] } });
  });

  it('carries moderation and safety_identifier between the OpenAI APIs, and a Messages user_id as safety_identifier (AR3)', () => {
    const moderation = { model: 'omni-moderation-latest' };
    expect(translatedBody(CHAT, RESPONSES, { messages: [{ role: 'user', content: 'x' }], moderation, safety_identifier: 'u1' })).toMatchObject({ moderation, safety_identifier: 'u1' });
    expect(translatedBody(RESPONSES, CHAT, { input: 'x', moderation, safety_identifier: 'u1' })).toMatchObject({ moderation, safety_identifier: 'u1' });
    expect(translatedBody(MESSAGES, RESPONSES, { messages: [{ role: 'user', content: 'x' }], metadata: { user_id: 'u2' } })).toMatchObject({ safety_identifier: 'u2', prompt_cache_key: 'u2' });
    expect(translatedBody(RESPONSES, MESSAGES, { input: 'x', safety_identifier: 'u3' }).metadata).toEqual({ user_id: 'u3' });
  });

  it('carries strict and gives Messages an object schema (AR11)', () => {
    const chat = translatedBody(RESPONSES, CHAT, { input: 'x', tools: [{ type: 'function', name: 'f', strict: true, parameters: { type: 'object', properties: {}, additionalProperties: false } }] });
    expect(chat.tools[0].function.strict).toBe(true);
    const messages = translatedBody(CHAT, MESSAGES, { messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f', strict: true, parameters: { properties: {}, additionalProperties: false } } }] });
    expect(messages.tools[0]).toMatchObject({ strict: true, input_schema: { type: 'object', properties: {}, additionalProperties: false } });
    // Anthropic's strict tools need `additionalProperties: false` on every object, so a schema without it goes as a plain tool.
    const open = translatedBody(CHAT, MESSAGES, { messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f', strict: true, parameters: {} } }] });
    expect(open.tools[0]).toEqual({ name: 'f', input_schema: { type: 'object' } });
  });

  it('translates the legacy functions, function_call and function role (AR12)', () => {
    const body = translatedBody(CHAT, RESPONSES, {
      messages: [
        { role: 'user', content: 'weather?' },
        { role: 'assistant', content: null, function_call: { name: 'weather', arguments: '{"city":"Oslo"}' } },
        { role: 'function', name: 'weather', content: 'cold' },
      ],
      functions: [{ name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
      function_call: { name: 'weather' },
    });
    expect(body.tools.map((tool: { name: string }) => tool.name)).toEqual(['weather']);
    expect(body.tool_choice).toEqual({ type: 'function', name: 'weather' });
    const call = body.input.find((item: { type: string }) => item.type === 'function_call');
    const output = body.input.find((item: { type: string }) => item.type === 'function_call_output');
    expect(call).toMatchObject({ name: 'weather', arguments: '{"city":"Oslo"}' });
    expect(output).toMatchObject({ call_id: call.call_id, output: 'cold' });
  });

  it('marks a tool result that is an error, and keeps a search result\'s source (AR13)', () => {
    const body = translatedBody(MESSAGES, CHAT, {
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'f', input: {} }] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'boom' },
          { type: 'search_result', source: 'https://example.com/a', title: 'A', content: [{ type: 'text', text: 'Fact.' }] },
        ] },
      ],
    });
    const tool = body.messages.find((m: { role: string }) => m.role === 'tool');
    expect(tool.content).toMatch(/error/i);
    expect(tool.content).toContain('boom');
    expect(JSON.stringify(body.messages)).toContain('https://example.com/a');
  });

  it('names the call each tool result image belongs to (AR14)', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } };
    const body = translatedBody(MESSAGES, CHAT, {
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'shot', input: {} }, { type: 'tool_use', id: 'toolu_2', name: 'shot', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [image] }, { type: 'tool_result', tool_use_id: 'toolu_2', content: [image] }] },
      ],
    });
    const user = body.messages.at(-1);
    const texts = user.content.filter((part: { type: string }) => part.type === 'text').map((part: { text: string }) => part.text).join(' ');
    expect(texts).toContain('toolu_1');
    expect(texts).toContain('toolu_2');
  });

  it('pairs a name-only function_call_output with its call (AR15a)', () => {
    const body = translatedBody(RESPONSES, CHAT, { input: [
      { role: 'user', content: 'go' },
      { type: 'function_call', call_id: 'call_7', name: 'f', arguments: '{}' },
      { type: 'function_call_output', name: 'f', output: 'done' },
    ] });
    expect(body.messages.find((m: { role: string }) => m.role === 'tool').tool_call_id).toBe('call_7');
  });

  it('keeps refusals in the history (AR16)', () => {
    const chat = translatedBody(CHAT, MESSAGES, { messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, refusal: 'I cannot.' }, { role: 'user', content: 'ok' }] });
    expect(JSON.stringify(chat.messages)).toContain('I cannot.');
    const responses = translatedBody(RESPONSES, CHAT, { input: [{ role: 'user', content: 'x' }, { role: 'assistant', content: [{ type: 'refusal', refusal: 'No way.' }] }, { role: 'user', content: 'ok' }] });
    expect(JSON.stringify(responses.messages)).toContain('No way.');
  });

  it('joins one assistant answer\'s parts with nothing between, and puts no image in assistant Chat content (AR17, AR18)', () => {
    const body = translatedBody(RESPONSES, CHAT, { input: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Hel' }, { type: 'output_text', text: 'lo' }, { type: 'input_image', image_url: 'https://example.com/a.png' }] },
      { role: 'user', content: 'y' },
    ] });
    expect(body.messages[1]).toMatchObject({ role: 'assistant', content: 'Hello' });
  });

  it('gives Messages a user turn for a Responses request that holds only instructions (AR22c)', () => {
    const body = translatedBody(RESPONSES, MESSAGES, { instructions: 'Say hi.' });
    expect(body.messages.length).toBeGreaterThan(0);
    expect(body.messages[0].role).toBe('user');
  });

  it('carries verbosity, service_tier and log probabilities between the OpenAI APIs (AR29a, AR28a)', () => {
    const responses = translatedBody(CHAT, RESPONSES, { messages: [{ role: 'user', content: 'x' }], verbosity: 'low', service_tier: 'flex', logprobs: true, top_logprobs: 2 });
    expect(responses).toMatchObject({ text: { verbosity: 'low' }, service_tier: 'flex', top_logprobs: 2, include: ['message.output_text.logprobs'] });
    const chat = translatedBody(RESPONSES, CHAT, { input: 'x', text: { verbosity: 'high' }, service_tier: 'priority', include: ['message.output_text.logprobs'], top_logprobs: 3 });
    expect(chat).toMatchObject({ verbosity: 'high', service_tier: 'priority', logprobs: true, top_logprobs: 3 });
  });

  it('counts metadata lengths in characters, and reads a data URL with parameters (AR39, FA13a)', () => {
    const emoji = '😀'.repeat(64);
    expect(translatedBody(RESPONSES, CHAT, { input: 'x', metadata: { [emoji]: 'v' } }).metadata).toEqual({ [emoji]: 'v' });
    const body = translatedBody(CHAT, MESSAGES, { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;name=a.png;base64,iVBOR' } }] }] });
    expect(body.messages[0].content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } });
  });
});

describe('log probabilities toward a Chat Completions seller', () => {
  it('sends top_logprobs only with logprobs, which Chat requires beside it', () => {
    const without = translatedBody(RESPONSES, CHAT, { input: 'x', top_logprobs: 3 });
    expect(without).not.toHaveProperty('top_logprobs');
    expect(without).not.toHaveProperty('logprobs');
    const asked = translatedBody(RESPONSES, CHAT, { input: 'x', top_logprobs: 3, include: ['message.output_text.logprobs'] });
    expect(asked).toMatchObject({ logprobs: true, top_logprobs: 3 });
  });
});

describe('a Messages user_id as an OpenAI safety_identifier', () => {
  const OPENAI_SAFETY_IDENTIFIER_MAX = 128;

  it('sends no safety_identifier longer than the OpenAI APIs take', () => {
    const userId = `user_${'a'.repeat(64)}_account_${'b'.repeat(36)}_session_${'c'.repeat(36)}`;
    expect(userId.length).toBeGreaterThan(OPENAI_SAFETY_IDENTIFIER_MAX);
    for (const to of [CHAT, RESPONSES] as const) {
      const body = translatedBody(MESSAGES, to, { messages: [{ role: 'user', content: 'x' }], metadata: { user_id: userId } });
      const identifier = body.safety_identifier as string | undefined;
      expect(identifier === undefined || identifier.length <= OPENAI_SAFETY_IDENTIFIER_MAX, to).toBe(true);
    }
  });

  it('carries a user_id of 128 characters or fewer as it is', () => {
    const userId = 'u'.repeat(OPENAI_SAFETY_IDENTIFIER_MAX);
    for (const to of [CHAT, RESPONSES] as const) {
      const body = translatedBody(MESSAGES, to, { messages: [{ role: 'user', content: 'x' }], metadata: { user_id: userId } });
      expect(body.safety_identifier, to).toBe(userId);
    }
  });
});

describe('function strictness toward a Responses seller', () => {
  const parameters = { type: 'object', properties: { city: { type: 'string' } } };

  it('sends strict false for a Chat function or a Messages tool that left strict unset, as both are non-strict by default', () => {
    const fromChat = translatedBody(CHAT, RESPONSES, { messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f', parameters } }] });
    expect(fromChat.tools[0]).toMatchObject({ type: 'function', name: 'f', strict: false });
    const fromMessages = translatedBody(MESSAGES, RESPONSES, { messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'f', input_schema: parameters }] });
    expect(fromMessages.tools[0]).toMatchObject({ type: 'function', name: 'f', strict: false });
  });

  it('keeps a strict true the client set', () => {
    const strictParameters = { ...parameters, required: ['city'], additionalProperties: false };
    const fromChat = translatedBody(CHAT, RESPONSES, { messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f', strict: true, parameters: strictParameters } }] });
    expect(fromChat.tools[0].strict).toBe(true);
    const fromMessages = translatedBody(MESSAGES, RESPONSES, { messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'f', strict: true, input_schema: strictParameters }] });
    expect(fromMessages.tools[0].strict).toBe(true);
  });

  it('leaves a Responses request to a Responses seller as the client sent it', () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: 'example-model', input: 'x', tools: [{ type: 'function', name: 'f', parameters }] }));
    const request = { requestId: 'req-strict', method: 'POST', path: PATHS[RESPONSES]!, headers: { 'content-type': 'application/json' }, body };
    const result = transformRequest(request, { from: RESPONSES, to: RESPONSES });
    expect(result!.request.body).toBe(body);
  });
});

describe('a Responses function that leaves strict out, toward a Chat Completions or Messages seller', () => {
  // Responses "attempts to use strict validation when the schema is compatible" when `strict` is omitted (the
  // function calling guide: every object sets `additionalProperties: false` and requires all its properties).
  const compatible = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false };
  const tool = (parameters: Record<string, unknown>, strict?: boolean) => ({ type: 'function', name: 'weather', parameters, ...(strict !== undefined ? { strict } : {}) });
  const sent = (parameters: Record<string, unknown>, strict?: boolean) => ({
    chat: translatedBody(RESPONSES, CHAT, { input: 'x', tools: [tool(parameters, strict)] }).tools[0].function,
    messages: translatedBody(RESPONSES, MESSAGES, { input: 'x', tools: [tool(parameters, strict)] }).tools[0],
  });

  it('stays strict where its schema is compatible with strict mode', () => {
    const { chat, messages } = sent(compatible);
    expect(chat.strict).toBe(true);
    expect(messages.strict).toBe(true);
  });

  it('stays non-strict where its schema is not compatible with strict mode', () => {
    const optional = sent({ ...compatible, required: [] });
    expect(optional.chat).not.toHaveProperty('strict');
    expect(optional.messages).not.toHaveProperty('strict');
    const open = sent({ type: 'object', properties: { city: { type: 'string' } }, required: ['city'] });
    expect(open.chat).not.toHaveProperty('strict');
    expect(open.messages).not.toHaveProperty('strict');
    // A nested object must close too, and strict mode takes no `allOf`.
    const nestedOpen = sent({ ...compatible, properties: { where: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }, required: ['where'] });
    expect(nestedOpen.chat).not.toHaveProperty('strict');
    const allOf = sent({ ...compatible, properties: { city: { allOf: [{ type: 'string' }] } } });
    expect(allOf.chat).not.toHaveProperty('strict');
  });

  it('keeps an explicit strict false', () => {
    const { chat, messages } = sent(compatible, false);
    expect(chat.strict).toBe(false);
    expect(messages.strict).toBe(false);
  });
});

describe('the deprecated Messages output_format', () => {
  it('carries output_format as output_config.format is carried, and output_config.format wins over it', () => {
    const control = { messages: [{ role: 'user', content: 'x' }], output_config: { format: { type: 'json_schema', schema: SCHEMA } } };
    const deprecated = { messages: [{ role: 'user', content: 'x' }], output_format: { type: 'json_schema', schema: SCHEMA } };
    expect(translatedBody(MESSAGES, CHAT, deprecated).response_format).toEqual(translatedBody(MESSAGES, CHAT, control).response_format);
    expect(translatedBody(MESSAGES, CHAT, deprecated).response_format).toBeDefined();
    expect(translatedBody(MESSAGES, RESPONSES, deprecated).text?.format).toEqual(translatedBody(MESSAGES, RESPONSES, control).text.format);
    const other = { type: 'object', properties: { other: { type: 'string' } }, required: ['other'], additionalProperties: false };
    const both = { ...control, output_format: { type: 'json_schema', schema: other } };
    expect(translatedBody(MESSAGES, CHAT, both).response_format.json_schema.schema).toEqual(SCHEMA);
    expect(translatedBody(MESSAGES, RESPONSES, both).text.format.schema).toEqual(SCHEMA);
  });
});

describe('the service tier toward a Chat Completions seller', () => {
  it('does not send the Responses-only ultrafast service tier to Chat Completions', () => {
    const chat = translatedBody(RESPONSES, CHAT, { input: 'x', service_tier: 'ultrafast' });
    expect(chat).not.toHaveProperty('service_tier');
    // Every tier Chat Completions names still goes through as the client wrote it.
    for (const tier of ['auto', 'default', 'flex', 'scale', 'priority', 'fast']) {
      expect(translatedBody(RESPONSES, CHAT, { input: 'x', service_tier: tier }).service_tier).toBe(tier);
    }
    // A Responses seller takes it.
    expect(translatedBody(CHAT, RESPONSES, { messages: [{ role: 'user', content: 'x' }], service_tier: 'fast' }).service_tier).toBe('fast');
  });
});

describe('prompt-cache breakpoints and options', () => {
  const breakpoint = { mode: 'explicit' };
  const longBreakpoint = { mode: 'explicit', ttl: '12h' };
  const cacheFields = { prompt_cache_options: { mode: 'explicit', ttl: '30m' }, prompt_cache_retention: '24h' };

  it('keeps prompt-cache breakpoints, prompt_cache_options and prompt_cache_retention between Chat Completions and Responses', () => {
    const responses = translatedBody(CHAT, RESPONSES, {
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are a careful assistant.', prompt_cache_breakpoint: breakpoint }] },
        { role: 'user', content: [{ type: 'text', text: 'Here is the manual.', prompt_cache_breakpoint: longBreakpoint }, { type: 'text', text: 'What does it say?' }] },
      ],
      ...cacheFields,
    });
    // Top-level instructions take no breakpoint, so the system prompt that carries one is a developer message.
    expect(responses).not.toHaveProperty('instructions');
    expect(responses.input).toEqual([
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are a careful assistant.', prompt_cache_breakpoint: breakpoint }] },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Here is the manual.', prompt_cache_breakpoint: longBreakpoint },
          { type: 'input_text', text: 'What does it say?' },
        ],
      },
    ]);
    expect(responses).toMatchObject(cacheFields);

    const chat = translatedBody(RESPONSES, CHAT, {
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'You are a careful assistant.', prompt_cache_breakpoint: breakpoint }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Here is the manual.', prompt_cache_breakpoint: longBreakpoint }, { type: 'input_text', text: 'What does it say?' }] },
      ],
      ...cacheFields,
    });
    expect(chat.messages).toEqual([
      { role: 'system', content: [{ type: 'text', text: 'You are a careful assistant.', prompt_cache_breakpoint: breakpoint }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Here is the manual.', prompt_cache_breakpoint: longBreakpoint },
          { type: 'text', text: 'What does it say?' },
        ],
      },
    ]);
    expect(chat).toMatchObject(cacheFields);
  });

  it('sends a request without breakpoints as before: its instructions top-level and its text as one string', () => {
    const responses = translatedBody(CHAT, RESPONSES, { messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi' }] });
    expect(responses.instructions).toBe('Be brief.');
    const chat = translatedBody(RESPONSES, CHAT, { instructions: 'Be brief.', input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }] });
    expect(chat.messages).toEqual([{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi' }]);
  });

  const system = 'You are a careful assistant who reads the manual first. '.repeat(100);
  const manual = 'The manual explains every switch of the machine in detail. '.repeat(100);

  it('an OpenAI request in explicit cache mode with no breakpoints writes no cache_control to Messages', () => {
    const fromChat = { messages: [{ role: 'system', content: system }, { role: 'user', content: manual }], prompt_cache_options: { mode: 'explicit' } };
    const fromResponses = { instructions: system, input: manual, prompt_cache_options: { mode: 'explicit' } };
    expect(system.length + manual.length).toBeGreaterThan(7_000);
    for (const [from, body] of [[CHAT, fromChat], [RESPONSES, fromResponses]] as const) {
      const messages = translatedBody(from, MESSAGES, body);
      expect(JSON.stringify(messages)).not.toContain('cache_control');
      // The same request in the default implicit mode still gets the breakpoints the seller caches by.
      const { prompt_cache_options: _options, ...implicit } = body;
      expect(JSON.stringify(translatedBody(from, MESSAGES, implicit))).toContain('cache_control');
    }
  });

  it('an OpenAI request\'s explicit breakpoints become cache_control on the same Messages blocks', () => {
    const shortSystem = 'You are a careful assistant who reads the manual first. '.repeat(10);
    const shortManual = 'The manual explains every switch of the machine in detail. '.repeat(80);
    expect(shortSystem.length + shortManual.length).toBeLessThan(6_000);
    const fromChat = (text: string, options?: Record<string, unknown>) => ({
      messages: [
        { role: 'system', content: [{ type: 'text', text: shortSystem, prompt_cache_breakpoint: breakpoint }] },
        { role: 'user', content: [{ type: 'text', text, prompt_cache_breakpoint: { mode: 'explicit', ttl: '30m' } }, { type: 'text', text: 'What does it say?' }] },
      ],
      ...(options ? { prompt_cache_options: options } : {}),
    });
    const fromResponses = (text: string, options?: Record<string, unknown>) => ({
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: shortSystem, prompt_cache_breakpoint: breakpoint }] },
        { role: 'user', content: [{ type: 'input_text', text, prompt_cache_breakpoint: { mode: 'explicit', ttl: '30m' } }, { type: 'input_text', text: 'What does it say?' }] },
      ],
      ...(options ? { prompt_cache_options: options } : {}),
    });
    for (const [from, body] of [[CHAT, fromChat], [RESPONSES, fromResponses]] as const) {
      const messages = translatedBody(from, MESSAGES, body(shortManual, { mode: 'explicit' }));
      // A 30m or 12h lifetime is longer than Messages' default five minutes, so it asks for Messages' 1h; and a
      // longer lifetime must come first in Messages, so the system prompt's breakpoint before it gets 1h too.
      expect(messages.system).toEqual([{ type: 'text', text: shortSystem, cache_control: { type: 'ephemeral', ttl: '1h' } }]);
      expect(messages.messages).toEqual([{
        role: 'user',
        content: [
          { type: 'text', text: shortManual, cache_control: { type: 'ephemeral', ttl: '1h' } },
          { type: 'text', text: 'What does it say?' },
        ],
      }]);
      expect(messages).not.toHaveProperty('prompt_cache_options');
      // The same request in the default implicit mode keeps them.
      const implicit = translatedBody(from, MESSAGES, body(shortManual));
      expect(implicit.system).toEqual(messages.system);
      expect(implicit.messages).toEqual(messages.messages);

      // In implicit mode a prompt long enough to cache gets the turn that ends it cached too, where OpenAI places
      // its implicit breakpoint.
      const long = translatedBody(from, MESSAGES, body(manual));
      expect(long.messages[0].content[1]).toEqual({ type: 'text', text: 'What does it say?', cache_control: { type: 'ephemeral' } });
    }
  });

  it('writes at most the latest four explicit breakpoints to Messages, as OpenAI does', () => {
    const turns = Array.from({ length: 6 }, (_, i) => [
      { role: 'user', content: [{ type: 'text', text: `Question ${i}`, prompt_cache_breakpoint: breakpoint }] },
      { role: 'assistant', content: `Answer ${i}` },
    ]).flat();
    const messages = translatedBody(CHAT, MESSAGES, { messages: [...turns, { role: 'user', content: 'Last' }], prompt_cache_options: { mode: 'explicit' } });
    const marked = messages.messages.flatMap((message: { content: Array<Record<string, unknown>> }) => message.content.filter((block) => block.cache_control !== undefined).map((block) => block.text));
    expect(marked).toEqual(['Question 2', 'Question 3', 'Question 4', 'Question 5']);
  });
});

describe('strict tools between the APIs, as each API takes them', () => {
  const supported = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false };
  const chatTool = (name: string, parameters: Record<string, unknown>) => ({ type: 'function', function: { name, strict: true, parameters } });
  const responsesTool = (name: string, parameters: Record<string, unknown>) => ({ type: 'function', name, strict: true, parameters });

  it('sends a strict tool to Messages as strict only when Anthropic accepts its schema and the request stays within the strict-tool limits', () => {
    // Numerical and string constraints are outside the schema subset Anthropic's strict tools take.
    const constrained = {
      type: 'object',
      properties: { days: { type: 'integer', minimum: 1, maximum: 14 }, city: { type: 'string', pattern: '^[A-Z]' } },
      required: ['days', 'city'],
      additionalProperties: false,
    };
    for (const [from, body] of [
      [CHAT, { messages: [{ role: 'user', content: 'x' }], tools: [chatTool('forecast', constrained), chatTool('weather', supported)] }],
      [RESPONSES, { input: 'x', tools: [responsesTool('forecast', constrained), responsesTool('weather', supported)] }],
    ] as const) {
      const messages = translatedBody(from, MESSAGES, body);
      expect(messages.tools[0].name).toBe('forecast');
      expect(messages.tools[0]).not.toHaveProperty('strict');
      expect(messages.tools[0].input_schema).toEqual(constrained);
      expect(messages.tools[1]).toMatchObject({ name: 'weather', strict: true });
    }

    // At most 20 strict tools a request: the ones past the limit go as plain tools.
    const many = Array.from({ length: 21 }, (_, i) => chatTool(`tool_${i}`, supported));
    const tools = translatedBody(CHAT, MESSAGES, { messages: [{ role: 'user', content: 'x' }], tools: many }).tools;
    expect(tools.filter((tool: Record<string, unknown>) => tool.strict === true)).toHaveLength(20);
    expect(tools[20]).not.toHaveProperty('strict');

    // At most 24 optional parameters across the strict schemas.
    const optional = (count: number) => ({
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { type: 'string' }])),
      additionalProperties: false,
    });
    const optionalTools = translatedBody(CHAT, MESSAGES, { messages: [{ role: 'user', content: 'x' }], tools: [chatTool('a', optional(20)), chatTool('b', optional(5))] }).tools;
    expect(optionalTools[0]).toMatchObject({ name: 'a', strict: true });
    expect(optionalTools[1]).not.toHaveProperty('strict');

    // At most 16 parameters with union types across the strict schemas.
    const unions = (count: number) => ({
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`u${i}`, { type: ['string', 'null'] }])),
      required: Array.from({ length: count }, (_, i) => `u${i}`),
      additionalProperties: false,
    });
    const unionTools = translatedBody(CHAT, MESSAGES, { messages: [{ role: 'user', content: 'x' }], tools: [chatTool('a', unions(10)), chatTool('b', unions(7))] }).tools;
    expect(unionTools[0]).toMatchObject({ name: 'a', strict: true });
    expect(unionTools[1]).not.toHaveProperty('strict');
  });

  it('a Messages strict tool with optional properties is sent to Chat Completions and Responses with strict false', () => {
    const optionalUnit = { type: 'object', properties: { city: { type: 'string' }, unit: { type: 'string', enum: ['c', 'f'] } }, required: ['city'], additionalProperties: false };
    const body = { messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'weather', strict: true, input_schema: optionalUnit }, { name: 'time', strict: true, input_schema: supported }] };
    const chat = translatedBody(MESSAGES, CHAT, body);
    expect(chat.tools[0].function.strict).toBe(false);
    expect(chat.tools[0].function.parameters).toEqual(optionalUnit);
    expect(chat.tools[1].function.strict).toBe(true);
    const responses = translatedBody(MESSAGES, RESPONSES, body);
    expect(responses.tools[0].strict === false).toBe(true);
    expect(responses.tools[1].strict).toBe(true);
  });
});
