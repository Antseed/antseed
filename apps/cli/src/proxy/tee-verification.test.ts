import assert from 'node:assert/strict';
import test from 'node:test';
import { onlineManager } from '@tanstack/query-core';
import { TEE_BADGE_MAX_AGE_MS, TEE_MAX_AGE_MS, type AttestedSellerConfig } from '@antseed/node/tee-status';
import { runVerifier, type VerifyOutcome } from '../plugins/verifier.js';
import { TeeVerification } from './tee-verification.js';

const peer = { peerId: 'a'.repeat(40), capabilities: ['verifier.antseed-verifier'] };
const strict = { require: true, prefer: ['antseed-verifier'] };
const pass: VerifyOutcome = { ok: true, verified: true, sellerNodeVerified: true, sdk: 'antseed-verifier' };
const failAttestation = async () => ({ ok: false, verified: false, reason: 'Display failure' });

test('display checks reuse successful evidence for 24 hours without extending it on reads', async () => {
  let now = 100;
  let runs = 0;
  const service = new TeeVerification(strict, () => now);
  const run = async () => { runs += 1; return pass; };
  await service.verifyForDisplay(peer, run);
  const evidence = service.snapshot([peer]).evidence[0]!;
  assert.equal(evidence.checkedAt, 100);
  assert.equal(evidence.expiresAt, 100 + TEE_BADGE_MAX_AGE_MS);
  now += TEE_MAX_AGE_MS;
  await service.verifyForDisplay(peer, run);
  now = evidence.expiresAt - 1;
  await service.verifyForDisplay(peer, run);
  assert.equal(runs, 1);
  assert.deepEqual(service.snapshot([peer]).evidence[0], evidence);
  now = evidence.expiresAt;
  await service.verifyForDisplay(peer, run);
  assert.equal(runs, 2);
});

test('a day-long badge never authorizes routing after the five-minute routing expiry', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  let runs = 0;
  await service.verifyForDisplay(peer, async () => pass);
  now += TEE_MAX_AGE_MS;
  assert.ok(service.snapshot([peer]).evidence[0]!.expiresAt > now);
  const outcome = await service.verify(peer, strict, async () => {
    runs += 1;
    return { ok: false, verified: false, sellerNodeVerified: false };
  });
  assert.equal(runs, 1);
  assert.equal(outcome.ok, false);
  assert.equal(service.snapshot([peer]).evidence[0]?.sellerNodeVerified, false);
  assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, now + TEE_MAX_AGE_MS);
});

test('routing and display share in-flight checks and revoke badges on unavailable results', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  let finish!: (outcome: VerifyOutcome) => void;
  const display = service.verifyForDisplay(peer, () => new Promise<VerifyOutcome>((resolve) => { finish = resolve; }));
  const routed = service.verify(peer, strict, async () => { assert.fail('duplicate attestation'); });
  await Promise.resolve();
  finish(pass);
  assert.ok((await display).sellerNodeVerified);
  assert.ok((await routed).ok);
  now += TEE_MAX_AGE_MS;
  await service.verify(peer, strict, async () => ({ ok: false, verified: false, transient: true }));
  assert.equal(service.snapshot([peer]).evidence[0]?.sellerNodeVerified, false);
  assert.equal(service.snapshot([peer]).evidence[0]?.unavailable, true);
  assert.ok((await service.verifyForDisplay(peer, async () => pass)).sellerNodeVerified);
});

test('display failures keep the short TTL and capability changes discard day-long successes', async () => {
  let now = 100;
  let runs = 0;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, async () => ({ ok: false, verified: false }));
  assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, now + TEE_MAX_AGE_MS);
  now += TEE_MAX_AGE_MS;
  const run = async () => { runs += 1; return pass; };
  await service.verifyForDisplay(peer, run);
  const changed = { ...peer, capabilities: [...peer.capabilities, 'verifier.other'] };
  service.observePeers([changed]);
  assert.deepEqual(service.snapshot([changed]).evidence, []);
  await service.verifyForDisplay(changed, run);
  assert.equal(runs, 2);
  service.close();
  assert.deepEqual(service.snapshot([changed]).evidence, []);
  assert.equal((await service.verifyForDisplay(changed, run)).ok, false);
});

test('routing and display share failure backoff up to one hour', async () => {
  const schedules = [[0.5, [5, 10, 20, 40, 60]], [0, [5, 8]], [1, [5, 12]]] as const;
  for (const [random, delays] of schedules) {
    let now = 100;
    const service = new TeeVerification(strict, () => now, () => random);
    for (const minutes of delays) {
      await service.verifyForDisplay(peer, failAttestation);
      now += minutes * 60_000 - 1;
      assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, now + 1);
      assert.equal((await service.verify(peer, strict, async () => pass)).ok, false);
      now += 1;
    }
  }
});

/** A buyer whose seller has no proof of its provider's code until `has()` says so. */
function proofBuyer(has: () => boolean, requireProof: boolean) {
  const proven = 'antseed-verifier:seller-provider-code-proven';
  const sdk = {
    type: 'verifier', name: 'antseed-verifier', displayName: 'test', version: '1.0.0', description: 'test',
    verify: async () => ({
      ok: has() || !requireProof,
      claims: [
        ...['seller-node-tee-genuine', 'seller-bound', 'seller-provider-tee-genuine'].map((id) => ({ claim: `antseed-verifier:${id}`, ok: true })),
        { claim: proven, ok: has() },
      ],
      ...(has() ? {} : { metadata: { codeProofPending: true } }),
    }),
  } as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof runVerifier>[5]>>>;
  return () => runVerifier(strict, peer.peerId, peer.capabilities, () => async () => assert.fail('no request expected'), undefined, async () => sdk);
}

test('a buyer that requires the proof of the provider\'s code is not blocked for five minutes while the seller still looks it up', async () => {
  let now = 100;
  let has = false;
  let runs = 0;
  const service = new TeeVerification(strict, () => now);
  const check = proofBuyer(() => has, true);
  const verify = () => service.verify(peer, strict, () => { runs += 1; return check(); });
  assert.equal((await verify()).ok, false);
  has = true;
  now += 14_999;
  assert.equal((await verify()).ok, false);
  assert.notEqual(service.teeFailure(peer), null);
  assert.equal(runs, 1);
  now += 1;
  assert.equal(service.teeFailure(peer), null);
  assert.equal((await verify()).ok, true);
  assert.equal(runs, 2);
});

test('a badge is checked again soon while the proof is pending, keeps showing, and then lasts a day', async () => {
  let now = 100;
  let has = false;
  let runs = 0;
  const service = new TeeVerification(strict, () => now);
  const check = proofBuyer(() => has, false);
  const display = () => service.verifyForDisplay(peer, () => { runs += 1; return check(); });
  await display();
  now += 15_000;
  assert.equal(service.teeProvenScope(peer), 'seller-node');
  has = true;
  await display();
  assert.equal(service.teeProvenScope(peer), 'end-to-end');
  now += TEE_BADGE_MAX_AGE_MS - 1;
  await display();
  assert.equal(service.teeProvenScope(peer), 'end-to-end');
  assert.equal(runs, 2);
});

