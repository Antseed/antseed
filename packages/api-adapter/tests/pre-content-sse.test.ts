import { describe, expect, it } from 'vitest';
import {
  classifyPreContentEvent,
  createPreContentSseInspector,
  extractStreamErrorDetails,
  isEarlyFailedSseResponse,
  isSseContentType,
} from '../src/index.js';

const enc = new TextEncoder();

describe('pre-content SSE classifier (shared across proxy, buyer-core, and seller)', () => {
  it('recognizes SSE content types case-insensitively', () => {
    expect(isSseContentType('text/event-stream')).toBe(true);
    expect(isSseContentType('Text/Event-Stream; charset=utf-8')).toBe(true);
    expect(isSseContentType('application/json')).toBe(false);
    expect(isSseContentType(undefined)).toBe(false);
  });

  it.each([
    ['Responses response.created', { type: 'response.created', response: { status: 'in_progress', output: [] } }, '', 'opening'],
    ['Responses response.in_progress', { type: 'response.in_progress', response: { status: 'in_progress', output: [] } }, '', 'opening'],
    ['Responses response.queued', { type: 'response.queued', response: { status: 'queued', output: [] } }, '', 'opening'],
    ['Responses empty message output_item.added', { type: 'response.output_item.added', item: { type: 'message', content: [] } }, '', 'opening'],
    ['Responses empty reasoning output_item.added', { type: 'response.output_item.added', item: { type: 'reasoning', summary: [] } }, '', 'opening'],
    ['Responses empty delta', { type: 'response.output_text.delta', delta: '' }, '', 'opening'],
    ['Responses whitespace delta', { type: 'response.output_text.delta', delta: ' ' }, '', 'content'],
    ['Responses reasoning summary delta', { type: 'response.reasoning_summary_text.delta', delta: 'step' }, '', 'content'],
    ['Responses refusal delta', { type: 'response.refusal.delta', delta: 'No' }, '', 'content'],
    ['Responses function_call added', { type: 'response.output_item.added', item: { type: 'function_call', name: 'ping', arguments: '' } }, '', 'content'],
    ['Responses clean incomplete', { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } }, '', 'terminal'],
    ['Responses unknown future event fails open', { type: 'response.future_stream_event', payload: {} }, '', 'unrecognized'],
    ['Responses response.failed', { type: 'response.failed', response: { status: 'failed', error: { code: 'server_is_overloaded' } } }, '', 'failed'],
    ['Anthropic message_start empty', { type: 'message_start', message: { content: [] } }, '', 'opening'],
    ['Anthropic ping by event name', {}, 'ping', 'opening'],
    ['Anthropic empty text block start', { type: 'content_block_start', content_block: { type: 'text', text: '' } }, '', 'opening'],
    ['Anthropic tool_use start', { type: 'content_block_start', content_block: { type: 'tool_use', id: 't1', name: 'ls' } }, '', 'content'],
    ['Anthropic thinking_delta', { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } }, '', 'content'],
    ['Anthropic whitespace text_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: '\n' } }, '', 'content'],
    ['Anthropic message_stop', { type: 'message_stop' }, '', 'terminal'],
    ['Anthropic error event', { type: 'error', error: { type: 'overloaded_error' } }, '', 'failed'],
    ['Chat empty choices', { choices: [] }, '', 'opening'],
    ['Chat role-only delta', { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }, '', 'opening'],
    ['Chat reasoning_content delta', { choices: [{ index: 0, delta: { reasoning_content: 'step' }, finish_reason: null }] }, '', 'content'],
    ['Chat unfamiliar non-empty delta field fails open', { choices: [{ index: 0, delta: { thought_trace: 'thinking' }, finish_reason: null }] }, '', 'unrecognized'],
    ['Chat clean finish_reason stop', { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, '', 'terminal'],
    ['Chat inline error object', { error: { message: 'overloaded' } }, '', 'failed'],
    ['Unknown JSON protocol fails open', { custom: true }, '', 'unrecognized'],
  ] as const)('classifyPreContentEvent: %s', (_label, event, eventName, expected) => {
    expect(classifyPreContentEvent(event, eventName)).toBe(expected);
  });

  it('extractStreamErrorDetails attaches a request, seller or unknown cause from code and type only', () => {
    expect(extractStreamErrorDetails({
      type: 'response.failed',
      response: { error: { code: 'server_is_overloaded', message: 'Busy' } },
    })).toEqual({
      code: 'server_is_overloaded',
      type: null,
      message: 'Busy',
      cause: 'seller',
      rateLimited: false,
    });

    expect(extractStreamErrorDetails({
      type: 'response.failed',
      response: { error: { code: 'context_length_exceeded', message: 'Too many tokens' } },
    })).toEqual({
      code: 'context_length_exceeded',
      type: null,
      message: 'Too many tokens',
      cause: 'request',
      rateLimited: false,
    });

    expect(extractStreamErrorDetails({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Bad parameter' },
    })).toEqual({
      code: null,
      type: 'invalid_request_error',
      message: 'Bad parameter',
      cause: 'request',
      rateLimited: false,
    });

    for (const code of ['invalid_request', 'max_tokens_exceeded', 'validation_error']) {
      expect(extractStreamErrorDetails({
        type: 'response.failed',
        response: { error: { code, message: 'bad input' } },
      })?.cause, code).toBe('request');
    }

    expect(extractStreamErrorDetails({ type: 'response.completed' })).toBeNull();
  });

  it('extractStreamErrorDetails reads an integer HTTP status code and marks rate limits', () => {
    expect(extractStreamErrorDetails({ error: { code: 429, message: 'Too many requests' } })).toEqual({
      code: '429', type: null, message: 'Too many requests', cause: 'seller', rateLimited: true,
    });
    expect(extractStreamErrorDetails({ error: { code: 503 } })).toEqual({
      code: '503', type: null, message: null, cause: 'seller', rateLimited: false,
    });
    expect(extractStreamErrorDetails({
      type: 'response.failed',
      response: { status: 'failed', error: { code: 400, message: 'Bad input' } },
    })?.cause).toBe('request');
    expect(extractStreamErrorDetails({ error: { code: 404 } })?.cause).toBe('unknown');
    // A top-level integer code counts as well when the error object has none.
    expect(extractStreamErrorDetails({ type: 'error', code: 502, error: { message: 'Bad gateway' } })?.code).toBe('502');
    // Only finite integers: anything else is no code at all.
    for (const code of [429.5, Number.NaN, Number.POSITIVE_INFINITY, true, { status: 429 }]) {
      const details = extractStreamErrorDetails({ error: { code } });
      expect(details?.code, String(code)).toBeNull();
      expect(details?.cause, String(code)).toBe('unknown');
    }
    // A string rate-limit code is busy as well.
    expect(extractStreamErrorDetails({ error: { code: 'rate_limit_exceeded' } })?.rateLimited).toBe(true);
    expect(extractStreamErrorDetails({ error: { code: 'server_is_overloaded' } })?.rateLimited).toBe(false);
  });

  it('isEarlyFailedSseResponse detects early-failed / pre-content-EOF streams and never falsely flags delivered or fail-open streams', () => {
    // True cases (early failed / premature EOF / keepalive-only / mid-frame truncation)
    const earlyFailed: Array<[string, Record<string, string>, string]> = [
      ['Two empty data fields before error', { 'content-type': 'text/event-stream' }, 'data:\ndata:\n\nevent: error\ndata: {"error":{"code":"server_is_overloaded"}}\n\n'],
      ['Partial finish in one chunk', {}, 'data: {"choices":[{"index":0,"finish_reason":"stop"},{"index":1,"finish_reason":null}]}\n\n'],
      ['Partial finish across chunks', {}, 'data: {"choices":[{"index":0},{"index":1}]}\n\ndata: {"choices":[{"index":1,"finish_reason":"stop"}]}\n\ndata: {"error":{"code":"overloaded_error"}}\n\n'],
      ['Extension before first event', { 'content-type': 'text/event-stream' }, 'foo: bar\n\nevent: error\n\n'],
      ['Extension after framing', {}, ': comment\nfoo: bar\n\nevent: error\n\n'],
      ['Responses response.failed with omitted content-type', {}, 'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\n\nevent: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n'],
      ['Responses bare-CR response.failed', {}, 'event: response.created\rdata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\r\revent: response.failed\rdata: {"type":"response.failed","response":{"status":"failed"}}\r\r'],
      ['Anthropic message_start -> event: error', { 'content-type': 'text/event-stream' }, 'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n'],
      ['Anthropic pre-content premature EOF', { 'content-type': 'text/event-stream' }, 'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n'],
      ['Anthropic message_start -> truncated single-line JSON at EOF', { 'content-type': 'text/event-stream' }, 'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\nevent: content_block_start\ndata: {"type":"content_block_'],
      ['Anthropic message_start -> truncated multiline JSON at EOF', { 'content-type': 'text/event-stream' }, 'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\ndata: {\ndata: "type":'],
      ['Anthropic message_start -> truncated field name without colon at EOF', { 'content-type': 'text/event-stream' }, 'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\nev'],
      ['Unclosed trailing data: [DONE] at EOF', { 'content-type': 'text/event-stream' }, 'data: [DONE]'],
      ['Opening followed by unclosed data: [DONE] at EOF', { 'content-type': 'text/event-stream' }, 'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\ndata: [DONE]'],
      ['Name-only event: foo\\n\\n', { 'content-type': 'text/event-stream' }, 'event: foo\n\n'],
      ['Name-only event: foo at EOF', { 'content-type': 'text/event-stream' }, 'event: foo'],
      ['id/retry metadata-only with omitted content-type', {}, 'id: 1\nretry: 3000\n\n'],
      ['Keepalive-only with text/event-stream', { 'content-type': 'text/event-stream' }, ': keepalive\n\n'],
      ['Keepalive-only with omitted content-type', {}, ': keepalive\n\n'],
      ['Empty body with text/event-stream', { 'content-type': 'text/event-stream' }, ''],
      ['HttpRelay plain-text event: error', { 'content-type': 'text/event-stream' }, 'event: error\ndata: Upstream request timed out\n\n'],
      ['Malformed stream with error before late content latches failed', { 'content-type': 'text/event-stream' }, 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\ndata: {"choices":[{"index":0,"delta":{"content":"late"}}]}\n\n'],
    ];
    for (const [label, headers, body] of earlyFailed) {
      expect(isEarlyFailedSseResponse({ statusCode: 200, headers, body: enc.encode(body) }), label).toBe(true);
    }

    // False cases (must remain payable / committed)
    const payable: Array<[string, Record<string, string>, string]> = [
      ['All choices finished', {}, 'data: {"choices":[{"index":0},{"index":1,"finish_reason":"stop"}]}\n\ndata: {"choices":[{"index":0,"finish_reason":"stop"}]}\n\n'],
      ['No framing or content type', {}, 'foo: bar\n\nevent: error\n\n'],
      ['Standalone closed data: [DONE]\\n\\n', { 'content-type': 'text/event-stream' }, 'data: [DONE]\n\n'],
      ['Role opening followed by closed data: [DONE]\\n\\n', { 'content-type': 'text/event-stream' }, 'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\ndata: [DONE]\n\n'],
      ['Explicit text/plain containing event: error text', { 'content-type': 'text/plain' }, 'event: error\ndata: just plain text\n\n'],
      ['Closed non-JSON event fails open', { 'content-type': 'text/event-stream' }, 'event: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\ndata: partial\n\n'],
      ['Unknown future response.* event fails open', { 'content-type': 'text/event-stream' }, 'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\n\nevent: response.future_event\ndata: {"type":"response.future_event","x":1}\n\n'],
      ['Unfamiliar Chat delta field fails open', { 'content-type': 'text/event-stream' }, 'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{"custom_reasoning":"step 1"},"finish_reason":null}]}\n\n'],
      ['Colony-pool sealed SSE frame fails open', { 'content-type': 'text/event-stream' }, 'data: {"antseed_e2e":"v1","ct":"abc"}\n\n'],
      ['Clean terminal followed by stray trailing error', { 'content-type': 'text/event-stream' }, 'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\nevent: error\ndata: stray\n\n'],
      ['Line-delimited content followed by error', { 'content-type': 'text/event-stream' }, 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\ndata: {"error":{"message":"boom"}}\n\n'],
      ['Unclosed trailing content event (no trailing blank line)', { 'content-type': 'text/event-stream' }, 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n'],
      ['Mid-stream error after content', { 'content-type': 'text/event-stream' }, 'data: {"choices":[{"index":0,"delta":{"content":"Seeds"}}]}\n\nevent: error\ndata: upstream dropped\n\n'],
      ['Whole JSON body', { 'content-type': 'application/json' }, JSON.stringify({ id: 'resp_1', output: [] })],
    ];
    for (const [label, headers, body] of payable) {
      expect(isEarlyFailedSseResponse({ statusCode: 200, headers, body: enc.encode(body) }), label).toBe(false);
    }

    // Large healthy stream short-circuits after the first content chunk instead of scanning the full body.
    const bigBody = enc.encode(
      'data: {"choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n'.repeat(25_000),
    );
    expect(isEarlyFailedSseResponse({ statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: bigBody })).toBe(false);

    // Unfamiliar scalar (number / boolean) delta values fail open instead of staying 'opening'.
    expect(classifyPreContentEvent({ choices: [{ index: 0, delta: { custom_flag: true } }] })).toBe('unrecognized');
    expect(classifyPreContentEvent({ choices: [{ index: 0, delta: { custom_score: 0 } }] })).toBe('unrecognized');
    expect(isEarlyFailedSseResponse({
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: enc.encode('data: {"choices":[{"index":0,"delta":{"custom_flag":true}}]}\n\n'),
    })).toBe(false);

    // Transport-streaming context aligns empty omitted-content-type streams without flagging empty non-streaming responses.
    expect(isEarlyFailedSseResponse({ statusCode: 200, headers: {}, body: new Uint8Array() })).toBe(false);
    expect(isEarlyFailedSseResponse({ statusCode: 200, headers: {}, body: new Uint8Array() }, { isStreaming: false })).toBe(false);
    expect(isEarlyFailedSseResponse({ statusCode: 200, headers: {}, body: new Uint8Array() }, { isStreaming: true })).toBe(true);
    expect(isEarlyFailedSseResponse({ statusCode: 200, headers: { 'content-type': 'application/json' }, body: new Uint8Array() }, { isStreaming: true })).toBe(false);
    expect(isEarlyFailedSseResponse({ statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }, { isStreaming: false })).toBe(true);

    // Incremental PreContentSseInspector preserves content decision across a later synthetic error frame.
    const afterContent = createPreContentSseInspector(200, { 'content-type': 'text/event-stream' }, { isStreaming: true });
    afterContent.feed(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'));
    expect(afterContent.isDecided).toBe(true);
    afterContent.feed(enc.encode('event: error\ndata: provider failed\n\n'));
    expect(afterContent.finish()).toBe(false);

    const beforeContent = createPreContentSseInspector(200, { 'content-type': 'text/event-stream' }, { isStreaming: true });
    beforeContent.feed(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\n'));
    expect(beforeContent.isDecided).toBe(false);
    beforeContent.feed(enc.encode('event: error\ndata: provider failed\n\n'));
    expect(beforeContent.isDecided).toBe(true);
    expect(beforeContent.finish()).toBe(true);

    // Bounded memory: fragmented oversized unfinished line (>4 MiB) and oversized multiline event (>4 MiB) fail open immediately.
    const bigLineInspector = createPreContentSseInspector(200, { 'content-type': 'text/event-stream' }, { isStreaming: true });
    const chunk256k = enc.encode('a'.repeat(256 * 1024));
    bigLineInspector.feed(enc.encode('data: '));
    for (let i = 0; i < 18 && !bigLineInspector.isDecided; i += 1) {
      bigLineInspector.feed(chunk256k);
    }
    expect(bigLineInspector.isDecided).toBe(true);
    expect(bigLineInspector.finish()).toBe(false);

    const bigMultiInspector = createPreContentSseInspector(200, { 'content-type': 'text/event-stream' }, { isStreaming: true });
    const dataLine64k = enc.encode(`data: ${'b'.repeat(64 * 1024)}\n`);
    for (let i = 0; i < 70 && !bigMultiInspector.isDecided; i += 1) {
      bigMultiInspector.feed(dataLine64k);
    }
    expect(bigMultiInspector.isDecided).toBe(true);
    expect(bigMultiInspector.finish()).toBe(false);

    // Aggregate budget: 3 MiB completed data lines + 1.5 MiB partial unfinished line exceeds 4 MiB aggregate cap -> fails open.
    const aggInspector = createPreContentSseInspector(200, { 'content-type': 'text/event-stream' }, { isStreaming: true });
    for (let i = 0; i < 48; i += 1) {
      aggInspector.feed(dataLine64k); // 3 MiB completed
    }
    expect(aggInspector.isDecided).toBe(false);
    aggInspector.feed(enc.encode('data: '));
    for (let i = 0; i < 6 && !aggInspector.isDecided; i += 1) {
      aggInspector.feed(chunk256k); // +1.5 MiB partial -> 4.5 MiB > 4 MiB
    }
    expect(aggInspector.isDecided).toBe(true);
    expect(aggInspector.finish()).toBe(false);

    // Multibyte UTF-8 budget: 1.1M 4-byte emoji = 2.2M UTF-16 code units (< 4M chars) but 4.4 MiB UTF-8 bytes (> 4 MiB) -> fails open.
    const multiByteInspector = createPreContentSseInspector(200, { 'content-type': 'text/event-stream' }, { isStreaming: true });
    const emojiChunk = enc.encode('😀'.repeat(64 * 1024)); // 256 KiB UTF-8 (128k UTF-16 code units)
    multiByteInspector.feed(enc.encode('data: '));
    for (let i = 0; i < 18 && !multiByteInspector.isDecided; i += 1) {
      multiByteInspector.feed(emojiChunk);
    }
    expect(multiByteInspector.isDecided).toBe(true);
    expect(multiByteInspector.finish()).toBe(false);
  });

  describe('response.metadata envelopes', () => {
    it.each([
      ['type only', { type: 'response.metadata' }, ''],
      ['scalar envelope keys', { type: 'response.metadata', sequence_number: 2, response_id: 'resp_1', id: 'meta_1', created_at: 1_700_000_000, model: 'example-model', service_tier: 'default' }, 'response.metadata'],
      ['bounded scalar metadata map', { type: 'response.metadata', metadata: { type: 'example_buffering', delay_ms: 12, final: false, note: null } }, ''],
      ['bounded scalar headers map', { type: 'response.metadata', sequence_number: 1, headers: { 'x-request-id': 'req_1', 'x-example-model': 'example-model', 'x-retry': 0 } }, 'response.metadata'],
      ['null headers', { type: 'response.metadata', headers: null }, ''],
      ['empty metadata map', { type: 'response.metadata', metadata: {} }, 'response.metadata'],
      ['null metadata', { type: 'response.metadata', metadata: null }, ''],
      ['64-character metadata key', { type: 'response.metadata', metadata: { ['k'.repeat(64)]: 1 } }, ''],
    ] as const)('verified envelope stays opening: %s', (_label, event, eventName) => {
      expect(classifyPreContentEvent(event, eventName)).toBe('opening');
    });

    it.each([
      ['non-empty output', { type: 'response.metadata', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] }, ''],
      ['empty output key (not an envelope key)', { type: 'response.metadata', output: [] }, ''],
      ['content', { type: 'response.metadata', content: 'generated text' }, ''],
      ['delta', { type: 'response.metadata', delta: 'generated text' }, ''],
      ['item', { type: 'response.metadata', item: { type: 'function_call', name: 'ls' } }, ''],
      ['artifact', { type: 'response.metadata', artifact: { signed_result: 'opaque' } }, ''],
      ['result', { type: 'response.metadata', result: 'opaque' }, ''],
      ['payload', { type: 'response.metadata', payload: { data: 'opaque' } }, ''],
      ['unknown top-level field', { type: 'response.metadata', trace: { 'x-model': 'example-model' } }, ''],
      ['nested value inside headers', { type: 'response.metadata', headers: { 'x-model': { name: 'example-model' } } }, ''],
      ['array inside headers', { type: 'response.metadata', headers: { 'x-tags': ['a'] } }, ''],
      ['content-like key inside headers', { type: 'response.metadata', headers: { output: 'generated text' } }, ''],
      ['oversized string inside headers', { type: 'response.metadata', headers: { 'x-note': 'x'.repeat(257) } }, ''],
      ['too many headers', { type: 'response.metadata', headers: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`x-${i}`, i])) }, ''],
      ['headers that are not an object', { type: 'response.metadata', headers: 'opaque' }, ''],
      ['empty choices beside output', { type: 'response.metadata', choices: [], output: [{ type: 'message', content: [{ type: 'output_text', text: 'already produced' }] }] }, ''],
      ['empty choices with only the event name', { choices: [] }, 'response.metadata'],
      ['empty choices alone', { type: 'response.metadata', choices: [] }, 'response.metadata'],
      ['unknown scalar field', { type: 'response.metadata', timing_ms: 12 }, ''],
      ['content-like key inside metadata', { type: 'response.metadata', metadata: { content: 'generated text' } }, ''],
      ['nested value inside metadata', { type: 'response.metadata', metadata: { trace: { step: 1 } } }, ''],
      ['array inside metadata', { type: 'response.metadata', metadata: { tags: ['a'] } }, ''],
      ['oversized string inside metadata', { type: 'response.metadata', metadata: { note: 'x'.repeat(257) } }, ''],
      ['too many metadata keys', { type: 'response.metadata', metadata: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i])) }, ''],
      ['oversized key inside metadata', { type: 'response.metadata', metadata: { ['k'.repeat(65)]: 1 } }, ''],
      ['oversized key inside headers', { type: 'response.metadata', headers: { [`x-${'h'.repeat(63)}`]: 'req_1' } }, ''],
      ['non-scalar envelope value', { type: 'response.metadata', model: { name: 'example-model' } }, ''],
      ['metadata that is not an object', { type: 'response.metadata', metadata: 'opaque' }, ''],
      ['mismatched SSE event name', { type: 'response.metadata' }, 'response.output_text.delta'],
      ['event name without a matching type', {}, 'response.metadata'],
      ['event name with an unknown type', { type: 'custom.metadata' }, 'response.metadata'],
    ] as const)('unverified envelope fails open: %s', (_label, event, eventName) => {
      expect(classifyPreContentEvent(event, eventName)).toBe('unrecognized');
    });

    it('recognizes an error before metadata', () => {
      expect(classifyPreContentEvent({ type: 'response.metadata', error: { code: 'server_is_overloaded' } })).toBe('failed');
      expect(classifyPreContentEvent({ type: 'response.metadata' }, 'error')).toBe('failed');
    });

    it.each([
      ['response.artifact.metadata', { type: 'response.artifact.metadata', artifact: { signed_result: 'opaque' } }, ''],
      ['vendor.response.metadata', { type: 'vendor.response.metadata', headers: { 'x-model': 'example-model' } }, ''],
      ['vendor.response.metadata by event name', { headers: { 'x-model': 'example-model' } }, 'vendor.response.metadata'],
      ['vendor.stream.timing', { type: 'vendor.stream.timing', timing_ms: 12 }, ''],
      ['vendor.stream.timing by event name', { timing_ms: 12 }, 'vendor.stream.timing'],
      ['custom metadata event', { type: 'custom.metadata', metadata: {} }, ''],
      ['custom timing event', { type: 'vendor_timing', elapsed_ms: 3 }, ''],
    ] as const)('other metadata-like event %s fails open', (_label, event, eventName) => {
      expect(classifyPreContentEvent(event, eventName)).toBe('unrecognized');
    });
  });

  it('billing inspector agrees with the classifier on metadata envelopes and compaction shells', () => {
    const created = 'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\n\n';
    const failed = 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded","message":"At capacity"}}}\n\n';
    const messageStart = 'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n';
    const anthropicError = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n';
    const cases: Array<[string, string, boolean]> = [
      // Verified metadata envelope: still pre-content, so the stream failed early.
      ['verified response.metadata then failure', created + 'event: response.metadata\ndata: {"type":"response.metadata","sequence_number":1,"metadata":{"type":"example_buffering"}}\n\n' + failed, true],
      ['verified response.metadata with scalar headers then failure', created + 'event: response.metadata\ndata: {"type":"response.metadata","sequence_number":1,"headers":{"x-request-id":"req_1"}}\n\n' + failed, true],
      ['verified response.metadata then EOF', created + 'event: response.metadata\ndata: {"type":"response.metadata"}\n\n', true],
      // Rejected envelopes and private names commit: the failure is no longer early.
      ['response.metadata with output then failure', created + 'event: response.metadata\ndata: {"type":"response.metadata","output":[{"type":"message","content":[{"type":"output_text","text":"hi"}]}]}\n\n' + failed, false],
      ['response.metadata with unknown field then failure', created + 'event: response.metadata\ndata: {"type":"response.metadata","timing_ms":12}\n\n' + failed, false],
      ['response.metadata with nested headers then failure', created + 'event: response.metadata\ndata: {"type":"response.metadata","headers":{"x-model":{"name":"example-model"}}}\n\n' + failed, false],
      ['response.metadata with empty choices and output then failure', created + 'event: response.metadata\ndata: {"type":"response.metadata","choices":[],"output":[{"type":"message","content":[{"type":"output_text","text":"already produced"}]}]}\n\n' + failed, false],
      ['response.metadata event name without a type then failure', created + 'event: response.metadata\ndata: {"sequence_number":1}\n\n' + failed, false],
      ['vendor.response.metadata then failure', created + 'event: vendor.response.metadata\ndata: {"type":"vendor.response.metadata","headers":{"x-model":"example-model"}}\n\n' + failed, false],
      ['vendor.stream.timing then failure', created + 'event: vendor.stream.timing\ndata: {"type":"vendor.stream.timing","timing_ms":12}\n\n' + failed, false],
      ['response.artifact.metadata then failure', created + 'event: response.artifact.metadata\ndata: {"type":"response.artifact.metadata","artifact":{"signed_result":"opaque"}}\n\n' + failed, false],
      // Anthropic compaction: empty shells are opening, content commits.
      ['empty compaction block then error', messageStart + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"compaction","content":null}}\n\n' + anthropicError, true],
      ['empty compaction_delta then error', messageStart + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"compaction_delta","content":""}}\n\n' + anthropicError, true],
      ['non-empty compaction block then error', messageStart + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"compaction","content":"summary"}}\n\n' + anthropicError, false],
      ['encrypted compaction_delta then error', messageStart + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"compaction_delta","encrypted_content":"enc_chunk"}}\n\n' + anthropicError, false],
    ];
    for (const [label, body, expected] of cases) {
      expect(isEarlyFailedSseResponse({ statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: enc.encode(body) }), label).toBe(expected);
      // Fed one byte at a time, the incremental inspector the seller uses reaches the same decision.
      const inspector = createPreContentSseInspector(200, { 'content-type': 'text/event-stream' }, { isStreaming: true });
      for (const byte of enc.encode(body)) inspector.feed(Uint8Array.of(byte));
      expect(inspector.finish(), `${label} (incremental)`).toBe(expected);
    }
  });

  it('extractStreamErrorDetails keeps unfamiliar codes unknown and canonical types canonical', () => {
    // Private policy, audio and access-program codes carry no canonical meaning on their own.
    for (const code of ['custom_policy_code', 'custom_audio_code', 'custom_program_code', 'vendor_custom_rule']) {
      const details = extractStreamErrorDetails({
        type: 'response.failed',
        response: { status: 'failed', error: { code, message: `Rejected: ${code}` } },
      }, 'response.failed');
      expect(details?.code).toBe(code);
      expect(details?.cause, code).toBe('unknown');
    }
    // A canonical type decides when the code is private.
    expect(extractStreamErrorDetails({
      type: 'response.failed',
      response: { status: 'failed', error: { code: 'vendor_custom_rule', type: 'invalid_request_error', message: 'Rejected' } },
    })?.cause).toBe('request');
    expect(extractStreamErrorDetails({
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded' },
    })?.cause).toBe('seller');
    // Contradictory canonical signals stay unknown.
    expect(extractStreamErrorDetails({
      type: 'response.failed',
      response: { status: 'failed', error: { code: 'context_length_exceeded', type: 'server_error' } },
    })?.cause).toBe('unknown');
    // A code-less explicit error is unknown, never a seller fault by default.
    expect(extractStreamErrorDetails({}, 'error')).toEqual({ code: null, type: null, message: null, cause: 'unknown', rateLimited: false });
    expect(extractStreamErrorDetails({ type: 'error' })).toEqual({ code: null, type: null, message: null, cause: 'unknown', rateLimited: false });
    // Free-form messages are never read.
    expect(extractStreamErrorDetails({ error: { message: 'context_length_exceeded: prompt too long' } })?.cause).toBe('unknown');
  });

  it('extractStreamErrorDetails reads a top-level error type as an HTTP error body is read, never a stream envelope type', () => {
    // Nested and top-level `type` agree: `event: error` + `data: {"type":"rate_limit_error",...}`.
    for (const [label, event] of [
      ['nested', { type: 'error', error: { type: 'rate_limit_error', message: 'Busy' } }],
      ['top-level', { type: 'rate_limit_error', message: 'Busy' }],
    ] as const) {
      expect(extractStreamErrorDetails(event, 'error'), label).toEqual({ code: null, type: 'rate_limit_error', message: 'Busy', cause: 'seller', rateLimited: true });
    }
    for (const [label, event] of [
      ['nested', { type: 'error', error: { type: 'invalid_request_error' } }],
      ['top-level', { type: 'invalid_request_error' }],
    ] as const) {
      expect(extractStreamErrorDetails(event, 'error'), label).toEqual({ code: null, type: 'invalid_request_error', message: null, cause: 'request', rateLimited: false });
    }
    for (const [label, event] of [
      ['nested', { type: 'error', error: { type: 'authentication_error' } }],
      ['top-level', { type: 'authentication_error' }],
    ] as const) {
      expect(extractStreamErrorDetails(event, 'error')?.cause, label).toBe('seller');
    }
    // A nested type wins over the top-level one, unless the nested type is blank/whitespace.
    expect(extractStreamErrorDetails({ type: 'overloaded_error', error: { type: 'invalid_request_error' } }, 'error')?.type).toBe('invalid_request_error');
    expect(extractStreamErrorDetails({ type: 'rate_limit_error', error: { type: '   ', message: 'Busy' } }, 'error')).toEqual({
      code: null,
      type: 'rate_limit_error',
      message: 'Busy',
      cause: 'seller',
      rateLimited: true,
    });
    expect(extractStreamErrorDetails({ type: '  invalid_request_error  ', error: { type: '\t\n' } }, 'error')).toEqual({
      code: null,
      type: 'invalid_request_error',
      message: null,
      cause: 'request',
      rateLimited: false,
    });
    // Stream envelope discriminators name no error.
    for (const type of ['error', 'response.failed', 'response.incomplete', 'message_start', 'content_block_delta', 'ping']) {
      expect(extractStreamErrorDetails({ type }, 'error'), type).toEqual({ code: null, type: null, message: null, cause: 'unknown', rateLimited: false });
    }
    expect(extractStreamErrorDetails({ type: 'response.failed', response: { status: 'failed', error: { code: 'vendor_custom_rule' } } })?.type).toBeNull();
    // An event that is no error event at all is never read as one through its type.
    expect(extractStreamErrorDetails({ type: 'rate_limit_error' })).toBeNull();
  });

  it('classifies Anthropic compaction shells as opening and compaction content as content', () => {
    expect(classifyPreContentEvent({ type: 'content_block_start', content_block: { type: 'compaction', content: null, encrypted_content: null } })).toBe('opening');
    expect(classifyPreContentEvent({ type: 'content_block_start', content_block: { type: 'compaction', content: '', encrypted_content: '' } })).toBe('opening');
    expect(classifyPreContentEvent({ type: 'content_block_start', content_block: { type: 'compaction', content: 'summary' } })).toBe('content');
    expect(classifyPreContentEvent({ type: 'content_block_start', content_block: { type: 'compaction', encrypted_content: 'enc_blob' } })).toBe('content');
    expect(classifyPreContentEvent({ type: 'content_block_delta', delta: { type: 'compaction_delta', content: null, encrypted_content: null } })).toBe('opening');
    expect(classifyPreContentEvent({ type: 'content_block_delta', delta: { type: 'compaction_delta', content: '' } })).toBe('opening');
    expect(classifyPreContentEvent({ type: 'content_block_delta', delta: { type: 'compaction_delta', content: 'chunk' } })).toBe('content');
    expect(classifyPreContentEvent({ type: 'content_block_delta', delta: { type: 'compaction_delta', encrypted_content: 'enc_chunk' } })).toBe('content');
  });
});
