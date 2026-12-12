import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { BuyerHistory, buyerLifetimeUsage, usageBeforeGateway } from './buyer-history.js';
import { parseActivitySavings, parseWalletKeyUsage, withUsageOf, type KeyUsage } from '../gateway/key-info.js';

const WALLET = '0x00000000000000000000000000000000000000aa';
const SWITCH = 1_000_000;

test('lifetime usage takes the larger of signed and settled, and counts free and one-off requests', () => {
  const channels = [
    { channelKind: 'paid', cumulativeSigned: '1000000', settledAmount: '1200000', requestCount: 3 },
    { channelKind: 'paid', cumulativeSigned: '500000', settledAmount: '400000', requestCount: 2 },
    { channelKind: 'one_off', cumulativeSigned: '250000', settledAmount: null, requestCount: 1 },
  ];
  // buyer-usage lists the paid and free channels, never the one-off one.
  const points = [{ requestCount: 3 }, { requestCount: 2 }, { requestCount: 6 }];
  assert.deepEqual(buyerLifetimeUsage(channels, points), { requests: 12, spentUsd: '1.95' });
});

test('a closed video channel counts what it settled, not the fee signed before a create the seller refused', () => {
  const channels = [
    // Refused: the fee was signed, the seller released the channel at 0.
    { channelKind: 'one_off', status: 'settled', cumulativeSigned: '650000', settledAmount: '0', requestCount: 1 },
    // Accepted and never downloaded: closed at the fee.
    { channelKind: 'one_off', status: 'settled', cumulativeSigned: '650000', settledAmount: '650000', requestCount: 1 },
    // Delivered: retired once the price was signed, with no settlement read.
    { channelKind: 'one_off', status: 'settled', cumulativeSigned: '4200000', settledAmount: null, requestCount: 1 },
    // Still open: what was signed.
    { channelKind: 'one_off', status: 'active', cumulativeSigned: '650000', settledAmount: null, requestCount: 1 },
  ];
  assert.deepEqual(buyerLifetimeUsage(channels, []), { requests: 4, spentUsd: '5.5' });
});

test('a channel used before the gateway counts even when it settles or is reconciled after', () => {
  // Every request happened before the switch; the seller settled long after, so the channel was last updated then.
  const settledLater = { channelKind: 'paid', cumulativeSigned: '2500000', settledAmount: '2500000', requestCount: 10, updatedAt: SWITCH + 5_000 };
  const buyer = buyerLifetimeUsage([settledLater], [{ requestCount: 10, updatedAt: SWITCH + 5_000 }]);
  const gateway = { requests: 0, spentUsd: '0' };
  assert.deepEqual(usageBeforeGateway(buyer, gateway), { requests: 10, spentUsd: '2.5' });
});

test('a channel used on both sides of the switch counts each request once', () => {
  // 6 requests ($0.60) before the gateway, then 4 ($0.40) through it, on one channel.
  const buyer = buyerLifetimeUsage([{ channelKind: 'paid', cumulativeSigned: '1000000', requestCount: 10 }], [{ requestCount: 10 }]);
  const gateway = { requests: 4, spentUsd: '0.4' };
  const history = usageBeforeGateway(buyer, gateway);
  assert.deepEqual(history, { requests: 6, spentUsd: '0.6' });
  const desktop = { label: 'Desktop', buyerAddress: WALLET, requests: 4, spentUsd: '0.4', limits: {}, balance: null };
  assert.deepEqual(withUsageOf(desktop, [history]), { ...desktop, requests: 10, spentUsd: '1' });
});

test('a gateway that counted more than the buyer adds no history rather than taking some away', () => {
  assert.deepEqual(usageBeforeGateway({ requests: 3, spentUsd: '0.1' }, { requests: 5, spentUsd: '0.2' }), { requests: 0, spentUsd: '0' });
});