test('a pending proof that a request does not need costs it no early check', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verify(peer, strict, proofBuyer(() => false, false));
  now += TEE_MAX_AGE_MS - 1;
  assert.equal((await service.verify(peer, strict, async () => assert.fail('checked early'))).ok, true);
});

test('a badge is checked again soon also when another identity\'s check left the proof pending', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, proofBuyer(() => true, false));
  now += 1;
  await service.verify(peer, strict, proofBuyer(() => false, false), false, 'identity-1');
  assert.equal(service.teeProvenScope(peer), 'seller-node');
  now += 15_000;
  await service.verifyForDisplay(peer, proofBuyer(() => true, false));
  assert.equal(service.teeProvenScope(peer), 'end-to-end');
});

test('an early badge check that cannot finish leaves the badge, and the next one runs again', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, proofBuyer(() => false, false));
  for (let round = 0; round < 2; round++) {
    now += 15_000;
    await service.verifyForDisplay(peer, async () => ({ ok: false, verified: false, transient: true }));
    assert.equal(service.teeProvenScope(peer), 'seller-node');
    assert.equal(service.snapshot([peer]).evidence[0]?.sellerNodeVerified, true);
  }
  await service.verifyForDisplay(peer, proofBuyer(() => true, false));
  assert.equal(service.teeProvenScope(peer), 'end-to-end');
  now += TEE_BADGE_MAX_AGE_MS;
  assert.equal(service.teeProvenScope(peer), null);
});

test('a request uses its pass while an early badge check runs, and after one that could not finish', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verify(peer, strict, proofBuyer(() => false, false));
  now += 15_000;
  let finish!: (outcome: VerifyOutcome) => void;
  const badge = service.verifyForDisplay(peer, () => new Promise<VerifyOutcome>((resolve) => { finish = resolve; }));
  const request = () => service.verify(peer, strict, async () => assert.fail('the pass is still in date'));
  assert.equal((await request()).ok, true);
  finish({ ok: false, verified: false, transient: true });
  await badge;
  assert.equal((await request()).ok, true);
  // Its own five minutes still end, and a request's check that can't finish fails it.
  now = 100 + TEE_MAX_AGE_MS;
  const late = await service.verify(peer, strict, async () => ({ ok: false, verified: false, transient: true }));
  assert.equal(late.ok, false);
});

test('a badge outlives an early check that could not finish, also when a request joined it', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verify(peer, strict, proofBuyer(() => false, false));
  now += TEE_MAX_AGE_MS;
  let finish!: (outcome: VerifyOutcome) => void;
  const badge = service.verifyForDisplay(peer, () => new Promise<VerifyOutcome>((resolve) => { finish = resolve; }));
  const request = service.verify(peer, strict, async () => assert.fail('a second check'));
  await Promise.resolve();
  finish({ ok: false, verified: false, transient: true });
  await badge;
  assert.equal((await request).ok, false, 'its own pass is too old');
  assert.equal(service.teeProvenScope(peer), 'seller-node');
});

test('a badge check joins a request\'s check that is already running', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, async () => pass);
  now += TEE_MAX_AGE_MS;
  const request = service.verify(peer, strict, failAttestation);
  assert.equal((await service.verifyForDisplay(peer, async () => assert.fail('a second check'))).ok, false);
  assert.equal((await request).ok, false);
});

test('an early badge check that fails ends the pass for requests too', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verify(peer, strict, proofBuyer(() => false, false));
  now += 15_000;
  await service.verifyForDisplay(peer, failAttestation);
  assert.equal((await service.verify(peer, strict, async () => assert.fail('the rejection is new'))).ok, false);
});

test('a seller whose proof never comes is asked less and less often, and at least every hour', async () => {
  let now = 100;
  let runs = 0;
  const service = new TeeVerification(strict, () => now);
  const check = proofBuyer(() => false, false);
  const display = () => service.verifyForDisplay(peer, () => { runs += 1; return check(); });
  await display();
  for (const seconds of [15, 30, 60, 120, 240, 480, 960, 1920, 3600, 3600]) {
    const before = runs;
    now += seconds * 1_000 - 1;
    await display();
    assert.equal(runs, before);
    now += 1;
    await display();
    assert.equal(runs, before + 1);
    assert.equal(service.teeProvenScope(peer), 'seller-node');
  }
});

test('a pending proof neither starts nor raises the backoff of a real failure', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  const check = proofBuyer(() => false, true);
  for (const wait of [15_000, 30_000]) {
    assert.equal((await service.verify(peer, strict, check)).ok, false);
    now += wait;
  }
  await service.verify(peer, strict, failAttestation);
  assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, now + TEE_MAX_AGE_MS);
  now += TEE_MAX_AGE_MS - 1;
  assert.equal((await service.verify(peer, strict, async () => pass)).ok, false);
  // A pass clears the failures before it, also one whose proof is pending.
  now += 1;
  await service.verify(peer, strict, proofBuyer(() => false, false));
  now += TEE_MAX_AGE_MS;
  await service.verify(peer, strict, failAttestation);
  assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, now + TEE_MAX_AGE_MS);
});

test('a display failure stays in date after a newer identity failure expires', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now, () => 0.5);
  await service.verifyForDisplay(peer, failAttestation);
  now += TEE_MAX_AGE_MS;
  await service.verifyForDisplay(peer, async () => ({ ok: false, verified: false, transient: true }));
  await service.verifyForDisplay(peer, failAttestation);
  assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, now + 2 * TEE_MAX_AGE_MS);
  now += 1;
  await service.verify(peer, strict, async () => ({ ok: false, verified: false, reason: 'Identity failure' }), false, 'identity-1');
  assert.equal(service.teeFailure(peer), 'Identity failure');
  now += TEE_MAX_AGE_MS;
  assert.equal(service.teeFailure(peer), 'Display failure');
});

test('a seller-node pass resets backoff and a generic pass expires in five minutes', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verify(peer, strict, failAttestation);
  now += TEE_MAX_AGE_MS;
  await service.verify(peer, strict, async () => pass);
  now += TEE_MAX_AGE_MS;
  await service.verify(peer, strict, failAttestation);
  assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, now + TEE_MAX_AGE_MS);
  now += TEE_MAX_AGE_MS;
  await service.verify(peer, strict, async () => ({ ...pass, sellerNodeVerified: false }));
  now += TEE_MAX_AGE_MS;
  assert.equal((await service.verify(peer, strict, failAttestation)).ok, false);
});

test('evidence cache never reuses an optional routing allowance as required verification', async () => {
  const service = new TeeVerification(strict);
  const fail = { ok: true, verified: false, reason: 'Failed' };
  assert.equal((await service.verify(peer, { require: false }, async () => fail)).ok, true);
  assert.equal((await service.verify(peer, strict, async () => pass)).ok, false);
  assert.equal(service.snapshot([peer]).evidence[0]?.sellerNodeVerified, false);
  assert.equal(service.snapshot([peer]).evidence[0]?.unavailable, false);
});

