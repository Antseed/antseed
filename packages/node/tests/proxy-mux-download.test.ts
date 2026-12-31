import { describe, expect, it, vi } from 'vitest';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { decodeFrame, encodeFrame } from '@antseed/protocol/framing';
import { MessageType } from '@antseed/protocol/messages';
import { decodeHttpResponseChunk, encodeHttpResponse, encodeHttpResponseChunk } from '@antseed/protocol/request-codec';
import type { PeerConnection } from '../src/p2p/connection-manager.js';

function pair() {
  const errors: unknown[] = [];
  const buyer = new ProxyMux({ send(data: Uint8Array) { void seller.handleFrame(decodeFrame(data)!.message).catch(error => errors.push(error)); } } as unknown as PeerConnection);
  const seller = new ProxyMux({ send(data: Uint8Array) { void buyer.handleFrame(decodeFrame(data)!.message).catch(error => errors.push(error)); } } as unknown as PeerConnection);
  return { buyer, seller, errors };
}

const request = { requestId: 'download', method: 'POST', path: '/video', headers: { 'x-antseed-video-download': 'video-stream-v1' }, body: new TextEncoder().encode('{"queue_id":"queue-1"}') };
const start = { requestId: request.requestId, statusCode: 200, headers: { 'x-antseed-streaming': '1' }, body: new Uint8Array() };

it('waits for the consumer before acknowledging each bounded chunk', async () => {
  const { buyer, seller, errors } = pair();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const consumed = vi.fn(async () => { await gate; });
  let completed = false;
  seller.onProxyRequest(async () => {
    seller.sendProxyResponse(start);
    await seller.sendDownloadChunk({ requestId: request.requestId, data: new Uint8Array(65536), done: false });
    completed = true;
    seller.sendProxyChunk({ requestId: request.requestId, data: new Uint8Array(), done: true });
  });
  buyer.sendProxyRequest(request, () => {}, consumed);
  await vi.waitFor(() => expect(consumed).toHaveBeenCalledOnce());
  expect(completed).toBe(false);
  release();
  await vi.waitFor(() => expect(completed).toBe(true));
  await vi.waitFor(() => expect(buyer.activeRequestCount()).toBe(0));
  expect(errors).toEqual([]);
});

it('cancels only the requested stream and releases a blocked sender', async () => {
  const { buyer, seller, errors } = pair();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let cancelled = false;
  seller.onProxyRequest(async incoming => {
    if (incoming.requestId === 'other') {
      seller.sendProxyResponse({ ...start, requestId: 'other', headers: {} });
      return;
    }
    seller.sendProxyResponse(start);
    try { await seller.sendDownloadChunk({ requestId: request.requestId, data: new Uint8Array(65536), done: false }); }
    catch { cancelled = seller.downloadSignal(request.requestId)?.aborted ?? true; }
  });
  buyer.sendProxyRequest(request, () => {}, async () => { await gate; });
  buyer.cancelProxyRequest(request.requestId);
  await vi.waitFor(() => expect(cancelled).toBe(true));
  const received = vi.fn();
  buyer.sendProxyRequest({ ...request, requestId: 'other', headers: {} }, received, () => {});
  await vi.waitFor(() => expect(received).toHaveBeenCalledOnce());
  release();
  expect(errors).toEqual([]);
});

it('aborts seller work on connection cleanup', async () => {
  const { buyer, seller, errors } = pair();
  let cancelled = false;
  seller.onProxyRequest(async incoming => {
    const signal = seller.downloadSignal(incoming.requestId)!;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true }));
  });
  buyer.sendProxyRequest(request, () => {}, () => {});
  seller.abortPendingUploads();
  await vi.waitFor(() => expect(cancelled).toBe(true));
  buyer.cancelProxyRequest(request.requestId);
  expect(errors).toEqual([]);
});

