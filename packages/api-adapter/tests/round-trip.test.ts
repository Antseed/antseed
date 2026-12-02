import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { answerFromSse } from '../src/sse-answer.js';
import { DEFAULT_ANTHROPIC_MAX_TOKENS } from '../src/canonical.js';
import type { ServiceApiProtocol } from '../src/types.js';

/**
 * Round trips: a request, an answer or a stream goes from one API to another and back (or is compared with
 * the buffered translation), and what it means must survive, except for what ALLOWED_LOSS lists.
 */

type Api = 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages';
const APIS: Api[] = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];
const PAIRS: Array<[Api, Api]> = APIS.flatMap((a) => APIS.filter((b) => b !== a).map((b) => [a, b] as [Api, Api]));
const SHORT: Record<Api, string> = { 'openai-chat-completions': 'chat', 'openai-responses': 'responses', 'anthropic-messages': 'messages' };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Gen {
  private readonly next: () => number;
  constructor(seed: number) { this.next = mulberry32(seed); }
  int(lo: number, hi: number): number { return lo + Math.floor(this.next() * (hi - lo + 1)); }
  bool(p = 0.5): boolean { return this.next() < p; }
  pick<T>(items: readonly T[]): T { return items[this.int(0, items.length - 1)]!; }
  word(): string { return this.pick(['alpha', 'beta', 'gamma', 'delta', 'ünïcode', '日本', 'quote"d', 'line\nbreak', 'emoji 🚀', 'x']); }
  text(): string { return Array.from({ length: this.int(1, 6) }, () => this.word()).join(' '); }
}

// ---------------------------------------------------------------------------------------------------------------
// An abstract scenario, rendered by hand into each API's own request form.

interface Call { id: string; name: string; args: Record<string, unknown> }
type UserPart = { text: string } | { image: string };
type Turn =
  | { role: 'user'; parts: UserPart[] }
  | { role: 'assistant'; text?: string; calls: Call[] }
  | { role: 'tool'; results: Array<{ id: string; output: string }> };

