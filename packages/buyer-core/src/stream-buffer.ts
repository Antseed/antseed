import { isStreamError } from '@antseed/api-adapter';
import { extractChatEventText } from './estimated-usage.js';
import { estimateTokensFromText } from './pricing.js';
import { NOT_JSON, UsageTally, parseSseJson, readSseJsonValues, type ResponseUsage } from './response-usage.js';

const EMPTY = new Uint8Array(0);
const MAX_SSE_USAGE_CHARS = 1024 * 1024;
const CHAT_TEXT_FLUSH_CHARS = 8 * 1024;
const DETACH_SLAB_MIN_BYTES = 16 * 1024;
const PARTIAL_DETACH_MIN_BYTES = 4 * 1024;

export interface StreamedUsageSummary {
  reportedUsage: ResponseUsage | null;
  estimatedChatOutputTokens: number | null;
}

// Tail-retaining chunk buffer bounded to `maxBytes` with O(1) amortized eviction.
export class BoundedChunkBuffer {
  readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private head = 0;
  private headOffset = 0;
  private totalBytes = 0;

  constructor(maxBytes: number) {
    if (!Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new RangeError(`maxBytes must be a finite number >= 1, got ${maxBytes}`);
    }
    this.maxBytes = Math.floor(maxBytes);
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  *retainedChunks(): Generator<Uint8Array> {
    for (let i = this.head; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      yield i === this.head && this.headOffset > 0 ? chunk.subarray(this.headOffset) : chunk;
    }
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;

    if (chunk.length >= this.maxBytes) {
      const tail = chunk.length > this.maxBytes
        ? chunk.slice(chunk.length - this.maxBytes)
        : this.detachIfOversizedSlab(chunk);
      this.chunks = [tail];
      this.head = 0;
      this.headOffset = 0;
      this.totalBytes = tail.length;
      return;
    }

    this.chunks.push(this.detachIfOversizedSlab(chunk));
    this.totalBytes += chunk.length;
    if (this.totalBytes <= this.maxBytes) return;

    let excess = this.totalBytes - this.maxBytes;
    while (excess > 0 && this.head < this.chunks.length) {
      const first = this.chunks[this.head]!;
      const available = first.length - this.headOffset;
      if (available <= excess) {
        excess -= available;
        this.totalBytes -= available;
        this.chunks[this.head] = EMPTY;
        this.head += 1;
        this.headOffset = 0;
      } else {
        this.headOffset += excess;
        this.totalBytes -= excess;
        excess = 0;
        if (first.length >= PARTIAL_DETACH_MIN_BYTES && this.headOffset * 2 >= first.length) {
          this.chunks[this.head] = first.slice(this.headOffset);
          this.headOffset = 0;
        }
      }
    }

    if (this.head > 0 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  toUint8Array(): Uint8Array {
    if (this.totalBytes === 0) return EMPTY;
    if (this.chunks.length - this.head === 1 && this.headOffset === 0) {
      return this.chunks[this.head]!;
    }
    const output = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const slice of this.retainedChunks()) {
      output.set(slice, offset);
      offset += slice.length;
    }
    return output;
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  private detachIfOversizedSlab(chunk: Uint8Array): Uint8Array {
    const slabLimit = Math.max(this.maxBytes * 2, DETACH_SLAB_MIN_BYTES);
    return chunk.buffer.byteLength > slabLimit ? chunk.slice() : chunk;
  }
}

// Incremental SSE usage + fallback chat output token folder in bounded memory.
export class StreamingUsageTracker {
  private readonly decoder = new TextDecoder();
  private readonly tally = new UsageTally();
  private pendingLine = '';
  private pendingLineOverflowed = false;
  private dataLines: string[] = [];
  private eventChars = 0;
  private eventOverflowed = false;
  private sawChatError = false;
  private sawChoices = false;
  private pendingChatText = '';
  private estimatedChatOutputTokens = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.consumeText(this.decoder.decode(chunk, { stream: true }));
  }

  finish(): StreamedUsageSummary {
    const tail = this.decoder.decode();
    if (tail.length > 0) this.consumeText(tail);
    if (this.pendingLineOverflowed) {
      this.pendingLine = '';
      this.pendingLineOverflowed = false;
    } else if (this.pendingLine.length > 0) {
      const line = this.pendingLine;
      this.pendingLine = '';
      if (line.trim() !== '') this.handleLine(line);
    }
    this.flushEvent();
    if (!this.sawChatError && this.pendingChatText.length > 0) {
      this.estimatedChatOutputTokens += estimateTokensFromText(this.pendingChatText);
      this.pendingChatText = '';
    }
    return {
      reportedUsage: this.tally.reported ? this.tally.usage : null,
      estimatedChatOutputTokens: this.sawChoices && !this.sawChatError ? this.estimatedChatOutputTokens : null,
    };
  }

  private consumeText(text: string): void {
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl === -1) {
        this.appendPending(text, start, text.length);
        return;
      }
      if (this.pendingLineOverflowed) {
        this.pendingLine = '';
        this.pendingLineOverflowed = false;
      } else if (this.pendingLine.length + (nl - start) > MAX_SSE_USAGE_CHARS) {
        this.pendingLine = '';
      } else {
        const segment = text.slice(start, nl);
        const fullLine = this.pendingLine.length > 0 ? this.pendingLine + segment : segment;
        this.pendingLine = '';
        this.handleLine(fullLine);
      }
      start = nl + 1;
    }
  }

