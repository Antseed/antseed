/** The smallest block: many small pieces share one, instead of each costing an object of its own. */
const MIN_BLOCK_BYTES = 64 * 1024;

/**
 * Bytes collected piece by piece, as copies: a caller may reuse its buffer once
 * `add` returns. The memory held follows the bytes, not the number of pieces:
 * every block but the last is full.
 */
export class ByteBlocks {
  private readonly blocks: Uint8Array[] = [];
  /** Bytes used of the last block. */
  private used = 0;
  private total = 0;

  get length(): number {
    return this.total;
  }

  get blockCount(): number {
    return this.blocks.length;
  }

  add(data: Uint8Array): void {
    this.total += data.length;
    const last = this.blocks.at(-1);
    const fits = last ? Math.min(data.length, last.length - this.used) : 0;
    last?.set(data.subarray(0, fits), this.used);
    this.used += fits;
    if (fits === data.length) return;
    const rest = data.subarray(fits);
    const block = new Uint8Array(Math.max(rest.length, MIN_BLOCK_BYTES));
    block.set(rest);
    this.blocks.push(block);
    this.used = rest.length;
  }

  /** All of it, in one copy. */
  concat(): Uint8Array {
    return Buffer.concat(this.blocks, this.total);
  }
}
