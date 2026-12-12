import { describe, expect, it } from 'vitest';
import { readBounded } from './bounded-read.js';

describe('readBounded', () => {
  const stream = (chunks: number[], onCancel: () => void) => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const size = chunks.shift();
      if (size === undefined) controller.close();
      else controller.enqueue(new Uint8Array(size));
    },
    cancel: onCancel,
  }));

  it('stops reading a body without Content-Length once it passes the limit', async () => {
    let cancelled = false;
    const chunks = [400, 400, 400, 400];
    expect(await readBounded(stream(chunks, () => { cancelled = true; }), 1000)).toBeNull();
    expect(cancelled).toBe(true);
    expect(chunks.length).toBeGreaterThan(0);
  });

  it('refuses a body larger than its Content-Length allows, and reads one within the limit', async () => {
    const declared = new Response(new Uint8Array(10), { headers: { 'content-length': '2000' } });
    expect(await readBounded(declared, 1000)).toBeNull();
    expect((await readBounded(stream([300, 300], () => {}), 1000))?.length).toBe(600);
  });

  it('reads an encoded body by its decoded bytes, since its Content-Length counts the encoded ones', async () => {
    // fetch decodes the body and keeps the header of the encoded one, which may be longer than the limit.
    for (const encoding of ['gzip', 'br', 'deflate, gzip']) {
      const decoded = new Response(new Uint8Array(600), { headers: { 'content-encoding': encoding, 'content-length': '2000' } });
      expect((await readBounded(decoded, 1000))?.length, encoding).toBe(600);
    }
    // Still bounded as it is read.
    const large = new Response(new Uint8Array(1500), { headers: { 'content-encoding': 'gzip', 'content-length': '900' } });
    expect(await readBounded(large, 1000)).toBeNull();
    const identity = new Response(new Uint8Array(10), { headers: { 'content-encoding': 'identity', 'content-length': '2000' } });
    expect(await readBounded(identity, 1000)).toBeNull();
  });
});
