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

  it('carries a Messages output_config.format to OpenAI as a json_schema named response, with strict unset', () => {
    expect(translated(MESSAGES, CHAT, messagesFormat).response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'response', schema: SCHEMA },
    });
    expect(translated(MESSAGES, RESPONSES, messagesFormat).text).toEqual({
      format: { type: 'json_schema', name: 'response', schema: SCHEMA },
    });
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
    expect(chat.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'response', schema: SCHEMA } });
    const responses = translated(MESSAGES, RESPONSES, fields);
    expect(responses.reasoning).toEqual({ effort: 'high' });
    expect(responses.text).toEqual({ format: { type: 'json_schema', name: 'response', schema: SCHEMA } });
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