interface Scenario {
  system?: string;
  turns: Turn[];
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  parallel?: boolean;
  format?: { name: string; schema: Record<string, unknown> };
  stop?: string[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  metadata?: Record<string, string>;
  user?: string;
}

const IMAGE_URLS = ['https://example.com/a.png', 'data:image/png;base64,iVBORw0KGgo=', 'data:image/jpeg;base64,/9j/4AAQ'];
const TOOL_NAMES = ['get_weather', 'read_file', 'search', 'run'];

/**
 * A valid request scenario. `withStop`: Responses has no stop sequences and the adapter refuses a request that
 * sets one rather than drop it (untranslatableRequest), so a round trip through Responses gets none.
 */
function scenario(g: Gen, withStop = true): Scenario {
  const tools = g.bool(0.6)
    ? TOOL_NAMES.slice(0, g.int(1, TOOL_NAMES.length)).map((name) => ({
      name,
      description: g.text(),
      parameters: { type: 'object', properties: { q: { type: 'string' }, n: { type: 'integer' } }, required: ['q'] },
    }))
    : [];
  const turns: Turn[] = [];
  let ids = 0;
  const rounds = g.int(1, 3);
  for (let r = 0; r < rounds; r++) {
    const parts: UserPart[] = [{ text: g.text() }];
    if (g.bool(0.3)) parts.push({ image: g.pick(IMAGE_URLS) });
    if (g.bool(0.15)) parts.push({ text: g.text() });
    turns.push({ role: 'user', parts });
    const last = r === rounds - 1;
    if (tools.length > 0 && g.bool(0.6)) {
      const calls = Array.from({ length: g.int(1, 3) }, () => ({
        id: `call_${ids++}`,
        name: g.pick(tools).name,
        args: g.bool(0.8) ? { q: g.text(), n: g.int(0, 99) } : {},
      }));
      turns.push({ role: 'assistant', ...(g.bool(0.5) ? { text: g.text() } : {}), calls });
      turns.push({ role: 'tool', results: calls.map((c) => ({ id: c.id, output: g.text() })) });
      if (last) break;
      turns.push({ role: 'assistant', text: g.text(), calls: [] });
    } else if (!last) {
      turns.push({ role: 'assistant', text: g.text(), calls: [] });
    }
  }
  const s: Scenario = { turns, tools };
  if (g.bool(0.6)) s.system = g.text();
  if (tools.length > 0 && g.bool(0.7)) {
    const k = g.int(0, 3);
    s.toolChoice = k === 0 ? 'auto' : k === 1 ? 'none' : k === 2 ? 'required' : { name: g.pick(tools).name };
  }
  if (tools.length > 0 && g.bool(0.3)) s.parallel = false;
  if (g.bool(0.25)) {
    s.format = {
      name: 'answer',
      schema: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'], additionalProperties: false },
    };
  }
  if (withStop && g.bool(0.3)) s.stop = Array.from({ length: g.int(1, 3) }, () => g.pick(['END', '###', '\n\n', 'Stop']));
  if (g.bool(0.7)) s.maxTokens = g.int(16, 4096);
  // 0 to 1: Messages' range, which the adapter refuses to widen.
  if (g.bool(0.5)) s.temperature = g.int(0, 10) / 10;
  if (g.bool(0.3)) s.topP = g.int(1, 10) / 10;
  if (g.bool(0.3)) s.metadata = { trace: g.pick(['a', 'b']), team: 'x' };
  if (g.bool(0.3)) s.user = `user-${g.int(1, 999)}`;
  return s;
}

function renderChat(s: Scenario): Record<string, unknown> {
  const messages: unknown[] = [];
  if (s.system !== undefined) messages.push({ role: 'system', content: s.system });
  for (const t of s.turns) {
    if (t.role === 'user') {
      messages.push({
        role: 'user',
        content: t.parts.length === 1 && 'text' in t.parts[0]!
          ? t.parts[0].text
          : t.parts.map((p) => ('text' in p ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: p.image } })),
      });
    } else if (t.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: t.text ?? null,
        ...(t.calls.length > 0 ? {
          tool_calls: t.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })),
        } : {}),
      });
    } else {
      for (const r of t.results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.output });
    }
  }
  const body: Record<string, unknown> = { model: 'example-model', messages, stream: false };
  if (s.tools.length > 0) body.tools = s.tools.map((t) => ({ type: 'function', function: t }));
  if (s.toolChoice !== undefined) body.tool_choice = typeof s.toolChoice === 'string' ? s.toolChoice : { type: 'function', function: { name: s.toolChoice.name } };
  if (s.parallel !== undefined) body.parallel_tool_calls = s.parallel;
  if (s.format) body.response_format = { type: 'json_schema', json_schema: { name: s.format.name, schema: s.format.schema, strict: true } };
  if (s.stop) body.stop = s.stop;
  if (s.maxTokens !== undefined) body.max_completion_tokens = s.maxTokens;
  if (s.temperature !== undefined) body.temperature = s.temperature;
  if (s.topP !== undefined) body.top_p = s.topP;
  if (s.metadata) body.metadata = s.metadata;
  if (s.user) body.user = s.user;
  return body;
}

function renderResponses(s: Scenario): Record<string, unknown> {
  const input: unknown[] = [];
  for (const t of s.turns) {
    if (t.role === 'user') {
      input.push({
        role: 'user',
        content: t.parts.length === 1 && 'text' in t.parts[0]!
          ? t.parts[0].text
          : t.parts.map((p) => ('text' in p ? { type: 'input_text', text: p.text } : { type: 'input_image', image_url: p.image, detail: 'auto' })),
      });
    } else if (t.role === 'assistant') {
      if (t.text !== undefined) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t.text }] });
      for (const c of t.calls) input.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) });
    } else {
      for (const r of t.results) input.push({ type: 'function_call_output', call_id: r.id, output: r.output });
    }
  }
  const body: Record<string, unknown> = { model: 'example-model', input, stream: false };
  if (s.system !== undefined) body.instructions = s.system;
  if (s.tools.length > 0) body.tools = s.tools.map((t) => ({ type: 'function', ...t }));
  if (s.toolChoice !== undefined) body.tool_choice = typeof s.toolChoice === 'string' ? s.toolChoice : { type: 'function', name: s.toolChoice.name };
  if (s.parallel !== undefined) body.parallel_tool_calls = s.parallel;
  if (s.format) body.text = { format: { type: 'json_schema', name: s.format.name, schema: s.format.schema, strict: true } };
  if (s.maxTokens !== undefined) body.max_output_tokens = s.maxTokens;
  if (s.temperature !== undefined) body.temperature = s.temperature;
  if (s.topP !== undefined) body.top_p = s.topP;
  if (s.metadata) body.metadata = s.metadata;
  if (s.user) body.user = s.user;
  return body;
}