it('bounds an abandoned acknowledgement wait', async () => {
  vi.useFakeTimers();
  const { buyer, seller, errors } = pair();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let failure: unknown;
  try {
    seller.onProxyRequest(async () => {
      seller.sendProxyResponse(start);
      try { await seller.sendDownloadChunk({ requestId: request.requestId, data: new Uint8Array(1), done: false }); }
      catch (error) { failure = error; }
    });
    buyer.sendProxyRequest(request, () => {}, async () => { await gate; });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(failure).toEqual(new Error('Download consumer timed out'));
    expect(seller.downloadSignal(request.requestId)).toBeUndefined();
    expect(errors).toEqual([]);
  } finally {
    buyer.cancelProxyRequest(request.requestId);
    seller.abortPendingUploads();
    release();
    vi.useRealTimers();
  }
});

it('accepts small JSON POST downloads and rejects large or other-method download bodies', async () => {
  const { buyer, seller, errors } = pair();
  const handled: string[] = [];
  seller.onProxyRequest(async incoming => { handled.push(incoming.requestId); seller.sendProxyResponse({ ...start, requestId: incoming.requestId, headers: {} }); });
  const body = new TextEncoder().encode('{"queue_id":"q"}');
  buyer.sendProxyRequest({ ...request, requestId: 'post', method: 'POST', body }, () => {}, () => {});
  buyer.sendProxyRequest({ ...request, requestId: 'large', method: 'POST', body: new Uint8Array(4097) }, () => {}, () => {});
  buyer.sendProxyRequest({ ...request, requestId: 'put', method: 'PUT', body }, () => {}, () => {});
  await vi.waitFor(() => expect(errors.length).toBe(2));
  expect(handled).toEqual(['post']);
});

const windowed = (window: number, requestId = request.requestId) => ({ ...request, requestId, headers: { ...request.headers, 'x-antseed-download-window': String(window) } });
const bytes = (fill: number, length = 65536) => new Uint8Array(length).fill(fill);

/** A buyer facing a raw seller: the test writes the seller's frames itself and reads what the buyer sends back. */
function rawSeller() {
  const sent: Array<{ type: number; messageId: number; requestId: string }> = [];
  const buyer = new ProxyMux({ send(data: Uint8Array) {
    const frame = decodeFrame(data)!.message;
    const control = frame.type === MessageType.HttpResponseAck || frame.type === MessageType.HttpRequestCancel;
    sent.push({ type: frame.type, messageId: frame.messageId, requestId: control ? decodeHttpResponseChunk(frame.payload).requestId : '' });
  } } as unknown as PeerConnection);
  const frame = (type: MessageType, messageId: number, payload: Uint8Array) => decodeFrame(encodeFrame({ type, messageId, payload }))!.message;
  const startFrame = (requestId = request.requestId) => frame(MessageType.HttpResponse, 1, encodeHttpResponse({ ...start, requestId }));
  const chunkFrame = (messageId: number, data: Uint8Array, requestId = request.requestId) =>
    frame(MessageType.HttpResponseChunk, messageId, encodeHttpResponseChunk({ requestId, data, done: false }));
  const endFrame = (requestId = request.requestId) => frame(MessageType.HttpResponseEnd, 999, encodeHttpResponseChunk({ requestId, data: new Uint8Array(), done: true }));
  return { buyer, sent, startFrame, chunkFrame, endFrame };
}