test('malformed entries count as nothing rather than failing', () => {
  const channels = [null, 'x', { cumulativeSigned: 'abc' }, { cumulativeSigned: '-5' }, { channelKind: 'one_off', requestCount: -2 }];
  assert.deepEqual(buyerLifetimeUsage(channels, [{ requestCount: -3 }, { requestCount: 'many' }]), { requests: 0, spentUsd: '0' });
  assert.deepEqual(buyerLifetimeUsage(undefined, undefined), { requests: 0, spentUsd: '0' });
});

test('replacing the earliest key leaves the totals unchanged', () => {
  const buyer = buyerLifetimeUsage([{ channelKind: 'paid', cumulativeSigned: '5000000', requestCount: 50 }], [{ requestCount: 50 }]);
  const desktopKey = { identity: 'default', requests: 12, failedRequests: 2, spentUsd: { total: '1.000000' } };

  // Before: one desktop key.
  const before = withUsageOf(
    { label: 'Desktop', buyerAddress: WALLET, requests: 12, spentUsd: '1', limits: {}, balance: null },
    [usageBeforeGateway(buyer, parseWalletKeyUsage([desktopKey], 'default')!)],
  );

  // After Replace keys: the old key is revoked (its usage comes back as retired usage) and a new one starts empty.
  const keys = [{ ...desktopKey }, { identity: 'default', requests: 0, failedRequests: 0, spentUsd: { total: '0.000000' } }];
  const retired: KeyUsage = { requests: 12, spentUsd: '1' };
  const after = withUsageOf(
    { label: 'Desktop', buyerAddress: WALLET, requests: 0, spentUsd: '0', limits: {}, balance: null },
    [retired, usageBeforeGateway(buyer, parseWalletKeyUsage(keys, 'default')!)],
  );
  assert.equal(after.requests, before.requests);
  assert.equal(after.spentUsd, before.spentUsd);
});

type Buyer = { server: Server; port: number; hits: string[]; failing: { value: boolean }; signedMicros: { value: number }; requestCount: { value: number } };

async function fakeBuyer(address: string): Promise<Buyer> {
  const hits: string[] = [];
  const failing = { value: false };
  const signedMicros = { value: 3_000_000 };
  const requestCount = { value: 7 };
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (failing.value) {
      res.writeHead(503).end();
      return;
    }
    const send = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/_antseed/buyer-identities') return send({ ok: true, identities: [{ name: 'default', address }] });
    if (req.url === '/_antseed/channels?all=1') {
      return send({ ok: true, channels: [{ channelKind: 'paid', cumulativeSigned: String(signedMicros.value), settledAmount: null, requestCount: requestCount.value }] });
    }
    if (req.url === '/_antseed/buyer-usage') return send({ ok: true, totals: { channels: [{ requestCount: requestCount.value }] } });
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port, hits, failing, signedMicros, requestCount };
}

function savedFile(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'buyer-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'desktop-usage-history.json');
}

const GATEWAY: KeyUsage = { requests: 3, spentUsd: '1' };
const gatewayUsage = async () => GATEWAY;
const HISTORY = { requests: 4, spentUsd: '2' };

/** One read, the background refresh it starts, and the result after it. */
async function readAndSettle(history: BuyerHistory, port: number, wallet: string, usage: () => Promise<KeyUsage | null>): Promise<KeyUsage | null> {
  history.read(port, wallet, usage);
  await history.settled();
  const result = history.read(port, wallet, usage);
  await history.settled();
  return result;
}

test('history never makes Home wait: it is worked out in the background', async (t) => {
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  const history = new BuyerHistory(() => null, { refreshEveryMs: 60_000 });
  assert.equal(history.read(buyer.port, WALLET, gatewayUsage), null, 'nothing yet');
  await history.settled();
  assert.deepEqual(history.read(buyer.port, WALLET.toUpperCase().replace('0X', '0x'), gatewayUsage), HISTORY);
  const reads = buyer.hits.length;
  assert.deepEqual(history.read(buyer.port, WALLET, gatewayUsage), HISTORY);
  await history.settled();
  assert.equal(buyer.hits.length, reads, 'not worked out again before the refresh interval');
});