function messagesImage(url: string): Record<string, unknown> {
  const m = /^data:([^;]+);base64,(.*)$/.exec(url);
  return m ? { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } } : { type: 'image', source: { type: 'url', url } };
}

function renderMessages(s: Scenario): Record<string, unknown> {
  const messages: Array<{ role: string; content: unknown }> = [];
  for (const t of s.turns) {
    if (t.role === 'user') {
      const content = t.parts.length === 1 && 'text' in t.parts[0]!
        ? t.parts[0].text
        : t.parts.map((p) => ('text' in p ? { type: 'text', text: p.text } : messagesImage(p.image)));
      messages.push({ role: 'user', content });
    } else if (t.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: [
          ...(t.text !== undefined ? [{ type: 'text', text: t.text }] : []),
          ...t.calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args })),
        ],
      });
    } else {
      messages.push({ role: 'user', content: t.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.output })) });
    }
  }
  const body: Record<string, unknown> = { model: 'example-model', messages, stream: false, max_tokens: s.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS };
  if (s.system !== undefined) body.system = s.system;
  if (s.tools.length > 0) body.tools = s.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  if (s.toolChoice !== undefined || s.parallel === false) {
    const c = s.toolChoice;
    body.tool_choice = {
      ...(c === undefined || c === 'auto' ? { type: 'auto' } : c === 'none' ? { type: 'none' } : c === 'required' ? { type: 'any' } : { type: 'tool', name: c.name }),
      ...(s.parallel === false && c !== 'none' ? { disable_parallel_tool_use: true } : {}),
    };
  }
  if (s.format) body.output_config = { format: { type: 'json_schema', schema: s.format.schema } };
  if (s.stop) body.stop_sequences = s.stop;
  if (s.temperature !== undefined) body.temperature = s.temperature;
  if (s.topP !== undefined) body.top_p = s.topP;
  if (s.user) body.metadata = { user_id: s.user };
  return body;
}

const RENDER: Record<Api, (s: Scenario) => Record<string, unknown>> = {
  'openai-chat-completions': renderChat,
  'openai-responses': renderResponses,
  'anthropic-messages': renderMessages,
};

// ---------------------------------------------------------------------------------------------------------------
// The meaning of a request, read from a body of its own API. Representation choices are normalized here:
// a string or one text part, null or absent, consecutive messages of one role, cache markers, call ids
// (renamed by order of first use).

type Part =
  | { t: 'text'; text: string }
  | { t: 'image'; url: string }
  | { t: 'call'; id: string; name: string; args: unknown }
  | { t: 'result'; id: string; output: string };

interface Meaning {
  system?: string;
  messages: Array<{ role: string; parts: Part[] }>;
  tools?: unknown[];
  toolChoice?: unknown;
  parallel?: boolean;
  format?: unknown;
  stop?: string[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  metadata?: unknown;
  user?: string;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p as { text?: string }).text ?? '').join('');
  return '';
}

function partsOf(content: unknown): Part[] {
  if (content === null || content === undefined) return [];
  if (typeof content === 'string') return content === '' ? [] : [{ t: 'text', text: content }];
  return (content as Array<Record<string, any>>).map((p): Part => {
    switch (p.type) {
      case 'text': case 'input_text': case 'output_text': return { t: 'text', text: p.text };
      case 'image_url': return { t: 'image', url: p.image_url.url };
      case 'input_image': return { t: 'image', url: p.image_url };
      case 'image': return { t: 'image', url: p.source.type === 'base64' ? `data:${p.source.media_type};base64,${p.source.data}` : p.source.url };
      case 'tool_use': return { t: 'call', id: p.id, name: p.name, args: p.input };
      case 'tool_result': return { t: 'result', id: p.tool_use_id, output: textOf(p.content) };
      default: throw new Error(`unexpected part ${JSON.stringify(p)}`);
    }
  });
}

/**
 * Consecutive messages of one role read as one, and adjacent text parts as one text joined by a newline: a
 * Chat Completions rendering may send a user's text parts as one string.
 */
function push(messages: Meaning['messages'], role: string, parts: Part[]): void {
  if (parts.length === 0) return;
  let last = messages[messages.length - 1];
  if (!last || last.role !== role) messages.push(last = { role, parts: [] });
  for (const part of parts) {
    const prev = last.parts[last.parts.length - 1];
    if (prev?.t === 'text' && part.t === 'text') last.parts[last.parts.length - 1] = { t: 'text', text: `${prev.text}\n${part.text}` };
    else last.parts.push(part);
  }
}

