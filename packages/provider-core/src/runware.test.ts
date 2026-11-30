import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRunwareAccountStatus, runwareData, runwareErrorReason, runwareErrors } from './runware.js';

const API = 'https://api.runware.example/v1';
const runware = (body: object, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runwareErrorReason', () => {
  it('drops account links, then falls back to the code', () => {
    expect(runwareErrorReason({ code: 'insufficientCredits', message: 'Insufficient credits, please add your credit card and top-up your balance at https://my.runware.ai/wallet' })).toBe('Insufficient credits');
    expect(runwareErrorReason({ code: 'invalidDuration', message: 'Invalid value for duration.' })).toBe('Invalid value for duration.');
    expect(runwareErrorReason({ code: 'timeoutProvider' })).toBe('timeoutProvider');
    expect(runwareErrorReason(undefined)).toBeUndefined();
  });
});

describe('runwareErrorReason on a long message', () => {
  it('cleans and caps it quickly, link or not', () => {
    const started = performance.now();
    expect(runwareErrorReason({ code: 'x', message: 'a'.repeat(1_000_000) })).toHaveLength(500);
    expect(runwareErrorReason({ code: 'x', message: `${'b '.repeat(400_000)}, see https://my.runware.ai/wallet` })).toHaveLength(500);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('runwareErrors and runwareData', () => {
  it('keep only object entries of a list', () => {
    expect(runwareErrors({ errors: [{ code: 'x' }, null, 'y'] })).toEqual([{ code: 'x' }]);
    expect(runwareData({ data: [{ taskUUID: 'u' }, 3] })).toEqual([{ taskUUID: 'u' }]);
    expect(runwareData({ data: 'nope' })).toEqual([]);
    expect(runwareErrors(null)).toEqual([]);
  });
});

describe('readRunwareAccountStatus', () => {
  const account = (balance: unknown) => vi.fn(async (_url: string, _init?: RequestInit) => runware({ data: [{ taskType: 'accountManagement', operation: 'getDetails', balance }] }));

  it('reads the balance with a free account call', async () => {
    const fetchMock = account(12.5);
    vi.stubGlobal('fetch', fetchMock);
    expect(await readRunwareAccountStatus(API, 'Bearer k', 0)).toEqual({ status: 'available', balanceUsd: 12.5 });
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)[0]).toMatchObject({ taskType: 'accountManagement', operation: 'getDetails' });
    expect(fetchMock.mock.calls[0]![1]!.headers).toMatchObject({ authorization: 'Bearer k' });
  });

  it('reports a balance at or below the minimum as out of credit', async () => {
    vi.stubGlobal('fetch', account(0));
    expect(await readRunwareAccountStatus(API, 'Bearer k', 0)).toMatchObject({ status: 'unavailable', outOfCredit: true });
    vi.stubGlobal('fetch', account(4.99));
    expect(await readRunwareAccountStatus(API, 'Bearer k', 5)).toMatchObject({ status: 'unavailable', outOfCredit: true });
  });

  it('reports a rejected key as unavailable, and anything unreadable as unknown', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidApiKey' }] }, 401)));
    expect(await readRunwareAccountStatus(API, 'Bearer k', 0)).toMatchObject({ status: 'unavailable' });
    // A 403 alone may come from an edge in front of Runware; only Runware's own code refuses the key.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('forbidden', { status: 403 })));
    expect((await readRunwareAccountStatus(API, 'Bearer k', 0)).status).toBe('unknown');
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'invalidApiKey' }] }, 403)));
    expect(await readRunwareAccountStatus(API, 'Bearer k', 0)).toMatchObject({ status: 'unavailable' });
    vi.stubGlobal('fetch', vi.fn(async () => runware({ errors: [{ code: 'insufficientCredits' }] }, 402)));
    expect(await readRunwareAccountStatus(API, 'Bearer k', 0)).toMatchObject({ status: 'unavailable', outOfCredit: true });
    // A 401 is the key refused, without waiting for a body that may never come.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ start() {} }), { status: 401 })));
    expect(await readRunwareAccountStatus(API, 'Bearer k', 0)).toMatchObject({ status: 'unavailable' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 503 })));
    expect((await readRunwareAccountStatus(API, 'Bearer k', 0)).status).toBe('unknown');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect((await readRunwareAccountStatus(API, 'Bearer k', 0)).status).toBe('unknown');
  });
});
