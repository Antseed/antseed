import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { WebSocket } from 'ws';
import { Wallet } from 'ethers';
import { toPeerId, type PeerMetadata } from '@antseed/node';
import {
  DEFAULT_LOOKUP_CONFIG,
  DHTNode,
  MAX_METADATA_RETRY_AFTER_MS,
  METADATA_VERSION_HEADER,
  PeerLookup,
  SERVED_METADATA_VERSIONS,
  encodeMetadataForSigning,
  verifyAndDecodeMetadataBytes,
  type MetadataResolver,
} from '@antseed/node/discovery';
import { signData } from '@antseed/node/p2p';
import { isForbiddenIp } from './address-guard.js';
import { RelayServer } from './server.js';
import { SellerCache, parseHostPort, parseStaticSellers } from './seller-cache.js';

const PEER_ID = 'ab'.repeat(20);
const DISCOVERED_PRIVATE_PEER = 'ee'.repeat(20);
const DISCOVERED_LOCALHOST_NAME_PEER = 'ef'.repeat(20);

/** Injects a discovered (untrusted) peer as if a DHT poll had found it. */
function injectDiscovered(cache: SellerCache, peerId: string, publicAddress: string): void {
  (cache as unknown as { discovered: Map<string, unknown> }).discovered.set(peerId, {
    metadata: {
      peerId,
      publicAddress,
      timestamp: Date.now(),
    },
  });
}

