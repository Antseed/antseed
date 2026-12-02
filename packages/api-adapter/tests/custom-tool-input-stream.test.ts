import { describe, expect, it } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { createCustomToolInputDecoder, customToolInputSoFar } from '../src/utils.js';
import { sseEvents } from './chat-stream-support.js';

// A seller without custom tools writes a custom call's input as the JSON string argument `input`, and the client
// gets it as plain-text deltas. Decoding it again from the start at every delta costs time quadratic in the input's
// length, all of it on the proxy's event loop.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Json = Record<string, any>;

const CUSTOM_TOOLS = { apply_patch: { name: 'apply_patch', custom: true as const } };
/** 100,000 characters of a patch, with the newlines and quotes a JSON string escapes. */
const LONG_INPUT = `*** Begin Patch\n${'+say "hi" to the patch\n'.repeat(4_400)}`.slice(0, 100_000);
/** How many 4-character argument deltas each chunk of the seller's stream holds. */
const FRAMES_PER_CHUNK = 50;

/** `args` in pieces of `size` characters. */
function pieces(args: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += size) out.push(args.slice(i, i + size));
  return out;
}

/** Feeds `frames` to the adapter in chunks, and returns the client's stream and how long the adapter took. */
function run(adapter: NonNullable<ReturnType<typeof createStreamingAdapter>>, frames: string[]): { sse: string; ms: number } {
  let sse = '';
  const started = performance.now();
  for (let i = 0; i < frames.length; i += FRAMES_PER_CHUNK) {
    const data = encoder.encode(frames.slice(i, i + FRAMES_PER_CHUNK).join(''));
    for (const out of adapter.adaptChunk({ requestId: 'r', data, done: false })) sse += decoder.decode(out.data);
  }
  for (const out of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) sse += decoder.decode(out.data);
  return { sse, ms: performance.now() - started };
}

describe('a long custom tool input in a translated stream', () => {
  const args = JSON.stringify({ input: LONG_INPUT });

  it('streams a long custom tool input in time linear in its length', () => {
    // A Responses client of a Chat seller.
    const chatFrame = (delta: Json, finish: string | null = null) => `data: ${JSON.stringify({ id: 'chatcmpl-c', model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const toResponses = run(createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', namespacedTools: CUSTOM_TOOLS })!, [
      chatFrame({ role: 'assistant' }),
      chatFrame({ tool_calls: [{ index: 0, id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: '' } }] }),
      ...pieces(args, 4).map((piece) => chatFrame({ tool_calls: [{ index: 0, function: { arguments: piece } }] })),
      chatFrame({}, 'tool_calls'),
      'data: [DONE]\n\n',
    ]);
    const deltas = sseEvents(toResponses.sse).filter((e) => e.event === 'response.custom_tool_call_input.delta');
    expect(deltas.map((e) => e.data.delta).join('')).toBe(LONG_INPUT);

    // A Chat client of a Responses seller.
    const event = (type: string, data: Json): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const item = { type: 'function_call', id: 'fc_call_9', call_id: 'call_9', name: 'apply_patch', arguments: '' };
    const toChat = run(createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model', namespacedTools: CUSTOM_TOOLS })!, [
      event('response.created', { response: { id: 'resp_1', model: 'example-model', status: 'in_progress', output: [] } }),
      event('response.output_item.added', { output_index: 0, item }),
      ...pieces(args, 4).map((piece) => event('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_call_9', delta: piece })),
      event('response.output_item.done', { output_index: 0, item: { ...item, arguments: args, status: 'completed' } }),
      event('response.completed', { response: { id: 'resp_1', model: 'example-model', status: 'completed', output: [{ ...item, arguments: args, status: 'completed' }] } }),
    ]);
    const calls = sseEvents(toChat.sse).flatMap((e) => e.data.choices?.[0]?.delta?.tool_calls ?? []) as Json[];
    expect(calls.map((call) => call.custom?.input ?? '').join('')).toBe(LONG_INPUT);

    // A generous bound: decoding from the start at each delta took about 12 s for each path.
    expect(toResponses.ms).toBeLessThan(2_000);
    expect(toChat.ms).toBeLessThan(2_000);
  });

  it('decodes an input split at every place as the whole arguments decode, holding a split escape or surrogate pair back', () => {
    const input = 'a"b\\c\n\t/é😀   end';
    const json = JSON.stringify({ input });
    // An escaped surrogate pair, a lone high surrogate escape and a raw pair, written by hand.
    const escaped = '{ "input" : "x\\ud83d\\ude00y\\ud800z\\u00e9\\/\\b😀"}';
    for (const args of [json, escaped]) {
      for (const size of [1, 2, 3, 5, 7]) {
        const decode = createCustomToolInputDecoder();
        let sent = '';
        let written = '';
        for (const piece of pieces(args, size)) {
          written += piece;
          sent += decode(piece);
          expect(sent).toBe(customToolInputSoFar(written));
        }
      }
    }
  });

  it('decodes nothing from arguments that do not open with the input string', () => {
    for (const args of ['{"other":"x"}', '[1,2]', 'plain text', `{"cmd":"${'x'.repeat(1_000)}"}`]) {
      const decode = createCustomToolInputDecoder();
      expect(pieces(args, 3).map((piece) => decode(piece)).join('')).toBe(customToolInputSoFar(args));
    }
  });
});