test('a charge the gateway takes in late is corrected at the next refresh', async (t) => {
  const file = savedFile(t);
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  const history = new BuyerHistory(() => file, { refreshEveryMs: 0 });

  // The buyer signed a $0.50 charge ($3 in all) that the gateway hasn't taken in yet ($0.50 before it).
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, async () => ({ requests: 3, spentUsd: '0.5' })), { requests: 4, spentUsd: '2.5' });
  // Once it has, the charge is the gateway's, not history; the saved figure follows.
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, async () => ({ requests: 3, spentUsd: '1' })), HISTORY);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { wallet: WALLET, usage: HISTORY });
});

test('a request still in flight is corrected once the buyer counts it', async (t) => {
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  const history = new BuyerHistory(() => null, { refreshEveryMs: 0 });
  // 7 requests before the gateway; one gateway request has started but the buyer hasn't counted it yet.
  const gateway = async () => ({ requests: 1, spentUsd: '0' });
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, gateway), { requests: 6, spentUsd: '3' });
  // It completes: the buyer counts it, and the history is 7 again (Home: 1 + 7).
  buyer.requestCount.value = 8;
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, gateway), { requests: 7, spentUsd: '3' });
});

test('a refresh that can\'t read both sides keeps the last result', async (t) => {
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  const history = new BuyerHistory(() => null, { refreshEveryMs: 0 });
  buyer.failing.value = true;
  assert.equal(await readAndSettle(history, buyer.port, WALLET, gatewayUsage), null, 'none before a first result');
  buyer.failing.value = false;
  assert.equal(await readAndSettle(history, buyer.port, WALLET, async () => null), null, 'gateway totals unreadable');
  assert.equal(await readAndSettle(history, buyer.port, WALLET, async () => { throw new Error('gateway CLI failed'); }), null);
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, gatewayUsage), HISTORY);

  buyer.failing.value = true;
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, gatewayUsage), HISTORY);
  buyer.failing.value = false;
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, async () => null), HISTORY);
});

test('a later launch shows the saved history straight away, before the buyer answers', async (t) => {
  const file = savedFile(t);
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  assert.deepEqual(await readAndSettle(new BuyerHistory(() => file, { refreshEveryMs: 0 }), buyer.port, WALLET, gatewayUsage), HISTORY);

  // Next launch: the buyer is still starting.
  buyer.failing.value = true;
  const next = new BuyerHistory(() => file, { refreshEveryMs: 0 });
  assert.deepEqual(next.read(buyer.port, WALLET, async () => null), HISTORY);
  await next.settled();
});

test('saved history for another wallet, or a damaged file, is not shown', async (t) => {
  const file = savedFile(t);
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  await readAndSettle(new BuyerHistory(() => file, { refreshEveryMs: 0 }), buyer.port, WALLET, gatewayUsage);

  buyer.failing.value = true;
  const other = new BuyerHistory(() => file, { refreshEveryMs: 0 });
  assert.equal(other.read(buyer.port, '0x00000000000000000000000000000000000000cc', gatewayUsage), null, 'another wallet');
  await other.settled();
  for (const damaged of ['not json', JSON.stringify({ wallet: WALLET, usage: { requests: -1, spentUsd: '3' } }), JSON.stringify({ wallet: WALLET, usage: { requests: 4, spentUsd: '3e5' } })]) {
    writeFileSync(file, damaged);
    const fresh = new BuyerHistory(() => file, { refreshEveryMs: 0 });
    assert.equal(fresh.read(buyer.port, WALLET, gatewayUsage), null, damaged);
    await fresh.settled();
  }

  buyer.failing.value = false;
  assert.deepEqual(await readAndSettle(new BuyerHistory(() => file, { refreshEveryMs: 0 }), buyer.port, WALLET, gatewayUsage), HISTORY);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { wallet: WALLET, usage: HISTORY }, 'a fresh result replaces it');
});

test('a buyer paying from another wallet gives no history', async (t) => {
  const file = savedFile(t);
  const buyer = await fakeBuyer('0x00000000000000000000000000000000000000bb');
  t.after(() => buyer.server.close());
  assert.equal(await readAndSettle(new BuyerHistory(() => file, { refreshEveryMs: 60_000 }), buyer.port, WALLET, gatewayUsage), null);
  assert.deepEqual(buyer.hits, ['/_antseed/buyer-identities'], 'its channels are never read');
  assert.throws(() => readFileSync(file), 'nothing is saved');
});