describe('RelayServer bridge', () => {
  let seller: net.Server;
  let sellerPort: number;
  let relay: RelayServer;
  let relayPort: number;

  beforeAll(async () => {
    seller = net.createServer((socket) => {
      sellerSockets.push(socket);
      socket.on('data', (chunk) => socket.write(chunk));
    });
    seller.listen(0);
    await once(seller, 'listening');
    sellerPort = (seller.address() as net.AddressInfo).port;

    const cache = new SellerCache({
      dht: false,
      pollIntervalMs: 60_000,
      staticSellers: [{ peerId: PEER_ID, host: '127.0.0.1', port: sellerPort }],
    });
    injectDiscovered(cache, DISCOVERED_PRIVATE_PEER, `169.254.169.254:80`);
    injectDiscovered(cache, DISCOVERED_LOCALHOST_NAME_PEER, `localhost:${sellerPort}`);
    relay = new RelayServer(cache, {
      port: 0,
      maxBridgesPerIp: 2,
      tcpConnectTimeoutMs: 2_000,
      idleTimeoutMs: 60_000,
    });
    await relay.start();
    relayPort = relay.address().port;
  });

  afterAll(async () => {
    await relay.stop();
    seller.close();
  });

  it('pipes bytes both ways', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`);
    await once(ws, 'open');
    const received: Buffer[] = [];
    ws.on('message', (data) => received.push(data as Buffer));

    ws.send('{"type":"hello"}\n');
    await new Promise((r) => setTimeout(r, 100));
    expect(Buffer.concat(received).toString()).toBe('{"type":"hello"}\n');
    ws.close();
  });

  it('rejects unknown peer with 404', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${'cd'.repeat(20)}`);
    const [err] = await once(ws, 'error');
    expect((err as Error).message).toContain('404');
  });

  it('rejects malformed peer id with 400', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/nothex`);
    const [err] = await once(ws, 'error');
    expect((err as Error).message).toContain('400');
  });

  it('enforces per-IP bridge cap', async () => {
    const a = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`);
    const b = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`);
    await Promise.all([once(a, 'open'), once(b, 'open')]);

    const c = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`);
    const [err] = await once(c, 'error');
    expect((err as Error).message).toContain('429');

    a.close();
    b.close();
    await new Promise((r) => setTimeout(r, 100));
    const d = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`);
    await once(d, 'open');
    d.close();
  });

  it('closes the socket when the seller disconnects', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`);
    await once(ws, 'open');
    ws.send('x');
    await new Promise((r) => setTimeout(r, 100));
    for (const socket of sellerSockets) socket.destroy();
    const [code] = await once(ws, 'close');
    expect(code).toBe(1000);
  });

  it('rejects discovered sellers announcing a private IP with 403', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${DISCOVERED_PRIVATE_PEER}`);
    const [err] = await once(ws, 'error');
    expect((err as Error).message).toContain('403');
  });

  it('refuses to dial discovered hostnames that resolve to private ranges', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${DISCOVERED_LOCALHOST_NAME_PEER}`);
    await once(ws, 'open'); // literal check passes (hostname), guard fires at DNS lookup
    const [code] = await once(ws, 'close');
    expect(code).toBe(1011);
  });

  it('serves the seller snapshot over HTTP with CORS', async () => {
    const res = await fetch(`http://127.0.0.1:${relayPort}/sellers`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await res.json()) as { static: { peerId: string }[] };
    expect(body.static[0]?.peerId).toBe(PEER_ID);
  });

  it('reports readiness and privacy-safe aggregate metrics', async () => {
    const ready = await fetch(`http://127.0.0.1:${relayPort}/readyz`);
    expect(ready.status).toBe(200);
    const metrics = await fetch(`http://127.0.0.1:${relayPort}/metrics`);
    expect(metrics.status).toBe(200);
    const body = (await metrics.json()) as Record<string, number>;
    expect(body.bridgeAttempts).toBeGreaterThan(0);
    expect(body).toHaveProperty('activeBridges');
    expect(JSON.stringify(body)).not.toContain(PEER_ID);
  });

  it('keeps static sellers ready when DHT discovery is stale', () => {
    const cache = new SellerCache({
      dht: true,
      pollIntervalMs: 60_000,
      staticSellers: [{ peerId: PEER_ID, host: '127.0.0.1', port: sellerPort }],
    });

    expect(cache.isReady(1)).toBe(true);
  });

  it('includes rawMetadata in snapshots only for fresh peers with cached signed bytes', () => {
    const cache = new SellerCache({
      dht: false,
      pollIntervalMs: 60_000,
      staticSellers: [],
    });
    const peerA = 'aa'.repeat(20);
    const peerB = 'bb'.repeat(20);
    const internals = cache as unknown as { discovered: Map<string, unknown> };
    internals.discovered.set(peerA, {
      metadata: { peerId: peerA, version: 20, publicAddress: '1.2.3.4:6882', timestamp: Date.now() },
      rawMetadata: Buffer.from('signed-bytes').toString('base64'),
    });
    internals.discovered.set(peerB, {
      metadata: { peerId: peerB, version: 20, publicAddress: '1.2.3.5:6882', timestamp: Date.now() - 3 * 60 * 60_000 },
      rawMetadata: Buffer.from('stale-bytes').toString('base64'),
    });

    const snap = cache.snapshot();
    expect(snap.peers.map((p) => p.peerId)).toEqual([peerA]);
    expect(snap.rawMetadata).toEqual({ [peerA]: Buffer.from('signed-bytes').toString('base64') });
  });

  it('serves a seller-signed fallback version when /sellers?maxVersion is below the newest version', async () => {
    const cache = new SellerCache({
      dht: false,
      pollIntervalMs: 60_000,
      staticSellers: [],
    });
    const peerA = 'aa'.repeat(20);
    const peerOnlyNew = 'cc'.repeat(20);
    const now = Date.now();
    const v12Meta = { peerId: peerA, version: 12, publicAddress: '1.2.3.4:6882', timestamp: now };
    const v20Meta = { peerId: peerA, version: 20, publicAddress: '1.2.3.4:6882', timestamp: now };
    const internals = cache as unknown as { discovered: Map<string, unknown> };
    internals.discovered.set(peerA, {
      metadata: v20Meta,
      rawMetadata: Buffer.from('v20-bytes').toString('base64'),
      variants: new Map([
        [12, { metadata: v12Meta, rawMetadata: Buffer.from('v12-bytes').toString('base64') }],
      ]),
    });
    internals.discovered.set(peerOnlyNew, {
      metadata: { peerId: peerOnlyNew, version: 20, publicAddress: '1.2.3.6:6882', timestamp: now },
      rawMetadata: Buffer.from('new-only').toString('base64'),
    });

    const versionedRelay = new RelayServer(cache, {
      port: 0,
      maxBridgesPerIp: 2,
      tcpConnectTimeoutMs: 2_000,
      idleTimeoutMs: 60_000,
    });
    await versionedRelay.start();
    try {
      const olderRes = await fetch(`http://127.0.0.1:${versionedRelay.address().port}/sellers?maxVersion=18`);
      expect(olderRes.status).toBe(200);
      const olderSnap = (await olderRes.json()) as {
        peers: { peerId: string; version: number }[];
        rawMetadata?: Record<string, string>;
      };
      expect(olderSnap.peers).toEqual([v12Meta]);
      expect(olderSnap.rawMetadata).toEqual({ [peerA]: Buffer.from('v12-bytes').toString('base64') });

      const newestRes = await fetch(`http://127.0.0.1:${versionedRelay.address().port}/sellers?maxVersion=20`);
      const newestSnap = (await newestRes.json()) as { peers: { peerId: string; version: number }[] };
      expect(newestSnap.peers.map((p) => [p.peerId, p.version])).toEqual([[peerA, 20], [peerOnlyNew, 20]]);
    } finally {
      await versionedRelay.stop();
    }
  });

  it('excludes expired variants before choosing the highest compatible version', () => {
    const cache = new SellerCache({
      dht: false,
      pollIntervalMs: 60_000,
      staticSellers: [],
    });
    const peerA = 'aa'.repeat(20);
    const now = Date.now();
    const expiredTs = now - 3 * 60 * 60_000;
    const v18Meta = { peerId: peerA, version: 18, publicAddress: '1.2.3.4:6882', timestamp: now };
    const v19ExpiredMeta = { peerId: peerA, version: 19, publicAddress: '1.2.3.4:6882', timestamp: expiredTs };
    const v20Meta = { peerId: peerA, version: 20, publicAddress: '1.2.3.4:6882', timestamp: now };

    const internals = cache as unknown as { discovered: Map<string, unknown> };
    internals.discovered.set(peerA, {
      metadata: v20Meta,
      rawMetadata: Buffer.from('v20-bytes').toString('base64'),
      variants: new Map([
        [18, { metadata: v18Meta, rawMetadata: Buffer.from('v18-bytes').toString('base64') }],
        [19, { metadata: v19ExpiredMeta, rawMetadata: Buffer.from('v19-expired').toString('base64') }],
      ]),
    });

    const snap = cache.snapshot(19);
    expect(snap.peers).toEqual([v18Meta]);
    expect(snap.rawMetadata).toEqual({ [peerA]: Buffer.from('v18-bytes').toString('base64') });
  });

  it('verifies legacy JSON fallback variants during poll using locale-aware recovery', async () => {
    const wallet = new Wallet('0x' + '51'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const svCollator = new Intl.Collator('sv-SE');
    const enCollator = new Intl.Collator('en-US');

    const signSwedishJson = (version: number): PeerMetadata => {
      const doc: PeerMetadata = {
        peerId: sellerPeerId,
        version,
        region: 'eu-north-1',
        publicAddress: '203.0.113.10:6882',
        timestamp: Date.now(),
        providers: [{
          provider: 'openai',
          services: ['a', 'Z', 'ä'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          // Deliberately non-sorted key order that matches neither en-US nor code-unit.
          servicePricing: {
            ä: { inputUsdPerMillion: 5, outputUsdPerMillion: 6 },
            a: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
            Z: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      const body = encodeMetadataForSigning(doc, { locale: 'sv-SE' });
      return { ...doc, signature: Buffer.from(signData(wallet, body)).toString('hex') };
    };

    const docsByVersion = new Map<number, PeerMetadata>([
      [12, signSwedishJson(12)],
      [20, signSwedishJson(20)],
    ]);

    const jsonOnlySeller = http.createServer((req, res) => {
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      const doc = requested >= 20 ? docsByVersion.get(20)! : docsByVersion.get(12)!;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(doc));
    });
    jsonOnlySeller.listen(0, '127.0.0.1');
    await once(jsonOnlySeller, 'listening');
    const port = (jsonOnlySeller.address() as net.AddressInfo).port;

    const localeSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      return enCollator.compare(this, other);
    });
    try {
      const cache = new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [],
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, port),
      });
      await cache.poll();

      const snap18 = cache.snapshot(18);
      expect(snap18.peers).toHaveLength(1);
      expect(snap18.peers[0]!.peerId).toBe(sellerPeerId);
      expect(snap18.peers[0]!.version).toBe(12);
      const rawB64 = snap18.rawMetadata?.[sellerPeerId];
      expect(rawB64).toBeDefined();
      const verified = verifyAndDecodeMetadataBytes(new Uint8Array(Buffer.from(rawB64!, 'base64')));
      expect(verified?.peerId).toBe(sellerPeerId);
      expect(verified?.version).toBe(12);
      // Confirm Swedish collation genuinely differs from English collation for these keys.
      expect(['a', 'Z', 'ä'].sort((a, b) => svCollator.compare(a, b))).not.toEqual(
        ['a', 'Z', 'ä'].sort((a, b) => enCollator.compare(a, b)),
      );
    } finally {
      localeSpy.mockRestore();
      jsonOnlySeller.close();
    }
  });

  it('prevents primary discovery from starving fallback variant fetches under a 1-request seller quota', async () => {
    const wallet = new Wallet('0x' + '62'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    let nowMs = Date.now();

    const signDoc = (version: number): PeerMetadata => {
      const doc: PeerMetadata = {
        peerId: sellerPeerId,
        version,
        region: 'us-east-1',
        publicAddress: '203.0.113.11:6882',
        timestamp: nowMs,
        providers: [{
          provider: 'openai',
          services: ['gpt-4o'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      const body = encodeMetadataForSigning(doc);
      return { ...doc, signature: Buffer.from(signData(wallet, body)).toString('hex') };
    };

    const v12Doc = signDoc(12);
    const v20Doc = signDoc(20);
    let requestsInCurrentWindow = 0;
    let totalRequests = 0;

    const rateLimitedSeller = http.createServer((req, res) => {
      totalRequests += 1;
      requestsInCurrentWindow += 1;
      if (requestsInCurrentWindow > 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
        res.end(JSON.stringify({ error: 'too many requests' }));
        return;
      }
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      const doc = requested >= 20 ? v20Doc : v12Doc;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(doc));
    });
    rateLimitedSeller.listen(0, '127.0.0.1');
    await once(rateLimitedSeller, 'listening');
    const port = (rateLimitedSeller.address() as net.AddressInfo).port;

    try {
      const cache = new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [],
        now: () => nowMs,
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, port),
      });

      // Poll 1 (window 1): primary v20 consumes the sole slot; fallback v12 gets 429 + Retry-After: 60s.
      await cache.poll();
      expect(cache.snapshot(20).peers.map((p) => p.version)).toEqual([20]);
      expect(cache.snapshot(18).peers).toEqual([]);

      // Poll 1b (still within Retry-After window): respects Retry-After and skips redundant
      // primary refresh while primary is <15m old so the next quota slot is preserved for fallbacks.
      nowMs += 10_000;
      const beforeThrottledPoll = totalRequests;
      await cache.poll();
      expect(totalRequests - beforeThrottledPoll).toBe(0);

      // Window 2 (past Retry-After): Poll 2 prioritizes the due fallback variant BEFORE primary discovery,
      // caching verified v12 while carrying forward the still-fresh primary v20!
      requestsInCurrentWindow = 0;
      nowMs += 60_000;
      await cache.poll();

      const snap18 = cache.snapshot(18);
      expect(snap18.peers.map((p) => [p.peerId, p.version])).toEqual([[sellerPeerId, 12]]);
      expect(verifyAndDecodeMetadataBytes(new Uint8Array(Buffer.from(snap18.rawMetadata![sellerPeerId]!, 'base64')))?.version).toBe(12);

      const snap20 = cache.snapshot(20);
      expect(snap20.peers.map((p) => [p.peerId, p.version])).toEqual([[sellerPeerId, 20]]);

      // Window 3: primary refreshes while the fresh cached v12 variant is retained across polls.
      requestsInCurrentWindow = 0;
      nowMs += 60_000;
      await cache.poll();
      expect(cache.snapshot(18).peers.map((p) => p.version)).toEqual([12]);
      expect(cache.snapshot(20).peers.map((p) => p.version)).toEqual([20]);
    } finally {
      rateLimitedSeller.close();
    }
  });

  it('refreshes fallback variants before the 30-minute browser age limit and prefers browser-fresh variants', async () => {
    const wallet = new Wallet('0x' + '63'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    let nowMs = Date.now();
    const BROWSER_MAX_AGE_MS = 30 * 60_000;

    const signFreshDoc = (version: number): PeerMetadata => {
      const doc: PeerMetadata = {
        peerId: sellerPeerId,
        version,
        region: 'us-east-1',
        publicAddress: '203.0.113.12:6882',
        timestamp: nowMs,
        providers: [{
          provider: 'openai',
          services: ['gpt-4o'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      const body = encodeMetadataForSigning(doc);
      return { ...doc, signature: Buffer.from(signData(wallet, body)).toString('hex') };
    };

    const sellerServer = http.createServer((req, res) => {
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      const doc = requested >= 20 ? signFreshDoc(20) : signFreshDoc(Math.max(12, Math.min(requested, 19)));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(doc));
    });
    sellerServer.listen(0, '127.0.0.1');
    await once(sellerServer, 'listening');
    const port = (sellerServer.address() as net.AddressInfo).port;

    try {
      const cache = new SellerCache({
        dht: false,
        pollIntervalMs: 5 * 60_000,
        staticSellers: [],
        now: () => nowMs,
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, port, true),
      });

      // Poll across the 30-minute boundary: fallback v18 must refresh before hitting 30 minutes old.
      await cache.poll();
      const t0 = cache.snapshot(18).peers[0]!.timestamp;

      nowMs += 12 * 60_000;
      await cache.poll();
      const t12 = cache.snapshot(18).peers[0]!.timestamp;
      expect(t12).toBeGreaterThan(t0);
      expect(nowMs - t12).toBeLessThan(BROWSER_MAX_AGE_MS);

      nowMs += 23 * 60_000; // 35 minutes since t0
      await cache.poll();
      const snap35 = cache.snapshot(18);
      expect(snap35.peers).toHaveLength(1);
      expect(nowMs - snap35.peers[0]!.timestamp).toBeLessThan(BROWSER_MAX_AGE_MS);

      // Selection also prefers a browser-fresh (<30m) v18 variant over a stale (>30m, <2h) v19 variant.
      const internals = cache as unknown as {
        discovered: Map<string, { metadata: PeerMetadata; variants?: Map<number, { metadata: PeerMetadata; rawMetadata?: string }> }>;
      };
      const entry = internals.discovered.get(sellerPeerId)!;
      entry.variants!.set(19, {
        metadata: { ...signFreshDoc(19), timestamp: nowMs - 35 * 60_000 },
        rawMetadata: Buffer.from('stale-v19').toString('base64'),
      });
      const selected = cache.snapshot(19);
      expect(selected.peers[0]!.version).toBe(18);
      expect(nowMs - selected.peers[0]!.timestamp).toBeLessThan(BROWSER_MAX_AGE_MS);
    } finally {
      sellerServer.close();
    }
  });

  it('keeps primary fresh under 30 minutes while making fallback progress across all served versions under a 1-req/min quota', async () => {
    const wallet = new Wallet('0x' + '64'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const BROWSER_MAX_AGE_MS = 30 * 60_000;
    let nowMs = Date.now();

    const signDoc = (version: number): PeerMetadata => {
      const doc: PeerMetadata = {
        peerId: sellerPeerId,
        version,
        region: 'us-east-1',
        publicAddress: '203.0.113.13:6882',
        timestamp: nowMs,
        providers: [{
          provider: 'openai',
          services: ['gpt-4o'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      const body = encodeMetadataForSigning(doc);
      return { ...doc, signature: Buffer.from(signData(wallet, body)).toString('hex') };
    };

    let windowResetAt = 0;
    const servedVersions = new Set(SERVED_METADATA_VERSIONS);
    const sellerServer = http.createServer((req, res) => {
      if (nowMs < windowResetAt) {
        const retrySecs = Math.max(1, Math.ceil((windowResetAt - nowMs) / 1_000));
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(retrySecs) });
        res.end(JSON.stringify({ error: 'too many requests' }));
        return;
      }
      // 1 request per 60s window (+ 50ms processing jitter).
      windowResetAt = nowMs + 60_050;
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      const chosen = [...servedVersions].filter((v) => v <= requested).sort((a, b) => b - a)[0] ?? 12;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(signDoc(chosen)));
    });
    sellerServer.listen(0, '127.0.0.1');
    await once(sellerServer, 'listening');
    const port = (sellerServer.address() as net.AddressInfo).port;

    try {
      // Case A: 5-minute poll cadence across 8 polls (40 minutes): primary stays < 30m fresh
      // and intermediate fallback versions (v12, v19, v18, v17, v16, v15) all make progress without starving.
      const cache5m = new SellerCache({
        dht: false,
        pollIntervalMs: 5 * 60_000,
        staticSellers: [],
        now: () => nowMs,
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, port, true),
      });
      await cache5m.poll();
      for (let i = 1; i <= 8; i += 1) {
        nowMs += 5 * 60_000;
        await cache5m.poll();
        const primarySnap = cache5m.snapshot(20);
        expect(primarySnap.peers).toHaveLength(1);
        expect(nowMs - primarySnap.peers[0]!.timestamp).toBeLessThan(BROWSER_MAX_AGE_MS);
      }
      expect(cache5m.snapshot(12).peers[0]?.version).toBe(12);
      expect(cache5m.snapshot(15).peers[0]?.version).toBe(15);
      expect(cache5m.snapshot(17).peers[0]?.version).toBe(17);
      expect(cache5m.snapshot(19).peers[0]?.version).toBeGreaterThanOrEqual(18);
      // Snapshot exposes only the strictly-fresher Pareto frontier in rawMetadataVariants
      // (at t=40m: primary v20 is from t=30m, while v16 is from t=35m and v15 is from t=40m).
      const variants20 = cache5m.snapshot(20).rawMetadataVariants?.[sellerPeerId] ?? [];
      const variantVersions = variants20.map((b64) => verifyAndDecodeMetadataBytes(new Uint8Array(Buffer.from(b64, 'base64')))?.version);
      expect(variantVersions).toEqual([16, 15]);
      expect(variants20).not.toContain(cache5m.snapshot(20).rawMetadata?.[sellerPeerId]);

      // Case B: 1-minute poll cadence straddling a 1-req/min (+50ms jitter) quota boundary must NOT
      // let primary steal the slot from missing compatible versions (including intermediate ceilings).
      windowResetAt = 0;
      const cache1m = new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [],
        now: () => nowMs,
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, port, true),
      });
      await cache1m.poll();
      // Straddle boundary: Poll 1 lands 100ms after windowResetAt (60_050ms) but 850ms before
      // rounded Retry-After (61_000ms), then continues on 1-minute ticks.
      nowMs += 60_150;
      await cache1m.poll();
      for (let i = 2; i <= 12; i += 1) {
        nowMs += 60_000;
        await cache1m.poll();
      }
      expect(cache1m.snapshot(12).peers[0]?.version).toBe(12);
      expect(cache1m.snapshot(17).peers[0]?.version).toBe(17);
      expect(cache1m.snapshot(18).peers[0]?.version).toBe(18);
      expect(cache1m.snapshot(20).peers[0]?.version).toBe(20);
    } finally {
      sellerServer.close();
    }
  });

  it('emits only the strictly-fresher Pareto frontier in rawMetadataVariants and omits redundant copies when primary is freshest', () => {
    const cache = new SellerCache({
      dht: false,
      pollIntervalMs: 60_000,
      staticSellers: [],
    });
    const peerA = 'aa'.repeat(20);
    const peerB = 'bb'.repeat(20);
    const now = Date.now();
    const internals = cache as unknown as { discovered: Map<string, unknown> };

    // peerA: primary v20 is freshest -> rawMetadataVariants must be omitted for peerA.
    internals.discovered.set(peerA, {
      metadata: { peerId: peerA, version: 20, publicAddress: '203.0.113.1:6882', timestamp: now },
      rawMetadata: 'v20-freshest',
      variants: new Map([
        [19, { metadata: { peerId: peerA, version: 19, publicAddress: '203.0.113.1:6882', timestamp: now - 5 * 60_000 }, rawMetadata: 'v19-older' }],
        [12, { metadata: { peerId: peerA, version: 12, publicAddress: '203.0.113.1:6882', timestamp: now - 10 * 60_000 }, rawMetadata: 'v12-older' }],
      ]),
    });

    // peerB: primary v20 is 10m old, v19 is 5m old, v18 is 8m old (dominated by v19), v15 is 1m old.
    // Pareto frontier must contain ONLY [v19, v15] (strictly fresher than primary, never duplicating v20 or dominated v18).
    internals.discovered.set(peerB, {
      metadata: { peerId: peerB, version: 20, publicAddress: '203.0.113.2:6882', timestamp: now - 10 * 60_000 },
      rawMetadata: 'v20-10m',
      variants: new Map([
        [19, { metadata: { peerId: peerB, version: 19, publicAddress: '203.0.113.2:6882', timestamp: now - 5 * 60_000 }, rawMetadata: 'v19-5m' }],
        [18, { metadata: { peerId: peerB, version: 18, publicAddress: '203.0.113.2:6882', timestamp: now - 8 * 60_000 }, rawMetadata: 'v18-8m' }],
        [15, { metadata: { peerId: peerB, version: 15, publicAddress: '203.0.113.2:6882', timestamp: now - 1 * 60_000 }, rawMetadata: 'v15-1m' }],
      ]),
    });

    const snap = cache.snapshot(20);
    expect(snap.rawMetadataVariants?.[peerA]).toBeUndefined();
    expect(snap.rawMetadataVariants?.[peerB]).toEqual(['v19-5m', 'v15-1m']);
  });

  it('evicts an offline seller deferred past minute 15 once its Retry-After cooldown expires', async () => {
    const wallet = new Wallet('0x' + '68'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    let nowMs = Date.now();
    let online = true;

    const signDoc = (version: number): PeerMetadata => {
      const doc: PeerMetadata = {
        peerId: sellerPeerId,
        version,
        region: 'us-east-1',
        publicAddress: '203.0.113.18:6882',
        timestamp: nowMs,
        providers: [{
          provider: 'openai',
          services: ['gpt-4o'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      return { ...doc, signature: Buffer.from(signData(wallet, encodeMetadataForSigning(doc))).toString('hex') };
    };

    const server = http.createServer((req, res) => {
      if (!online) {
        res.writeHead(503);
        res.end();
        return;
      }
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      if (requested < 20) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
        res.end(JSON.stringify({ error: 'too many requests' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(signDoc(20)));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as net.AddressInfo).port;

    try {
      const cache = new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [],
        now: () => nowMs,
        discoverPeers: (resolver) => (online ? discoverSingleSeller(resolver, sellerPeerId, port, true) : Promise.resolve([])),
      });

      // Poll 1: primary cached, fallbacks deferred with 60s Retry-After.
      await cache.poll();
      expect(cache.snapshot(20).peers).toHaveLength(1);

      // Advance past 15-minute primary priority threshold (and past 60s cooldown) while seller is offline.
      online = false;
      nowMs += 16 * 60_000;
      await cache.poll();

      // Cooldown expired + primary >= 15m + seller vanished -> evicted instead of sticking for 2 hours.
      expect(cache.snapshot(20).peers).toEqual([]);
    } finally {
      server.close();
    }
  });

  it('resets deferred variant cooldown immediately when a seller moves to a new endpoint', async () => {
    const wallet = new Wallet('0x' + '66'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    let nowMs = Date.now();

    const signDoc = (version: number, port: number): PeerMetadata => {
      const doc: PeerMetadata = {
        peerId: sellerPeerId,
        version,
        region: 'us-east-1',
        publicAddress: `203.0.113.16:${port}`,
        timestamp: nowMs,
        providers: [{
          provider: 'openai',
          services: ['gpt-4o'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      return { ...doc, signature: Buffer.from(signData(wallet, encodeMetadataForSigning(doc))).toString('hex') };
    };

    // Old endpoint serves v20 once, then returns 429 with a long 10-minute Retry-After on fallbacks.
    let oldRequests = 0;
    const oldServer = http.createServer((req, res) => {
      oldRequests += 1;
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      if (requested < 20 || oldRequests > 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '600' });
        res.end(JSON.stringify({ error: 'too many requests' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(signDoc(20, oldPort)));
    });
    oldServer.listen(0, '127.0.0.1');
    await once(oldServer, 'listening');
    const oldPort = (oldServer.address() as net.AddressInfo).port;

    // New endpoint serves all versions immediately with no rate limit.
    const newServer = http.createServer((req, res) => {
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      const chosen = requested >= 20 ? 20 : Math.max(12, Math.min(requested, 19));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(signDoc(chosen, newPort)));
    });
    newServer.listen(0, '127.0.0.1');
    await once(newServer, 'listening');
    const newPort = (newServer.address() as net.AddressInfo).port;

    let activePort = oldPort;
    try {
      const cache = new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [],
        now: () => nowMs,
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, activePort, true),
      });

      // Poll 1 against old endpoint: primary v20 cached, fallbacks deferred for 600s.
      await cache.poll();
      expect(cache.snapshot(20).peers[0]?.version).toBe(20);
      expect(cache.snapshot(18).peers).toEqual([]);

      // Seller moves to new endpoint only 5s later (well before old endpoint's 600s Retry-After).
      nowMs += 5_000;
      activePort = newPort;
      await cache.poll();

      // Cooldown from old endpoint was discarded so compatible fallback variants populate immediately.
      expect(cache.snapshot(18).peers[0]?.version).toBe(18);
      expect(cache.snapshot(12).peers[0]?.version).toBe(12);
      expect(cache.snapshot(20).peers[0]?.publicAddress).toBe(`203.0.113.16:${newPort}`);
    } finally {
      oldServer.close();
      newServer.close();
    }
  });

  it('clamps overflowing Retry-After delays and recovers fallback variants once throttling ends', async () => {
    const wallet = new Wallet('0x' + '67'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    let nowMs = Date.now();
    let throttled = true;

    const signDoc = (version: number): PeerMetadata => {
      const doc: PeerMetadata = {
        peerId: sellerPeerId,
        version,
        region: 'us-east-1',
        publicAddress: '203.0.113.17:6882',
        timestamp: nowMs,
        providers: [{
          provider: 'openai',
          services: ['gpt-4o'],
          defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
        signature: '',
      };
      return { ...doc, signature: Buffer.from(signData(wallet, encodeMetadataForSigning(doc))).toString('hex') };
    };

    const server = http.createServer((req, res) => {
      const requested = Number(req.headers[METADATA_VERSION_HEADER] ?? 12);
      if (requested < 20 && throttled) {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '999999999999999999999999999999999',
        });
        res.end(JSON.stringify({ error: 'too many requests' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(signDoc(requested >= 20 ? 20 : 12)));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as net.AddressInfo).port;

    try {
      const cache = new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [],
        now: () => nowMs,
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, port, true),
      });

      // Poll 1: fallback receives overflowing Retry-After, clamped to MAX_METADATA_RETRY_AFTER_MS (10m).
      await cache.poll();
      expect(cache.snapshot(18).peers).toEqual([]);

      // Throttling ends and clamped 10-minute cooldown elapses -> fallback recovers cleanly!
      throttled = false;
      nowMs += MAX_METADATA_RETRY_AFTER_MS + 1_000;
      await cache.poll();
      expect(cache.snapshot(18).peers[0]?.version).toBe(12);
    } finally {
      server.close();
    }
  });

  it('omits lossy reconstructed rawMetadata for unit-priced sellers that lose float32 precision', async () => {
    const wallet = new Wallet('0x' + '65'.repeat(32));
    const sellerPeerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const unsigned: PeerMetadata = {
      peerId: sellerPeerId,
      version: 20,
      region: 'us-east-1',
      publicAddress: '203.0.113.14:6882',
      timestamp: Date.now(),
      providers: [{
        provider: 'video-provider',
        services: ['veo-3'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        serviceApiProtocols: { 'veo-3': ['venice-video'] },
        serviceUnitBillingModels: {
          'veo-3': {
            'venice-video': {
              version: 1,
              components: [{ unit: 'video_generations', priceUsd: 1.23456749 }],
            },
          },
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };
    const signed: PeerMetadata = {
      ...unsigned,
      signature: Buffer.from(signData(wallet, encodeMetadataForSigning(unsigned))).toString('hex'),
    };
    const sellerServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(signed));
    });
    sellerServer.listen(0, '127.0.0.1');
    await once(sellerServer, 'listening');
    const port = (sellerServer.address() as net.AddressInfo).port;

    try {
      const cache = new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [],
        discoverPeers: (resolver) => discoverSingleSeller(resolver, sellerPeerId, port),
      });
      await cache.poll();
      const snap = cache.snapshot();
      expect(snap.peers).toHaveLength(1);
      expect(snap.peers[0]!.providers[0]!.serviceUnitBillingModels!['veo-3']!['venice-video']!.components[0]!.priceUsd)
        .toBe(1.23456749);
      // Relay must NOT emit lossy reconstructed float32 rawMetadata for this seller.
      expect(snap.rawMetadata?.[sellerPeerId]).toBeUndefined();
    } finally {
      sellerServer.close();
    }
  });

  it('starts and serves snapshots cleanly when paired with an older @antseed/node lacking new codec exports', async () => {
    const cache = new SellerCache({
      dht: false,
      pollIntervalMs: 60_000,
      staticSellers: [{ peerId: PEER_ID, host: '127.0.0.1', port: sellerPort }],
      discoveryCodec: {},
      discoverPeers: async () => [{
        host: '203.0.113.15',
        port: 6882,
        metadata: {
          peerId: toPeerId('77'.repeat(20)),
          version: 12,
          region: 'us-east-1',
          publicAddress: '203.0.113.15:6882',
          timestamp: Date.now(),
          providers: [],
          signature: 'ab'.repeat(65),
        },
      }],
    });

    expect(cache.resolve(PEER_ID)).toEqual({ host: '127.0.0.1', port: sellerPort, trusted: true });
    await cache.poll();
    const snap = cache.snapshot();
    expect(snap.static[0]?.peerId).toBe(PEER_ID);
    expect(snap.peers.map((p) => p.peerId)).toEqual(['77'.repeat(20)]);
    expect(snap.rawMetadata).toBeUndefined();
  });
});

async function discoverSingleSeller(
  resolver: MetadataResolver,
  sellerPeerId: string,
  port: number,
  allowStaleMetadata = false,
): Promise<import('@antseed/node/discovery').LookupResult[]> {
  const dht = new DHTNode({ peerId: '00'.repeat(20), port: 0, bootstrapNodes: [] });
  vi.spyOn(dht, 'lookup').mockResolvedValue([{ host: '127.0.0.1', port }]);
  const lookup = new PeerLookup({
    ...DEFAULT_LOOKUP_CONFIG,
    allowStaleMetadata,
    dht,
    metadataResolver: resolver,
  });
  return lookup.findByPeerId(toPeerId(sellerPeerId));
}

describe('relay production admission controls', () => {
  let seller: net.Server;
  let relay: RelayServer;
  let relayPort: number;

  beforeAll(async () => {
    seller = net.createServer((socket) => socket.on('data', (chunk) => socket.write(chunk)));
    seller.listen(0);
    await once(seller, 'listening');
    relay = new RelayServer(
      new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [{
          peerId: PEER_ID,
          host: '127.0.0.1',
          port: (seller.address() as net.AddressInfo).port,
        }],
      }),
      {
        port: 0,
        maxBridgesPerIp: 8,
        maxBridgesGlobal: 8,
        maxBridgesPerSeller: 1,
        maxPayloadBytes: 32,
        tcpConnectTimeoutMs: 2_000,
        idleTimeoutMs: 60_000,
        allowedOrigins: ['https://allowed.example'],
      },
    );
    await relay.start();
    relayPort = relay.address().port;
  });

  afterAll(async () => {
    await relay.stop();
    seller.close();
  });

  it('enforces the Origin allowlist and per-seller cap', async () => {
    const url = `ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`;
    const forbidden = new WebSocket(url, { headers: { origin: 'https://evil.example' } });
    const [originError] = await once(forbidden, 'error');
    expect((originError as Error).message).toContain('403');

    const first = new WebSocket(url, { headers: { origin: 'https://allowed.example' } });
    await once(first, 'open');
    const saturated = new WebSocket(url, { headers: { origin: 'https://allowed.example' } });
    const [capacityError] = await once(saturated, 'error');
    expect((capacityError as Error).message).toContain('429');
    const closed = once(first, 'close');
    first.close();
    await closed;
    await waitForBridgeCount(relay, 0);
  });

  it('rejects oversized signaling messages', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`, {
      headers: { origin: 'https://allowed.example' },
    });
    await once(ws, 'open');
    ws.send(Buffer.alloc(64));
    const [code] = await once(ws, 'close');
    expect(code).toBe(1009);
  });

  it('counts an abnormal client disconnect as a failed bridge', async () => {
    const before = await relayMetrics(relayPort);
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`, {
      headers: { origin: 'https://allowed.example' },
    });
    await once(ws, 'open');
    const closed = once(ws, 'close');
    ws.terminate();
    await closed;
    await waitForBridgeCount(relay, 0);

    const after = await relayMetrics(relayPort);
    expect(after.bridgeFailed).toBe(before.bridgeFailed + 1);
    expect(after.bridgeCompleted).toBe(before.bridgeCompleted);
  });
});

async function waitForBridgeCount(relay: RelayServer, expected: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (relay.bridgeCount !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(relay.bridgeCount).toBe(expected);
}

async function relayMetrics(port: number): Promise<{
  bridgeFailed: number;
  bridgeCompleted: number;
}> {
  const response = await fetch(`http://127.0.0.1:${port}/metrics`);
  expect(response.status).toBe(200);
  return response.json() as Promise<{ bridgeFailed: number; bridgeCompleted: number }>;
}

describe('trustProxy per-IP accounting', () => {
  let seller: net.Server;
  let relay: RelayServer;
  let relayPort: number;

  beforeAll(async () => {
    seller = net.createServer((socket) => socket.on('data', (c) => socket.write(c)));
    seller.listen(0);
    await once(seller, 'listening');
    const sellerPort = (seller.address() as net.AddressInfo).port;
    relay = new RelayServer(
      new SellerCache({
        dht: false,
        pollIntervalMs: 60_000,
        staticSellers: [{ peerId: PEER_ID, host: '127.0.0.1', port: sellerPort }],
      }),
      { port: 0, maxBridgesPerIp: 1, tcpConnectTimeoutMs: 2_000, idleTimeoutMs: 60_000, trustProxy: true },
    );
    await relay.start();
    relayPort = relay.address().port;
  });

  afterAll(async () => {
    await relay.stop();
    seller.close();
  });

  it('keys the bridge cap on the last X-Forwarded-For entry', async () => {
    const url = `ws://127.0.0.1:${relayPort}/bridge/${PEER_ID}`;
    const a = new WebSocket(url, { headers: { 'x-forwarded-for': 'spoofed, 5.5.5.5' } });
    await once(a, 'open');

    // Same trusted entry → capped despite a different spoofable prefix.
    const b = new WebSocket(url, { headers: { 'x-forwarded-for': 'other, 5.5.5.5' } });
    const [err] = await once(b, 'error');
    expect((err as Error).message).toContain('429');

    // Different trusted entry → its own bucket.
    const c = new WebSocket(url, { headers: { 'x-forwarded-for': 'spoofed, 6.6.6.6' } });
    await once(c, 'open');

    a.close();
    c.close();
  });
});

describe('isForbiddenIp', () => {
  it('blocks private, loopback, link-local, CGNAT, and v6 internal ranges', () => {
    for (const ip of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
      '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    ]) {
      expect(isForbiddenIp(ip), ip).toBe(true);
    }
  });

  it('blocks IPv4-in-IPv6 embeddings in non-dotted forms', () => {
    for (const ip of [
      '::ffff:7f00:1',            // hex-mapped 127.0.0.1
      '::ffff:a00:1',             // hex-mapped 10.0.0.1
      '2002:7f00:1::',            // 6to4 wrapping 127.0.0.1
      '2002:a9fe:a9fe::',         // 6to4 wrapping 169.254.169.254
      '2001:0:0:0:0:0:80ff:fffe', // Teredo wrapping 127.0.0.1 (client ^0xffff)
    ]) {
      expect(isForbiddenIp(ip), ip).toBe(true);
    }
  });

  it('allows public addresses and rejects non-IPs', () => {
    for (const ip of [
      '8.8.8.8', '1.2.3.4', '172.32.0.1', '2001:4860:4860::8888',
      '::ffff:8.8.8.8', '::ffff:808:808', '2002:808:808::',
    ]) {
      expect(isForbiddenIp(ip), ip).toBe(false);
    }
    expect(isForbiddenIp('example.com')).toBe(true);
  });
});

describe('parseHostPort', () => {
  it('handles v4, hostname, bracketed v6, and bare v6 forms', () => {
    expect(parseHostPort('1.2.3.4:7000')).toEqual({ host: '1.2.3.4', port: 7000 });
    expect(parseHostPort('example.com')).toEqual({ host: 'example.com', port: 6882 });
    expect(parseHostPort('[2001:db8::1]:7000')).toEqual({ host: '2001:db8::1', port: 7000 });
    expect(parseHostPort('[2001:db8::1]')).toEqual({ host: '2001:db8::1', port: 6882 });
    expect(parseHostPort('2001:db8::1')).toEqual({ host: '2001:db8::1', port: 6882 });
  });

  it('rejects malformed input', () => {
    expect(parseHostPort('')).toBeNull();
    expect(parseHostPort('host:99999')).toBeNull();
    expect(parseHostPort(':7000')).toBeNull();
  });
});

describe('parseStaticSellers', () => {
  it('parses entries and defaults the port', () => {
    const sellers = parseStaticSellers(`${PEER_ID}@1.2.3.4:7000, ${'cd'.repeat(20)}@example.com`);
    expect(sellers).toEqual([
      { peerId: PEER_ID, host: '1.2.3.4', port: 7000 },
      { peerId: 'cd'.repeat(20), host: 'example.com', port: 6882 },
    ]);
  });

  it('rejects malformed entries', () => {
    expect(() => parseStaticSellers('nope')).toThrow();
    expect(() => parseStaticSellers(`${PEER_ID}@host:99999`)).toThrow();
  });
});

const sellerSockets: net.Socket[] = [];
