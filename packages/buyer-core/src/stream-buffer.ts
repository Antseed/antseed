const EMPTY = new Uint8Array(0);
const INITIAL_SLAB_BYTES = 4 * 1024;
const MAX_SLAB_BYTES = 64 * 1024;

// Stream accumulator coalescing chunks into slabs growing from 4 KiB up to 64 KiB
// (or larger for a single oversized chunk), optionally capped at `maxBytes`.
export class BoundedChunkBuffer {
  readonly maxBytes: number | undefined;
  private slabs: Uint8Array[] = [];
  private tailUsed = 0;
  private totalBytes = 0;
  private nextSlabBytes = INITIAL_SLAB_BYTES;

  constructor(maxBytes?: number) {
    if (maxBytes === undefined) {
      this.maxBytes = undefined;
      return;
    }
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new RangeError(`maxBytes must be a finite number >= 0, got ${maxBytes}`);
    }
    const floored = Math.floor(maxBytes);
    this.maxBytes = floored === 0 ? 0 : floored;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get allocatedBytes(): number {
    const tail = this.slabs.at(-1);
    return this.totalBytes + (tail ? tail.length - this.tailUsed : 0);
  }

  // Exposed for fragmentation tests verifying allocation count stays independent of chunk count.
  get slabCount(): number {
    return this.slabs.length;
  }

  /** Appends `chunk` into coalesced slabs, or returns `false` without mutating state if it would exceed `maxBytes`. */
  tryAppend(chunk: Uint8Array): boolean {
    if (chunk.length === 0) return true;
    if (this.maxBytes !== undefined && this.totalBytes + chunk.length > this.maxBytes) return false;

    let offset = 0;
    const current = this.slabs.at(-1);
    if (current && this.tailUsed < current.length) {
      const take = Math.min(current.length - this.tailUsed, chunk.length);
      current.set(take === chunk.length ? chunk : chunk.subarray(0, take), this.tailUsed);
      this.tailUsed += take;
      this.totalBytes += take;
      offset = take;
    }
    if (offset < chunk.length) {
      const needed = chunk.length - offset;
      const desired = Math.max(this.nextSlabBytes, needed);
      const size = this.maxBytes === undefined ? desired : Math.min(this.maxBytes - this.totalBytes, desired);
      const slab = new Uint8Array(size);
      slab.set(offset === 0 ? chunk : chunk.subarray(offset));
      this.slabs.push(slab);
      this.tailUsed = needed;
      this.totalBytes += needed;
      if (this.nextSlabBytes < MAX_SLAB_BYTES) {
        this.nextSlabBytes = Math.min(MAX_SLAB_BYTES, this.nextSlabBytes * 2);
      }
    }
    return true;
  }

  /** Assembles `prefix` plus buffered bytes in one pass while releasing each slab slot and resetting the buffer. */
  takeUint8Array(prefix: Uint8Array = EMPTY): Uint8Array {
    if (this.totalBytes === 0) {
      this.clear();
      return prefix.length === 0 ? EMPTY : prefix;
    }
    if (prefix.length === 0 && this.slabs.length === 1) {
      const only = this.slabs[0]!;
      const result = this.tailUsed === only.length ? only : only.slice(0, this.tailUsed);
      this.clear();
      return result;
    }
    const output = new Uint8Array(prefix.length + this.totalBytes);
    let offset = 0;
    if (prefix.length > 0) {
      output.set(prefix, 0);
      offset = prefix.length;
    }
    const last = this.slabs.length - 1;
    for (let i = 0; i <= last; i++) {
      const slab = this.slabs[i]!;
      this.slabs[i] = EMPTY;
      const slice = i === last ? slab.subarray(0, this.tailUsed) : slab;
      output.set(slice, offset);
      offset += slice.length;
    }
    this.clear();
    return output;
  }

  clear(): void {
    this.slabs = [];
    this.tailUsed = 0;
    this.totalBytes = 0;
    this.nextSlabBytes = INITIAL_SLAB_BYTES;
  }
}