function definedOnly(m: Record<string, unknown>): Meaning {
  return Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined && v !== null)) as unknown as Meaning;
}

function chatMeaning(b: Record<string, any>): Meaning {
  const messages: Meaning['messages'] = [];
  const system: string[] = [];
  for (const m of b.messages) {
    if (m.role === 'system' || m.role === 'developer') { system.push(textOf(m.content)); continue; }
    if (m.role === 'tool') { push(messages, 'tool', [{ t: 'result', id: m.tool_call_id, output: textOf(m.content) }]); continue; }
    const parts = partsOf(m.content);
    for (const c of m.tool_calls ?? []) parts.push({ t: 'call', id: c.id, name: c.function.name, args: JSON.parse(c.function.arguments) });
    push(messages, m.role, parts);
  }
  const tc = b.tool_choice;
  return definedOnly({
    system: system.length > 0 ? system.join('\n') : undefined,
    messages,
    tools: b.tools?.map((t: any) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })),
    toolChoice: typeof tc === 'string' || tc === undefined ? tc : { name: tc.function.name },
    parallel: b.parallel_tool_calls,
    format: b.response_format?.type === 'json_schema' ? b.response_format.json_schema.schema : undefined,
    stop: b.stop === undefined ? undefined : Array.isArray(b.stop) ? b.stop : [b.stop],
    maxTokens: b.max_completion_tokens ?? b.max_tokens,
    temperature: b.temperature,
    topP: b.top_p,
    metadata: b.metadata,
    user: b.user ?? b.safety_identifier,
  });
}

function responsesMeaning(b: Record<string, any>): Meaning {
  const messages: Meaning['messages'] = [];
  const system: string[] = b.instructions !== undefined ? [b.instructions] : [];
  const input = typeof b.input === 'string' ? [{ role: 'user', content: b.input }] : b.input;
  for (const item of input) {
    if (item.type === 'function_call') push(messages, 'assistant', [{ t: 'call', id: item.call_id, name: item.name, args: JSON.parse(item.arguments) }]);
    else if (item.type === 'function_call_output') push(messages, 'tool', [{ t: 'result', id: item.call_id, output: textOf(item.output) }]);
    else if (item.type === 'reasoning') continue;
    else if (item.role === 'system' || item.role === 'developer') system.push(textOf(item.content));
    else push(messages, item.role, partsOf(item.content));
  }
  const tc = b.tool_choice;
  return definedOnly({
    system: system.length > 0 ? system.join('\n') : undefined,
    messages,
    tools: b.tools?.map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    toolChoice: typeof tc === 'string' || tc === undefined ? tc : { name: tc.name },
    parallel: b.parallel_tool_calls,
    format: b.text?.format?.type === 'json_schema' ? b.text.format.schema : undefined,
    maxTokens: b.max_output_tokens,
    temperature: b.temperature,
    topP: b.top_p,
    metadata: b.metadata,
    user: b.user ?? b.safety_identifier,
  });
}

function messagesMeaning(b: Record<string, any>): Meaning {
  const messages: Meaning['messages'] = [];
  for (const m of b.messages) {
    const parts = partsOf(m.content);
    // Tool results open a user turn of their own in the other APIs: the parts after them read as the user's.
    const results = parts.filter((p) => p.t === 'result');
    push(messages, results.length > 0 ? 'tool' : m.role, results);
    push(messages, m.role, parts.filter((p) => p.t !== 'result'));
  }
  const tc = b.tool_choice;
  return definedOnly({
    system: b.system === undefined ? undefined : textOf(b.system),
    messages,
    tools: b.tools?.map((t: any) => ({ name: t.name, description: t.description, parameters: t.input_schema })),
    toolChoice: tc === undefined || (tc.type === 'auto' && tc.disable_parallel_tool_use) ? (tc ? 'auto' : undefined)
      : tc.type === 'any' ? 'required' : tc.type === 'tool' ? { name: tc.name } : tc.type,
    parallel: tc?.disable_parallel_tool_use === true ? false : undefined,
    format: (b.output_config?.format ?? b.output_format)?.schema,
    stop: b.stop_sequences,
    maxTokens: b.max_tokens,
    temperature: b.temperature,
    topP: b.top_p,
    user: b.metadata?.user_id,
  });
}