describe('download window', () => {
  it('keeps stop-and-wait for a buyer that asks for no window, as peers on the previous release', async () => {
    const { buyer, seller, errors } = pair();
    const releases: Array<() => void> = [];
    const consumed: number[] = [];
    let resolvedSends = 0;
    seller.onProxyRequest(async () => {
      seller.sendProxyResponse(start);
      for (let i = 0; i < 4; i += 1) {
        await seller.sendDownloadChunk({ requestId: request.requestId, data: bytes(i), done: false });
        resolvedSends += 1;
      }
      await seller.drainDownload(request.requestId);
      seller.sendProxyChunk({ requestId: request.requestId, data: new Uint8Array(), done: true });
    });
    buyer.sendProxyRequest(request, () => {}, async chunk => {
      if (chunk.done) return;
      await new Promise<void>(resolve => releases.push(resolve));
      consumed.push(chunk.data[0]!);
    });
    for (let i = 0; i < 4; i += 1) {
      // The seller sends the next chunk only once the buyer consumed the previous one.
      await vi.waitFor(() => expect(releases.length).toBe(i + 1));
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(releases.length).toBe(i + 1);
      expect(resolvedSends).toBe(i);
      releases[i]!();
    }
    await vi.waitFor(() => expect(buyer.activeRequestCount()).toBe(0));
    expect(consumed).toEqual([0, 1, 2, 3]);
    expect(errors).toEqual([]);
  });

  it('pipelines up to the window before waiting, and delivers every chunk once, in order', async () => {
    const { buyer, seller, errors } = pair();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let resolvedSends = 0;
    let ended = false;
    const consumed: number[] = [];
    let consuming = 0;
    let maxConcurrent = 0;
    seller.onProxyRequest(async () => {
      seller.sendProxyResponse(start);
      for (let i = 0; i < 40; i += 1) {
        await seller.sendDownloadChunk({ requestId: request.requestId, data: bytes(i), done: false });
        resolvedSends += 1;
      }
      await seller.drainDownload(request.requestId);
      ended = true;
      seller.sendProxyChunk({ requestId: request.requestId, data: new Uint8Array(), done: true });
    });
    buyer.sendProxyRequest(windowed(16), () => {}, async chunk => {
      if (chunk.done) return;
      consuming += 1;
      maxConcurrent = Math.max(maxConcurrent, consuming);
      await gate;
      consumed.push(chunk.data[0]!);
      consuming -= 1;
    });
    // 16 chunks are on the wire before the consumer finished one; the 16th send waits for a credit.
    await vi.waitFor(() => expect(resolvedSends).toBe(15));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resolvedSends).toBe(15);
    expect(consumed).toEqual([]);
    release();
    await vi.waitFor(() => expect(buyer.activeRequestCount()).toBe(0));
    expect(ended).toBe(true);
    expect(consumed).toEqual(Array.from({ length: 40 }, (_, i) => i));
    expect(maxConcurrent).toBe(1);
    expect(errors).toEqual([]);
  });

  it('clamps a window above the maximum to 32 chunks in flight', async () => {
    const { buyer, seller, errors } = pair();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let resolvedSends = 0;
    seller.onProxyRequest(async () => {
      seller.sendProxyResponse(start);
      for (let i = 0; i < 40; i += 1) {
        await seller.sendDownloadChunk({ requestId: request.requestId, data: bytes(i, 1), done: false });
        resolvedSends += 1;
      }
      await seller.drainDownload(request.requestId);
      seller.sendProxyChunk({ requestId: request.requestId, data: new Uint8Array(), done: true });
    });
    buyer.sendProxyRequest(windowed(1000), () => {}, async () => { await gate; });
    await vi.waitFor(() => expect(resolvedSends).toBe(31));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resolvedSends).toBe(31);
    release();
    await vi.waitFor(() => expect(buyer.activeRequestCount()).toBe(0));
    expect(errors).toEqual([]);
  });

  it('aborts and cancels a seller that sends more unacknowledged chunks than the window', async () => {
    const { buyer, sent, startFrame, chunkFrame } = rawSeller();
    const handler = vi.fn(async () => { await new Promise(() => {}); });
    buyer.sendProxyRequest(windowed(2), () => {}, handler);
    await buyer.handleFrame(startFrame());
    void buyer.handleFrame(chunkFrame(10, bytes(0)));
    await buyer.handleFrame(chunkFrame(11, bytes(1)));
    await expect(buyer.handleFrame(chunkFrame(12, bytes(2)))).rejects.toThrow('Invalid download flow control');
    expect(sent.at(-1)).toMatchObject({ type: MessageType.HttpRequestCancel, requestId: request.requestId });
    expect(buyer.activeRequestCount()).toBe(0);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('still allows only one unacknowledged chunk to a buyer without the header', async () => {
    const { buyer, sent, startFrame, chunkFrame } = rawSeller();
    buyer.sendProxyRequest(request, () => {}, async () => { await new Promise(() => {}); });
    await buyer.handleFrame(startFrame());
    void buyer.handleFrame(chunkFrame(10, bytes(0)));
    await expect(buyer.handleFrame(chunkFrame(11, bytes(1)))).rejects.toThrow('Invalid download flow control');
    expect(sent.at(-1)).toMatchObject({ type: MessageType.HttpRequestCancel });
  });

  it('refuses an end that overtakes chunks the buyer has not acknowledged', async () => {
    const { buyer, sent, startFrame, chunkFrame, endFrame } = rawSeller();
    buyer.sendProxyRequest(windowed(4), () => {}, async () => { await new Promise(() => {}); });
    await buyer.handleFrame(startFrame());
    void buyer.handleFrame(chunkFrame(10, bytes(0)));
    await expect(buyer.handleFrame(endFrame())).rejects.toThrow('Invalid download end');
    expect(sent.at(-1)).toMatchObject({ type: MessageType.HttpRequestCancel });
  });

  it('acknowledges each chunk by its own message id, in the order consumed', async () => {
    const { buyer, sent, startFrame, chunkFrame } = rawSeller();
    const consumed: number[] = [];
    buyer.sendProxyRequest(windowed(4), () => {}, async chunk => { await Promise.resolve(); consumed.push(chunk.data[0]!); });
    await buyer.handleFrame(startFrame());
    await Promise.all([20, 21, 22, 23].map((id, i) => buyer.handleFrame(chunkFrame(id, bytes(i, 8)))));
    await vi.waitFor(() => expect(consumed).toEqual([0, 1, 2, 3]));
    expect(sent.filter(frame => frame.type === MessageType.HttpResponseAck).map(frame => frame.messageId)).toEqual([20, 21, 22, 23]);
  });

  it('cancels the download when the consumer fails, so no later chunk reaches it', async () => {
    const { buyer, sent, startFrame, chunkFrame } = rawSeller();
    const consumed: number[] = [];
    let fail!: (error: Error) => void;
    buyer.sendProxyRequest(windowed(4), () => {}, chunk => {
      consumed.push(chunk.data[0]!);
      return new Promise<void>((_, reject) => { fail = reject; });
    });
    await buyer.handleFrame(startFrame());
    const first = buyer.handleFrame(chunkFrame(10, bytes(0, 8)));
    await buyer.handleFrame(chunkFrame(11, bytes(1, 8)));
    fail(new Error('client went away'));
    await expect(first).rejects.toThrow('client went away');
    await buyer.handleFrame(chunkFrame(12, bytes(2, 8)));
    expect(consumed).toEqual([0]);
    expect(sent.filter(frame => frame.type === MessageType.HttpResponseAck)).toEqual([]);
    expect(sent.at(-1)).toMatchObject({ type: MessageType.HttpRequestCancel });
  });

  it('releases a seller blocked on credit, and its timers, when the connection ends', async () => {
    vi.useFakeTimers();
    try {
      const { buyer, seller } = pair();
      let failure: unknown;
      seller.onProxyRequest(async () => {
        seller.sendProxyResponse(start);
        try {
          for (let i = 0; i < 8; i += 1) await seller.sendDownloadChunk({ requestId: request.requestId, data: bytes(i, 1), done: false });
        } catch (error) { failure = error; }
      });
      buyer.sendProxyRequest(windowed(4), () => {}, async () => { await new Promise(() => {}); });
      await vi.advanceTimersByTimeAsync(0);
      // One acknowledgement timer per chunk in flight, and no more chunks than the window.
      expect(vi.getTimerCount()).toBe(4);
      seller.abortPendingUploads();
      await vi.advanceTimersByTimeAsync(0);
      expect(failure).toEqual(new Error('Download cancelled'));
      expect(seller.downloadSignal(request.requestId)).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      buyer.cancelProxyRequest(request.requestId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a seller waiting to drain when the download is cancelled', async () => {
    const { buyer, seller, errors } = pair();
    let drainFailure: unknown;
    seller.onProxyRequest(async () => {
      seller.sendProxyResponse(start);
      for (let i = 0; i < 3; i += 1) await seller.sendDownloadChunk({ requestId: request.requestId, data: bytes(i, 1), done: false });
      await seller.drainDownload(request.requestId).catch(error => { drainFailure = error; });
    });
    buyer.sendProxyRequest(windowed(4), () => {}, async () => { await new Promise(() => {}); });
    await vi.waitFor(() => expect(seller.downloadSignal(request.requestId)).toBeDefined());
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(drainFailure).toBeUndefined();
    buyer.cancelProxyRequest(request.requestId);
    await vi.waitFor(() => expect(drainFailure).toEqual(new Error('Download cancelled')));
    await vi.waitFor(() => expect(seller.downloadSignal(request.requestId)).toBeUndefined());
    expect(errors).toEqual([]);
  });

  it('fails a windowed send when the oldest chunk is never acknowledged', async () => {
    vi.useFakeTimers();
    try {
      const { buyer, seller, errors } = pair();
      let failure: unknown;
      seller.onProxyRequest(async () => {
        seller.sendProxyResponse(start);
        try {
          for (let i = 0; i < 8; i += 1) await seller.sendDownloadChunk({ requestId: request.requestId, data: bytes(i, 1), done: false });
        } catch (error) { failure = error; }
      });
      buyer.sendProxyRequest(windowed(4), () => {}, async () => { await new Promise(() => {}); });
      await vi.advanceTimersByTimeAsync(30_001);
      expect(failure).toEqual(new Error('Download consumer timed out'));
      expect(seller.downloadSignal(request.requestId)).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(errors).toEqual([]);
      buyer.cancelProxyRequest(request.requestId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a seller stalled in its upstream read once an acknowledgement times out, freeing its download slot', async () => {
    vi.useFakeTimers();
    try {
      const { buyer, seller, errors } = pair();
      // One download slot, as a provider's streamer holds while it reads the upstream file (createVideoResponseStreamer).
      let active = 0;
      let readerCancelled = false;
      let finished = false;
      const busy: string[] = [];
      seller.onProxyRequest(async incoming => {
        if (active >= 1) { busy.push(incoming.requestId); return; }
        active += 1;
        const signal = seller.downloadSignal(incoming.requestId)!;
        // One byte, then an upstream that never sends more: the read does not observe the signal, so it is cancelled on abort.
        const reader = new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array([7])); },
          cancel() { readerCancelled = true; },
        }).getReader();
        signal.addEventListener('abort', () => { void reader.cancel(); }, { once: true });
        try {
          seller.sendProxyResponse(start);
          while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done || signal.aborted) break;
            // The window (4) is far from full: this send resolves at once and the seller goes back to reading.
            await seller.sendDownloadChunk({ requestId: incoming.requestId, data: value, done: false });
          }
        } catch { /* interrupted */ } finally {
          active -= 1;
          finished = true;
        }
      });
      buyer.sendProxyRequest(windowed(4), () => {}, async () => { await new Promise(() => {}); });
      await vi.advanceTimersByTimeAsync(30_001);
      expect(readerCancelled).toBe(true);
      expect(finished).toBe(true);
      expect(seller.downloadSignal(request.requestId)).toBeUndefined();
      // The slot is free again: the next download is served, not turned away as busy.
      buyer.sendProxyRequest(windowed(4, 'next'), () => {}, () => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(busy).toEqual([]);
      expect(errors).toEqual([]);
      buyer.cancelProxyRequest(request.requestId);
      buyer.cancelProxyRequest('next');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a windowed download cleanly from the buyer side', async () => {
    const { buyer, seller, errors } = pair();
    let failure: unknown;
    seller.onProxyRequest(async () => {
      seller.sendProxyResponse(start);
      try {
        for (let i = 0; i < 8; i += 1) await seller.sendDownloadChunk({ requestId: request.requestId, data: bytes(i, 1), done: false });
      } catch (error) { failure = error; }
    });
    buyer.sendProxyRequest(windowed(4), () => {}, async () => { await new Promise(() => {}); });
    await vi.waitFor(() => expect(seller.downloadSignal(request.requestId)).toBeDefined());
    buyer.cancelProxyRequest(request.requestId);
    await vi.waitFor(() => expect(failure).toEqual(new Error('Download cancelled')));
    await vi.waitFor(() => expect(seller.downloadSignal(request.requestId)).toBeUndefined());
    expect(errors).toEqual([]);
  });
});