  private appendPending(text: string, start: number, end: number): void {
    if (this.pendingLineOverflowed || start >= end) return;
    if (this.pendingLine.length + (end - start) > MAX_SSE_USAGE_CHARS) {
      this.pendingLine = '';
      this.pendingLineOverflowed = true;
      return;
    }
    this.pendingLine += text.slice(start, end);
  }

  private observeValue(value: unknown): void {
    this.tally.add(value);
    if (this.sawChatError || !value || typeof value !== 'object' || Array.isArray(value)) return;
    if (isStreamError(value as Record<string, unknown>)) {
      this.sawChatError = true;
      this.pendingChatText = '';
      this.estimatedChatOutputTokens = 0;
      return;
    }
    const text = extractChatEventText(value);
    if (text === null) return;
    this.sawChoices = true;
    if (text.length === 0) return;
    this.appendChatText(text);
  }

  private appendChatText(text: string): void {
    this.pendingChatText += text;
    if (this.pendingChatText.length < CHAT_TEXT_FLUSH_CHARS) return;
    // Flush on whitespace boundaries so tokenx produces the same count as on the full text.
    let cut = -1;
    for (let i = this.pendingChatText.length - 1; i >= 0; i--) {
      const code = this.pendingChatText.charCodeAt(i);
      if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) {
        cut = i;
        break;
      }
    }
    if (cut > 0) {
      this.estimatedChatOutputTokens += estimateTokensFromText(this.pendingChatText.slice(0, cut + 1));
      this.pendingChatText = this.pendingChatText.slice(cut + 1);
    }
    if (this.pendingChatText.length >= CHAT_TEXT_FLUSH_CHARS) {
      this.estimatedChatOutputTokens += estimateTokensFromText(this.pendingChatText);
      this.pendingChatText = '';
    }
  }

  private observeJsonLine(payload: string): boolean {
    const parsed = parseSseJson(payload);
    if (parsed === NOT_JSON) return false;
    this.observeValue(parsed);
    return true;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === '') {
      this.flushEvent();
      return;
    }
    if (!trimmed.startsWith('data:')) {
      if (trimmed.startsWith('event:') && trimmed.slice(6).trim() === 'error') {
        this.sawChatError = true;
        this.pendingChatText = '';
        this.estimatedChatOutputTokens = 0;
      }
      return;
    }
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    // A standalone JSON value with no pending fragments can never join with later lines into valid JSON.
    if (this.dataLines.length === 0 && !this.eventOverflowed && this.observeJsonLine(payload)) return;

    if (this.eventOverflowed) {
      this.observeJsonLine(payload);
      return;
    }

    if (this.eventChars + payload.length + 1 > MAX_SSE_USAGE_CHARS) {
      for (const prev of this.dataLines) this.observeJsonLine(prev);
      this.dataLines = [];
      this.eventChars = 0;
      this.eventOverflowed = true;
      this.observeJsonLine(payload);
      return;
    }

    this.dataLines.push(payload);
    this.eventChars += payload.length + 1;
  }

  private flushEvent(): void {
    if (this.dataLines.length > 0) {
      for (const value of readSseJsonValues(this.dataLines)) {
        this.observeValue(value);
      }
      this.dataLines = [];
      this.eventChars = 0;
    }
    this.eventOverflowed = false;
  }
}
