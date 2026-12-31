import { describe, expect, it } from 'vitest';
import { ByteBlocks } from '../src/utils/byte-blocks.js';

const BLOCK = 64 * 1024;

describe('ByteBlocks', () => {
  it('keeps many small pieces of one reused buffer in a few blocks', () => {
    const collected = new ByteBlocks();
    const piece = Buffer.alloc(1);
    const expected = Buffer.alloc(4 * BLOCK);
    for (let i = 0; i < expected.length; i += 1) {
      piece[0] = expected[i] = i % 255;
      collected.add(piece);
    }
    piece.fill(255);
    expect(collected.length).toBe(expected.length);
    expect(collected.blockCount).toBe(4);
    expect(expected.equals(collected.concat())).toBe(true);
  });

  it('keeps pieces of every size in order, with every block but the last full', () => {
    const collected = new ByteBlocks();
    const sizes = [0, 1, BLOCK - 2, 3, BLOCK, 5, 3 * BLOCK + 1, 0, 2, BLOCK - 1, 1];
    const pieces = sizes.map((size, i) => Buffer.alloc(size, i + 1));
    for (const piece of pieces) collected.add(piece);
    const expected = Buffer.concat(pieces);
    for (const piece of pieces) piece.fill(0);
    expect(collected.length).toBe(expected.length);
    expect(collected.blockCount).toBeLessThanOrEqual(Math.ceil(expected.length / BLOCK));
    expect(expected.equals(collected.concat())).toBe(true);
  });

  it('is empty before anything is added', () => {
    const collected = new ByteBlocks();
    expect([collected.length, collected.blockCount, collected.concat().length]).toEqual([0, 0, 0]);
  });
});