test('badge claim requirements do not become a new CLI routing policy', async () => {
  const service = new TeeVerification(strict);
  const genericPass = { ok: true, verified: true, sellerNodeVerified: false };
  const display = await service.verifyForDisplay(peer, async () => genericPass);
  assert.equal(display.ok, false);
  assert.equal(service.snapshot([peer]).evidence[0]?.sellerNodeVerified, false);
  const routed = await service.verify(peer, strict, async () => { assert.fail('should reuse generic verifier evidence'); });
  assert.equal(routed.ok, true);
  assert.deepEqual(service.snapshot([peer]), {
    sessionId: service.sessionId, verificationEnabled: true, evidence: service.snapshot([peer]).evidence,
  });
  service.close();
});

test('expiry, forced failed recheck, transient retries and daemon restart revoke success', async () => {
  let now = 100;
  let runs = 0;
  const service = new TeeVerification(strict, () => now);
  const run = async () => { runs += 1; return pass; };
  await service.verify(peer, strict, run);
  await service.verify(peer, strict, run);
  assert.equal(runs, 1);
  now += TEE_MAX_AGE_MS;
  await service.verify(peer, strict, run);
  assert.equal(runs, 2);
  await service.verify(peer, strict, async () => ({ ok: false, verified: false, transient: true }), true);
  assert.equal(service.snapshot([peer]).evidence[0]?.sellerNodeVerified, false);
  assert.equal(service.snapshot([peer]).evidence[0]?.unavailable, true);
  await service.verify(peer, strict, run);
  assert.equal(runs, 3);
  const restarted = new TeeVerification(strict);
  assert.notEqual(service.sessionId, restarted.sessionId);
  assert.deepEqual(restarted.snapshot([peer]).evidence, []);
});

test('concurrent checks deduplicate; superseded advertisements cannot restore old evidence', async () => {
  const service = new TeeVerification(strict);
  let finish!: (outcome: VerifyOutcome) => void;
  let runs = 0;
  const run = () => { runs += 1; return new Promise<VerifyOutcome>((resolve) => { finish = resolve; }); };
  const first = service.verify(peer, strict, run);
  const second = service.verify(peer, strict, run, true);
  await Promise.resolve();
  assert.equal(runs, 1);
  assert.equal(service.snapshot([peer]).evidence[0]?.checking, true);
  const changed = { ...peer, capabilities: [...peer.capabilities, 'verifier.other'] };
  await service.verify(changed, strict, async () => ({ ok: false, verified: false }));
  finish(pass);
  assert.equal((await first).ok, false);
  assert.equal((await second).ok, false);
  assert.equal(service.snapshot([changed]).evidence[0]?.sellerNodeVerified, false);
  assert.deepEqual(service.snapshot([{ ...peer, capabilities: [] }]).evidence, []);
  assert.deepEqual(service.snapshot([peer]).evidence, []);
});

test('discovery updates revoke evidence even without a status reader', async () => {
  const service = new TeeVerification(strict);
  await service.verify(peer, strict, async () => pass);
  service.observePeers([{ ...peer, capabilities: [] }]);
  service.observePeers([peer]);
  assert.deepEqual(service.snapshot([peer]).evidence, []);
});

test('stopped sessions and exhausted concurrency fail closed', async () => {
  const service = new TeeVerification(strict);
  const finishers: Array<(outcome: VerifyOutcome) => void> = [];
  const pending = Array.from({ length: 8 }, (_, index) => service.verify({ ...peer, peerId: String(index) }, strict,
    () => new Promise<VerifyOutcome>((resolve) => finishers.push(resolve))));
  assert.equal((await service.verify(peer, strict, async () => pass)).ok, false);
  await Promise.resolve();
  service.close();
  finishers.forEach((finish) => finish(pass));
  assert.ok((await Promise.all(pending)).every((outcome) => !outcome.ok));
  assert.equal((await service.verify(peer, strict, async () => pass)).ok, false);
});

test('verifier exceptions revoke success without automatic retries', async () => {
  const service = new TeeVerification(strict);
  await service.verifyForDisplay(peer, async () => pass);
  let runs = 0;
  const run = async () => { runs += 1; throw new Error('Verifier unavailable'); };
  const result = await service.verify(peer, strict, run, true);
  assert.equal(result.ok, false);
  assert.equal(result.transient, true);
  assert.equal(result.reason, 'Verifier unavailable');
  assert.equal(runs, 1);
  assert.equal(service.snapshot([peer]).evidence[0]?.sellerNodeVerified, false);
  await service.verifyForDisplay(peer, run);
  assert.equal(runs, 2);
  service.close();
});

test('refresh hides stale success and shares evidence, not caller routing policy', async () => {
  const service = new TeeVerification(strict);
  await service.verifyForDisplay(peer, async () => pass);
  let finish!: (outcome: VerifyOutcome) => void;
  const optional = service.verify(peer, { require: false }, () => new Promise<VerifyOutcome>((resolve) => { finish = resolve; }), true);
  const required = service.verifyForDisplay(peer, async () => { assert.fail('duplicate attestation'); });
  const evidence = service.snapshot([peer]).evidence[0]!;
  assert.equal(evidence.checking, true);
  assert.equal(evidence.sellerNodeVerified, false);
  await Promise.resolve();
  finish({ ok: true, verified: false, sellerNodeVerified: false });
  assert.equal((await optional).ok, true);
  assert.equal((await required).ok, false);
  service.close();
});

test('invalidating pending queries releases waiters but retains the underlying concurrency limit', async () => {
  const service = new TeeVerification(strict);
  const finishers: Array<(outcome: VerifyOutcome) => void> = [];
  const pending = Array.from({ length: 8 }, (_, index) => service.verify({ ...peer, peerId: String(index) }, strict,
    () => new Promise<VerifyOutcome>((resolve) => finishers.push(resolve))));
  await Promise.resolve();
  service.observePeers([]);
  assert.ok((await Promise.all(pending)).every((outcome) => !outcome.ok && outcome.transient));
  const busy = await service.verifyForDisplay(peer, async () => { assert.fail('exceeded concurrency limit'); });
  assert.equal(busy.code, 'busy');
  finishers.forEach((finish) => finish(pass));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(service.snapshot([peer]).evidence, []);
  assert.equal((await service.verifyForDisplay(peer, async () => pass)).ok, true);
  service.close();
});

test('bounded query cache evicts settled entries, not pending checks', async () => {
  const service = new TeeVerification(strict);
  let finish!: (outcome: VerifyOutcome) => void;
  const pending = service.verifyForDisplay(peer, () => new Promise<VerifyOutcome>((resolve) => { finish = resolve; }));
  const peers = Array.from({ length: 512 }, (_, index) => ({ ...peer, peerId: String(index) }));
  for (const seller of peers) await service.verifyForDisplay(seller, async () => pass);
  const snapshot = service.snapshot([peer, ...peers]);
  assert.equal(snapshot.evidence.length, 512);
  assert.equal(snapshot.evidence.find((entry) => entry.peerId === peer.peerId)?.checking, true);
  assert.equal(snapshot.evidence.some((entry) => entry.peerId === peers[0]!.peerId), false);
  const duplicate = service.verifyForDisplay(peer, async () => { assert.fail('evicted pending attestation'); });
  finish(pass);
  assert.equal((await pending).ok, true);
  assert.equal((await duplicate).ok, true);
  service.close();
});

