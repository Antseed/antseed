import { UsageTally, type ResponseUsage } from './response-usage.js';

const EMPTY = new Uint8Array(0);
const NOT_JSON = Symbol('not JSON');
const MAX_SSE_USAGE_CHARS = 1024 * 1024;
const DETACH_SLAB_MIN_BYTES = 16 * 1024;
const PARTIAL_DETACH_MIN_BYTES = 4 * 1024;

function tryParseJson(payload: string): unknown {
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    return NOT_JSON;
  }
}

// Tail-retaining chunk buffer bounded to `maxBytes` with O(1) amortized eviction.
export class BoundedChunkBuffer {
  private chunks: Uint8Array[] = [];
  private head = 0;
  private headOffset = 0;
  private totalBytes = 0;
  private truncated = false;

  readonly maxBytes: number;

  constructor(maxBytes: number) {
    if (!Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new RangeError(`maxBytes must be a finite number >= 1, got ${maxBytes}`);
    }
    this.maxBytes = Math.floor(maxBytes);
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get isTruncated(): boolean {
    return this.truncated;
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
      if (this.totalBytes > 0 || chunk.length > this.maxBytes) this.truncated = true;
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

    this.truncated = true;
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

// Incremental SSE usage folder mirroring `readStreamEvents` + `UsageTally` in bounded memory.
export class StreamingUsageTracker {
  private readonly decoder = new TextDecoder();
  private readonly tally = new UsageTally();
  private pendingLine = '';
  private pendingLineOverflowed = false;
  private dataLines: string[] = [];
  private eventChars = 0;
  private eventOverflowed = false;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.consumeText(this.decoder.decode(chunk, { stream: true }));
  }

  finish(): ResponseUsage | undefined {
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
    return this.tally.reported ? this.tally.usage : undefined;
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

  private addJson(payload: string): boolean {
    const parsed = tryParseJson(payload);
    if (parsed === NOT_JSON) return false;
    this.tally.add(parsed);
    return true;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === '') {
      this.flushEvent();
      return;
    }
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    // A standalone JSON value with no pending fragments can never join with later lines into valid JSON.
    if (this.dataLines.length === 0 && !this.eventOverflowed && this.addJson(payload)) return;

    if (this.eventOverflowed) {
      this.addJson(payload);
      return;
    }

    if (this.eventChars + payload.length + 1 > MAX_SSE_USAGE_CHARS) {
      for (const prev of this.dataLines) this.addJson(prev);
      this.dataLines = [];
      this.eventChars = 0;
      this.eventOverflowed = true;
      this.addJson(payload);
      return;
    }

    this.dataLines.push(payload);
    this.eventChars += payload.length + 1;
  }

  private flushEvent(): void {
    if (this.dataLines.length > 0) {
      const joined = this.dataLines.length > 1 ? this.addJson(this.dataLines.join('\n')) : false;
      if (!joined) {
        for (const payload of this.dataLines) this.addJson(payload);
      }
      this.dataLines = [];
      this.eventChars = 0;
    }
    this.eventOverflowed = false;
  }
}
