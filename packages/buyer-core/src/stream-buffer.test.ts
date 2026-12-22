import { describe, expect, it } from 'vitest';
import { BoundedChunkBuffer } from './stream-buffer.js';

describe('BoundedChunkBuffer', () => {
  it('rejects non-finite or < 0 maxBytes and floors valid fractional caps', () => {
    for (const invalid of [Number.NaN, -1, -0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => new BoundedChunkBuffer(invalid)).toThrow(RangeError);
    }
    expect(new BoundedChunkBuffer(0.5).maxBytes).toBe(0);
    expect(Object.is(new BoundedChunkBuffer(-0).maxBytes, 0)).toBe(true);
    const buf = new BoundedChunkBuffer(4.9);
    expect(buf.maxBytes).toBe(4);
    expect(buf.tryAppend(new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(buf.tryAppend(new Uint8Array([5]))).toBe(false);
    expect([...buf.takeUint8Array()]).toEqual([1, 2, 3, 4]);
    expect(buf.byteLength).toBe(0);
    expect(buf.allocatedBytes).toBe(0);
    expect(buf.slabCount).toBe(0);
  });

  it('reconstructs exact bytes up to maxBytes and rejects overflow without mutating state', () => {
    const buf = new BoundedChunkBuffer(8);
    expect(buf.tryAppend(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(buf.tryAppend(new Uint8Array([4, 5, 6]))).toBe(true);
    expect(buf.tryAppend(new Uint8Array([7, 8, 9]))).toBe(false);
    expect(buf.byteLength).toBe(6);
    expect(buf.tryAppend(new Uint8Array([7, 8]))).toBe(true);
    expect(buf.byteLength).toBe(8);
    expect([...buf.takeUint8Array()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it.each([
    { label: 'capped', maxBytes: 100_000 },
    { label: 'unbounded', maxBytes: undefined },
  ])('coalesces 100,000 1-byte chunks into a small bounded number of slabs ($label)', ({ maxBytes }) => {
    const count = 100_000;
    const buf = new BoundedChunkBuffer(maxBytes);
    const oneByte = new Uint8Array(1);
    for (let i = 0; i < count; i++) {
      oneByte[0] = i & 0xff;
      expect(buf.tryAppend(oneByte)).toBe(true);
    }
    expect(buf.tryAppend(oneByte)).toBe(maxBytes === undefined);
    const expectedLength = maxBytes === undefined ? count + 1 : count;
    expect(buf.byteLength).toBe(expectedLength);
    // 4 KiB + 8 KiB + 16 KiB + 32 KiB + ~40 KiB = 5 slabs instead of 100,000 typed arrays.
    expect(buf.slabCount).toBeLessThanOrEqual(6);
    const out = buf.takeUint8Array();
    expect(out.length).toBe(expectedLength);
    expect(out[0]).toBe(0);
    expect(out[255]).toBe(255);
    expect(out[count - 1]).toBe((count - 1) & 0xff);
    expect(buf.byteLength).toBe(0);
    expect(buf.slabCount).toBe(0);
  });

  it('copies bytes out of oversized caller slabs and ignores empty chunks', () => {
    const buf = new BoundedChunkBuffer(64);
    const hugeSlab = new Uint8Array(256 * 1024);
    const view = hugeSlab.subarray(100, 108);
    view.set([10, 20, 30, 40, 50, 60, 70, 80]);
    expect(buf.tryAppend(view)).toBe(true);
    for (let i = 0; i < 1_000; i++) expect(buf.tryAppend(new Uint8Array(0))).toBe(true);
    const out = buf.takeUint8Array();
    expect(out.buffer.byteLength).toBe(8);
    expect([...out]).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
  });

  it('takeUint8Array assembles empty, single-slab, and multi-slab data while releasing retained slabs', () => {
    const empty = new BoundedChunkBuffer(16);
    expect([...empty.takeUint8Array()]).toEqual([]);
    expect(empty.byteLength).toBe(0);
    expect(empty.slabCount).toBe(0);

    const exactSingle = new BoundedChunkBuffer(4);
    expect(exactSingle.tryAppend(new Uint8Array([9, 8, 7, 6]))).toBe(true);
    expect([...exactSingle.takeUint8Array()]).toEqual([9, 8, 7, 6]);
    expect(exactSingle.byteLength).toBe(0);
    expect(exactSingle.slabCount).toBe(0);

    const partialSingle = new BoundedChunkBuffer(64);
    expect(partialSingle.tryAppend(new Uint8Array([1, 2, 3]))).toBe(true);
    const partialOut = partialSingle.takeUint8Array();
    expect(partialOut.buffer.byteLength).toBe(3);
    expect([...partialOut]).toEqual([1, 2, 3]);
    expect(partialSingle.slabCount).toBe(0);

    const multi = new BoundedChunkBuffer(10_000);
    const a = new Uint8Array(3_000).fill(1);
    const b = new Uint8Array(5_000).fill(2);
    expect(multi.tryAppend(a)).toBe(true);
    expect(multi.tryAppend(b)).toBe(true);
    expect(multi.slabCount).toBe(2);
    const multiOut = multi.takeUint8Array();
    expect(multiOut.length).toBe(8_000);
    expect(multiOut[0]).toBe(1);
    expect(multiOut[2_999]).toBe(1);
    expect(multiOut[3_000]).toBe(2);
    expect(multiOut[7_999]).toBe(2);
    expect(multi.byteLength).toBe(0);
    expect(multi.slabCount).toBe(0);
  });

  it('clears retained slabs and resets byteLength', () => {
    const buf = new BoundedChunkBuffer(64);
    expect(buf.tryAppend(new Uint8Array([1, 2, 3]))).toBe(true);
    buf.clear();
    expect(buf.byteLength).toBe(0);
    expect(buf.slabCount).toBe(0);
    expect([...buf.takeUint8Array()]).toEqual([]);
  });

  it('bounds allocated backing capacity to maxBytes including 0-byte and 1-byte remaining budgets', () => {
    const zero = new BoundedChunkBuffer(0);
    expect(zero.maxBytes).toBe(0);
    expect(zero.allocatedBytes).toBe(0);
    expect(zero.tryAppend(new Uint8Array(0))).toBe(true);
    expect(zero.allocatedBytes).toBe(0);
    expect(zero.slabCount).toBe(0);
    expect(zero.tryAppend(new Uint8Array([1]))).toBe(false);
    expect(zero.allocatedBytes).toBe(0);
    expect(zero.byteLength).toBe(0);
    expect(zero.slabCount).toBe(0);
    expect([...zero.takeUint8Array()]).toEqual([]);

    // 4096 cap with 4095 opening bytes leaves a 1-byte slab budget: backing allocation must stay <= 1 byte.
    const one = new BoundedChunkBuffer(4096 - 4095);
    expect(one.maxBytes).toBe(1);
    expect(one.tryAppend(new Uint8Array([42]))).toBe(true);
    expect(one.byteLength).toBe(1);
    expect(one.allocatedBytes).toBe(1);
    expect(one.slabCount).toBe(1);
    expect(one.tryAppend(new Uint8Array([43]))).toBe(false);
    expect(one.allocatedBytes).toBe(1);
    expect([...one.takeUint8Array()]).toEqual([42]);
    expect(one.allocatedBytes).toBe(0);

    const multi = new BoundedChunkBuffer(5000);
    expect(multi.tryAppend(new Uint8Array(100))).toBe(true);
    expect(multi.allocatedBytes).toBe(4096);
    expect(multi.tryAppend(new Uint8Array(4000))).toBe(true);
    expect(multi.allocatedBytes).toBe(5000);
    expect(multi.allocatedBytes).toBeLessThanOrEqual(multi.maxBytes!);
  });

  it('assembles a prefix with empty, single-slab, and multi-slab buffered data in one pass', () => {
    const prefix = new Uint8Array([10, 20, 30]);

    const empty = new BoundedChunkBuffer(16);
    const emptyWithPrefix = empty.takeUint8Array(prefix);
    expect(emptyWithPrefix).toBe(prefix);
    expect(empty.byteLength).toBe(0);
    expect(empty.slabCount).toBe(0);

    const single = new BoundedChunkBuffer(64);
    expect(single.tryAppend(new Uint8Array([40, 50]))).toBe(true);
    const singleOut = single.takeUint8Array(prefix);
    expect(singleOut.buffer.byteLength).toBe(5);
    expect([...singleOut]).toEqual([10, 20, 30, 40, 50]);
    expect(single.byteLength).toBe(0);
    expect(single.slabCount).toBe(0);

    const multi = new BoundedChunkBuffer(10_000);
    expect(multi.tryAppend(new Uint8Array(3_000).fill(1))).toBe(true);
    expect(multi.tryAppend(new Uint8Array(5_000).fill(2))).toBe(true);
    expect(multi.slabCount).toBe(2);
    const multiOut = multi.takeUint8Array(prefix);
    expect(multiOut.length).toBe(8_003);
    expect([...multiOut.subarray(0, 3)]).toEqual([10, 20, 30]);
    expect(multiOut[3]).toBe(1);
    expect(multiOut[3_002]).toBe(1);
    expect(multiOut[3_003]).toBe(2);
    expect(multiOut[8_002]).toBe(2);
    expect(multi.byteLength).toBe(0);
    expect(multi.slabCount).toBe(0);
  });
});