test('expiry is measured from check start, not query completion time', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, async () => { now += TEE_MAX_AGE_MS; return pass; });
  assert.equal(service.snapshot([peer]).evidence[0]?.checkedAt, 100);
  assert.equal(service.snapshot([peer]).evidence[0]?.expiresAt, 100 + TEE_BADGE_MAX_AGE_MS);
  let runs = 0;
  await service.verify(peer, strict, async () => { runs += 1; return pass; });
  assert.equal(runs, 1);
  service.close();
});

test('headless buyer checks do not pause for browser connectivity state', async () => {
  const service = new TeeVerification(strict);
  const wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(false);
  try {
    assert.equal((await service.verifyForDisplay(peer, async () => pass)).ok, true);
  } finally {
    service.close();
    onlineManager.setOnline(wasOnline);
  }
});

test('a failed TEE attestation is reported until it is due again; a pass or an unrun check is not', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  assert.equal(service.teeFailure(peer), null, 'never checked');
  const unapproved = 'not an approved TEE seller build';
  await service.verify(peer, strict, async () => ({ ok: false, verified: false, sellerNodeVerified: false, reason: unapproved }));
  assert.equal(service.teeFailure(peer), unapproved);
  now += TEE_MAX_AGE_MS;
  assert.equal(service.teeFailure(peer), null, 'due for another check');

  const transient = new TeeVerification(strict, () => now);
  await transient.verify(peer, strict, async () => ({ ok: false, verified: false, transient: true, reason: 'timed out' }));
  assert.equal(transient.teeFailure(peer), null, 'could not be run');

  const passed = new TeeVerification(strict, () => now);
  await passed.verify(peer, strict, async () => pass);
  assert.equal(passed.teeFailure(peer), null);
});

test('an older or expired TEE pass never hides a newer failure from another identity\'s check', async () => {
  let now = 100;
  const unapproved = 'not an approved TEE seller build';
  const fail = async (): Promise<VerifyOutcome> => ({ ok: false, verified: false, sellerNodeVerified: false, reason: unapproved });

  const expired = new TeeVerification(strict, () => now);
  await expired.verifyForDisplay(peer, async () => pass);
  now += TEE_MAX_AGE_MS + 1;
  await expired.verify(peer, strict, fail, false, 'team-a');
  assert.equal(expired.teeFailure(peer), unapproved, 'the pass is past its date');

  now = 100;
  const newer = new TeeVerification(strict, () => now);
  await newer.verifyForDisplay(peer, async () => pass);
  now += 1_000;
  await newer.verify(peer, strict, fail, false, 'team-a');
  assert.equal(newer.teeFailure(peer), unapproved, 'the newest check wins');

  now += 1_000;
  await newer.verify(peer, strict, async () => pass, false, 'team-b');
  assert.equal(newer.teeFailure(peer), null, 'a newer pass wins in turn');
  expired.close();
  newer.close();
});

test('a newer failed attestation ends the TEE scope an older, still-dated pass gave', async () => {
  let now = 100;
  const fail = async (): Promise<VerifyOutcome> => ({ ok: false, verified: false, sellerNodeVerified: false, reason: 'not an approved TEE seller build' });
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, async () => pass);
  assert.equal(service.teeProvenScope(peer), 'seller-node');
  now += 1_000;
  await service.verify(peer, strict, fail, false, 'team-a');
  assert.equal(service.teeProvenScope(peer), null, 'the newest check failed');
  now += 1_000;
  await service.verify(peer, strict, async () => pass, false, 'team-b');
  assert.equal(service.teeProvenScope(peer), 'seller-node', 'a newer pass restores it');
  service.close();
});

test('an expired newer failure never brings back an older pass; only a fresh check does', async () => {
  let now = 100;
  const fail = async (): Promise<VerifyOutcome> => ({ ok: false, verified: false, sellerNodeVerified: false, reason: 'not an approved TEE seller build' });
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, async () => pass);
  now += 1_000;
  await service.verify(peer, strict, fail, false, 'team-a');
  now += TEE_MAX_AGE_MS + 1;
  assert.ok(TEE_MAX_AGE_MS + 1_001 < TEE_BADGE_MAX_AGE_MS, 'the old pass is still in its display date');
  assert.equal(service.teeProvenScope(peer), null, 'the failure expired, but it was the newest verdict');
  assert.equal(service.teeFailure(peer), null, 'an expired failure no longer blocks a request on its own');

  // The display check doesn't reuse the overtaken pass: it runs again.
  let runs = 0;
  await service.verifyForDisplay(peer, async () => { runs += 1; return pass; });
  assert.equal(runs, 1);
  assert.equal(service.teeProvenScope(peer), 'seller-node', 'a fresh pass brings it back');
  service.close();
});

test('a seller counts as proven TEE only once its own attestation passed, while it is in date, with how far it reaches', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  assert.equal(service.teeProvenScope(peer), null, 'only advertised');
  await service.verifyForDisplay(peer, async () => ({ ok: false, verified: false, transient: true, reason: 'verifier not prepared' }));
  assert.equal(service.teeProvenScope(peer), null, 'the check could not run');
  await service.verifyForDisplay(peer, async () => pass);
  assert.equal(service.teeProvenScope(peer), 'seller-node');
  now += TEE_BADGE_MAX_AGE_MS + 1;
  assert.equal(service.teeProvenScope(peer), null, 'due for another check');

  const failed = new TeeVerification(strict, () => now);
  await failed.verifyForDisplay(peer, async () => ({ ok: false, verified: false, sellerNodeVerified: false, reason: 'not an approved TEE seller build' }));
  assert.equal(failed.teeProvenScope(peer), null);

  const sealed = new TeeVerification(strict, () => now);
  await sealed.verifyForDisplay(peer, async () => ({ ...pass, claims: [
    { claim: 'antseed-verifier:seller-provider-tee-genuine', ok: true },
    { claim: 'antseed-verifier:seller-provider-code-proven', ok: true },
  ] }));
  assert.equal(sealed.teeProvenScope(peer), 'end-to-end');
});

