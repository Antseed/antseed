import { isStreamError, isStreamErrorType, parseJsonObject, SseLineScanner } from '@antseed/api-adapter';

/** The most characters of one SSE event kept while joining multiline `data:` payloads (matches buyer tracker). */
const MAX_EVENT_CHARS = 4 * 1024 * 1024;
/** The most characters retained for an `event:` name (matches buyer tracker). */
const MAX_EVENT_NAME_CHARS = 128;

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
  /**
   * Output reached the buyer before any error: a generated token, or a finished image or a piece of
   * audio from a media stream. Unlike `firstTokenAt`, it is not a timing for model health.
   */
  delivered = false;
  private readonly _decoder = new TextDecoder();
  private readonly _lineScanner = new SseLineScanner();
  private _partial = '';
  private _partialOverflowed = false;
  private _partialIsData = false;
  private _event = '';
  private _data = '';
  private _dataLines = 0;
  private _firstDataLineNow = 0;
  private _lastDataLineNow = 0;
  private _dataOverflowed = false;
  private _firstLineStatus: 'none' | 'parsed' | 'overflowed' | 'other' = 'none';
  private _parsedAnyLine = false;
  private _hasNonJsonLine = false;
  private _lineFailed = false;
  private _lineFirstTokenAt: number | null = null;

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
    if (this._partialOverflowed || this._partial.length > 0) {
      this._flushPartial(now, false);
    }
    this._dispatch();
  }

  private _feedText(decoded: string, now: number): void {
    this._lineScanner.push(decoded, (start, end, endsLine) => {
      if (this.failed && this.firstTokenAt !== null) return;
      if (start < end) this._appendPartial(decoded, start, end, !endsLine);
      if (endsLine) this._flushPartial(now, true);
    });
  }

  private _appendPartial(source: string, start: number, end: number, detach: boolean): void {
    if (this._partialOverflowed || start >= end) return;
    const len = end - start;
    if (this._partial.length + len > MAX_EVENT_CHARS) {
      this._partialIsData = this._partial.length >= 5
        ? this._partial.startsWith('data:')
        : (this._partial + source.slice(start, Math.min(end, start + 5 - this._partial.length))).startsWith('data:');
      this._partial = '';
      this._partialOverflowed = true;
      return;
    }
    const slice = start === 0 && end === source.length ? source : source.slice(start, end);
    const fragment = detach && source.length >= 1024 && len * 4 < source.length
      ? Buffer.from(slice).toString()
      : slice;
    this._partial = this._partial.length === 0 ? fragment : this._partial + fragment;
  }

  private _flushPartial(now: number, completedLine: boolean): void {
    if (this._partialOverflowed) {
      if (this._partialIsData) this._markDataOverflowed(now);
    } else {
      this._line(this._partial, now, completedLine);
    }
    this._partial = '';
    this._partialOverflowed = false;
    this._partialIsData = false;
  }

  private _markDataOverflowed(now: number): void {
    if (this._dataLines === 0) {
      this._firstDataLineNow = now;
      this._firstLineStatus = 'overflowed';
    } else if (this._dataLines === 1 && !this._dataOverflowed) {
      // Inspect the pending first line before discarding it so an oversized second line
      // does not erase an earlier token or hide a later standalone error.
      this._inspectFirstLine();
    }
    this._lastDataLineNow = now;
    this._data = '';
    this._dataOverflowed = true;
    this._dataLines += 1;
  }

  private _line(line: string, now: number, completedLine: boolean): void {
    if (this.failed && this.firstTokenAt !== null) return;
    if (line === '') {
      this._dispatch();
      return;
    }
    if (line.startsWith('event:')) {
      this._event = line.slice(6).trim().slice(0, MAX_EVENT_NAME_CHARS);
      if (isStreamErrorType(this._event)) this.failed = true;
      return;
    }
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5);
    const payload = raw.startsWith(' ') ? raw.slice(1) : raw;
    // Once an event has a second `data:` line, inspect standalone lines too so
    // line-delimited streams without blank separators still report errors and TTFT.
    if (this._dataLines === 0) {
      this._firstDataLineNow = now;
    } else {
      if (this._dataLines === 1 && !this._dataOverflowed) {
        this._inspectFirstLine();
      }
      this._inspectStandaloneLine(payload, now, false, completedLine);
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

  private _inspectFirstLine(): void {
    this._firstLineStatus = this._inspectStandaloneLine(this._data, this._firstDataLineNow, true, false)
      ? 'parsed'
      : 'other';
  }

  private _inspectStandaloneLine(line: string, now: number, forceParse: boolean, trackNonJson: boolean): boolean {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed === '[DONE]') return false;
    const hasFirstToken = this.firstTokenAt !== null || this._lineFirstTokenAt !== null;
    // When line 1 overflowed, still verify whether later completed lines are valid JSON
    // so a pretty-printed closing line (`]}`) rules out line-delimited fallback.
    const trackStructure = trackNonJson && this._firstLineStatus === 'overflowed' && !this._hasNonJsonLine;
    if (!forceParse && !trackStructure && this._lineFailed && hasFirstToken) return false;
    const event = this._parseEvent(trimmed, forceParse || trackStructure ? false : hasFirstToken);
    if (!event) {
      if (trackNonJson) this._hasNonJsonLine = true;
      return false;
    }
    this._parsedAnyLine = true;
    if (isStreamError(event)) this._lineFailed = true;
    else {
      if (!hasFirstToken && carriesGeneratedOutput(event)) this._lineFirstTokenAt = now;
      if (!this.failed && !this._lineFailed && carriesDeliveredOutput(event)) this.delivered = true;
    }
    return true;
  }

  private _linesStandAlone(): boolean {
    if (!this._dataOverflowed) return true;
    if (!this._parsedAnyLine) return false;
    if (this._firstLineStatus === 'parsed') return true;
    return this._firstLineStatus === 'overflowed' && !this._hasNonJsonLine;
  }

  private _dispatch(): void {
    if (this._dataLines > 0 && !isStreamErrorType(this._event)) {
      // An event too large to inspect (a finished image, say) still reached the buyer.
      if (this._dataOverflowed && !this.failed) this.delivered = true;
      const event = this._dataOverflowed ? null : this._parseEvent(this._data, this.firstTokenAt !== null);
      if (event) {
        if (isStreamError(event)) this.failed = true;
        else {
          if (this.firstTokenAt === null && carriesGeneratedOutput(event)) this.firstTokenAt = this._lastDataLineNow;
          if (!this.failed && carriesDeliveredOutput(event)) this.delivered = true;
        }
      } else if (this._linesStandAlone()) {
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
    this._firstLineStatus = 'none';
    this._parsedAnyLine = false;
    this._hasNonJsonLine = false;
    this._lineFailed = false;
    this._lineFirstTokenAt = null;
  }

  private _parseEvent(raw: string, hasFirstToken: boolean): Record<string, unknown> | null {
    const payload = raw.trim();
    if (payload === '' || payload === '[DONE]' || !payload.startsWith('{')) return null;
    // Once the first token is in, only an error is worth parsing for.
    if (hasFirstToken && this.delivered && !payload.includes('"error"') && !payload.includes('response.failed')) return null;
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

/** Generated output, or a finished image or a piece of audio from an image or speech stream. */
function carriesDeliveredOutput(event: Record<string, unknown>): boolean {
  if (carriesGeneratedOutput(event)) return true;
  if (typeof event.type !== 'string') return false;
  // OpenAI images: `image_generation.completed` / `image_edit.completed` carry the final image.
  if (event.type.endsWith('.completed') && (nonEmpty(event.b64_json) || nonEmpty(event.url))) return true;
  // OpenAI speech: audio arrives in `speech.audio.delta` events.
  return event.type.endsWith('.audio.delta') && nonEmpty(event.audio);
}
