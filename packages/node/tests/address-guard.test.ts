import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { LookupAddress } from 'node:dns';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntseedNode } from '../src/node.js';
import {
  assertPublicDialAddress,
  BlockedAddressError,
  guardedLookup,
  isBlockedHost,
  isForbiddenIp,
} from '../src/discovery/address-guard.js';
import { DHTNode } from '../src/discovery/dht-node.js';
import { HttpMetadataResolver } from '../src/discovery/http-metadata-resolver.js';
import { METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';
import { formatPublicAddress, parsePublicAddress } from '../src/discovery/public-address.js';
import { buildSdpAuthEnvelope } from '../src/p2p/connection-auth.js';
import { ConnectionManager, PeerConnection } from '../src/p2p/connection-manager.js';
import { getOrOpenOutboundConnection, parsePeerAddress } from '../src/p2p/outbound-connection.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { isAllowedRemoteIceCandidate, sanitizeRemoteRtcSdp } from '../src/p2p/webrtc-address-guard.js';
import { ConnectionState } from '../src/types/connection.js';
import type { PeerId, PeerInfo } from '../src/types/peer.js';

const buyerIdentity = identityFromPrivateKeyHex('22'.repeat(32));
const sellerIdentity = identityFromPrivateKeyHex('11'.repeat(32));

function buildMetadata(overrides?: Partial<PeerMetadata>): PeerMetadata {
  return {
    peerId: sellerIdentity.peerId,
    version: METADATA_VERSION,
    providers: [
      {
        provider: 'openai',
        services: ['test-model'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        maxConcurrency: 4,
        currentLoad: 0,
      },
    ],
    region: 'test',
    timestamp: Date.now(),
    signature: 'b'.repeat(130),
    ...overrides,
  };
}

function waitForFailure(conn: PeerConnection): Promise<Error | null> {
  return new Promise((resolve) => {
    conn.on('error', () => {});
    if (conn.state === ConnectionState.Failed || conn.state === ConnectionState.Closed) {
      resolve(conn.failureReason);
      return;
    }
    conn.on('stateChange', (state) => {
      if (state === ConnectionState.Failed || state === ConnectionState.Closed) {
        resolve(conn.failureReason);
      }
    });
  });
}

describe('address-guard primitives', () => {
  it('blocks loopback, RFC1918, CGNAT, link-local, multicast, unspecified, and IPv6 internal literals', () => {
    const blocked = [
      '127.0.0.1',
      '  127.0.0.1  ',
      '127.255.255.254',
      '10.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '[::ffff:127.0.0.1]',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '2002:7f00:1::',
      '2002:a9fe:a9fe::',
      '2001:0:0:0:0:0:80ff:fffe',
      '64:ff9b::169.254.169.254',
      '0x7f000001',
      '127.1',
      '0177.0.0.1',
      '2130706433',
      'localhost',
      'LOCALHOST.',
      'sub.localhost',
      'fe80::1%en0',
      '1.1.1.1@127.0.0.1',
      '127.0.0.1/metadata',
      '',
    ];

    for (const host of blocked) {
      expect(isBlockedHost(host), host).toBe(true);
    }
    expect(isForbiddenIp('example.com')).toBe(true);
  });

  it('allows valid public IPv4, IPv6, and public hostnames', () => {
    const allowed = [
      '8.8.8.8',
      '1.1.1.1',
      '34.134.97.133',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '198.51.100.20',
      '2001:4860:4860::8888',
      '[2001:4860:4860::8888]',
      '::ffff:8.8.8.8',
      'seller.example.com',
    ];

    for (const host of allowed) {
      expect(isBlockedHost(host), host).toBe(false);
    }
  });

  it('defeats DNS rebinding in assertPublicDialAddress when any A/AAAA record is blocked', async () => {
    await expect(
      assertPublicDialAddress('rebind.attacker.example', async () => [
        { address: '169.254.169.254', family: 4 },
      ]),
    ).rejects.toThrow(BlockedAddressError);

    await expect(
      assertPublicDialAddress('dual.attacker.example', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]),
    ).rejects.toThrow(/169\.254\.169\.254/);

    await expect(
      assertPublicDialAddress('mapped.attacker.example', async () => [
        { address: '::ffff:127.0.0.1', family: 6 },
      ]),
    ).rejects.toThrow(/blocked/i);

    await expect(
      assertPublicDialAddress('empty.attacker.example', async () => []),
    ).rejects.toThrow(/no addresses/i);
  });

  it('accepts public IP literals and public DNS answers in assertPublicDialAddress', async () => {
    await expect(assertPublicDialAddress('34.134.97.133')).resolves.toBe('34.134.97.133');
    await expect(assertPublicDialAddress('[2001:4860:4860::8888]')).resolves.toBe('2001:4860:4860::8888');
    await expect(
      assertPublicDialAddress('seller.example.com', async () => [
        { address: '93.184.216.34', family: 4 },
      ]),
    ).resolves.toBe('93.184.216.34');
  });

  it('rejects DNS resolution to loopback in guardedLookup for both single and all:true modes', async () => {
    const singleErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      guardedLookup('localhost', {}, (err) => resolve(err));
    });
    expect(singleErr).toBeInstanceOf(BlockedAddressError);

    const allErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      guardedLookup('localhost', { all: true }, (err) => resolve(err));
    });
    expect(allErr).toBeInstanceOf(BlockedAddressError);
  });

  it('uses consistent IPv6 endpoint parsing across discovery and dialing', () => {
    // Ambiguous unbracketed IPv6 with 4-digit final segment is rejected by parsePublicAddress.
    expect(parsePublicAddress('2001:4860:4860::1:8377')).toBeNull();
    expect(parsePublicAddress('::ffff:127.0.0.1:8377')).toBeNull();

    // Bracketed IPv6 parses identically in discovery and dialing.
    const parsed = parsePublicAddress('[2001:4860:4860::1]:8377');
    expect(parsed).toEqual({ host: '2001:4860:4860::1', port: 8377 });
    const formatted = formatPublicAddress(parsed!.host, parsed!.port);
    expect(formatted).toBe('[2001:4860:4860::1]:8377');
    expect(parsePeerAddress(formatted)).toEqual(parsed);

    expect(parsePeerAddress('34.134.97.133:6882')).toEqual({ host: '34.134.97.133', port: 6882 });
    expect(parsePeerAddress('  34.134.97.133 : 6882 ')).toEqual({ host: '34.134.97.133', port: 6882 });
    expect(parsePeerAddress('[::1]:8377')).toEqual({ host: '::1', port: 8377 });
    expect(parsePeerAddress('::1')).toEqual({ host: '::1', port: 6882 });
    expect(parsePeerAddress('seller.example.com')).toEqual({ host: 'seller.example.com', port: 6882 });

    const node = new AntseedNode({ role: 'buyer' });
    const ambiguous = (node as any)._lookupResultToPeerInfo({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '2001:4860:4860::1:8377' }),
    }) as PeerInfo;
    expect(ambiguous.publicAddress).toBe('34.134.97.133:6882');

    const bracketed = (node as any)._lookupResultToPeerInfo({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '[2001:4860:4860::1]:8377' }),
    }) as PeerInfo;
    expect(bracketed.publicAddress).toBe('[2001:4860:4860::1]:8377');
    expect(parsePeerAddress(bracketed.publicAddress!)).toEqual({ host: '2001:4860:4860::1', port: 8377 });

    const v6Dht = (node as any)._lookupResultToPeerInfo({
      host: '2001:4860:4860::8888',
      port: 14532,
      metadata: buildMetadata(),
    }) as PeerInfo;
    expect(v6Dht.publicAddress).toBe('[2001:4860:4860::8888]:14532');
    expect(parsePeerAddress(v6Dht.publicAddress!)).toEqual({ host: '2001:4860:4860::8888', port: 14532 });
  });

  it('filters blocked WebRTC ICE candidates and validates SDP addresses in public-only mode', () => {
    expect(isAllowedRemoteIceCandidate('')).toBe(true);
    expect(isAllowedRemoteIceCandidate('a=end-of-candidates')).toBe(true);
    expect(isAllowedRemoteIceCandidate('a=candidate:2 1 UDP 1686052607 198.51.100.20 58438 typ srflx raddr 192.168.1.50 rport 58438')).toBe(true);
    expect(isAllowedRemoteIceCandidate('candidate:3 1 UDP 1686052607 2001:4860:4860::8888 58438 typ host')).toBe(true);

    for (const bad of [
      'a=candidate:1 1 UDP 2130706431 127.0.0.1 8377 typ host',
      'a=candidate:1 1 UDP 2130706431 169.254.169.254 80 typ host',
      'a=candidate:1 1 UDP 2130706431 10.0.0.1 6379 typ host',
      'a=candidate:1 1 UDP 2130706431 100.64.0.1 80 typ host',
      'a=candidate:1 1 UDP 2130706431 172.16.0.1 80 typ host',
      'a=candidate:1 1 UDP 2130706431 192.168.1.1 80 typ host',
      'a=candidate:1 1 UDP 2130706431 ::1 8377 typ host',
      'a=candidate:1 1 UDP 2130706431 fc00::1 80 typ host',
      'a=candidate:1 1 UDP 2130706431 ::ffff:127.0.0.1 80 typ host',
      'a=candidate:1 1 UDP 2130706431 rebind.attacker.example 80 typ host',
      'a=candidate:1 1 UDP 2130706431 device.local 80 typ host',
    ]) {
      expect(isAllowedRemoteIceCandidate(bad), bad).toBe(false);
    }

    const mixedSdp = [
      'v=0',
      'o=rtc 1 0 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      'a=candidate:1 1 UDP 2130706431 169.254.169.254 80 typ host',
      'a=candidate:2 1 UDP 2130706431 rebind.attacker.example 80 typ host',
      'a=candidate:3 1 UDP 1686052607 198.51.100.20 58438 typ srflx raddr 192.168.1.50 rport 58438',
    ].join('\r\n');
    const sanitized = sanitizeRemoteRtcSdp(mixedSdp);
    expect(sanitized).toContain('c=IN IP4 0.0.0.0');
    expect(sanitized).toContain('198.51.100.20');
    expect(sanitized).not.toContain('169.254.169.254');
    expect(sanitized).not.toContain('rebind.attacker.example');

    for (const badLine of [
      'c=IN IP4 169.254.169.254',
      'c=IN IP4 127.0.0.1',
      'c=IN IP6 ::1',
      'c=IN IP4 rebind.attacker.example',
      'a=rtcp:80 IN IP4 169.254.169.254',
      'a=remote-candidates:1 169.254.169.254 80',
    ]) {
      const sdp = `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n${badLine}\r\n`;
      expect(() => sanitizeRemoteRtcSdp(sdp), badLine).toThrow(BlockedAddressError);
    }
  });
});