test('snapshot omits sellerConfig on bulk reads, returns it on per-peer/checked reads, and hides it on refresh or failure', async () => {
  const peerB = { peerId: 'b'.repeat(40), capabilities: ['verifier.antseed-verifier'] };
  const sellerConfig: AttestedSellerConfig = {
    platform: 'confidential-space',
    configJson: JSON.stringify({ providers: [{ plugin: 'openai', baseUrl: 'https://api.example.com' }] }),
    bodyInject: '{"seed":1}',
  };
  const otherConfig: AttestedSellerConfig = {
    platform: 'dstack',
    configJson: JSON.stringify({ providers: [{ plugin: 'openai', baseUrl: 'https://other.example.com' }] }),
  };
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, async () => ({ ...pass, sellerConfig }));
  await service.verifyForDisplay(peerB, async () => ({ ...pass, sellerConfig: otherConfig }));

  // Bulk snapshot omits sellerConfig on all peers.
  const bulk = service.snapshot([peer, peerB]);
  assert.equal(bulk.evidence.length, 2);
  assert.ok(bulk.evidence.every((entry) => entry.sellerNodeVerified === true && !('sellerConfig' in entry)));

  // Per-peer snapshot returns only that peer with its sellerConfig (normalizing 0x/case).
  const single = service.snapshot([peer, peerB], { peerId: `0x${peer.peerId.toUpperCase()}` });
  assert.equal(single.evidence.length, 1);
  assert.equal(single.evidence[0]?.sellerNodeVerified, true);
  assert.deepEqual(single.evidence[0]?.sellerConfig, sellerConfig);

  // includeSellerConfigForPeerId returns all peers while attaching sellerConfig only for the requested peer.
  const checked = service.snapshot([peer, peerB], { includeSellerConfigForPeerId: peer.peerId });
  assert.equal(checked.evidence.length, 2);
  assert.deepEqual(checked.evidence.find((entry) => entry.peerId === peer.peerId)?.sellerConfig, sellerConfig);
  assert.equal('sellerConfig' in checked.evidence.find((entry) => entry.peerId === peerB.peerId)!, false);

  // While a forced refresh is in flight, stale sellerConfig is hidden alongside sellerNodeVerified.
  let finish!: (outcome: VerifyOutcome) => void;
  const pending = service.verify(peer, strict, () => new Promise<VerifyOutcome>((resolve) => { finish = resolve; }), true);
  const refreshing = service.snapshot([peer], { peerId: peer.peerId }).evidence[0]!;
  assert.equal(refreshing.checking, true);
  assert.equal(refreshing.sellerNodeVerified, false);
  assert.equal('sellerConfig' in refreshing, false);

  await Promise.resolve();
  // A failed outcome never exposes sellerConfig even if attached.
  finish({ ok: false, verified: false, sellerNodeVerified: false, sellerConfig, reason: 'attestation failed' });
  await pending;
  const failed = service.snapshot([peer], { peerId: peer.peerId }).evidence[0]!;
  assert.equal(failed.sellerNodeVerified, false);
  assert.equal('sellerConfig' in failed, false);

  // Passing without sellerConfig omits the field cleanly.
  now += TEE_MAX_AGE_MS;
  await service.verifyForDisplay(peer, async () => pass);
  const withoutConfig = service.snapshot([peer], { peerId: peer.peerId }).evidence[0]!;
  assert.equal(withoutConfig.sellerNodeVerified, true);
  assert.equal('sellerConfig' in withoutConfig, false);
  service.close();
});

test('evidence for a seller comes from its newest settled check under any identity', async () => {
  const config = (name: string): AttestedSellerConfig => ({ platform: 'dstack', configJson: JSON.stringify({ name }) });
  const fail = async (): Promise<VerifyOutcome> => ({ ok: false, verified: false, sellerNodeVerified: false, reason: 'not an approved TEE seller build' });
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  const read = () => {
    const evidence = service.snapshot([peer], { peerId: peer.peerId }).evidence[0]!;
    assert.deepEqual(service.snapshot([peer], { includeSellerConfigForPeerId: peer.peerId }).evidence[0], evidence, 'checked read');
    return evidence;
  };
  const checkAs = async (identity: string, run: () => Promise<VerifyOutcome>) => {
    now += 1_000;
    await service.verify(peer, strict, run, false, identity);
    return read();
  };
  await service.verifyForDisplay(peer, async () => ({ ...pass, version: '1', sellerConfig: config('old') }));
  assert.deepEqual(read().sellerConfig, config('old'));

  // A redeploy another identity attested: the display check still reuses its day-long pass, the evidence is the newer one.
  const redeployed = await checkAs('team-a', async () => ({ ...pass, version: '2', sellerConfig: config('new') }));
  assert.equal((await service.verifyForDisplay(peer, async () => { assert.fail('the display pass is in date'); })).ok, true);
  assert.deepEqual(read(), redeployed);
  assert.deepEqual([redeployed.sellerConfig, redeployed.verifierVersion, redeployed.checkedAt, redeployed.expiresAt],
    [config('new'), '2', now, now + TEE_BADGE_MAX_AGE_MS]);

  const failed = await checkAs('team-b', fail);
  assert.deepEqual([failed.sellerNodeVerified, failed.reason, failed.checkedAt], [false, 'not an approved TEE seller build', now]);
  assert.equal('sellerConfig' in failed, false, 'a newer rejection hides it');

  const passed = await checkAs('team-c', async () => pass);
  assert.equal(passed.sellerNodeVerified, true);
  assert.equal('sellerConfig' in passed, false, 'a newer pass without a config never brings an older one back');
  service.close();
});

test('a rejection overtaken by another identity\'s newer pass is checked again by its own identity', async () => {
  for (const [rejected, passing] of [[undefined, 'team-a'], ['team-a', undefined]] as const) {
    let now = 100;
    let runs = 0;
    const service = new TeeVerification(strict, () => now);
    const recheck = (outcome: VerifyOutcome) => service.verify(peer, strict, async () => { runs += 1; return outcome; }, false, rejected);
    await service.verify(peer, strict, failAttestation, false, rejected);
    now += 1_000;
    const sellerConfig: AttestedSellerConfig = { platform: 'dstack', configJson: '{}' };
    await service.verify(peer, strict, async () => ({ ...pass, sellerConfig, channelBinding: 'a'.repeat(64) }), false, passing);
    const passedAt = now;
    now += 1_000;
    assert.equal((await recheck({ ok: false, verified: false, transient: true, reason: 'Request aborted' })).ok, false, 'a cancelled recheck proves nothing');
    const shown = service.snapshot([peer], { peerId: peer.peerId }).evidence[0]!;
    assert.deepEqual([shown.sellerNodeVerified, shown.checkedAt, shown.unavailable, shown.sellerConfig], [true, passedAt, false, sellerConfig], 'the newer pass stays shown');
    assert.equal(service.teeProvenScope(peer), 'seller-node');
    runs = 0;
    now += 1_000;
    const recovered = await recheck({ ...pass, channelBinding: 'b'.repeat(64) });
    assert.deepEqual([recovered.ok, recovered.channelBinding, runs], [true, 'b'.repeat(64), 1], 'its own proof, not the other identity\'s');
    assert.equal((await recheck(pass)).ok, true);
    assert.equal(runs, 1, 'and that one is reused');
    service.close();
  }
});

test('a seller that keeps failing one identity while it passes another keeps its backoff', async () => {
  let now = 100;
  let runs = 0;
  const service = new TeeVerification(strict, () => now, () => 0.5);
  const failing = () => service.verify(peer, strict, async () => { runs += 1; return failAttestation(); }, false, 'team-a');
  const requestBoth = async (): Promise<void> => {
    for (let request = 0; request < 5; request += 1) {
      now += 1_000;
      assert.equal((await service.verify(peer, strict, async () => pass, false, 'team-b')).ok, true);
      now += 1_000;
      assert.equal((await failing()).ok, false);
    }
  };
  await failing();
  await requestBoth();
  assert.equal(runs, 2, 'one early recheck, then its backoff stands');
  now += 2 * TEE_MAX_AGE_MS;
  await requestBoth();
  assert.equal(runs, 3, 'the next one only when that is over');
  service.close();
});