/** What `antseed buyer activity` prices the $2 outside the gateway at. */
const LIFETIME_SAVINGS = { retailUsd: 8, paidUsd: 2, savedUsd: 6, matchedRequests: 0 };

/** Buyer responses for savings tests without a listener or network access. */
function mockBuyer(t: TestContext) {
  const buyer = { address: WALLET, requests: 7, signedMicros: '3000000' };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === '/_antseed/buyer-identities') {
      return Response.json({ ok: true, identities: [{ name: 'default', address: buyer.address }] });
    }
    if (url.pathname === '/_antseed/channels') {
      return Response.json({ ok: true, channels: [{ channelKind: 'paid', cumulativeSigned: buyer.signedMicros }] });
    }
    if (url.pathname === '/_antseed/buyer-usage') {
      return Response.json({ ok: true, totals: { channels: [{ requestCount: buyer.requests }] } });
    }
    return new Response(null, { status: 404 });
  });
  return buyer;
}

test('extra free buyer requests are priced when the gateway counted all spend', async (t) => {
  mockBuyer(t);
  const free = { retailUsd: 2, paidUsd: 0, savedUsd: 2, matchedRequests: 0 };
  let runs = 0;
  const history = new BuyerHistory(() => null, {
    refreshEveryMs: 0,
    readLifetimeSavings: async () => { runs += 1; return free; },
  });
  const usage = await readAndSettle(history, 12345, WALLET, async () => ({ requests: 5, spentUsd: '3' }));
  assert.deepEqual(usage, { requests: 2, spentUsd: '0' });
  assert.equal(runs, 1);
  assert.deepEqual(history.savings(WALLET), free);
});

test('a gateway failure that never reached the buyer cannot hide a free direct request', async (t) => {
  const buyer = mockBuyer(t);
  buyer.requests = 1;
  buyer.signedMicros = '0';
  const failed = parseWalletKeyUsage([
    { identity: 'default', requests: 1, failedRequests: 1, spentUsd: { total: '0' } },
  ], 'default');
  const free = { retailUsd: 2, paidUsd: 0, savedUsd: 2, matchedRequests: 0 };
  let runs = 0;
  const history = new BuyerHistory(() => null, {
    refreshEveryMs: 0,
    readLifetimeSavings: async () => { runs += 1; return free; },
  });
  const usage = await readAndSettle(history, 12345, WALLET, async () => failed);
  assert.deepEqual(usage, { requests: 0, spentUsd: '0' });
  assert.equal(runs, 1);
  assert.deepEqual(history.savings(WALLET), free);
});

test('requests and spend refresh while a single savings read is pending', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const buyer = mockBuyer(t);
  let finish!: (savings: typeof LIFETIME_SAVINGS) => void;
  const pending = new Promise<typeof LIFETIME_SAVINGS>((resolve) => { finish = resolve; });
  let runs = 0;
  const history = new BuyerHistory(() => null, {
    readLifetimeSavings: () => { runs += 1; return pending; },
  });
  assert.deepEqual(await readAndSettle(history, 12345, WALLET, gatewayUsage), HISTORY);
  assert.equal(history.savings(WALLET), null);
  buyer.requests = 9;
  buyer.signedMicros = '4000000';
  t.mock.timers.tick(30_000);
  assert.deepEqual(await readAndSettle(history, 12345, WALLET, gatewayUsage), { requests: 6, spentUsd: '3' });
  t.mock.timers.tick(60_000);
  await readAndSettle(history, 12345, WALLET, gatewayUsage);
  assert.equal(runs, 1, 'no second pricing while the first is pending');
  finish(LIFETIME_SAVINGS);
  await readAndSettle(history, 12345, WALLET, gatewayUsage);
  assert.deepEqual(history.savings(WALLET), LIFETIME_SAVINGS);
});

