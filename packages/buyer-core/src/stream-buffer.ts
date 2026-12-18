const EMPTY = new Uint8Array(0);
const INITIAL_SLAB_BYTES = 4 * 1024;
const MAX_SLAB_BYTES = 64 * 1024;

// Fail-closed stream accumulator coalescing chunks into fixed-size slabs capped at `maxBytes`.
export class BoundedChunkBuffer {
  readonly maxBytes: number;
  private slabs: Uint8Array[] = [];
  private tailUsed = 0;
  private totalBytes = 0;
  private nextSlabBytes = INITIAL_SLAB_BYTES;

  constructor(maxBytes: number) {
    if (!Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new RangeError(`maxBytes must be a finite number >= 1, got ${maxBytes}`);
    }
    this.maxBytes = Math.floor(maxBytes);
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  // Exposed for fragmentation tests verifying allocation count stays independent of chunk count.
  get slabCount(): number {
    return this.slabs.length;
  }

  /** Appends `chunk` into coalesced slabs, or returns `false` without mutating state if it would exceed `maxBytes`. */
  tryAppend(chunk: Uint8Array): boolean {
    if (chunk.length === 0) return true;
    if (this.totalBytes + chunk.length > this.maxBytes) return false;

    let offset = 0;
    while (offset < chunk.length) {
      let current = this.slabs.at(-1);
      if (!current || this.tailUsed === current.length) {
        const remainingBudget = this.maxBytes - this.totalBytes;
        const needed = chunk.length - offset;
        const size = Math.min(remainingBudget, Math.max(this.nextSlabBytes, needed));
        current = new Uint8Array(size);
        this.slabs.push(current);
        this.tailUsed = 0;
        if (this.nextSlabBytes < MAX_SLAB_BYTES) {
          this.nextSlabBytes = Math.min(MAX_SLAB_BYTES, this.nextSlabBytes * 2);
        }
      }
      const space = current.length - this.tailUsed;
      const take = Math.min(space, chunk.length - offset);
      current.set(chunk.subarray(offset, offset + take), this.tailUsed);
      this.tailUsed += take;
      this.totalBytes += take;
      offset += take;
    }
    return true;
  }

  toUint8Array(): Uint8Array {
    if (this.totalBytes === 0) return EMPTY;
    if (this.slabs.length === 1) {
      const only = this.slabs[0]!;
      return this.tailUsed === only.length ? only : only.slice(0, this.tailUsed);
    }
    const output = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (let i = 0; i < this.slabs.length; i++) {
      const slab = this.slabs[i]!;
      const slice = i === this.slabs.length - 1 ? slab.subarray(0, this.tailUsed) : slab;
      output.set(slice, offset);
      offset += slice.length;
    }
    return output;
  }

  clear(): void {
    this.slabs = [];
    this.tailUsed = 0;
    this.totalBytes = 0;
    this.nextSlabBytes = INITIAL_SLAB_BYTES;
  }
}