describe('SSRF address guard integration', () => {
  const servers: Array<net.Server | http.Server> = [];
  const trapSockets: net.Socket[] = [];
  const managers: ConnectionManager[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
    for (const socket of trapSockets.splice(0)) socket.destroy();
    for (const manager of managers.splice(0)) {
      manager.closeAll();
      await manager.stopListening();
    }
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startLocalTrapServer(): Promise<{ port: number; getConnections: () => number }> {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      trapSockets.push(socket);
      socket.end();
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
      port: (server.address() as net.AddressInfo).port,
      getConnections: () => connections,
    };
  }

  async function startLocalHttpServer(
    handler: http.RequestListener,
  ): Promise<{ port: number; getRequests: () => number }> {
    let requests = 0;
    const server = http.createServer((req, res) => {
      requests += 1;
      handler(req, res);
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
      port: (server.address() as net.AddressInfo).port,
      getRequests: () => requests,
    };
  }

  it('ignores blocked metadata publicAddress overrides and falls back to the public DHT host', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const blockedOverrides = [
      '127.0.0.1:8377',
      '10.0.0.1:6882',
      '169.254.169.254:80',
      '100.64.0.1:6882',
      '172.16.0.1:6882',
      '192.168.1.1:6882',
      '[::1]:8377',
      '[fc00::1]:6882',
      '[::ffff:127.0.0.1]:8377',
      'localhost:8377',
    ];

    for (const publicAddress of blockedOverrides) {
      const peer = (node as any)._lookupResultToPeerInfo({
        host: '34.134.97.133',
        port: 6882,
        metadata: buildMetadata({ publicAddress }),
      }) as PeerInfo;
      expect(peer.publicAddress, publicAddress).toBe('34.134.97.133:6882');
    }
  });

  it('still blocks private metadata publicAddress on public DHT even when allowPrivateIPs is set', () => {
    const node = new AntseedNode({ role: 'buyer', allowPrivateIPs: true });
    const peer = (node as any)._lookupResultToPeerInfo({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '169.254.169.254:80' }),
    }) as PeerInfo;
    expect(peer.publicAddress).toBe('34.134.97.133:6882');
  });

  it('drops publicAddress when both metadata and DHT host are private by default', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = (node as any)._lookupResultToPeerInfo({
      host: '127.0.0.1',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '127.0.0.1:8377' }),
    }) as PeerInfo;
    expect(peer.publicAddress).toBeUndefined();
  });

  it('allows private addresses when explicitly opted in or in isolated local DHT mode', () => {
    const explicit = new AntseedNode({ role: 'buyer', allowPrivateAddresses: true });
    const explicitPeer = (explicit as any)._lookupResultToPeerInfo({
      host: '127.0.0.1',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '127.0.0.1:8377' }),
    }) as PeerInfo;
    expect(explicitPeer.publicAddress).toBe('127.0.0.1:8377');

    const isolated = new AntseedNode({ role: 'buyer', allowPrivateIPs: true, noOfficialBootstrap: true });
    const isolatedPeer = (isolated as any)._lookupResultToPeerInfo({
      host: '127.0.0.1',
      port: 6882,
      metadata: buildMetadata(),
    }) as PeerInfo;
    expect(isolatedPeer.publicAddress).toBe('127.0.0.1:6882');
  });

  it('discovers and serves requests on a local loopback DHT using the documented local settings', async () => {
    const bootstrap = new DHTNode({
      peerId: '0'.repeat(40) as PeerId,
      port: 0,
      bindHost: '127.0.0.1',
      bootstrapNodes: [],
      reannounceIntervalMs: 60_000,
      operationTimeoutMs: 500,
      allowPrivateIPs: true,
    });
    cleanups.push(() => bootstrap.stop());
    await bootstrap.start();
    const bootstrapNodes = [{ host: '127.0.0.1', port: bootstrap.getPort() }];

    const sellerDir = await mkdtemp(join(tmpdir(), 'antseed-local-seller-'));
    const buyerDir = await mkdtemp(join(tmpdir(), 'antseed-local-buyer-'));
    cleanups.push(() => rm(sellerDir, { recursive: true, force: true }));
    cleanups.push(() => rm(buyerDir, { recursive: true, force: true }));

    const seller = new AntseedNode({
      role: 'seller',
      dataDir: sellerDir,
      identity: sellerIdentity,
      dhtPort: 0,
      signalingPort: 0,
      bindHost: '127.0.0.1',
      natTraversal: false,
      bootstrapNodes,
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
      dhtOperationTimeoutMs: 500,
      relayer: { enabled: false },
    });
    seller.registerProvider({
      name: 'local-llm',
      services: ['test-model'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      maxConcurrency: 2,
      getCapacity: () => ({ current: 0, max: 2 }),
      handleRequest: async (req) => ({
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ ok: true })),
      }),
    });
    cleanups.push(() => seller.stop());
    await seller.start();

    const buyer = new AntseedNode({
      role: 'buyer',
      dataDir: buyerDir,
      identity: buyerIdentity,
      dhtPort: 0,
      bindHost: '127.0.0.1',
      bootstrapNodes,
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
      dhtOperationTimeoutMs: 500,
      autoReconcileBuyerChannels: false,
    });
    cleanups.push(() => buyer.stop());
    await buyer.start();

    let discovered: PeerInfo | undefined;
    const deadline = Date.now() + 8_000;
    while (!discovered && Date.now() < deadline) {
      const peers = await buyer.discoverPeers();
      discovered = peers.find((p) => p.peerId === seller.peerId);
      if (!discovered) await new Promise((r) => setTimeout(r, 150));
    }
    expect(discovered?.publicAddress).toBe(`127.0.0.1:${seller.signalingPort}`);

    const response = await buyer.sendRequest(discovered!, {
      requestId: 'local-guide-req-1',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', messages: [] })),
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(response.body))).toEqual({ ok: true });
  }, 15_000);

  it('blocks HttpMetadataResolver literal private/loopback hosts (including padded whitespace) without dialing', async () => {
    const requestSpy = vi.spyOn(http, 'request');
    const resolver = new HttpMetadataResolver({ timeoutMs: 100, failureCooldownMs: 0 });
    const blockedHosts = [
      '127.0.0.1',
      '  127.0.0.1  ',
      '10.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '::1',
      '[::1]',
      'fc00::1',
      '::ffff:127.0.0.1',
      'localhost',
      '  localhost  ',
    ];

    for (const host of blockedHosts) {
      expect(await resolver.resolve({ host, port: 6882 }), host).toBeNull();
    }
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('defeats 0-TTL DNS rebinding in HttpMetadataResolver with a single atomic lookup per request', async () => {
    let lookupCalls = 0;
    const dialedIps: string[] = [];
    const metadata = buildMetadata();

    const rebindingLookup = vi.fn(async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) return [{ address: '198.51.100.20', family: 4 }];
      return [{ address: '169.254.169.254', family: 4 }];
    });

    vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions) => {
      const req = new EventEmitter() as http.ClientRequest;
      req.destroy = ((err?: Error) => {
        if (err) queueMicrotask(() => req.emit('error', err));
        return req;
      }) as http.ClientRequest['destroy'];
      req.end = (() => {
        const lookupFn = options.lookup;
        expect(lookupFn).toBeTypeOf('function');
        lookupFn!(String(options.host), { all: true }, (err, addresses) => {
          if (err) {
            req.emit('error', err);
            return;
          }
          const ips = Array.isArray(addresses)
            ? (addresses as LookupAddress[]).map((entry) => entry.address)
            : [String(addresses)];
          dialedIps.push(...ips);
          const res = new EventEmitter() as http.IncomingMessage;
          res.statusCode = 200;
          res.headers = { 'content-type': 'application/json' };
          res.complete = true;
          res.destroy = (() => res) as http.IncomingMessage['destroy'];
          req.emit('response', res);
          res.emit('data', Buffer.from(JSON.stringify(metadata), 'utf8'));
          res.emit('end');
        });
        return req;
      }) as http.ClientRequest['end'];
      return req;
    }) as typeof http.request);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 200,
      failureCooldownMs: 0,
      lookupFn: rebindingLookup,
    });

    const first = await resolver.resolve({ host: 'rebind.attacker.example', port: 6882 });
    expect(first?.peerId).toBe(sellerIdentity.peerId);
    expect(rebindingLookup).toHaveBeenCalledTimes(1);
    expect(dialedIps).toEqual(['198.51.100.20']);

    const second = await resolver.resolve({ host: 'rebind.attacker.example', port: 6882 });
    expect(second).toBeNull();
    expect(rebindingLookup).toHaveBeenCalledTimes(2);
    expect(dialedIps).toEqual(['198.51.100.20']);
  });

  it('blocks real http.request DNS resolution to loopback without opening a TCP socket', async () => {
    const trap = await startLocalTrapServer();
    const resolver = new HttpMetadataResolver({
      timeoutMs: 200,
      failureCooldownMs: 0,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    });

    const resolved = await resolver.resolve({ host: 'rebind.attacker.example', port: trap.port });
    expect(resolved).toBeNull();
    expect(trap.getConnections()).toBe(0);
  });

  it('refuses 3xx HTTP redirects without following them and trims opt-in hosts', async () => {
    const trap = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(buildMetadata()));
    });
    const redirector = await startLocalHttpServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${trap.port}/metadata` });
      res.end();
    });

    const resolver = new HttpMetadataResolver({
      timeoutMs: 500,
      failureCooldownMs: 0,
      allowPrivateAddresses: true,
    });
    expect(await resolver.resolve({ host: '127.0.0.1', port: redirector.port })).toBeNull();
    expect(redirector.getRequests()).toBe(1);
    expect(trap.getRequests()).toBe(0);

    const direct = await resolver.resolve({ host: '  127.0.0.1  ', port: trap.port });
    expect(direct?.peerId).toBe(sellerIdentity.peerId);
    expect(trap.getRequests()).toBe(1);
  });

  it('marks transient DNS errors (ENOTFOUND / EAI_AGAIN) for failure cooldown without hammering DNS', async () => {
    const enotfoundLookup = vi.fn(async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND missing.example'), { code: 'ENOTFOUND' });
    });
    const resolver = new HttpMetadataResolver({
      timeoutMs: 200,
      failureCooldownMs: 60_000,
      lookupFn: enotfoundLookup,
    });

    expect(await resolver.resolve({ host: '  missing.example  ', port: 6882 })).toBeNull();
    expect(await resolver.resolve({ host: 'missing.example', port: 6882 })).toBeNull();
    expect(enotfoundLookup).toHaveBeenCalledTimes(1);

    const eaiAgainLookup = vi.fn(async () => {
      throw Object.assign(new Error('getaddrinfo EAI_AGAIN flaky.example'), { code: 'EAI_AGAIN' });
    });
    const resolver2 = new HttpMetadataResolver({
      timeoutMs: 200,
      failureCooldownMs: 60_000,
      lookupFn: eaiAgainLookup,
    });

    expect(await resolver2.resolve({ host: 'flaky.example', port: 6882 })).toBeNull();
    expect(await resolver2.resolve({ host: 'flaky.example', port: 6882 })).toBeNull();
    expect(eaiAgainLookup).toHaveBeenCalledTimes(1);
  });

  it('reuses a live outbound connection without resolving DNS again when DNS fails transiently', async () => {
    let activeConn: PeerConnection | undefined;
    const createConnection = vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
      const conn = new PeerConnection(config);
      activeConn = conn;
      queueMicrotask(() => conn.setState(ConnectionState.Open));
      return conn;
    });
    const fakeManager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn(),
      createConnection,
    } as unknown as ConnectionManager;

    let dnsDown = false;
    const lookupFn = vi.fn(async () => {
      if (dnsDown) throw Object.assign(new Error('getaddrinfo ENOTFOUND seller.example.com'), { code: 'ENOTFOUND' });
      return [{ address: '198.51.100.20', family: 4 }];
    });

    const peer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: 'seller.example.com:6882',
    };
    const caps = new Map<PeerId, Set<string>>();

    const first = await getOrOpenOutboundConnection(fakeManager, peer, caps, () => {}, { lookupFn });
    expect(lookupFn).toHaveBeenCalledTimes(1);
    expect(createConnection).toHaveBeenCalledTimes(1);

    // DNS now fails transiently; reusing the unchanged open connection must not call DNS.
    dnsDown = true;
    const reused = await getOrOpenOutboundConnection(fakeManager, peer, caps, () => {}, { lookupFn });
    expect(reused).toBe(first);
    expect(lookupFn).toHaveBeenCalledTimes(1);
    expect(createConnection).toHaveBeenCalledTimes(1);

    // Poisoned literal override is rejected before closing the healthy connection.
    await expect(
      getOrOpenOutboundConnection(fakeManager, { ...peer, publicAddress: '127.0.0.1:8377' }, caps, () => {}, { lookupFn }),
    ).rejects.toThrow(BlockedAddressError);
    expect(first.state).toBe(ConnectionState.Open);

    // Moving to a new public hostname closes the old socket and resolves DNS for the new endpoint.
    await expect(
      getOrOpenOutboundConnection(fakeManager, { ...peer, publicAddress: 'moved.example.com:6882' }, caps, () => {}, { lookupFn }),
    ).rejects.toThrow(/ENOTFOUND/);
    expect(lookupFn).toHaveBeenCalledTimes(2);
  });

  it('refuses outbound dialing to loopback IPv4 literal and DNS rebinding without opening a socket', async () => {
    const trap = await startLocalTrapServer();
    const buyer = new ConnectionManager();
    managers.push(buyer);
    buyer.setLocalIdentity(buyerIdentity);

    const literalPeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: `127.0.0.1:${trap.port}`,
    };
    await expect(
      getOrOpenOutboundConnection(buyer, literalPeer, new Map<PeerId, Set<string>>(), () => {}),
    ).rejects.toThrow(BlockedAddressError);

    const rebindPeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: `rebind.attacker.example:${trap.port}`,
    };
    await expect(
      getOrOpenOutboundConnection(
        buyer,
        rebindPeer,
        new Map<PeerId, Set<string>>(),
        () => {},
        { lookupFn: async () => [{ address: '169.254.169.254', family: 4 }] },
      ),
    ).rejects.toThrow(/169\.254\.169\.254/);

    expect(trap.getConnections()).toBe(0);
  });

  it('exercises ConnectionManager socket-level DNS guard for a non-denylisted hostname resolving to loopback', async () => {
    const trap = await startLocalTrapServer();
    const hostname = 'rebind-cm.attacker.example';
    expect(isBlockedHost(hostname)).toBe(false);

    const lookupFn = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    const buyer = new ConnectionManager(undefined, { lookupFn });
    managers.push(buyer);
    buyer.setLocalIdentity(buyerIdentity);

    const conn = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      endpoint: { host: hostname, port: trap.port },
    });

    const failure = await waitForFailure(conn);
    expect(lookupFn).toHaveBeenCalledWith(hostname, { all: true });
    expect(failure).toBeInstanceOf(BlockedAddressError);
    expect(failure?.message).toMatch(/127\.0\.0\.1/);
    expect(trap.getConnections()).toBe(0);
  });

  it('enforces outbound WebRTC SDP and ICE candidate address guard in ConnectionManager', () => {
    const manager = new ConnectionManager();
    managers.push(manager);

    const fakeRtc = {
      setRemoteDescription: vi.fn(),
      addRemoteCandidate: vi.fn(),
    };

    const outboundConn = new PeerConnection({ remotePeerId: sellerIdentity.peerId, isInitiator: true });
    outboundConn.on('error', () => {});

    // Blocked trickle ICE candidates (loopback, IMDS, hostname) are dropped before reaching native ICE.
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'candidate', candidate: 'a=candidate:1 1 UDP 2130706431 169.254.169.254 80 typ host', mid: '0' },
      outboundConn,
    );
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'candidate', candidate: 'a=candidate:2 1 UDP 2130706431 rebind.attacker.example 80 typ host', mid: '0' },
      outboundConn,
    );
    expect(fakeRtc.addRemoteCandidate).not.toHaveBeenCalled();

    // Public IP literal candidate passes through to native ICE.
    const publicCand = 'a=candidate:3 1 UDP 1686052607 198.51.100.20 58438 typ srflx raddr 192.168.1.50 rport 58438';
    (manager as any)._applySignalToRtc(fakeRtc, { type: 'candidate', candidate: publicCand, mid: '0' }, outboundConn);
    expect(fakeRtc.addRemoteCandidate).toHaveBeenCalledWith(publicCand, '0');

    // Signed SDP with Trickle placeholder c=0.0.0.0 strips embedded private/hostname candidates after signature check.
    const mixedSdp = [
      'v=0',
      'o=rtc 1 0 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      'a=candidate:1 1 UDP 2130706431 127.0.0.1 8377 typ host',
      'a=candidate:2 1 UDP 1686052607 198.51.100.20 58438 typ srflx raddr 192.168.1.50 rport 58438',
    ].join('\r\n');
    const mixedAuth = buildSdpAuthEnvelope(sellerIdentity.peerId, sellerIdentity.wallet, 'answer', mixedSdp);
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'sdp', sdp: mixedSdp, descriptionType: 'answer', auth: mixedAuth },
      outboundConn,
    );
    expect(fakeRtc.setRemoteDescription).toHaveBeenCalledTimes(1);
    const passedSdp = fakeRtc.setRemoteDescription.mock.calls[0]![0] as string;
    expect(passedSdp).toContain('198.51.100.20');
    expect(passedSdp).not.toContain('127.0.0.1 8377');

    // Signed SDP targeting IMDS in c= fails the outbound connection before reaching native ICE.
    const imdsConn = new PeerConnection({ remotePeerId: sellerIdentity.peerId, isInitiator: true });
    imdsConn.on('error', () => {});
    const imdsSdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 169.254.169.254\r\n';
    const imdsAuth = buildSdpAuthEnvelope(sellerIdentity.peerId, sellerIdentity.wallet, 'answer', imdsSdp);
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'sdp', sdp: imdsSdp, descriptionType: 'answer', auth: imdsAuth },
      imdsConn,
    );
    expect(imdsConn.state).toBe(ConnectionState.Failed);
    expect(imdsConn.failureReason).toBeInstanceOf(BlockedAddressError);
    expect(fakeRtc.setRemoteDescription).toHaveBeenCalledTimes(1);
  });
});