test('a newly verified wallet prices immediately during the previous wallet cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const buyer = mockBuyer(t);
  const other = WALLET.replace(/aa$/, 'bb');
  const later = { ...LIFETIME_SAVINGS, retailUsd: 9, savedUsd: 7 };
  let runs = 0;
  const history = new BuyerHistory(() => null, {
    refreshEveryMs: 0,
    readLifetimeSavings: async () => ++runs === 1 ? LIFETIME_SAVINGS : later,
  });
  await readAndSettle(history, 12345, WALLET, gatewayUsage);
  assert.deepEqual(history.savings(WALLET), LIFETIME_SAVINGS);
  t.mock.timers.tick(30_000);
  buyer.address = other;
  await readAndSettle(history, 12345, other, gatewayUsage);
  assert.equal(runs, 2);
  assert.deepEqual(history.savings(other), later);
  assert.equal(history.savings(WALLET), null);
});

test("Home's savings count usage that didn't go through the gateway", async (t) => {
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  // The buyer signed $3; the gateway counted $1 of it, the rest went around it.
  const history = new BuyerHistory(() => null, { refreshEveryMs: 0, readLifetimeSavings: async () => LIFETIME_SAVINGS });
  await readAndSettle(history, buyer.port, WALLET, gatewayUsage);
  assert.deepEqual(history.savings(WALLET), LIFETIME_SAVINGS);
  assert.equal(history.savings('0x00000000000000000000000000000000000000cc'), null, 'another wallet');
});

test('matching totals still run pricing, but a buyer on another wallet does not', async (t) => {
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  const other = await fakeBuyer('0x00000000000000000000000000000000000000bb');
  t.after(() => other.server.close());
  let runs = 0;
  const lifetimeSavings = async () => { runs += 1; return 'no-match' as const; };

  // The gateway counted all $3 the buyer signed.
  const history = new BuyerHistory(() => null, { refreshEveryMs: 0, readLifetimeSavings: lifetimeSavings });
  assert.deepEqual(await readAndSettle(history, buyer.port, WALLET, async () => ({ requests: 7, spentUsd: '3' })), { requests: 0, spentUsd: '0' });
  assert.equal(runs, 1);
  assert.equal(history.savings(WALLET), null);
  await readAndSettle(new BuyerHistory(() => null, { refreshEveryMs: 0, readLifetimeSavings: lifetimeSavings }), other.port, WALLET, gatewayUsage);
  assert.equal(runs, 1, 'another wallet never runs pricing');
});

test('the lifetime savings are priced at most every 10 minutes, and a failed pricing keeps the last one and is tried again after a minute', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const buyer = await fakeBuyer(WALLET);
  t.after(() => buyer.server.close());
  const later = { ...LIFETIME_SAVINGS, retailUsd: 9, savedUsd: 7 };
  const answers = [LIFETIME_SAVINGS, parseActivitySavings({ savings: null }), later, parseActivitySavings({ savings: 'no-match' })];
  let runs = 0;
  const history = new BuyerHistory(() => null, { refreshEveryMs: 0, readLifetimeSavings: async () => answers[runs++] ?? null });
  const refreshAfter = async (ms: number) => {
    t.mock.timers.tick(ms);
    await readAndSettle(history, buyer.port, WALLET, gatewayUsage);
  };

  await refreshAfter(0);
  await refreshAfter(9 * 60_000);
  assert.equal(runs, 1, 'not again within 10 minutes');
  await refreshAfter(60_000);
  assert.equal(runs, 2);
  assert.deepEqual(history.savings(WALLET), LIFETIME_SAVINGS, 'a failed pricing keeps the last one');
  await refreshAfter(30_000);
  assert.equal(runs, 2, 'not tried again within a minute');
  await refreshAfter(30_000);
  assert.equal(runs, 3);
  assert.deepEqual(history.savings(WALLET), later);
  await refreshAfter(10 * 60_000);
  assert.equal(runs, 4);
  assert.equal(history.savings(WALLET), null, 'a successful lookup with no matches clears the last estimate');
  await refreshAfter(60_000);
  assert.equal(runs, 4, 'no matches use the normal pricing cooldown');
});