test('evidence shows a peer only a named identity checked, and a busy forced recheck keeps a rejection', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  const read = () => service.snapshot([peer]).evidence.map(({ sellerNodeVerified, checkedAt }) => [sellerNodeVerified, checkedAt]);
  await service.verify(peer, strict, async () => pass, false, 'team-a');
  assert.deepEqual(read(), [[true, 100]]);
  now = 200;
  await service.verifyForDisplay(peer, async () => pass);
  now = 300;
  await service.verify(peer, strict, failAttestation, false, 'team-b');
  assert.deepEqual(read(), [[false, 300]]);

  const finishers: Array<(outcome: VerifyOutcome) => void> = [];
  const pending = Array.from({ length: 8 }, (_, index) => service.verify({ ...peer, peerId: String(index) }, strict,
    () => new Promise<VerifyOutcome>((resolve) => finishers.push(resolve))));
  await Promise.resolve();
  for (const identity of [undefined, 'team-b']) {
    assert.equal((await service.verify(peer, strict, async () => pass, true, identity)).code, 'busy');
    assert.deepEqual(read(), [[false, 300]], `after a busy forced recheck of ${identity ?? 'the default identity'}`);
    assert.equal(service.teeFailure(peer), 'Display failure');
  }
  finishers.forEach((finish) => finish(pass));
  await Promise.all(pending);
  service.close();
});

test('a forced recheck replaces a pending check, keeps the rejection, and is shared', async () => {
  let now = 100;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, async () => pass);
  now += 1_000;
  await service.verify(peer, strict, failAttestation, false, 'team-a');
  now += TEE_MAX_AGE_MS;
  let finishPending!: (outcome: VerifyOutcome) => void;
  const pending = service.verify(peer, strict, () => new Promise<VerifyOutcome>((resolve) => { finishPending = resolve; }), false, 'team-a');
  await Promise.resolve();

  let forcedRuns = 0;
  let finishForced!: (outcome: VerifyOutcome) => void;
  const force = () => service.verify(peer, strict, () => new Promise<VerifyOutcome>((resolve) => { forcedRuns += 1; finishForced = resolve; }), true, 'team-a');
  const forced = [force(), force()];
  await Promise.resolve();
  assert.equal(forcedRuns, 1, 'one new check, which a second forced caller joins');
  assert.equal(service.teeProvenScope(peer), null, 'the rejection stands while it runs');

  finishPending(pass);
  assert.equal((await pending).ok, false, 'the check from before the reconnect does not count');
  assert.equal(service.teeProvenScope(peer), null);
  finishForced({ ok: false, verified: false, transient: true, reason: 'Request aborted' });
  assert.deepEqual((await Promise.all(forced)).map((outcome) => outcome.reason), ['Request aborted', 'Request aborted']);
  assert.equal(service.teeProvenScope(peer), null, 'the rejection stands after it could not finish');

  now += 1_000;
  await service.verify(peer, strict, async () => pass, true, 'team-a');
  assert.equal(service.teeProvenScope(peer), 'seller-node');
  service.close();
});

const config = (name: string): AttestedSellerConfig => ({ platform: 'dstack', configJson: JSON.stringify({ name }) });
const passWith = (name: string) => async (): Promise<VerifyOutcome> => ({ ...pass, sellerConfig: config(name) });
const timeOut = async (): Promise<VerifyOutcome> => ({ ok: false, verified: false, transient: true, reason: 'verification timed out' });
const mustNotRun = async (): Promise<VerifyOutcome> => { assert.fail('this check must not run'); };
/** A check that finishes when told to. */
const held = () => {
  let finish!: (outcome: VerifyOutcome) => void;
  const outcome = new Promise<VerifyOutcome>((resolve) => { finish = resolve; });
  return { run: () => outcome, finish };
};
/** What a tool sees of the seller: the shown verdict's config name or reason, or that there is none. */
const shown = (service: TeeVerification, seller = peer): string => {
  const [entry] = service.snapshot([seller], { peerId: seller.peerId }).evidence;
  const verdict = entry && !entry.checking && !entry.unavailable;
  const text = !verdict ? 'nothing' : entry.sellerNodeVerified ? JSON.parse(entry.sellerConfig!.configJson).name : `rejected: ${entry.reason}`;
  assert.equal(entry?.sellerNodeVerified === true, service.teeProvenScope(seller) !== null, 'the badge and the status agree');
  assert.equal(service.snapshot([seller]).evidence[0]?.sellerNodeVerified === true, entry?.sellerNodeVerified === true, 'the list and the status agree');
  if (!verdict) assert.equal(entry?.sellerConfig, undefined);
  return text;
};

test('a dropped pass brings back no older verdict: not a pass, not a rejection, not a block', async () => {
  for (const name of ['pending', 'busy', 'timed out', 'throwing', 'ordinary refresh timed out']) {
    let now = 1_000;
    const service = new TeeVerification(strict, () => now, () => 0.5);
    const team = (run: () => Promise<VerifyOutcome>, force = false) => service.verify(peer, strict, run, force, 'team');
    const assertNothing = (when: string): void => {
      assert.equal(shown(service), 'nothing', `${name}: status ${when}`);
      assert.equal(service.teeFailure(peer), null, `${name}: the superseded rejection does not block ${when}`);
    };
    // Rejected twice, so that this rejection is still in date when the team's pass is refreshed.
    await service.verify(peer, strict, failAttestation, false, 'other');
    now += TEE_MAX_AGE_MS;
    await service.verify(peer, strict, failAttestation, false, 'other');
    assert.equal(service.teeFailure(peer), 'Display failure');
    now += 1_000;
    await service.verifyForDisplay(peer, passWith('A'));
    now += 1_000;
    await team(passWith('B'));
    assert.equal(shown(service), 'B');

    const force = name !== 'ordinary refresh timed out';
    now += force ? 1_000 : TEE_MAX_AGE_MS;
    const others = Array.from({ length: name === 'busy' ? 8 : 0 }, held);
    const running = others.map((other, index) => service.verify({ ...peer, peerId: String(index) }, strict, other.run));
    await Promise.resolve();
    const recheck = held();
    const dropped = team(name === 'busy' ? mustNotRun : name === 'throwing' ? async () => { throw new Error('closed'); } : name === 'pending' ? recheck.run : timeOut, force);
    if (force) assertNothing('during the recheck');
    else assert.equal(shown(service), 'B', 'an ordinary refresh keeps its pass until it ends');
    if (name !== 'pending') {
      assert.equal((await dropped).ok, false);
      assertNothing('after the recheck');
    }
    others.forEach((other) => other.finish(pass));
    await Promise.all(running);

    // The default identity's own pass still counts for its own requests, without showing again.
    if (force) assert.equal((await service.verify(peer, strict, mustNotRun)).ok, true);
    assertNothing('after the default identity reused its pass');

    // A display check runs although that pass is in date, and replaces it.
    now += 1_000;
    let runs = 0;
    const timeOutAgain = () => { runs += 1; return timeOut(); };
    assert.equal((await service.verifyForDisplay(peer, timeOutAgain)).ok, false);
    assert.equal(runs, 1, `${name}: the display check runs`);
    assertNothing('after a display check that timed out');
    assert.equal((await service.verify(peer, strict, timeOutAgain)).ok, false);
    assert.equal(runs, 2, `${name}: the next request of the default identity checks again`);
    assertNothing('after that request');

    now += 1_000;
    await service.verifyForDisplay(peer, passWith('C'));
    assert.equal(shown(service), 'C', `${name}: a new pass shows`);
    assert.equal((await service.verifyForDisplay(peer, mustNotRun)).ok, true, 'and is reused');
    if (name === 'pending') {
      recheck.finish(await passWith('B')());
      await dropped;
      assert.equal(shown(service), 'C', 'the recheck started before it');
    }
    now += 1_000;
    await service.verify(peer, strict, async () => ({ ok: false, verified: false, reason: 'new build' }), false, 'fourth');
    assert.deepEqual([shown(service), service.teeFailure(peer)], ['rejected: new build', 'new build'], `${name}: a rejection after it still blocks`);
    service.close();
  }
});

