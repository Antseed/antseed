const MAX_EVENT_CHARS = 4 * 1024 * 1024;
const MAX_EVENT_NAME_CHARS = 128;

function isErrorEventName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === 'error' || lower === 'response.failed';
}

/** Matches `@antseed/api-adapter`'s `isStreamError` without requiring new runtime imports from `@antseed/node`. */
function isErrorPayload(payload: Record<string, unknown>): boolean {
  if (typeof payload.type === 'string' && isErrorEventName(payload.type)) return true;
  return Boolean(payload.error && typeof payload.error === 'object' && !Array.isArray(payload.error));
}

/** Whether text can hold an error payload at all: an ordinary token of a stream is never parsed. */
const mayHoldError = (text: string): boolean => /"error"|response\.failed/i.test(text);

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * Self-contained SSE application-error detector for HTTP 200 streams in HttpRelay: mirrors `StreamOutcome`'s
 * line/multiline event state machine so `event: error`, `event: response.failed`, and JSON error frames are
 * detected across chunk boundaries without false positives on pretty-printed multiline JSON or oversized
 * non-data lines, and without depending on runtime exports added in newer `@antseed/node` releases.
 */
export class SseErrorDetector {
  failed = false;
  private readonly _decoder = new TextDecoder();
  private _line = '';
  private _lineOverflowed = false;
  private _lineIsData = false;
  private _pendingCr = false;
  private _event = '';
  private _data = '';
  private _dataLines = 0;
  private _dataOverflowed = false;
  private _firstLineStatus: 'none' | 'parsed' | 'overflowed' | 'other' = 'none';
  private _parsedAnyLine = false;
  private _hasNonJsonLine = false;
  private _lineFailed = false;

  observe(chunk: Uint8Array): void {
    if (this.failed || chunk.byteLength === 0) return;
    const text = this._decoder.decode(chunk, { stream: true });
    if (text.length > 0) this._feed(text);
  }

  finish(): void {
    if (this.failed) return;
    const rest = this._decoder.decode();
    if (rest.length > 0) this._feed(rest);
    if (this._pendingCr) {
      this._pendingCr = false;
      this._flushLine(true);
    }
    if (this._lineOverflowed || this._line.length > 0) this._flushLine(false);
    this._dispatch();
  }

  private _feed(text: string): void {
    let start = 0;
    if (this._pendingCr) {
      this._pendingCr = false;
      if (text.charCodeAt(0) === 10) start = 1;
      this._flushLine(true);
      if (this.failed) return;
    }
    for (let i = start; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code !== 10 && code !== 13) continue;
      if (i > start) this._appendLine(text.slice(start, i));
      if (code === 13) {
        if (i + 1 < text.length) {
          if (text.charCodeAt(i + 1) === 10) i += 1;
          this._flushLine(true);
        } else {
          this._pendingCr = true;
        }
      } else {
        this._flushLine(true);
      }
      start = i + 1;
      if (this.failed) return;
    }
    if (start < text.length) this._appendLine(text.slice(start));
  }

  private _appendLine(part: string): void {
    if (this._lineOverflowed || part.length === 0) return;
    if (this._line.length + part.length > MAX_EVENT_CHARS) {
      this._lineIsData = this._line.length >= 5
        ? this._line.startsWith('data:')
        : (this._line + part.slice(0, 5 - this._line.length)).startsWith('data:');
      this._line = '';
      this._lineOverflowed = true;
      return;
    }
    this._line += part;
  }

  private _flushLine(completedLine: boolean): void {
    const line = this._line;
    const overflowed = this._lineOverflowed;
    const isData = this._lineIsData;
    this._line = '';
    this._lineOverflowed = false;
    this._lineIsData = false;
    if (overflowed) {
      if (isData) this._markDataOverflowed();
      return;
    }
    this._handleLine(line, completedLine);
  }

  private _markDataOverflowed(): void {
    if (this._dataLines === 0) {
      this._firstLineStatus = 'overflowed';
    } else if (this._dataLines === 1 && !this._dataOverflowed) {
      this._inspectFirstLine();
    }
    this._data = '';
    this._dataOverflowed = true;
    this._dataLines += 1;
  }

  private _handleLine(line: string, completedLine: boolean): void {
    if (this.failed) return;
    if (line === '') {
      this._dispatch();
      return;
    }
    if (line.startsWith('event:')) {
      this._event = line.slice(6).trim().slice(0, MAX_EVENT_NAME_CHARS);
      if (isErrorEventName(this._event)) this.failed = true;
      return;
    }
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5);
    const payload = raw.startsWith(' ') ? raw.slice(1) : raw;
    if (this._dataLines > 0) {
      if (this._dataLines === 1 && !this._dataOverflowed) {
        this._inspectFirstLine();
      }
      this._inspectStandaloneLine(payload, false, completedLine);
    }
    if (!this._dataOverflowed) {
      const added = (this._dataLines === 0 ? 0 : 1) + payload.length;
      if (this._data.length + added > MAX_EVENT_CHARS) {
        this._data = '';
        this._dataOverflowed = true;
      } else {
        this._data = this._dataLines === 0 ? payload : `${this._data}\n${payload}`;
      }
    }
    this._dataLines += 1;
  }

  private _inspectFirstLine(): void {
    this._firstLineStatus = this._inspectStandaloneLine(this._data, true, false) ? 'parsed' : 'other';
  }

  private _inspectStandaloneLine(line: string, forceParse: boolean, trackNonJson: boolean): boolean {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed === '[DONE]') return false;
    const trackStructure = trackNonJson && this._firstLineStatus === 'overflowed' && !this._hasNonJsonLine;
    if (!forceParse && !trackStructure && this._lineFailed) return false;
    const event = this._parseEvent(trimmed, !(forceParse || trackStructure));
    if (!event) {
      if (trackNonJson) this._hasNonJsonLine = true;
      return false;
    }
    this._parsedAnyLine = true;
    if (isErrorPayload(event)) this._lineFailed = true;
    return true;
  }

  private _linesStandAlone(): boolean {
    if (!this._dataOverflowed) return true;
    if (!this._parsedAnyLine) return false;
    if (this._firstLineStatus === 'parsed') return true;
    return this._firstLineStatus === 'overflowed' && !this._hasNonJsonLine;
  }

  private _dispatch(): void {
    if (this._dataLines > 0 && !this.failed && !isErrorEventName(this._event)) {
      const event = this._dataOverflowed ? null : this._parseEvent(this._data, true);
      if (event) {
        if (isErrorPayload(event)) this.failed = true;
      } else if (this._linesStandAlone() && this._lineFailed) {
        this.failed = true;
      }
    }
    this._event = '';
    this._data = '';
    this._dataLines = 0;
    this._dataOverflowed = false;
    this._firstLineStatus = 'none';
    this._parsedAnyLine = false;
    this._hasNonJsonLine = false;
    this._lineFailed = false;
  }

  private _parseEvent(raw: string, errorHintOnly: boolean): Record<string, unknown> | null {
    const payload = raw.trim();
    if (payload === '' || payload === '[DONE]' || !payload.startsWith('{')) return null;
    if (errorHintOnly && !mayHoldError(payload)) return null;
    return parseJsonObject(payload);
  }
}