const MEANING: Record<Api, (b: Record<string, any>) => Meaning> = {
  'openai-chat-completions': chatMeaning,
  'openai-responses': responsesMeaning,
  'anthropic-messages': messagesMeaning,
};

/** Call ids renamed by order of first use: a target may mint its own, and only their pairing matters. */
function withMappedIds(m: Meaning): Meaning {
  const ids = new Map<string, string>();
  const id = (raw: string): string => {
    if (!ids.has(raw)) ids.set(raw, `id${ids.size}`);
    return ids.get(raw)!;
  };
  return {
    ...m,
    messages: m.messages.map((msg) => ({
      role: msg.role,
      parts: msg.parts.map((p) => (p.t === 'call' || p.t === 'result' ? { ...p, id: id(p.id) } : p)),
    })),
  };
}

/**
 * What a round trip A -> B -> A may lose, per (A, B): fields B cannot express. Each entry names the meaning
 * field and why. Anything else that differs fails the test.
 */
const ALLOWED_LOSS: Record<string, Partial<Record<keyof Meaning, string>>> = {
  'chat->responses': {},
  'chat->messages': {
    metadata: 'Messages `metadata` defines only `user_id`; other keys have no place.',
  },
  'responses->chat': {},
  'responses->messages': {
    metadata: 'Messages `metadata` defines only `user_id`; other keys have no place.',
  },
  'messages->chat': {},
  'messages->responses': {},
};

/**
 * Fields a hop through B may add that A then reads back: not a loss, but a value the target requires.
 */
function withoutRequiredAdditions(original: Meaning, back: Meaning, via: Api): Meaning {
  const out = { ...back };
  // Messages' `{ type: 'none' }` tool_choice has no `disable_parallel_tool_use`, and no call means nothing to
  // run in parallel: `parallel_tool_calls: false` beside `tool_choice: 'none'` says nothing a hop through it keeps.
  if (via === 'anthropic-messages' && original.toolChoice === 'none' && original.parallel === false && out.parallel === undefined) out.parallel = false;
  // `auto` is every API's default tool_choice when tools are given; Messages spells `parallel_tool_calls: false`
  // only inside a tool_choice, so it comes back as an explicit `auto`.
  if (original.toolChoice === undefined && out.toolChoice === 'auto') delete out.toolChoice;
  // Messages requires `max_tokens`: a request without a cap gets the adapter's default.
  if (via === 'anthropic-messages' && original.maxTokens === undefined && out.maxTokens === DEFAULT_ANTHROPIC_MAX_TOKENS) delete out.maxTokens;
  return out;
}

function roundTripRequest(a: Api, b: Api, body: Record<string, unknown>): Record<string, unknown> {
  const req = (path: string, payload: unknown) => ({ requestId: 'r', method: 'POST', path, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(payload)) });
  const there = transformRequest(req(PATHS[a], body), { from: a, to: b, streamRequested: false });
  expect(there, `${a} -> ${b}: ${JSON.stringify(body)}`).not.toBeNull();
  const back = transformRequest(there!.request, { from: b, to: a, streamRequested: false });
  expect(back, `${b} -> ${a}`).not.toBeNull();
  return JSON.parse(decoder.decode(back!.request.body)) as Record<string, unknown>;
}

const PATHS: Record<Api, string> = { 'openai-chat-completions': '/v1/chat/completions', 'openai-responses': '/v1/responses', 'anthropic-messages': '/v1/messages' };

const REQUESTS_PER_DIRECTION = 300;

describe('request round trips', () => {
  for (const [a, b] of PAIRS) {
    const key = `${SHORT[a]}->${SHORT[b]}`;
    it(`${key}->${SHORT[a]} keeps the meaning of ${REQUESTS_PER_DIRECTION} generated requests`, () => {
      const allowed = ALLOWED_LOSS[key]!;
      for (let seed = 1; seed <= REQUESTS_PER_DIRECTION; seed++) {
        const original = RENDER[a](scenario(new Gen(seed), a !== 'openai-responses' && b !== 'openai-responses'));
        const back = roundTripRequest(a, b, original);
        const before = withMappedIds(MEANING[a](original));
        const after = withMappedIds(withoutRequiredAdditions(before, MEANING[a](back), b));
        for (const field of Object.keys(allowed) as Array<keyof Meaning>) {
          delete before[field];
          delete after[field];
        }
        expect(after, `seed ${seed}: ${key}->${SHORT[a]}\n${JSON.stringify(original)}\n${JSON.stringify(back)}`).toEqual(before);
      }
    });
  }
});
