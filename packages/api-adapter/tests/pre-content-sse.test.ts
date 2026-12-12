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

  it('extractStreamErrorDetails distinguishes seller-caused vs request-caused in-stream errors', () => {
    expect(extractStreamErrorDetails({
      type: 'response.failed',
      response: { error: { code: 'server_is_overloaded', message: 'Busy' } },
    })).toEqual({
      code: 'server_is_overloaded',
      type: null,
      message: 'Busy',
      requestCaused: false,
    });

    expect(extractStreamErrorDetails({
      type: 'response.failed',
      response: { error: { code: 'context_length_exceeded', message: 'Too many tokens' } },
    })).toEqual({
      code: 'context_length_exceeded',
      type: null,
      message: 'Too many tokens',
      requestCaused: true,
    });

    expect(extractStreamErrorDetails({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Bad parameter' },
    })).toEqual({
      code: null,
      type: 'invalid_request_error',
      message: 'Bad parameter',
      requestCaused: true,
    });

    for (const code of ['invalid_request', 'max_tokens_exceeded', 'validation_error']) {
      expect(extractStreamErrorDetails({
        type: 'response.failed',
        response: { error: { code, message: 'bad input' } },
      })?.requestCaused, code).toBe(true);
    }

    expect(extractStreamErrorDetails({ type: 'response.completed' })).toBeNull();
  });

  it('isEarlyFailedSseResponse detects early-failed / pre-content-EOF streams and never falsely flags delivered or fail-open streams', () => {
    // True cases (early failed / premature EOF / keepalive-only / mid-frame truncation)
    const earlyFailed: Array<[string, Record<string, string>, string]> = [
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

  it('classifies Responses metadata events, request-caused policy/audio/access-program codes, and Anthropic compaction shells', () => {
    // Responses non-content metadata events stay 'opening' (both by data.type and by SSE event name)
    expect(classifyPreContentEvent({ type: 'response.metadata', metadata: { type: 'safety_buffering' } })).toBe('opening');
    expect(classifyPreContentEvent({ type: 'codex.response.metadata', headers: { 'openai-model': 'example-model' } })).toBe('opening');
    expect(classifyPreContentEvent({ type: 'responsesapi.websocket_timing', timing_ms: 12 })).toBe('opening');
    expect(classifyPreContentEvent({ headers: { 'openai-model': 'example-model' } }, 'codex.response.metadata')).toBe('opening');
    expect(classifyPreContentEvent({ timing_ms: 12 }, 'responsesapi.websocket_timing')).toBe('opening');

    // response.created -> response.metadata -> response.failed(server_is_overloaded) is early-failed
    const metadataThenFailed = enc.encode(
      'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\n\n'
      + 'event: response.metadata\ndata: {"type":"response.metadata","headers":{"openai-model":"example-model"}}\n\n'
      + 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded","message":"At capacity"}}}\n\n',
    );
    expect(isEarlyFailedSseResponse({ statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: metadataThenFailed })).toBe(true);

    // Non-retryable policy, audio, and access-program error codes are requestCaused: true even without error.type
    for (const code of [
      'cyber_policy',
      'bio_policy',
      'misalignment_policy_violation',
      'audio_too_large',
      'audio_too_short',
      'invalid_audio',
      'invalid_audio_data',
      'invalid_audio_format',
      'missing_audio_sample_rate',
      'invalid_access_program',
      'unsupported_access_program',
    ]) {
      const details = extractStreamErrorDetails({
        type: 'response.failed',
        response: { status: 'failed', error: { code, message: `Rejected: ${code}` } },
      }, 'response.failed');
      expect(details?.code).toBe(code);
      expect(details?.requestCaused).toBe(true);
    }

    // Anthropic compaction empty shells stay 'opening'; non-empty compaction commits as 'content'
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