test('a display check with nothing to show still keeps the backoff of the default identity\'s own rejection', async () => {
  let now = 1_000;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, failAttestation);
  now += 1_000;
  await service.verify(peer, strict, passWith('B'), false, 'team');
  await service.verify(peer, strict, timeOut, true, 'team');
  assert.equal(shown(service), 'nothing');
  assert.equal((await service.verifyForDisplay(peer, mustNotRun)).ok, false);
  assert.equal(shown(service), 'nothing');
  service.close();
});

test('a check of the default identity never hides a newer verdict of another one', async () => {
  let now = 1_000;
  const service = new TeeVerification(strict, () => now);
  await service.verifyForDisplay(peer, passWith('A'));
  now += 1_000;
  await service.verify(peer, strict, passWith('B'), false, 'team');
  for (const [name, end] of [['times out', timeOut], ['throws', async () => { throw new Error('closed'); }]] as const) {
    now += 1_000;
    const recheck = held();
    const pending = service.verify(peer, strict, async () => { await recheck.run(); return end(); }, true);
    assert.equal(shown(service), 'B', `${name}: while it runs`);
    await Promise.resolve();
    now += 1_000;
    await service.verify(peer, strict, failAttestation, false, `rejected while it ${name}`);
    assert.equal(shown(service), 'rejected: Display failure', `${name}: a rejection meanwhile shows at once`);
    now += 1_000;
    await service.verify(peer, strict, passWith('B'), false, `passed while it ${name}`);
    assert.equal(shown(service), 'B', `${name}: and so does a pass`);
    recheck.finish(pass);
    await pending;
    assert.equal(shown(service), 'B', `${name}: after it`);
  }
  service.close();
});

test('its own retry of the rejection shown for a seller shows as checking, then as unavailable', async () => {
  let now = 1_000;
  const service = new TeeVerification(strict, () => now);
  const read = () => service.snapshot([peer]).evidence.map(({ checking, unavailable, sellerNodeVerified }) => [checking, unavailable, sellerNodeVerified])[0];
  await service.verifyForDisplay(peer, failAttestation);
  assert.deepEqual(read(), [false, false, false]);
  now += TEE_MAX_AGE_MS;
  const retry = service.verifyForDisplay(peer, timeOut);
  assert.deepEqual(read(), [true, false, false]);
  await retry;
  assert.deepEqual(read(), [false, true, false]);
  service.close();
});

test('a verdict overtaken within one millisecond is checked again by its own identity, once', async () => {
  for (const [one, two] of [[undefined, 'team'], ['team', undefined]]) {
    for (const recovers of [true, false]) {
      let runs = 0;
      const counted = (run: () => Promise<VerifyOutcome>) => () => { runs += 1; return run(); };
      const service = new TeeVerification(strict, () => 1_000);
      await service.verify(peer, strict, failAttestation, false, one);
      await service.verify(peer, strict, async () => pass, false, two);
      const recheck = counted(recovers ? async () => pass : failAttestation);
      for (let request = 0; request < 3; request += 1) {
        assert.equal((await service.verify(peer, strict, recheck, false, one)).ok, recovers);
      }
      assert.equal(runs, 1, 'one check, then its result is reused');
      service.close();
    }

    // A pass from before the other identity's rejection is not reused either.
    const service = new TeeVerification(strict, () => 1_000);
    await service.verify(peer, strict, async () => pass, false, one);
    await service.verify(peer, strict, failAttestation, false, two);
    assert.equal((await service.verify(peer, strict, failAttestation, false, one)).ok, false);
    service.close();
  }
});

test('the check started last decides what is shown, also within one millisecond', async () => {
  const reject = async (): Promise<VerifyOutcome> => ({ ok: false, verified: false, reason: 'R' });
  const orders = [[passWith('A'), passWith('B'), 'B'], [passWith('B'), passWith('A'), 'A'], [passWith('A'), reject, 'rejected: R'], [reject, passWith('A'), 'A']] as const;
  for (const [first, second, expected] of orders) {
    for (const [one, two] of [[undefined, 'team'], ['team', undefined]]) {
      const after = new TeeVerification(strict, () => 1_000);
      await after.verify(peer, strict, first, false, one);
      await after.verify(peer, strict, second, false, two);
      assert.equal(shown(after), expected);
      assert.equal(after.teeFailure(peer), expected === 'rejected: R' ? 'R' : null);

      // The first check to start is the last to finish.
      const overlapping = new TeeVerification(strict, () => 1_000);
      const slow = held();
      const started = overlapping.verify(peer, strict, slow.run, false, one);
      await overlapping.verify(peer, strict, second, false, two);
      slow.finish(await first());
      await started;
      assert.equal(shown(overlapping), expected);
      assert.equal(overlapping.teeFailure(peer), expected === 'rejected: R' ? 'R' : null);
    }
  }

  // Dropping one of two passes of the same millisecond, and passing again in it.
  const service = new TeeVerification(strict, () => 1_000);
  await service.verifyForDisplay(peer, passWith('A'));
  await service.verify(peer, strict, passWith('B'), false, 'team');
  await service.verify(peer, strict, timeOut, true);
  assert.equal(shown(service), 'B', 'only the older pass was dropped');
  await service.verify(peer, strict, timeOut, true, 'team');
  assert.equal(shown(service), 'nothing');
  await service.verify(peer, strict, passWith('C'), false, 'team');
  assert.equal(shown(service), 'C');
});

test('the result of a check from before the seller changed its capabilities changes nothing', async () => {
  let now = 1_000;
  const service = new TeeVerification(strict, () => now);
  await service.verify(peer, strict, passWith('A'), false, 'team');
  now += TEE_MAX_AGE_MS;
  const refresh = held();
  const pending = service.verify(peer, strict, refresh.run, false, 'team');
  await Promise.resolve();
  const changed = { ...peer, capabilities: [...peer.capabilities, 'verifier.other'] };
  await service.verify(changed, strict, passWith('B'), false, 'team');
  refresh.finish(await timeOut());
  assert.equal((await pending).ok, false);
  assert.equal(shown(service, changed), 'B');
  await service.verify(peer, strict, timeOut, false, 'team');
  assert.equal(service.teeProvenScope(peer), null, 'the verdict from before both changes is gone');
  service.close();
});

