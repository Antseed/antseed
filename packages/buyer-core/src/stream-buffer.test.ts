import { describe, expect, it } from 'vitest';
import { BoundedChunkBuffer } from './stream-buffer.js';

describe('BoundedChunkBuffer', () => {
  it('rejects non-finite or < 1 maxBytes and floors valid fractional caps', () => {
    for (const invalid of [Number.NaN, 0, -1, 0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => new BoundedChunkBuffer(invalid)).toThrow(RangeError);
    }
    const buf = new BoundedChunkBuffer(4.9);
    expect(buf.maxBytes).toBe(4);
    expect(buf.tryAppend(new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(buf.tryAppend(new Uint8Array([5]))).toBe(false);
    expect([...buf.toUint8Array()]).toEqual([1, 2, 3, 4]);
  });

  it('reconstructs exact bytes up to maxBytes and rejects overflow without mutating state', () => {
    const buf = new BoundedChunkBuffer(8);
    expect(buf.tryAppend(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(buf.tryAppend(new Uint8Array([4, 5, 6]))).toBe(true);
    expect(buf.tryAppend(new Uint8Array([7, 8, 9]))).toBe(false);
    expect(buf.byteLength).toBe(6);
    expect(buf.tryAppend(new Uint8Array([7, 8]))).toBe(true);
    expect(buf.byteLength).toBe(8);
    expect([...buf.toUint8Array()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('coalesces 100,000 1-byte chunks into a small bounded number of slabs', () => {
    const count = 100_000;
    const buf = new BoundedChunkBuffer(count);
    const oneByte = new Uint8Array(1);
    for (let i = 0; i < count; i++) {
      oneByte[0] = i & 0xff;
      expect(buf.tryAppend(oneByte)).toBe(true);
    }
    expect(buf.tryAppend(oneByte)).toBe(false);
    expect(buf.byteLength).toBe(count);
    // 4 KiB + 8 KiB + 16 KiB + 32 KiB + ~40 KiB = 5 slabs instead of 100,000 typed arrays.
    expect(buf.slabCount).toBeLessThanOrEqual(6);
    const out = buf.toUint8Array();
    expect(out.length).toBe(count);
    expect(out[0]).toBe(0);
    expect(out[255]).toBe(255);
    expect(out[count - 1]).toBe((count - 1) & 0xff);
  });

  it('copies bytes out of oversized caller slabs and ignores empty chunks', () => {
    const buf = new BoundedChunkBuffer(64);
    const hugeSlab = new Uint8Array(256 * 1024);
    const view = hugeSlab.subarray(100, 108);
    view.set([10, 20, 30, 40, 50, 60, 70, 80]);
    expect(buf.tryAppend(view)).toBe(true);
    for (let i = 0; i < 1_000; i++) expect(buf.tryAppend(new Uint8Array(0))).toBe(true);
    const out = buf.toUint8Array();
    expect(out.buffer.byteLength).toBe(8);
    expect([...out]).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
  });

  it('clears retained slabs and resets byteLength', () => {
    const buf = new BoundedChunkBuffer(64);
    expect(buf.tryAppend(new Uint8Array([1, 2, 3]))).toBe(true);
    buf.clear();
    expect(buf.byteLength).toBe(0);
    expect(buf.slabCount).toBe(0);
    expect([...buf.toUint8Array()]).toEqual([]);
  });
});
