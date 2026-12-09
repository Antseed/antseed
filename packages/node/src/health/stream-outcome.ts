import { isStreamError, isStreamErrorType, parseJsonObject } from '@antseed/api-adapter';

/** The most characters of one SSE event kept while joining multiline `data:` payloads (matches buyer tracker). */
const MAX_EVENT_CHARS = 4 * 1024 * 1024;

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
  private _partialOverflowed = false;
  private _partialIsData = false;
  private _event = '';
  private _data = '';
  private _dataLines = 0;
  private _firstDataLineNow = 0;
  private _lastDataLineNow = 0;
  private _dataOverflowed = false;
  private _firstLineStandalone = false;
  private _lineFailed = false;
  private _lineFirstTokenAt: number | null = null;
  /** The last chunk ended with `\r`: a `\n` opening the next is the same line break. */
  private _pendingCr = false;

  observe(data: Uint8Array, now = Date.now()): void {
    if (data.length === 0 || (this.failed && this.firstTokenAt !== null)) return;
    const decoded = this._decoder.decode(data, { stream: true });
    if (decoded.length > 0) this._feedText(decoded, now);
  }

  /** Flushes any trailing partial line or event at end of stream. */
  finish(now = Date.now()): void {
    if (this.failed && this.firstTokenAt !== null) return;
    const rest = this._decoder.decode();
    if (rest.length > 0) this._feedText(rest, now);
    if (this._partialOverflowed) {
      if (this._partialIsData) this._markDataOverflowed(now);
    } else if (this._partial.length > 0) {
      this._line(this._partial, now);
    }
    this._partial = '';
    this._partialOverflowed = false;
    this._partialIsData = false;
    this._dispatch(this._dataLines > 0 ? this._lastDataLineNow : now);
  }

  private _feedText(decoded: string, now: number): void {
    let text = decoded;
    if (this._pendingCr) {
      this._pendingCr = false;
      if (text.charCodeAt(0) === 0x0a) text = text.slice(1);
    }
    if (text.length === 0) return;
    // SSE lines end with `\r\n`, `\n` or `\r`.
    this._pendingCr = text.charCodeAt(text.length - 1) === 0x0d;
    const lines = text.split(/\r\n|\r|\n/);
    const last = lines.pop() ?? '';
    if (lines.length === 0) {
      this._appendPartial(last);
      return;
    }
    const first = lines[0]!;
    if (this._partialOverflowed) {
      if (this._partialIsData) this._markDataOverflowed(now);
    } else if (this._partial.length + first.length > MAX_EVENT_CHARS) {
      const isData = this._partial.length >= 5
        ? this._partial.startsWith('data:')
        : (this._partial + first.slice(0, 5 - this._partial.length)).startsWith('data:');
      if (isData) this._markDataOverflowed(now);
    } else {
      this._line(this._partial + first, now);
    }
    this._partial = '';
    this._partialOverflowed = false;
    this._partialIsData = false;
    for (let i = 1; i < lines.length; i += 1) {
      this._line(lines[i]!, now);
    }
    this._appendPartial(last);
  }

  private _appendPartial(text: string): void {
    if (this._partialOverflowed || text.length === 0) return;
    if (this._partial.length + text.length > MAX_EVENT_CHARS) {
      this._partialIsData = this._partial.length >= 5
        ? this._partial.startsWith('data:')
        : (this._partial + text.slice(0, 5 - this._partial.length)).startsWith('data:');
      this._partial = '';
      this._partialOverflowed = true;
      return;
    }
    this._partial += text;
  }

  private _markDataOverflowed(now: number): void {
    if (this._dataLines === 0) this._firstDataLineNow = now;
    this._lastDataLineNow = now;
    this._data = '';
    this._dataOverflowed = true;
    this._dataLines += 1;
  }

  private _line(line: string, now: number): void {
    if (this.failed && this.firstTokenAt !== null) return;
    if (line === '') {
      this._dispatch(now);
      return;
    }
    if (line.startsWith('event:')) {
      this._event = line.slice(6).trim();
      if (isStreamErrorType(this._event)) this.failed = true;
      return;
    }
    if (!line.startsWith('data:')) return;
    if (line.length > MAX_EVENT_CHARS) {
      this._markDataOverflowed(now);
      return;
    }
    const raw = line.slice(5);
    const payload = raw.startsWith(' ') ? raw.slice(1) : raw;
    // Once an event has a second `data:` line, inspect standalone lines too so
    // line-delimited streams without blank separators still report errors and TTFT.
    if (this._dataLines === 0) {
      this._firstDataLineNow = now;
    } else if (this._dataLines === 1 && !this._dataOverflowed) {
      this._firstLineStandalone = this._inspectStandaloneLine(this._data, this._firstDataLineNow, true);
    }
    if (this._dataLines >= 1) {
      this._inspectStandaloneLine(payload, now, false);
    }
    this._lastDataLineNow = now;
    if (!this._dataOverflowed) {
      const addedLength = (this._dataLines === 0 ? 0 : 1) + payload.length;
      if (this._data.length + addedLength > MAX_EVENT_CHARS) {
        this._data = '';
        this._dataOverflowed = true;
      } else {
        this._data = this._dataLines === 0 ? payload : `${this._data}\n${payload}`;
      }
    }
    this._dataLines += 1;
  }

  private _inspectStandaloneLine(line: string, now: number, forceParse: boolean): boolean {
    const hasFirstToken = this.firstTokenAt !== null || this._lineFirstTokenAt !== null;
    if (!forceParse && this._lineFailed && hasFirstToken) return false;
    const event = this._parseEvent(line, forceParse ? false : hasFirstToken);
    if (!event) return false;
    if (isStreamError(event)) this._lineFailed = true;
    else if (!hasFirstToken && carriesGeneratedOutput(event)) {
      this._lineFirstTokenAt = now;
    }
    return true;
  }

  private _dispatch(now: number): void {
    if (this._dataLines > 0 && !isStreamErrorType(this._event)) {
      const event = this._dataOverflowed ? null : this._parseEvent(this._data, this.firstTokenAt !== null);
      if (event) {
        if (isStreamError(event)) this.failed = true;
        else if (this.firstTokenAt === null && carriesGeneratedOutput(event)) this.firstTokenAt = now;
      } else if (!this._dataOverflowed || this._firstLineStandalone) {
        if (this._lineFailed) this.failed = true;
        if (this.firstTokenAt === null && this._lineFirstTokenAt !== null) this.firstTokenAt = this._lineFirstTokenAt;
      }
    }
    this._event = '';
    this._data = '';
    this._dataLines = 0;
    this._firstDataLineNow = 0;
    this._lastDataLineNow = 0;
    this._dataOverflowed = false;
    this._firstLineStandalone = false;
    this._lineFailed = false;
    this._lineFirstTokenAt = null;
  }

  private _parseEvent(raw: string, hasFirstToken: boolean): Record<string, unknown> | null {
    const payload = raw.trim();
    if (payload === '' || payload === '[DONE]' || !payload.startsWith('{')) return null;
    // Once the first token is in, only an error is worth parsing for.
    if (hasFirstToken && !payload.includes('"error"') && !payload.includes('response.failed')) return null;
    return parseJsonObject(payload);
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
