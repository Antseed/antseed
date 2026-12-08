import { isStreamError, isStreamErrorType } from '@antseed/api-adapter';

/**
 * Watches a streamed answer as it passes through the seller: when the first
 * generated token arrives, and whether the stream reports a failure of its
 * own after a 200 start. Understands the OpenAI chat, OpenAI Responses and
 * Anthropic Messages event streams; start events, empty deltas and
 * keepalives are not tokens.
 */
export class StreamOutcome {
  /** When the first event carrying generated output arrived; null until then, and for unknown formats. */
  firstTokenAt: number | null = null;
  /** The stream reported an error after it started (an upstream error event, or the relay's own when the upstream dropped). */
  failed = false;
  private readonly _decoder = new TextDecoder();
  private _partial = '';
  private _event = '';
  /** The last chunk ended with `\r`: a `\n` opening the next is the same line break. */
  private _pendingCr = false;

  observe(data: Uint8Array, now = Date.now()): void {
    if (data.length === 0 || (this.failed && this.firstTokenAt !== null)) return;
    let decoded = this._decoder.decode(data, { stream: true });
    if (this._pendingCr && decoded.length > 0) {
      this._pendingCr = false;
      if (decoded.charCodeAt(0) === 0x0a) decoded = decoded.slice(1);
    }
    if (decoded.length === 0) return;
    const text = this._partial + decoded;
    // SSE lines end with `\r\n`, `\n` or `\r`.
    this._pendingCr = text.charCodeAt(text.length - 1) === 0x0d;
    // After the first token only an error matters: skip parsing chunks that cannot hold one.
    if (this.firstTokenAt !== null && !text.includes('error') && !text.includes('response.failed')) {
      this._partial = text.slice(Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1);
      return;
    }
    const lines = text.split(/\r\n|\r|\n/);
    this._partial = lines.pop() ?? '';
    for (const line of lines) this._line(line, now);
  }

  private _line(line: string, now: number): void {
    if (line === '') {
      this._event = '';
      return;
    }
    if (line.startsWith('event:')) {
      this._event = line.slice(6).trim();
      if (isStreamErrorType(this._event)) this.failed = true;
      return;
    }
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '' || payload === '[DONE]' || isStreamErrorType(this._event)) return;
    // Once the first token is in, only an error is worth parsing for.
    if (this.firstTokenAt !== null && !payload.includes('"error"') && !payload.includes('response.failed')) return;
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (isStreamError(event)) this.failed = true;
    else if (this.firstTokenAt === null && carriesGeneratedOutput(event)) this.firstTokenAt = now;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' ? value.length > 0 : Array.isArray(value) && value.length > 0;
}

function carriesGeneratedOutput(event: Record<string, unknown>): boolean {
  // OpenAI chat completions: content, reasoning or a tool call in a choice's delta.
  if (Array.isArray(event.choices)) {
    return event.choices.some((choice) => {
      const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : null;
      return delta !== null && (nonEmpty(delta.content) || nonEmpty(delta.reasoning_content) || nonEmpty(delta.reasoning) || nonEmpty(delta.tool_calls));
    });
  }
  if (typeof event.type !== 'string') return false;
  // Anthropic messages: text, thinking or tool input in a content block delta.
  if (event.type === 'content_block_delta') {
    const delta = isRecord(event.delta) ? event.delta : {};
    return nonEmpty(delta.text) || nonEmpty(delta.thinking) || nonEmpty(delta.partial_json);
  }
  // OpenAI Responses: output text, reasoning or function arguments deltas.
  return event.type.startsWith('response.') && event.type.endsWith('.delta') && nonEmpty(event.delta);
}
