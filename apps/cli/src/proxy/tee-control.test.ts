import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { teeControlFileName, type AttestedSellerConfig, type TeeSnapshot } from '@antseed/node/tee-status';
import { TeeControl } from './tee-control.js';
import { TeeVerification } from './tee-verification.js';

test('verification control authenticates, rejects origins/targets, bounds requests and cleans credentials', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'tee-control-'));
  const control = new TeeControl('session');
  const checks: Array<{ peerId: string; minCheckedAtMs?: number }> = [];
  const seller = 'a'.repeat(40);
  const snapshot = { sessionId: 'session', verificationEnabled: true, evidence: [] };
  const server = createServer((req, res) => {
    void control.handle(req, res, req.method!, req.url!, () => snapshot, async (peerId, options) => {
      if (peerId !== seller) throw new Error('Unknown seller');
      checks.push({ peerId, ...(options?.minCheckedAtMs !== undefined ? { minCheckedAtMs: options.minCheckedAtMs } : {}) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  context.after(async () => {
    await control.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  await control.publish(directory, port);
  const file = join(directory, teeControlFileName(port));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const credential = JSON.parse(await readFile(file, 'utf8')) as { token: string };
  const url = `http://127.0.0.1:${port}/_antseed/verification`;
  const headers = { authorization: `Bearer ${credential.token}` };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer invalid' } })).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'http://127.0.0.1.evil.test' } })).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'http://localhost:3000' } })).status, 403);
  const status = await (await fetch(url, { headers })).json();
  assert.deepEqual(status, snapshot);
  assert.equal((await fetch(`${url}/resume`, { method: 'POST', headers })).status, 404);
  assert.ok(!JSON.stringify(status).includes(credential.token));
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers, body: JSON.stringify({ peerId: seller, url: 'https://evil.test' }) })).status, 400);
  await new Promise((resolve) => setTimeout(resolve, 1010));
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers, body: JSON.stringify({ peerId: 'b'.repeat(40) }) })).status, 400);
  await new Promise((resolve) => setTimeout(resolve, 1010));
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers, body: JSON.stringify({ peerId: seller }) })).status, 200);
  assert.deepEqual(checks, [{ peerId: seller }]);
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers, body: JSON.stringify({ peerId: seller }) })).status, 429);
  await new Promise((resolve) => setTimeout(resolve, 1010));
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers, body: JSON.stringify({ peerId: seller, minCheckedAtMs: -1 }) })).status, 400);
  await new Promise((resolve) => setTimeout(resolve, 1010));
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers, body: JSON.stringify({ peerId: seller, minCheckedAtMs: 1_000_000 }) })).status, 200);
  assert.deepEqual(checks, [{ peerId: seller }, { peerId: seller, minCheckedAtMs: 1_000_000 }]);
  await new Promise((resolve) => setTimeout(resolve, 1010));
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers, body: 'x'.repeat(2048) })).status, 413);
  await control.close();
  await assert.rejects(readFile(file));
  assert.equal((await fetch(url, { headers })).status, 403);
});

test('bulk status omits sellerConfig while per-peer reads and check responses return bounded metadata only for the requested peer', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'tee-control-meta-'));
  const peerA = { peerId: 'a'.repeat(40), capabilities: ['verifier.antseed-verifier'] };
  const peerB = { peerId: 'b'.repeat(40), capabilities: ['verifier.antseed-verifier'] };
  const configA: AttestedSellerConfig = {
    platform: 'dstack',
    configJson: JSON.stringify({ providers: [{ plugin: 'openai', baseUrl: 'https://api-a.example.com' }] }),
  };
  const configB: AttestedSellerConfig = {
    platform: 'confidential-space',
    configJson: JSON.stringify({ providers: [{ plugin: 'openai', baseUrl: 'https://api-b.example.com' }] }),
    bodyInject: '{"seed":2}',
  };
  const strict = { require: true, prefer: ['antseed-verifier'] };
  const verification = new TeeVerification(strict);
  await verification.verifyForDisplay(peerA, async () => ({ ok: true, verified: true, sellerNodeVerified: true, sdk: 'antseed-verifier', sellerConfig: configA }));
  await verification.verifyForDisplay(peerB, async () => ({ ok: true, verified: true, sellerNodeVerified: true, sdk: 'antseed-verifier', sellerConfig: configB }));

  const peers = [peerA, peerB];
  const control = new TeeControl(verification.sessionId);
  const server = createServer((req, res) => {
    void control.handle(
      req,
      res,
      req.method!,
      req.url!,
      (options) => verification.snapshot(peers, options),
      async (peerId) => {
        const normalized = peerId.replace(/^0x/i, '').toLowerCase();
        const target = peers.find((p) => p.peerId === normalized);
        if (!target) throw new Error('Unknown seller');
        await verification.verifyForDisplay(target, async () => ({
          ok: true,
          verified: true,
          sellerNodeVerified: true,
          sdk: 'antseed-verifier',
          sellerConfig: target.peerId === peerA.peerId ? configA : configB,
        }));
      },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  context.after(async () => {
    verification.close();
    await control.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  await control.publish(directory, port);
  const { token } = JSON.parse(await readFile(join(directory, teeControlFileName(port)), 'utf8')) as { token: string };
  const baseUrl = `http://127.0.0.1:${port}/_antseed/verification`;
  const headers = { authorization: `Bearer ${token}` };

  // Bulk GET returns verdicts for all peers without sellerConfig.
  const bulk = await (await fetch(baseUrl, { headers })).json() as TeeSnapshot;
  assert.equal(bulk.evidence.length, 2);
  assert.ok(bulk.evidence.every((entry) => entry.sellerNodeVerified === true && !('sellerConfig' in entry)));

  // Per-peer GET (including 0x-prefixed uppercase peerId) returns only that peer with its sellerConfig.
  const single = await (await fetch(`${baseUrl}?peerId=0x${peerA.peerId.toUpperCase()}`, { headers })).json() as TeeSnapshot;
  assert.equal(single.evidence.length, 1);
  assert.equal(single.evidence[0]?.peerId, peerA.peerId);
  assert.deepEqual(single.evidence[0]?.sellerConfig, configA);

  // Malformed, unknown, or duplicate query parameters return 400; query on POST /check returns 404.
  for (const query of ['?peerId=not-a-peer', '?foo=1', `?peerId=${peerA.peerId}&foo=1`, `?peerId=${peerA.peerId}&peerId=${peerB.peerId}`]) {
    assert.equal((await fetch(`${baseUrl}${query}`, { headers })).status, 400, `expected 400 for ${query}`);
  }
  assert.equal((await fetch(`${baseUrl}/check?foo=1`, { method: 'POST', headers, body: JSON.stringify({ peerId: peerB.peerId }) })).status, 404);

  // POST /check returns all peers for backwards compatibility, attaching sellerConfig ONLY for the checked peer.
  const checked = await (await fetch(`${baseUrl}/check`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ peerId: peerB.peerId }),
  })).json() as TeeSnapshot;
  assert.equal(checked.evidence.length, 2);
  const entryA = checked.evidence.find((entry) => entry.peerId === peerA.peerId)!;
  const entryB = checked.evidence.find((entry) => entry.peerId === peerB.peerId)!;
  assert.equal('sellerConfig' in entryA, false);
  assert.deepEqual(entryB.sellerConfig, configB);
});