test('a rejection outlives retries that could not finish, until a check passes', async () => {
  const sellerConfig: AttestedSellerConfig = { platform: 'dstack', configJson: '{}' };
  const reject = async (): Promise<VerifyOutcome> => ({ ok: false, verified: false, sellerNodeVerified: false, reason: 'not an approved TEE seller build' });
  const retries: [string, () => Promise<VerifyOutcome>, boolean][] = [
    ['cancelled', async () => ({ ok: false, verified: false, transient: true, reason: 'Request aborted' }), false],
    ['throwing', async () => { throw new Error('connection closed'); }, false],
    ['forced and cancelled', async () => ({ ok: false, verified: false, transient: true, reason: 'Request aborted' }), true],
  ];
  for (const [name, retry, force] of retries) {
    let now = 100;
    const service = new TeeVerification(strict, () => now);
    const assertHidden = (when: string): void => {
      assert.equal('sellerConfig' in service.snapshot([peer], { peerId: peer.peerId }).evidence[0]!, false, `${name}: config ${when}`);
      assert.equal(service.teeProvenScope(peer), null, `${name}: scope ${when}`);
    };
    await service.verifyForDisplay(peer, async () => ({ ...pass, sellerConfig }));
    now += 1_000;
    await service.verify(peer, strict, reject, false, 'team-a');
    if (!force) now += TEE_MAX_AGE_MS;
    let runs = 0;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const retried = service.verify(peer, strict, async () => { runs += 1; return retry(); }, force, 'team-a');
      assertHidden(`during retry ${attempt}`);
      assert.equal((await retried).transient, true);
      assert.equal(runs, attempt, `${name}: an unfinished retry can be repeated at once`);
      assertHidden(`after retry ${attempt}`);
    }
    // The rejection keeps its own date: it blocks a request only while it is in date.
    assert.equal(service.teeFailure(peer), force ? 'not an approved TEE seller build' : null, `${name}: failure`);

    let displayRuns = 0;
    await service.verifyForDisplay(peer, async () => { displayRuns += 1; return { ...pass, sellerConfig }; });
    assert.equal(displayRuns, 1, `${name}: the overtaken pass is not reused`);
    assert.deepEqual(service.snapshot([peer], { peerId: peer.peerId }).evidence[0]?.sellerConfig, sellerConfig, `${name}: a newer pass restores it`);
    assert.equal(service.teeProvenScope(peer), 'seller-node');
    assert.equal(service.teeFailure(peer), null);
    service.close();
  }
});

test('forced recheck during a pending refresh immediately invalidates old proof across routing, teeProvenScope, and snapshot', async () => {
  const sellerConfig: AttestedSellerConfig = {
    platform: 'dstack',
    configJson: JSON.stringify({ providers: [{ plugin: 'openai', baseUrl: 'https://api.example.com' }] }),
  };

  // Named identity: pass -> expired pending refresh -> forced reconnect recheck -> timeout/old pass both fail closed.
  let now = 100;
  const named = new TeeVerification(strict, () => now);
  await named.verify(peer, strict, async () => ({ ...pass, sellerConfig, channelBinding: 'c'.repeat(64) }), false, 'team-a');
  assert.equal(named.teeProvenScope(peer), 'seller-node');

  now += TEE_MAX_AGE_MS;
  let finishRefresh!: (outcome: VerifyOutcome) => void;
  const pendingRefresh = named.verify(
    peer,
    strict,
    () => new Promise<VerifyOutcome>((resolve) => { finishRefresh = resolve; }),
    false,
    'team-a',
  );
  await Promise.resolve();
  assert.equal(named.teeProvenScope(peer), 'seller-node');

  // Reconnect forces a recheck while the earlier refresh is still pending: prior proof drops immediately.
  let finishForced!: (outcome: VerifyOutcome) => void;
  const forced = named.verify(
    peer,
    strict,
    () => new Promise<VerifyOutcome>((resolve) => { finishForced = resolve; }),
    true,
    'team-a',
  );
  await Promise.resolve();
  assert.equal(named.teeProvenScope(peer), null, 'forced recheck must immediately clear stale proof');

  finishForced({ ok: false, verified: false, transient: true, reason: 'reconnect timed out' });
  finishRefresh({ ...pass, sellerConfig, channelBinding: 'c'.repeat(64) });
  const forcedOutcome = await forced;
  const supersededOutcome = await pendingRefresh;
  assert.equal(forcedOutcome.ok, false);
  assert.equal(forcedOutcome.transient, true);
  assert.equal(supersededOutcome.ok, false, 'superseded pending refresh must fail closed');
  assert.equal(named.teeProvenScope(peer), null);
  assert.equal(named.snapshot([peer], { peerId: peer.peerId }).evidence.length, 0);
  named.close();

  // Default/display identity: same pending-refresh + forced-recheck timeout revokes snapshot sellerConfig as well.
  now = 100;
  const display = new TeeVerification(strict, () => now);
  await display.verifyForDisplay(peer, async () => ({ ...pass, sellerConfig, channelBinding: 'c'.repeat(64) }));
  assert.deepEqual(display.snapshot([peer], { peerId: peer.peerId }).evidence[0]?.sellerConfig, sellerConfig);

  now += TEE_MAX_AGE_MS;
  let finishDisplayRefresh!: (outcome: VerifyOutcome) => void;
  const pendingDisplay = display.verify(peer, strict, () => new Promise<VerifyOutcome>((resolve) => { finishDisplayRefresh = resolve; }));
  await Promise.resolve();

  let finishDisplayForced!: (outcome: VerifyOutcome) => void;
  const forcedDisplay = display.verify(peer, strict, () => new Promise<VerifyOutcome>((resolve) => { finishDisplayForced = resolve; }), true);
  await Promise.resolve();
  assert.equal(display.teeProvenScope(peer), null);
  assert.equal(display.snapshot([peer], { peerId: peer.peerId }).evidence[0]?.checking, true);
  assert.equal('sellerConfig' in display.snapshot([peer], { peerId: peer.peerId }).evidence[0]!, false);

  finishDisplayForced({ ok: false, verified: false, transient: true, reason: 'reconnect timed out' });
  finishDisplayRefresh({ ...pass, sellerConfig, channelBinding: 'c'.repeat(64) });
  assert.equal((await forcedDisplay).ok, false);
  assert.equal((await pendingDisplay).ok, false);
  assert.equal(display.teeProvenScope(peer), null);
  const afterTimeout = display.snapshot([peer], { peerId: peer.peerId }).evidence[0]!;
  assert.equal(afterTimeout.sellerNodeVerified, false);
  assert.equal(afterTimeout.unavailable, true);
  assert.equal('sellerConfig' in afterTimeout, false);
  display.close();
});
