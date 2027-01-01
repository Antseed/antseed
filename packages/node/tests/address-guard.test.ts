import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntseedNode } from '../src/node.js';
import { BuyerIdentityContext } from '../src/buyer-identity-context.js';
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
import { formatPublicAddress, parsePublicAddress, unwrapBracketedHost } from '../src/discovery/public-address.js';
import { buildSdpAuthEnvelope, buildTcpEncAck } from '../src/p2p/connection-auth.js';
import { ConnectionManager, PeerConnection } from '../src/p2p/connection-manager.js';
import { connectedContact, getOrOpenOutboundConnection, parsePeerAddress } from '../src/p2p/outbound-connection.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { createTransportCrypto, deriveSessionKeys, generateEphemeralKeyPair } from '../src/p2p/secure-channel.js';
import { isAllowedRemoteIceCandidate, sanitizeRemoteRtcSdp } from '../src/p2p/webrtc-address-guard.js';
import { ConnectionState } from '../src/types/connection.js';
import type { PeerId, PeerInfo } from '../src/types/peer.js';
import { CONNECTION_CAPABILITY_TCP_ENC_V1 } from '../src/types/protocol.js';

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
      '64:ff9b:1::1',
      '64:ff9b:1::10.0.0.1',
      '64:ff9b:1::8.8.8.8',
      '[64:ff9b:1::8.8.8.8]',
      '64:ff9b:1:ffff::1',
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
      assertPublicDialAddress('nat64-local.attacker.example', async () => [
        { address: '64:ff9b:1::8.8.8.8', family: 6 },
      ]),
    ).rejects.toThrow(BlockedAddressError);

    // Explicit opt-in still permits RFC 8215 local-use NAT64 endpoints.
    const optedIn = new AntseedNode({ role: 'buyer', allowPrivateAddresses: true });
    const allowedPeer = optedIn['_lookupResultToPeerInfo']({
      host: '64:ff9b:1::8.8.8.8',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '[64:ff9b:1::8.8.8.8]:6882' }),
    });
    expect(allowedPeer.publicAddress).toBe('[64:ff9b:1::8.8.8.8]:6882');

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

  it('preserves legacy unbracketed IPv6 host:port parsing and aligns discovery with dialing', () => {
    // Legacy unbracketed IPv6 host:port parses identically across both parsers and formats with brackets.
    const legacy = parsePublicAddress('2001:4860:4860::1:8377');
    expect(legacy).toEqual({ host: '2001:4860:4860::1', port: 8377 });
    expect(parsePeerAddress('2001:4860:4860::1:8377')).toEqual(legacy);
    expect(formatPublicAddress(legacy!.host, legacy!.port)).toBe('[2001:4860:4860::1]:8377');
    expect(parsePublicAddress('::ffff:127.0.0.1:8377')).toEqual({ host: '::ffff:127.0.0.1', port: 8377 });
    expect(parsePublicAddress('bad:multi:colon:8377')).toBeNull();

    const bracketed = parsePublicAddress('[2001:4860:4860::1]:8377');
    expect(bracketed).toEqual({ host: '2001:4860:4860::1', port: 8377 });
    expect(parsePeerAddress('[2001:4860:4860::1]:8377')).toEqual(bracketed);

    expect(parsePeerAddress('34.134.97.133:6882')).toEqual({ host: '34.134.97.133', port: 6882 });
    expect(parsePeerAddress('  34.134.97.133 : 6882 ')).toEqual({ host: '34.134.97.133', port: 6882 });
    expect(parsePeerAddress('34.134.97.133:0')).toEqual({ host: '34.134.97.133:0', port: 6882 });
    expect(parsePeerAddress('34.134.97.133:99999')).toEqual({ host: '34.134.97.133:99999', port: 6882 });
    expect(isBlockedHost(parsePeerAddress('34.134.97.133:99999').host)).toBe(true);
    expect(parsePeerAddress('[::1]:8377')).toEqual({ host: '::1', port: 8377 });
    expect(parsePeerAddress('::1')).toEqual({ host: '::1', port: 6882 });
    expect(parsePeerAddress('seller.example.com')).toEqual({ host: 'seller.example.com', port: 6882 });
    expect(unwrapBracketedHost('[2001:4860:4860::1]')).toBe('2001:4860:4860::1');
    expect(unwrapBracketedHost('[evil.example]')).toBe('[evil.example]');
    expect(unwrapBracketedHost('[127.0.0.1]')).toBe('[127.0.0.1]');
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

    // Mixed-address SDP with a private default c= line and a public same-family candidate
    // rewrites c= to the permitted public candidate instead of rejecting NATted peers wholesale.
    const natV4Sdp = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 192.168.1.50',
      'a=candidate:1 1 UDP 2130706431 192.168.1.50 58438 typ host',
      'a=candidate:2 1 UDP 1686052607 198.51.100.20 58438 typ srflx raddr 192.168.1.50 rport 58438',
    ].join('\r\n');
    const sanitizedNatV4 = sanitizeRemoteRtcSdp(natV4Sdp);
    expect(sanitizedNatV4).toContain('c=IN IP4 198.51.100.20');
    expect(sanitizedNatV4).not.toContain('c=IN IP4 192.168.1.50');
    expect(sanitizedNatV4).not.toContain('192.168.1.50 58438 typ host');

    // Mixed-address SDP with private IPv4 c= and only a public IPv6 candidate falls back to 0.0.0.0.
    const crossFamilyV4Sdp = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 192.168.1.50',
      'a=candidate:1 1 UDP 1686052607 2001:4860:4860::8888 58438 typ host',
    ].join('\r\n');
    expect(sanitizeRemoteRtcSdp(crossFamilyV4Sdp)).toContain('c=IN IP4 0.0.0.0');

    // Mixed-address SDP with private IPv6 c= rewrites to public IPv6 candidate or :: placeholder.
    const natV6Sdp = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP6 fd00::1',
      'a=candidate:1 1 UDP 1686052607 2001:4860:4860::8888 58438 typ host',
    ].join('\r\n');
    expect(sanitizeRemoteRtcSdp(natV6Sdp)).toContain('c=IN IP6 2001:4860:4860::8888');

    const crossFamilyV6Sdp = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP6 fe80::1',
      'a=candidate:1 1 UDP 1686052607 198.51.100.20 58438 typ srflx',
    ].join('\r\n');
    expect(sanitizeRemoteRtcSdp(crossFamilyV6Sdp)).toContain('c=IN IP6 ::');

    // Session-level private c= with a public candidate in the media section is rewritten too.
    const sessionLevelNatSdp = [
      'v=0',
      'c=IN IP4 10.0.0.5',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'a=candidate:1 1 UDP 1686052607 198.51.100.20 58438 typ srflx',
    ].join('\r\n');
    expect(sanitizeRemoteRtcSdp(sessionLevelNatSdp)).toContain('c=IN IP4 198.51.100.20');

    // Private c= with ONLY private candidates (or a blocked-only second media section) stays rejected.
    const privateOnlySdp = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 192.168.1.50',
      'a=candidate:1 1 UDP 2130706431 192.168.1.50 58438 typ host',
      'a=candidate:2 1 UDP 2130706431 127.0.0.1 8377 typ host',
    ].join('\r\n');
    expect(() => sanitizeRemoteRtcSdp(privateOnlySdp)).toThrow(BlockedAddressError);

    const mixedSectionsOneBlockedOnly = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 192.168.1.50',
      'a=candidate:1 1 UDP 1686052607 198.51.100.20 58438 typ srflx',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 169.254.169.254',
      'a=candidate:2 1 UDP 2130706431 169.254.169.254 80 typ host',
    ].join('\r\n');
    expect(() => sanitizeRemoteRtcSdp(mixedSectionsOneBlockedOnly)).toThrow(BlockedAddressError);

    const sanitizedWithRtcp = sanitizeRemoteRtcSdp(
      'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=rtcp:9\r\na=rtcp:9 IN IP4 198.51.100.20\r\n',
    );
    expect(sanitizedWithRtcp).toContain('a=rtcp:9');
    expect(sanitizedWithRtcp).toContain('a=rtcp:9 IN IP4 198.51.100.20');

    for (const badLine of [
      'c=IN IP4 169.254.169.254',
      'c=IN IP4 127.0.0.1',
      'c=IN IP6 ::1',
      'c=IN IP4 rebind.attacker.example',
      'a=rtcp:80 IN IP4 169.254.169.254',
      'a=rtcp:80 IN IP6 ::1',
      'a=rtcp:80 bogus',
      'a=rtcp:notaport',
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

  it('allows an upgraded seller configured with a legacy unbracketed IPv6 publicAddress to serve valid metadata', async () => {
    const sellerDir = await mkdtemp(join(tmpdir(), 'antseed-legacy-v6-seller-'));
    cleanups.push(() => rm(sellerDir, { recursive: true, force: true }));
    const seller = new AntseedNode({
      role: 'seller',
      dataDir: sellerDir,
      identity: sellerIdentity,
      dhtPort: 0,
      signalingPort: 0,
      bindHost: '127.0.0.1',
      natTraversal: false,
      bootstrapNodes: [],
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
      publicAddress: '2001:4860:4860::1:14532',
      relayer: { enabled: false },
    });
    seller.registerProvider({
      name: 'openai',
      services: ['test-model'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      maxConcurrency: 1,
      getCapacity: () => ({ current: 0, max: 1 }),
      handleRequest: async () => { throw new Error('unused'); },
    });
    cleanups.push(() => seller.stop());
    await seller.start();

    const metadata = await new HttpMetadataResolver({ allowPrivateAddresses: true }).resolve({
      host: '127.0.0.1',
      port: seller.signalingPort,
    });
    expect(metadata?.publicAddress).toBe('2001:4860:4860::1:14532');
  });

  it('blocks HttpMetadataResolver literal private/loopback hosts (including padded whitespace) without dialing', async () => {
    const requestSpy = vi.spyOn(http, 'request').mockImplementation(() => { throw new Error('unexpected request'); });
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

  it('blocks metadata DNS resolution to loopback without opening a TCP socket', async () => {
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

  it('reuses a live outbound connection for an unchanged endpoint and rejects a blocked override before closing it', async () => {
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

    const peer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: 'seller.example.com:6882',
    };
    const caps = new Map<PeerId, Set<string>>();

    const first = await getOrOpenOutboundConnection(fakeManager, peer, caps, () => {});
    expect(createConnection).toHaveBeenCalledTimes(1);

    // Reusing the unchanged open connection does not dial again.
    const reused = await getOrOpenOutboundConnection(fakeManager, peer, caps, () => {});
    expect(reused).toBe(first);
    expect(createConnection).toHaveBeenCalledTimes(1);

    // Poisoned literal override is rejected before closing the healthy connection.
    await expect(
      getOrOpenOutboundConnection(fakeManager, { ...peer, publicAddress: '127.0.0.1:8377' }, caps, () => {}),
    ).rejects.toThrow(BlockedAddressError);
    expect(first.state).toBe(ConnectionState.Open);
    expect(createConnection).toHaveBeenCalledTimes(1);

    // Moving to a new public hostname closes the old socket and dials the new endpoint.
    const moved = await getOrOpenOutboundConnection(
      fakeManager,
      { ...peer, publicAddress: 'moved.example.com:6882' },
      caps,
      () => {},
    );
    expect(first.state).toBe(ConnectionState.Closed);
    expect(moved).not.toBe(first);
    expect(createConnection).toHaveBeenCalledTimes(2);
  });

  describe('a peer that names another seller contract, or was seen before the clock was set back', () => {
    const NOW = 1_700_000_000_000;
    const [first, second, third] = ['first.example.com:6882', 'second.example.com:6882', 'third.example.com:6882'];
    const state = (publicAddress: string, lastSeen: number, sellerContract: string, timestamp: number, retainedAt?: number): PeerInfo => ({
      peerId: sellerIdentity.peerId,
      lastSeen,
      providers: ['openai'],
      publicAddress,
      metadata: { sellerContract, timestamp } as PeerInfo['metadata'],
      ...(retainedAt === undefined ? {} : { retainedAt }),
    });
    /** `connect` returns the address its connection leads to. */
    const dialer = ({ opens = () => true, blocks }: { opens?: (address: string) => boolean; blocks?: string } = {}) => {
      let active: PeerConnection | undefined;
      let target = '';
      const addresses = new Map<PeerConnection, string>();
      const manager = {
        getConnection: () => active,
        registerPeerEndpoint: (_peerId: PeerId, endpoint: { host: string; port: number }) => { target = `${endpoint.host}:${endpoint.port}`; },
        createConnection: (config: { remotePeerId: PeerId; isInitiator: boolean }) => {
          const conn = new PeerConnection(config);
          conn.on('error', () => {});
          active = conn;
          addresses.set(conn, target);
          if (target === blocks) queueMicrotask(() => conn.fail(new BlockedAddressError('blocked')));
          else if (opens(target)) queueMicrotask(() => conn.setState(ConnectionState.Open));
          return conn;
        },
      } as unknown as ConnectionManager;
      const connect = async (peer: PeerInfo) => addresses.get(await getOrOpenOutboundConnection(manager, peer, new Map(), () => {}));
      return Object.assign(connect, { open: () => active!.setState(ConnectionState.Open) });
    };

    it('is dialed where its newest announcement says, though it was seen there earlier', async () => {
      const connect = dialer();
      const before = state(first, NOW - 3_000, 'c', NOW - 65_000);
      const after = state(second, NOW - 7_000, 'd', NOW - 60_000);
      expect(await connect(before)).toBe(first);
      expect(await connect(after)).toBe(second);
      // A caller that still holds the older state does not close that connection, and learns where it leads.
      expect(await connect(before)).toBe(second);
      expect(connectedContact(before)).toEqual({ publicAddress: second, sellerContract: 'd' });
      expect(connectedContact(after)).toEqual({ publicAddress: second, sellerContract: 'd' });
      // Under one contract the later sighting counts, as before.
      expect(await connect(state(third, NOW - 8_000, 'd', NOW - 66_000))).toBe(second);
      expect(await connect(state(third, NOW - 5_000, 'd', NOW - 66_000))).toBe(third);
    });

    it('is dialed there also while the dial to its endpoint before has not ended', async () => {
      const connect = dialer({ opens: (address) => address !== first });
      const stuck = connect(state(first, NOW - 3_000, 'c', NOW - 65_000)).catch(() => undefined);
      expect(await connect(state(second, NOW - 7_000, 'd', NOW - 60_000))).toBe(second);
      void stuck;
    });

    it('keeps its connection when only the contract changes, and is then compared by that state', async () => {
      const connect = dialer();
      expect(await connect(state(first, NOW - 3_000, 'c', NOW - 65_000))).toBe(first);
      const changed = state(first, NOW - 7_000, 'd', NOW - 60_000);
      expect(await connect(changed)).toBe(first);
      expect(connectedContact(changed)).toEqual({ publicAddress: first, sellerContract: 'd' });
      expect(await connect(state(second, NOW - 5_000, 'd', NOW - 66_000))).toBe(second);
    });

    it('is dialed at its new endpoint once its earlier sighting was discarded', async () => {
      const connect = dialer();
      expect(await connect(state(first, NOW + 300_500, 'c', NOW - 60_000))).toBe(first);
      expect(await connect(state(second, NOW, 'c', NOW - 60_000, NOW))).toBe(second);
      expect(await connect(state(third, NOW - 1_000, 'c', NOW - 60_000, NOW))).toBe(second);
    });

    it('is not dialed at an earlier endpoint again by a caller from before the clock was set back, also twice', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      try {
        const connect = dialer();
        const held = state(first, NOW + 300_500, 'c', NOW - 60_000);
        const once = state(second, NOW, 'c', NOW - 60_000, NOW);
        expect(await connect(once)).toBe(second);
        expect(await connect(held)).toBe(second);
        // Set back again to an hour before, and then again after that hour has passed.
        clock.mockReturnValue(NOW - 3_600_000);
        const twice = state(third, NOW - 3_600_000, 'c', NOW - 7_200_000, NOW - 3_600_000);
        expect(await connect(twice)).toBe(third);
        expect(await connect(once)).toBe(third);
        clock.mockReturnValue(NOW + 60_000);
        const later = state(first, NOW + 60_000, 'c', NOW - 60_000, NOW + 60_000);
        expect(await connect(later)).toBe(first);
        expect(await connect(twice)).toBe(first);
      } finally {
        clock.mockRestore();
      }
    });

    it('does not lose the latest state that joined a dial to the same endpoint', async () => {
      const connect = dialer({ opens: (address) => address !== first });
      const dials = [state(first, NOW - 3_000, 'c', NOW - 65_000), state(first, NOW - 7_000, 'd', NOW - 60_000)].map(connect);
      connect.open();
      expect(await Promise.all(dials)).toEqual([first, first]);
      expect(await connect(state(second, NOW - 5_000, 'c', NOW - 55_000))).toBe(second);
    });

    const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

    it('is dialed where a third state says while the dial that a second one joined has not ended', async () => {
      const connect = dialer({ opens: (address) => address !== first });
      const dials = [
        state(first, NOW - 3_000, 'c', NOW - 65_000), state(first, NOW - 7_000, 'd', NOW - 60_000), state(second, NOW - 5_000, 'c', NOW - 55_000),
      ].map(connect);
      await settled();
      connect.open();
      expect(await Promise.all(dials)).toEqual([second, second, second]);
    });

    it.each([['c', NOW - 55_000], ['d', NOW - 66_000]])('is dialed where a third state says while the fallback for a second one is dialed (contract %s)', async (contract, timestamp) => {
      const fallback = '34.134.97.133:6882';
      const connect = dialer({ blocks: first, opens: (address) => address !== fallback });
      const dials = [{ ...state(first, NOW - 3_000, 'c', NOW - 65_000), discoveryAddress: fallback }, { ...state(first, NOW - 7_000, 'd', NOW - 60_000), discoveryAddress: fallback }].map(connect);
      await settled();
      dials.push(connect(state(second, NOW - 5_000, contract, timestamp)));
      await settled();
      connect.open();
      expect(await Promise.all(dials)).toEqual([second, second, second]);
    });

    it.each([['connection', true], ['dial', false]])('stays where it was seen last when a caller holds an earlier sighting elsewhere (%s)', async (_, opens) => {
      const connect = dialer({ opens: () => opens });
      const dials = [];
      for (const peer of [state(first, NOW - 10_000, 'c', NOW - 60_000), state(first, NOW - 1_000, 'c', NOW - 60_000), state(second, NOW - 5_000, 'c', NOW - 60_000)]) {
        dials.push(connect(peer));
        await settled();
      }
      connect.open();
      expect(await Promise.all(dials)).toEqual([first, first, first]);
    });

    it('keeps the fallback address it was seen at last, until a later sighting names another', async () => {
      const [current, other] = ['34.134.97.133:6882', '34.134.97.200:6882'];
      const seen = (lastSeen: number, discoveryAddress: string) => ({ ...state(first, lastSeen, 'c', NOW - 60_000), discoveryAddress });
      const connect = dialer({ blocks: first });
      expect(await connect(seen(NOW - 10_000, current))).toBe(current);
      expect(await connect(seen(NOW - 1_000, current))).toBe(current);
      expect(await connect(seen(NOW - 5_000, other))).toBe(current);
      expect(await connect(seen(NOW, other))).toBe(other);
    });

    it.each([
      ['from before the clock was set back', state(first, NOW, 'c', NOW - 60_000, NOW), state(first, NOW + 300_500, 'c', NOW - 60_000)],
      ['with the seller contract before', state(first, NOW - 7_000, 'd', NOW - 60_000), state(first, NOW - 3_000, 'c', NOW - 65_000)],
    ])('is not dialed at the fallback address of a state %s that joined', async (_, latest, old) => {
      const dials = [latest, { ...old, discoveryAddress: '34.134.97.133:6882' }].map(dialer({ blocks: first }));
      for (const result of await Promise.allSettled(dials)) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(BlockedAddressError) });
    });

    it('is dialed at the fallback address of the latest state that joined, not of one from before the clock was set back', async () => {
      const [before, after] = ['34.134.97.133:6882', '34.134.97.200:6882'];
      const old = { ...state(first, NOW + 300_500, 'c', NOW - 60_000), discoveryAddress: before };
      const latest = { ...state(first, NOW, 'c', NOW - 60_000, NOW), discoveryAddress: after };
      for (const callers of [[old, latest], [latest, old]]) {
        expect(await Promise.all(callers.map(dialer({ blocks: first })))).toEqual([after, after]);
      }
    });

    it.each([[true, 'connection'], [false, 'dial']])('follows a signed contract change off a state without an announcement time (open: %s, %s)', async (opens) => {
      const connect = dialer({ opens: (address) => opens || address !== first });
      const undated = connect(state(first, NOW + 3_000, 'c', 0)).catch(() => undefined);
      if (opens) await undated;
      expect(await connect(state(second, NOW + 1_000, 'd', NOW - 60_000))).toBe(second);
      expect(await connect(state(first, NOW + 3_000, 'c', 0))).toBe(second);
    });

    /** A state with these services, all at one price. */
    const offering = (services: string[], ...args: Parameters<typeof state>): PeerInfo => ({
      ...state(...args),
      providerServiceApiProtocols: { openai: { services: Object.fromEntries(services.map((service) => [service, ['openai-chat-completions' as const]])) } },
    });

    it.each([['connection', true], ['dial', false]])('is dialed where its newest announcement says when that one offers more, though it was seen there earlier (%s)', async (_, opens) => {
      const connect = dialer({ opens: (address) => opens || address !== first });
      const before = offering(['a'], first, NOW - 3_000, 'c', NOW - 65_000);
      const after = offering(['a', 'b'], second, NOW - 7_000, 'c', NOW - 60_000);
      const dial = connect(before).catch(() => undefined);
      if (opens) expect(await dial).toBe(first);
      expect(await connect(after)).toBe(second);
      // A caller that still holds the older state does not move it back.
      expect(await connect(before)).toBe(second);
      expect(connectedContact(before)).toEqual({ publicAddress: second, sellerContract: 'c' });
      // Of the same announcement the later sighting counts.
      expect(await connect(offering(['a', 'b'], third, NOW - 8_000, 'c', NOW - 60_000))).toBe(second);
      expect(await connect(offering(['a', 'b'], third, NOW - 5_000, 'c', NOW - 60_000))).toBe(third);
    });

    it.each([[['a', 'b']], [['a']]])('stays where it was seen last when its newest announcement offers nothing new (%j)', async (services) => {
      const connect = dialer();
      expect(await connect(offering(['a', 'b'], first, NOW - 3_000, 'c', NOW - 65_000))).toBe(first);
      expect(await connect(offering(services, second, NOW - 7_000, 'c', NOW - 60_000))).toBe(first);
      expect(await connect(offering(services, second, NOW - 1_000, 'c', NOW - 60_000))).toBe(second);
    });

    it('keeps its connection when it offers more at the same endpoint, and is then compared by that state', async () => {
      const connect = dialer();
      expect(await connect(offering(['a'], first, NOW - 3_000, 'c', NOW - 65_000))).toBe(first);
      expect(await connect(offering(['a', 'b'], first, NOW - 7_000, 'c', NOW - 60_000))).toBe(first);
      expect(await connect(offering(['a'], second, NOW - 1_000, 'c', NOW - 65_000))).toBe(first);
    });

    it('is not dialed at the fallback address of an older announcement that offers less', async () => {
      const latest = offering(['a', 'b'], first, NOW - 7_000, 'c', NOW - 60_000);
      const old = { ...offering(['a'], first, NOW - 3_000, 'c', NOW - 65_000), discoveryAddress: '34.134.97.133:6882' };
      const dials = [latest, old].map(dialer({ blocks: first }));
      for (const result of await Promise.allSettled(dials)) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(BlockedAddressError) });
    });

    it.each([[0, 'latest first'], [1, 'older first'], [2, 'older first, its fallback being dialed']])('is not dialed for new offers at a fallback address that only an older announcement had (%s, %s)', async (order) => {
      const fallback = '34.134.97.133:6882';
      const latest = offering(['a', 'b'], first, NOW - 5_000, 'c', NOW - 50_000);
      const old = { ...offering(['a'], first, NOW - 3_000, 'c', NOW - 60_000), discoveryAddress: fallback };
      const connect = dialer({ blocks: first, opens: (address) => order !== 2 || address !== fallback });
      const dials = [];
      for (const peer of order === 0 ? [latest, old] : [old, latest]) {
        dials.push(connect(peer));
        if (order === 2) await settled();
      }
      if (order === 2) connect.open();
      for (const result of await Promise.allSettled(dials)) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(BlockedAddressError) });
    });

    it('does not use an open connection to the fallback address of an older announcement for new offers', async () => {
      const [before, after] = ['34.134.97.133:6882', '34.134.97.200:6882'];
      const old = { ...offering(['a'], first, NOW - 3_000, 'c', NOW - 60_000), discoveryAddress: before };
      for (const discoveryAddress of [undefined, after]) {
        const connect = dialer({ blocks: first });
        expect(await connect(old)).toBe(before);
        const dial = connect({ ...offering(['a', 'b'], first, NOW - 5_000, 'c', NOW - 50_000), discoveryAddress });
        if (discoveryAddress) expect(await dial).toBe(after);
        else await expect(dial).rejects.toBeInstanceOf(BlockedAddressError);
      }
    });

    it.each([
      ['new offers', ['a', 'b'], 'c', NOW - 2_000],
      ['new offers seen at the same time', ['a', 'b'], 'c', NOW - 5_000],
      ['another contract', ['a'], 'd', NOW - 2_000],
      ['another contract seen at the same time', ['a'], 'd', NOW - 5_000],
    ] as const)('is dialed at a fallback address that it had before again when it comes back there with %s', async (_, services, contract, lastSeen) => {
      const [x, y] = ['34.134.97.133:6882', '34.134.97.200:6882'];
      const states = [
        { ...offering(['a'], first, NOW - 9_000, 'c', NOW - 70_000), discoveryAddress: x },
        { ...offering(['a'], first, NOW - 5_000, 'c', NOW - 60_000), discoveryAddress: y },
        { ...offering([...services], first, lastSeen, contract, NOW - 50_000), discoveryAddress: x },
      ];
      expect(await Promise.all(states.map(dialer({ blocks: first })))).toEqual([x, x, x]);
      const connect = dialer({ blocks: first });
      const dialed = [];
      for (const peer of states) dialed.push(await connect(peer));
      expect(dialed).toEqual([x, y, x]);
    });

    it.each([undefined, '34.134.97.200:6882'])('is not asked at a discarded fallback address by a caller that comes just as it opens (new one: %s)', async (discoveryAddress) => {
      const fallback = '34.134.97.133:6882';
      const old = { ...offering(['a'], first, NOW - 3_000, 'c', NOW - 60_000), discoveryAddress: fallback };
      const latest = { ...offering(['a', 'b'], first, NOW - 2_000, 'c', NOW - 50_000), discoveryAddress };
      for (let turns = 0; turns < 12; turns += 1) {
        const connect = dialer({ blocks: first, opens: (address) => address !== fallback });
        const before = connect(old);
        await settled();
        connect.open();
        for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
        const results = await Promise.allSettled([connect(latest), before]);
        results.push(...await Promise.allSettled([connect(latest)]));
        // By then the caller before has its connection, which is closed under it.
        for (const [index, result] of results.entries()) {
          if (index === 1 && turns > 2) continue;
          expect(result, `caller ${index} after ${turns} turns`).toMatchObject(discoveryAddress
            ? { status: 'fulfilled', value: discoveryAddress }
            : { status: 'rejected', reason: expect.any(BlockedAddressError) });
        }
      }
    });

    it.each(['connection', 'dial', 'connection to a fallback address', 'dial to a fallback address'])('is not dialed again where an announcement says that was replaced after the clock was set back, once the clock comes near it (%s)', async (kind) => {
      const [x, y] = ['34.134.97.133:6882', '34.134.97.200:6882'];
      const viaFallback = kind.endsWith('address');
      const early = viaFallback
        ? { ...offering(['a', 'z'], first, NOW + 299_000, 'c', NOW + 310_000), discoveryAddress: x }
        : offering(['a', 'z'], second, NOW + 299_000, 'c', NOW + 310_000);
      const latest: PeerInfo = { ...offering(['a', 'b'], first, NOW, 'c', NOW - 1_000), pastAnnouncements: [NOW + 310_000], ...(viaFallback ? { discoveryAddress: y } : {}) };
      const expected = viaFallback ? y : first;
      const clock = vi.spyOn(Date, 'now');
      try {
        for (const after of [9_999, 10_000, 10_100, 310_000]) {
          clock.mockReturnValue(NOW + after);
          const connect = dialer({ blocks: viaFallback ? first : undefined });
          if (kind.startsWith('dial')) {
            const [, dialed] = await Promise.allSettled([connect(early), connect(latest)]);
            expect(dialed).toMatchObject({ value: expected });
          } else {
            await connect(early);
            expect(await connect(latest)).toBe(expected);
          }
          expect(await connect(early)).toBe(expected);
        }
      } finally {
        clock.mockRestore();
      }
    });

    it('keeps the fallback address when only the clock was set back', async () => {
      const fallback = '34.134.97.133:6882';
      const before = { ...state(first, NOW - 3_000, 'c', NOW - 60_000), discoveryAddress: fallback };
      const after = state(first, 0, 'c', NOW - 60_000, NOW);
      const connect = dialer({ blocks: first });
      expect(await Promise.all([connect(before), connect(after)])).toEqual([fallback, fallback]);
      expect(await connect(after)).toBe(fallback);
    });

    it.each([['connection', true], ['dial', false]])('is dialed where a new announcement says, not where one signed too far ahead of the clock does (%s)', async (_, opens) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW + 200);
      try {
        const connect = dialer({ opens: (address) => opens || address !== second });
        const early = offering(['a', 'z'], second, 0, 'c', NOW + 310_000, NOW);
        const dial = connect(early).catch(() => undefined);
        if (opens) expect(await dial).toBe(second);
        expect(await connect(offering(['a', 'b'], first, NOW, 'c', NOW - 1_000, NOW))).toBe(first);
        expect(await connect(early)).toBe(first);
      } finally {
        clock.mockRestore();
      }
    });

    it('is known to have answered at the discovery address when that was dialed', async () => {
      const fallback = '34.134.97.133:6882';
      const peer = { ...state(first, NOW, 'c', NOW - 60_000), discoveryAddress: fallback };
      expect(await dialer({ blocks: first })(peer)).toBe(fallback);
      expect(connectedContact(peer)).toEqual({ publicAddress: fallback, sellerContract: 'c' });
    });
  });

  it('falls back to the validated discoveryAddress for concurrent callers when DNS blocks an advertised hostname override', async () => {
    const dialedEndpoints: Array<{ host: string; port: number }> = [];
    let activeConn: PeerConnection | undefined;
    let lastRegistered: { host: string; port: number } | undefined;
    let releaseBlockedAttempt: (() => void) | undefined;
    const fakeManager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        lastRegistered = endpoint;
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        if (lastRegistered?.host === 'split-horizon.seller.example') {
          releaseBlockedAttempt = () => {
            conn.fail(new BlockedAddressError('Refusing to dial split-horizon.seller.example: resolved to blocked address 10.0.0.5'));
          };
        } else {
          queueMicrotask(() => conn.setState(ConnectionState.Open));
        }
        return conn;
      }),
    } as unknown as ConnectionManager;

    const peer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: 'split-horizon.seller.example:6882',
      discoveryAddress: '34.134.97.133:6882',
    };
    const caps = new Map<PeerId, Set<string>>();
    const onOpened = vi.fn();

    // Start both overlapping requests BEFORE the first dial fails so both share the fallback attempt.
    const firstPending = getOrOpenOutboundConnection(fakeManager, peer, caps, onOpened);
    const secondPending = getOrOpenOutboundConnection(fakeManager, peer, caps, onOpened);
    expect(releaseBlockedAttempt).toBeTypeOf('function');
    releaseBlockedAttempt!();

    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(first.state).toBe(ConnectionState.Open);
    expect(second).toBe(first);
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(dialedEndpoints).toEqual([
      { host: 'split-horizon.seller.example', port: 6882 },
      { host: '34.134.97.133', port: 6882 },
    ]);

    // Subsequent calls with the same PeerInfo reuse the open fallback connection without thrashing.
    const reused = await getOrOpenOutboundConnection(fakeManager, peer, caps, onOpened);
    expect(reused).toBe(first);
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(dialedEndpoints).toHaveLength(2);

    // A rotated discoveryAddress under the same advertised hostname closes the old fallback socket and reconnects.
    releaseBlockedAttempt = undefined;
    const rotatedPeer: PeerInfo = { ...peer, discoveryAddress: '34.134.97.200:6882' };
    const rotatedPending = getOrOpenOutboundConnection(fakeManager, rotatedPeer, caps, onOpened);
    expect(first.state).toBe(ConnectionState.Closed);
    releaseBlockedAttempt!();
    const rotated = await rotatedPending;
    expect(rotated).not.toBe(first);
    expect(rotated.state).toBe(ConnectionState.Open);
    expect(onOpened).toHaveBeenCalledTimes(2);
    expect(dialedEndpoints.at(-1)).toEqual({ host: '34.134.97.200', port: 6882 });

    // Once on the rotated fallback, unchanged PeerInfo reuses it again.
    const reusedRotated = await getOrOpenOutboundConnection(fakeManager, rotatedPeer, caps, onOpened);
    expect(reusedRotated).toBe(rotated);
    expect(onOpened).toHaveBeenCalledTimes(2);

    // Warm-cache caller without discoveryAddress shares a pending dial with a concurrent caller supplying a fresh fallback.
    activeConn = undefined;
    dialedEndpoints.length = 0;
    onOpened.mockClear();
    releaseBlockedAttempt = undefined;
    const warmCachedPeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: 'split-horizon.seller.example:6882',
    };
    const warmPending = getOrOpenOutboundConnection(fakeManager, warmCachedPeer, caps, onOpened);
    const freshPending = getOrOpenOutboundConnection(fakeManager, peer, caps, onOpened);
    releaseBlockedAttempt!();
    const [warmConn, freshConn] = await Promise.all([warmPending, freshPending]);
    expect(warmConn.state).toBe(ConnectionState.Open);
    expect(freshConn).toBe(warmConn);
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(dialedEndpoints).toEqual([
      { host: 'split-horizon.seller.example', port: 6882 },
      { host: '34.134.97.133', port: 6882 },
    ]);

    // Two refreshed callers joining while an old fallback is failing share the replacement dial with the owner.
    activeConn = undefined;
    dialedEndpoints.length = 0;
    onOpened.mockClear();
    let releaseDeadFallback: (() => void) | undefined;
    const rotatingManager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        lastRegistered = endpoint;
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        if (lastRegistered?.host === 'split-horizon.seller.example') {
          queueMicrotask(() => conn.fail(new BlockedAddressError('blocked initial advertised')));
        } else if (lastRegistered?.host === '34.134.97.10') {
          releaseDeadFallback = () => conn.fail(new Error('old fallback unreachable'));
        } else {
          queueMicrotask(() => conn.setState(ConnectionState.Open));
        }
        return conn;
      }),
    } as unknown as ConnectionManager;

    const staleFallbackPeer: PeerInfo = { ...peer, discoveryAddress: '34.134.97.10:6882' };
    const refreshedFallbackPeer: PeerInfo = { ...peer, discoveryAddress: '34.134.97.200:6882' };
    const originalPending = getOrOpenOutboundConnection(rotatingManager, staleFallbackPeer, caps, onOpened);
    await vi.waitFor(() => {
      expect(releaseDeadFallback).toBeDefined();
    });
    const refreshedA = getOrOpenOutboundConnection(rotatingManager, refreshedFallbackPeer, caps, onOpened);
    const refreshedB = getOrOpenOutboundConnection(rotatingManager, refreshedFallbackPeer, caps, onOpened);
    releaseDeadFallback!();

    const [origConn, connA, connB] = await Promise.all([originalPending, refreshedA, refreshedB]);
    expect(origConn.state).toBe(ConnectionState.Open);
    expect(connA).toBe(origConn);
    expect(connB).toBe(origConn);
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(dialedEndpoints).toEqual([
      { host: 'split-horizon.seller.example', port: 6882 },
      { host: '34.134.97.10', port: 6882 },
      { host: '34.134.97.200', port: 6882 },
    ]);

    // If the old fallback SUCCEEDS while refreshed callers with a rotated fallback are waiting,
    // the stale fallback is closed internally before releasing any caller so owner and all waiters
    // receive the single live rotated connection.
    activeConn = undefined;
    dialedEndpoints.length = 0;
    onOpened.mockClear();
    let oldFallbackConn: PeerConnection | undefined;
    let releaseOldFallbackOpen: (() => void) | undefined;
    const succeedingOldFallbackManager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        lastRegistered = endpoint;
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        if (lastRegistered?.host === 'split-horizon.seller.example') {
          queueMicrotask(() => conn.fail(new BlockedAddressError('blocked initial advertised')));
        } else if (lastRegistered?.host === '34.134.97.10') {
          oldFallbackConn = conn;
          releaseOldFallbackOpen = () => conn.setState(ConnectionState.Open);
        } else {
          queueMicrotask(() => conn.setState(ConnectionState.Open));
        }
        return conn;
      }),
    } as unknown as ConnectionManager;

    const oldSuccessPending = getOrOpenOutboundConnection(succeedingOldFallbackManager, staleFallbackPeer, caps, onOpened);
    await vi.waitFor(() => {
      expect(releaseOldFallbackOpen).toBeDefined();
    });
    // A waiter with a blocked literal fallback must not poison the owner's valid fallback or tear it down.
    const blockedWaiterPending = getOrOpenOutboundConnection(
      succeedingOldFallbackManager,
      { ...peer, discoveryAddress: '127.0.0.1:6882' },
      caps,
      onOpened,
    );
    const rotatedSuccessA = getOrOpenOutboundConnection(succeedingOldFallbackManager, refreshedFallbackPeer, caps, onOpened);
    const rotatedSuccessB = getOrOpenOutboundConnection(succeedingOldFallbackManager, refreshedFallbackPeer, caps, onOpened);
    // A waiter with the older fallback joining alongside rotated waiters must not overwrite or receive the closed oldConn.
    const staleWaiterPending = getOrOpenOutboundConnection(succeedingOldFallbackManager, staleFallbackPeer, caps, onOpened);
    releaseOldFallbackOpen!();

    const [ownerConn, rotatedConnA, rotatedConnB, staleWaiterConn, blockedWaiterConn] = await Promise.all([
      oldSuccessPending,
      rotatedSuccessA,
      rotatedSuccessB,
      staleWaiterPending,
      blockedWaiterPending,
    ]);
    expect(oldFallbackConn?.state).toBe(ConnectionState.Closed);
    expect(ownerConn).not.toBe(oldFallbackConn);
    expect(ownerConn.state).toBe(ConnectionState.Open);
    expect(rotatedConnA).toBe(ownerConn);
    expect(rotatedConnB).toBe(ownerConn);
    expect(staleWaiterConn).toBe(ownerConn);
    expect(blockedWaiterConn).toBe(ownerConn);
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(onOpened).toHaveBeenCalledWith(ownerConn);
    expect(dialedEndpoints).toEqual([
      { host: 'split-horizon.seller.example', port: 6882 },
      { host: '34.134.97.10', port: 6882 },
      { host: '34.134.97.200', port: 6882 },
    ]);

    // A later caller supplying a blocked discoveryAddress must reuse the healthy fallback connection
    // instead of tearing it down to dial a blocked target.
    const reusedAfterBlockedDiscovery = await getOrOpenOutboundConnection(
      succeedingOldFallbackManager,
      { ...peer, discoveryAddress: '127.0.0.1:6882' },
      caps,
      onOpened,
    );
    expect(reusedAfterBlockedDiscovery).toBe(rotatedConnA);
    expect(rotatedConnA.state).toBe(ConnectionState.Open);
    expect(dialedEndpoints).toHaveLength(3);

    // If a replacement fallback dial fails after superseding an older fallback, BOTH the owner
    // and all waiters must receive the error rather than returning the closed old fallback socket.
    activeConn = undefined;
    dialedEndpoints.length = 0;
    onOpened.mockClear();
    let supersededConn: PeerConnection | undefined;
    let releaseInitialFallbackOpen: (() => void) | undefined;
    const failingReplacementManager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        lastRegistered = endpoint;
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        if (lastRegistered?.host === 'split-horizon.seller.example') {
          queueMicrotask(() => conn.fail(new BlockedAddressError('blocked initial advertised')));
        } else if (lastRegistered?.host === '34.134.97.10') {
          supersededConn = conn;
          releaseInitialFallbackOpen = () => conn.setState(ConnectionState.Open);
        } else {
          queueMicrotask(() => conn.fail(new Error('replacement fallback unreachable')));
        }
        return conn;
      }),
    } as unknown as ConnectionManager;

    const initialOldPending = getOrOpenOutboundConnection(failingReplacementManager, staleFallbackPeer, caps, onOpened);
    await vi.waitFor(() => {
      expect(releaseInitialFallbackOpen).toBeDefined();
    });
    const rotatedFailPending = getOrOpenOutboundConnection(failingReplacementManager, refreshedFallbackPeer, caps, onOpened);
    const staleFailWaiterPending = getOrOpenOutboundConnection(failingReplacementManager, staleFallbackPeer, caps, onOpened);
    releaseInitialFallbackOpen!();

    await expect(initialOldPending).rejects.toThrow(/replacement fallback unreachable/);
    await expect(rotatedFailPending).rejects.toThrow(/replacement fallback unreachable/);
    await expect(staleFailWaiterPending).rejects.toThrow(/replacement fallback unreachable/);
    expect(supersededConn?.state).toBe(ConnectionState.Closed);
    expect(onOpened).not.toHaveBeenCalled();
    expect(dialedEndpoints).toEqual([
      { host: 'split-horizon.seller.example', port: 6882 },
      { host: '34.134.97.10', port: 6882 },
      { host: '34.134.97.200', port: 6882 },
    ]);

    // Fallback still runs through the exact same guard: a private discoveryAddress is refused.
    activeConn = undefined;
    releaseBlockedAttempt = undefined;
    const blockedFallbackPending = getOrOpenOutboundConnection(
      fakeManager,
      { ...peer, discoveryAddress: '127.0.0.1:6882' },
      caps,
      onOpened,
    );
    releaseBlockedAttempt!();
    await expect(blockedFallbackPending).rejects.toThrow(BlockedAddressError);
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

    const rebindBuyer = new ConnectionManager(undefined, {
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    managers.push(rebindBuyer);
    rebindBuyer.setLocalIdentity(buyerIdentity);
    const rebindPeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: `rebind.attacker.example:${trap.port}`,
    };
    await expect(
      getOrOpenOutboundConnection(rebindBuyer, rebindPeer, new Map<PeerId, Set<string>>(), () => {}),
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

  it.each([
    { role: 'initiator', isInitiator: true, sdpType: 'answer' as const, remoteIdentity: sellerIdentity },
    { role: 'responder', isInitiator: false, sdpType: 'offer' as const, remoteIdentity: buyerIdentity },
  ])('enforces WebRTC SDP and ICE candidate address guard for $role in ConnectionManager', ({ isInitiator, sdpType, remoteIdentity }) => {
    const manager = new ConnectionManager();
    managers.push(manager);

    const fakeRtc = {
      setRemoteDescription: vi.fn(),
      addRemoteCandidate: vi.fn(),
    };

    const conn = new PeerConnection({ remotePeerId: remoteIdentity.peerId, isInitiator });
    conn.on('error', () => {});

    // Blocked trickle ICE candidates (IMDS, hostname) are dropped before reaching native ICE.
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'candidate', candidate: 'a=candidate:1 1 UDP 2130706431 169.254.169.254 80 typ host', mid: '0' },
      conn,
    );
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'candidate', candidate: 'a=candidate:2 1 UDP 2130706431 rebind.attacker.example 80 typ host', mid: '0' },
      conn,
    );
    expect(fakeRtc.addRemoteCandidate).not.toHaveBeenCalled();

    // Public IP literal candidate passes through to native ICE.
    const publicCand = 'a=candidate:3 1 UDP 1686052607 198.51.100.20 58438 typ srflx raddr 192.168.1.50 rport 58438';
    (manager as any)._applySignalToRtc(fakeRtc, { type: 'candidate', candidate: publicCand, mid: '0' }, conn);
    expect(fakeRtc.addRemoteCandidate).toHaveBeenCalledWith(publicCand, '0');

    // Signed SDP with Trickle placeholder c=0.0.0.0 strips embedded private candidates after signature verification.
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
    const mixedAuth = buildSdpAuthEnvelope(remoteIdentity.peerId, remoteIdentity.wallet, sdpType, mixedSdp);
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'sdp', sdp: mixedSdp, descriptionType: sdpType, auth: mixedAuth },
      conn,
    );
    expect(fakeRtc.setRemoteDescription).toHaveBeenCalledTimes(1);
    const passedSdp = fakeRtc.setRemoteDescription.mock.calls[0]![0] as string;
    expect(passedSdp).toContain('198.51.100.20');
    expect(passedSdp).not.toContain('127.0.0.1 8377');

    // Signed SDP targeting IMDS in c= fails the connection before reaching native ICE.
    const imdsConn = new PeerConnection({ remotePeerId: remoteIdentity.peerId, isInitiator });
    imdsConn.on('error', () => {});
    const imdsSdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 169.254.169.254\r\n';
    const imdsAuth = buildSdpAuthEnvelope(remoteIdentity.peerId, remoteIdentity.wallet, sdpType, imdsSdp);
    (manager as any)._applySignalToRtc(
      fakeRtc,
      { type: 'sdp', sdp: imdsSdp, descriptionType: sdpType, auth: imdsAuth },
      imdsConn,
    );
    expect(imdsConn.state).toBe(ConnectionState.Failed);
    expect(imdsConn.failureReason).toBeInstanceOf(BlockedAddressError);
    expect(fakeRtc.setRemoteDescription).toHaveBeenCalledTimes(1);
  });

  it('delivers initial encrypted TCP frames coalesced with the enc-ack line to onOpened listeners', async () => {
    // Controlled socket fixture guarantees the enc-ack line and first encrypted frame
    // arrive in a single deterministic `data` event (never split by OS TCP buffering).
    class ControlledSocket extends EventEmitter {
      remoteAddress = '127.0.0.1';
      destroyed = false;
      writable = true;
      writableLength = 0;
      private buf = Buffer.alloc(0);
      private responded = false;

      setKeepAlive(): this { return this; }
      setNoDelay(): this { return this; }
      destroy(): this {
        if (!this.destroyed) {
          this.destroyed = true;
          this.writable = false;
          this.emit('close');
        }
        return this;
      }
      write(chunk: string | Buffer): boolean {
        const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        this.buf = Buffer.concat([this.buf, data]);
        const nl = this.buf.indexOf(0x0a);
        if (nl === -1 || this.responded) return true;
        this.responded = true;
        const intro = JSON.parse(this.buf.subarray(0, nl).toString('utf8')) as {
          auth: { peerId: string; nonce: string };
          enc: { pub: string };
        };
        const responderEphemeral = generateEphemeralKeyPair();
        const ack = buildTcpEncAck(
          sellerIdentity.wallet,
          sellerIdentity.peerId,
          responderEphemeral.publicKeyHex,
          intro.auth.nonce,
        );
        const keys = deriveSessionKeys(
          responderEphemeral.privateKey,
          intro.enc.pub,
          {
            initiatorPeerId: intro.auth.peerId,
            responderPeerId: sellerIdentity.peerId,
            initiatorNonce: intro.auth.nonce,
            responderNonce: ack.nonce,
            initiatorPubHex: intro.enc.pub,
            responderPubHex: responderEphemeral.publicKeyHex,
          },
          false,
        );
        const encryptedInitialFrame = createTransportCrypto(keys).encryptor.encrypt(
          Buffer.from('coalesced-initial-frame', 'utf8'),
        );
        // Deliver the handshake ack line and encrypted initial frame in a single data event.
        const coalesced = Buffer.concat([Buffer.from(`${JSON.stringify(ack)}\n`, 'utf8'), encryptedInitialFrame]);
        queueMicrotask(() => {
          this.emit('data', coalesced);
        });
        return true;
      }
    }

    const buyer = new ConnectionManager(undefined, { allowPrivateAddresses: true });
    managers.push(buyer);
    buyer.setLocalIdentity(buyerIdentity);
    const controlledSocket = new ControlledSocket();
    vi.spyOn(buyer as any, '_connectOutboundSocket').mockImplementation(() => {
      queueMicrotask(() => controlledSocket.emit('connect'));
      return controlledSocket as unknown as net.Socket;
    });

    const peer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      publicAddress: '127.0.0.1:6882',
      capabilities: [CONNECTION_CAPABILITY_TCP_ENC_V1],
    };
    const received: string[] = [];
    const conn = await getOrOpenOutboundConnection(
      buyer,
      peer,
      new Map<PeerId, Set<string>>(),
      (opened) => {
        opened.on('message', (payload: Uint8Array) => {
          received.push(Buffer.from(payload).toString('utf8'));
        });
      },
      { allowPrivateAddresses: true },
    );
    expect(conn.transportDescription).toBe('tcp-encrypted');
    await vi.waitFor(() => {
      expect(received).toEqual(['coalesced-initial-frame']);
    });
  });

  it('binds muxes to live connection instances and preserves superseded fallbacks across multi-hop rotations', async () => {
    const dialedEndpoints: Array<{ host: string; port: number }> = [];
    let lastRegistered: { host: string; port: number } | undefined;
    let activeConn: PeerConnection | undefined;
    const onOpened = vi.fn();
    const caps = new Map<PeerId, Set<string>>();

    const closedConn = new PeerConnection({ remotePeerId: sellerIdentity.peerId, isInitiator: true });
    closedConn.on('error', () => {});
    closedConn.close();
    const ownerConn = new PeerConnection({ remotePeerId: sellerIdentity.peerId, isInitiator: true });
    ownerConn.on('error', () => {});
    ownerConn.setState(ConnectionState.Open);

    // Node and BuyerIdentityContext must bind cached muxes to the live connection instance
    // and refuse to install a mux on a closed connection.
    const node = new AntseedNode({ role: 'buyer' });
    (node as any)._identity = buyerIdentity;
    expect(() => (node as any)._getOrCreateMux(sellerIdentity.peerId, closedConn)).toThrow(/not open/i);
    expect((node as any)._muxes.has(sellerIdentity.peerId)).toBe(false);

    const ownerSend = vi.spyOn(ownerConn, 'send').mockImplementation(() => {});
    const liveMux = (node as any)._getOrCreateMux(sellerIdentity.peerId, ownerConn);
    expect((node as any)._getOrCreateMux(sellerIdentity.peerId, ownerConn)).toBe(liveMux);

    // A replacement live connection supersedes an older live connection's cached mux,
    // and closing the older connection later must not evict the replacement mux.
    const replacementConn = new PeerConnection({ remotePeerId: sellerIdentity.peerId, isInitiator: true });
    replacementConn.on('error', () => {});
    const replacementSend = vi.spyOn(replacementConn, 'send').mockImplementation(() => {});
    replacementConn.setState(ConnectionState.Open);
    (node as any)._wireConnection(ownerConn, sellerIdentity.peerId);
    (node as any)._wireConnection(replacementConn, sellerIdentity.peerId);
    const replacementMux = (node as any)._getOrCreateMux(sellerIdentity.peerId, replacementConn);
    expect(replacementMux).not.toBe(liveMux);
    expect((node as any)._muxes.get(sellerIdentity.peerId)).toBe(replacementMux);
    ownerConn.close();
    expect((node as any)._muxes.get(sellerIdentity.peerId)).toBe(replacementMux);
    expect(ownerSend).toHaveBeenCalled();
    expect(replacementSend).toHaveBeenCalled();

    // Same connection-bound invariant for BuyerIdentityContext.
    const context = Object.create(BuyerIdentityContext.prototype) as BuyerIdentityContext;
    Object.assign(context as object, {
      name: 'alt',
      identity: buyerIdentity,
      _options: { maxUploadBodyBytes: undefined },
      _muxes: new Map(),
      _paymentMuxes: new Map(),
      _verificationMuxes: new Map(),
      _decoders: new Map(),
      _keepalives: new Map(),
      _muxConnections: new WeakMap(),
    });
    expect(() => (context as any)._getOrCreateMux(sellerIdentity.peerId, closedConn)).toThrow(/not open/i);
    expect((context as any)._muxes.has(sellerIdentity.peerId)).toBe(false);
    const ctxConn1 = new PeerConnection({ remotePeerId: sellerIdentity.peerId, isInitiator: true });
    ctxConn1.on('error', () => {});
    vi.spyOn(ctxConn1, 'send').mockImplementation(() => {});
    ctxConn1.setState(ConnectionState.Open);
    const ctxConn2 = new PeerConnection({ remotePeerId: sellerIdentity.peerId, isInitiator: true });
    ctxConn2.on('error', () => {});
    vi.spyOn(ctxConn2, 'send').mockImplementation(() => {});
    ctxConn2.setState(ConnectionState.Open);
    const ctxMux1 = (context as any)._getOrCreateMux(sellerIdentity.peerId, ctxConn1);
    const ctxMux2 = (context as any)._getOrCreateMux(sellerIdentity.peerId, ctxConn2);
    expect(ctxMux2).not.toBe(ctxMux1);
    expect((context as any)._muxes.get(sellerIdentity.peerId)).toBe(ctxMux2);
    // Closing ctxConn1 after ctxConn2 took over must not evict ctxMux2.
    (context as any)._wireConnection(ctxConn1, sellerIdentity.peerId);
    (context as any)._wireConnection(ctxConn2, sellerIdentity.peerId);
    ctxConn1.close();
    expect((context as any)._muxes.get(sellerIdentity.peerId)).toBe(ctxMux2);

    // VerificationMux and SweepMux also refuse closed connections and replace stale bindings.
    expect(() => (node as any)._getOrCreateVerificationMux(sellerIdentity.peerId, closedConn)).toThrow(/not open/i);
    expect(() => (node as any)._getOrCreateSweepMux(sellerIdentity.peerId, closedConn)).toThrow(/not open/i);
    expect(() => (context as any)._getOrCreateVerificationMux(sellerIdentity.peerId, closedConn)).toThrow(/not open/i);

    replacementConn.close();
    ctxConn2.close();

    // Multiple overlapping rotations (10 -> 200 -> 201) settle all callers onto the final live socket (201),
    // and sequential same-timestamp rotations inherit earlier superseded fallbacks so delayed callers cannot revert.
    const sameTs = Date.now();
    const basePeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: sameTs,
      providers: ['openai'],
      publicAddress: 'split-horizon.seller.example:6882',
      discoveryAddress: '34.134.97.10:6882',
    };
    const rotatedPeer: PeerInfo = { ...basePeer, discoveryAddress: '34.134.97.200:6882' };
    const finalPeer: PeerInfo = { ...basePeer, discoveryAddress: '34.134.97.201:6882' };
    let releaseFirstFallback: (() => void) | undefined;
    let releaseSecondFallback: (() => void) | undefined;
    const multiRotateManager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        lastRegistered = endpoint;
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        if (lastRegistered?.host === 'split-horizon.seller.example') {
          queueMicrotask(() => conn.fail(new BlockedAddressError('blocked advertised')));
        } else if (lastRegistered?.host === '34.134.97.10') {
          releaseFirstFallback = () => conn.setState(ConnectionState.Open);
        } else if (lastRegistered?.host === '34.134.97.200') {
          releaseSecondFallback = () => conn.setState(ConnectionState.Open);
        } else {
          queueMicrotask(() => conn.setState(ConnectionState.Open));
        }
        return conn;
      }),
    } as unknown as ConnectionManager;

    const multiOwner = getOrOpenOutboundConnection(multiRotateManager, basePeer, caps, onOpened);
    await vi.waitFor(() => {
      expect(releaseFirstFallback).toBeDefined();
    });
    const multiMidWaiter = getOrOpenOutboundConnection(multiRotateManager, rotatedPeer, caps, onOpened);
    releaseFirstFallback!();
    await vi.waitFor(() => {
      expect(releaseSecondFallback).toBeDefined();
    });
    const multiFinalWaiter = getOrOpenOutboundConnection(multiRotateManager, finalPeer, caps, onOpened);
    releaseSecondFallback!();

    const [mOwnerConn, mMidConn, mFinalConn] = await Promise.all([multiOwner, multiMidWaiter, multiFinalWaiter]);
    expect(mOwnerConn.state).toBe(ConnectionState.Open);
    expect(mMidConn).toBe(mOwnerConn);
    expect(mFinalConn).toBe(mOwnerConn);
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(onOpened).toHaveBeenCalledWith(mOwnerConn);
    expect(dialedEndpoints).toEqual([
      { host: 'split-horizon.seller.example', port: 6882 },
      { host: '34.134.97.10', port: 6882 },
      { host: '34.134.97.200', port: 6882 },
      { host: '34.134.97.201', port: 6882 },
    ]);

    // A sequential same-timestamp rotation (201 -> 202) inherits previously superseded fallbacks (10, 200, 201).
    const hop4Peer: PeerInfo = { ...basePeer, discoveryAddress: '34.134.97.202:6882' };
    const hop4Conn = await getOrOpenOutboundConnection(multiRotateManager, hop4Peer, caps, onOpened);
    expect(hop4Conn.state).toBe(ConnectionState.Open);
    expect(hop4Conn).not.toBe(mOwnerConn);
    const delayedStaleHop = await getOrOpenOutboundConnection(multiRotateManager, basePeer, caps, onOpened);
    expect(delayedStaleHop).toBe(hop4Conn);
    hop4Conn.close();
  });

  it('retries onto the live rotated socket when fallback rotation closes the connection between return and mux acquisition', async () => {
    const setupRotationHarness = () => {
      const dialedEndpoints: Array<{ host: string; port: number }> = [];
      let lastRegistered: { host: string; port: number } | undefined;
      let activeConn: PeerConnection | undefined;
      let oldFallbackConn: PeerConnection | undefined;
      let rotatedFallbackConn: PeerConnection | undefined;

      const manager = {
        getConnection: vi.fn(() => activeConn),
        registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
          lastRegistered = endpoint;
          dialedEndpoints.push(endpoint);
        }),
        createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
          const conn = new PeerConnection(config);
          conn.on('error', () => {});
          vi.spyOn(conn, 'send').mockImplementation(() => {});
          activeConn = conn;
          if (lastRegistered?.host === 'split-horizon.seller.example') {
            queueMicrotask(() => conn.fail(new BlockedAddressError('blocked advertised')));
          } else if (lastRegistered?.host === '34.134.97.10') {
            oldFallbackConn = conn;
            queueMicrotask(() => conn.setState(ConnectionState.Open));
          } else {
            rotatedFallbackConn = conn;
            queueMicrotask(() => conn.setState(ConnectionState.Open));
          }
          return conn;
        }),
      } as unknown as ConnectionManager;

      return {
        manager,
        dialedEndpoints,
        getOldFallbackConn: () => oldFallbackConn,
        getRotatedFallbackConn: () => rotatedFallbackConn,
      };
    };

    const basePeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: 1_000,
      providers: ['openai'],
      publicAddress: 'split-horizon.seller.example:6882',
      discoveryAddress: '34.134.97.10:6882',
    };
    const rotatedPeer: PeerInfo = {
      ...basePeer,
      lastSeen: 2_000,
      discoveryAddress: '34.134.97.200:6882',
    };

    // 1. AntseedNode.connectToPeer: close old fallback in the exact microtask window
    //    between getOrOpenOutboundConnection returning and _getOrCreateMux running.
    const nodeHarness = setupRotationHarness();
    const node = new AntseedNode({ role: 'buyer' });
    (node as any)._identity = buyerIdentity;
    (node as any)._connectionManager = nodeHarness.manager;
    const origNodeGetConn = (node as any)._getOrCreateConnection.bind(node);
    let rotationPromise: Promise<void> | undefined;
    let rotatedTriggered = false;
    (node as any)._getOrCreateConnection = async (peer: PeerInfo) => {
      const conn = await origNodeGetConn(peer);
      if (!rotatedTriggered && conn === nodeHarness.getOldFallbackConn()) {
        rotatedTriggered = true;
        // A refreshed caller arrives right after managerInFlight was deleted and closes the old fallback.
        rotationPromise = node.connectToPeer(rotatedPeer);
        expect(conn.state).toBe(ConnectionState.Closed);
      }
      return conn;
    };

    await node.connectToPeer(basePeer);
    expect(rotationPromise).toBeDefined();
    await rotationPromise;

    const liveNodeConn = nodeHarness.getRotatedFallbackConn()!;
    expect(liveNodeConn).toBeDefined();
    expect(liveNodeConn.state).toBe(ConnectionState.Open);
    expect(nodeHarness.getOldFallbackConn()!.state).toBe(ConnectionState.Closed);
    const installedNodeMux = (node as any)._muxes.get(sellerIdentity.peerId);
    expect(installedNodeMux).toBeDefined();
    expect((node as any)._muxConnections.get(installedNodeMux)).toBe(liveNodeConn);
    liveNodeConn.close();

    // 2. AntseedNode._dispatchBuyerRequest (BuyerRequestHandler.sendRequest): retry before mux binding.
    const reqHarness = setupRotationHarness();
    const reqNode = new AntseedNode({ role: 'buyer' });
    (reqNode as any)._identity = buyerIdentity;
    (reqNode as any)._connectionManager = reqHarness.manager;
    const origReqGetConn = (reqNode as any)._getOrCreateConnection.bind(reqNode);
    let reqRotation: Promise<void> | undefined;
    let reqTriggered = false;
    let sendCalls = 0;
    (reqNode as any)._getOrCreateConnection = async (peer: PeerInfo) => {
      const conn = await origReqGetConn(peer);
      if (!reqTriggered && conn === reqHarness.getOldFallbackConn()) {
        reqTriggered = true;
        reqRotation = reqNode.connectToPeer(rotatedPeer);
        expect(conn.state).toBe(ConnectionState.Closed);
      }
      return conn;
    };
    (reqNode as any)._buyerHandler = {
      sendRequest: async (peer: PeerInfo) => {
        sendCalls += 1;
        const conn = await (reqNode as any)._getOrCreateConnection(peer);
        const mux = (reqNode as any)._getOrCreateMux(peer.peerId, conn);
        const verificationMux = (reqNode as any)._getOrCreateVerificationMux(peer.peerId, conn);
        expect(mux).toBeDefined();
        expect(verificationMux).toBeDefined();
        return { requestId: 'req-1', statusCode: 200, headers: {}, body: new Uint8Array() };
      },
    };
    const res = await reqNode.sendRequest(basePeer, {
      requestId: 'req-1',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {},
      body: new Uint8Array(),
    });
    await reqRotation;
    expect(res.statusCode).toBe(200);
    expect(sendCalls).toBe(2);
    const liveReqConn = reqHarness.getRotatedFallbackConn()!;
    expect(liveReqConn.state).toBe(ConnectionState.Open);
    expect((reqNode as any)._muxConnections.get((reqNode as any)._muxes.get(sellerIdentity.peerId))).toBe(liveReqConn);
    liveReqConn.close();

    // 3. BuyerIdentityContext.connect: same retry onto the live rotated socket.
    const ctxHarness = setupRotationHarness();
    const context = Object.create(BuyerIdentityContext.prototype) as BuyerIdentityContext;
    Object.assign(context as object, {
      name: 'alt',
      identity: buyerIdentity,
      paymentManager: null,
      negotiator: null,
      freeUsageManager: null,
      _connectionManager: ctxHarness.manager,
      _options: {
        maxUploadBodyBytes: undefined,
        allowPrivateAddresses: false,
        shared: { peerCapabilities: new Map<PeerId, Set<string>>() },
      },
      _muxes: new Map(),
      _paymentMuxes: new Map(),
      _verificationMuxes: new Map(),
      _decoders: new Map(),
      _keepalives: new Map(),
      _muxConnections: new WeakMap(),
    });
    const origCtxMux = (context as any)._getOrCreateMux.bind(context);
    let ctxTriggered = false;
    let ctxRotation: Promise<PeerConnection> | undefined;
    (context as any)._getOrCreateMux = (peerId: PeerId, conn: PeerConnection) => {
      if (!ctxTriggered && conn === ctxHarness.getOldFallbackConn()) {
        ctxTriggered = true;
        ctxRotation = context.connect(rotatedPeer);
        expect(conn.state).toBe(ConnectionState.Closed);
      }
      return origCtxMux(peerId, conn);
    };

    const ctxConn = await context.connect(basePeer);
    const rotatedCtxConn = await ctxRotation!;
    expect(ctxConn).toBe(rotatedCtxConn);
    expect(ctxConn.state).toBe(ConnectionState.Open);
    expect((context as any)._muxConnections.get((context as any)._muxes.get(sellerIdentity.peerId))).toBe(ctxConn);
    ctxConn.close();
  });

  it('never lets a stale fallback observation overwrite a fresher fallback during an in-flight dial', async () => {
    const dialedEndpoints: Array<{ host: string; port: number }> = [];
    let lastRegistered: { host: string; port: number } | undefined;
    let activeConn: PeerConnection | undefined;
    let releaseAdvertisedBlock: (() => void) | undefined;
    const caps = new Map<PeerId, Set<string>>();

    const manager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        lastRegistered = endpoint;
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        if (lastRegistered?.host === 'split-horizon.seller.example') {
          releaseAdvertisedBlock = () => conn.fail(new BlockedAddressError('blocked advertised'));
        } else {
          queueMicrotask(() => conn.setState(ConnectionState.Open));
        }
        return conn;
      }),
    } as unknown as ConnectionManager;

    const freshPeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: 2_000,
      providers: ['openai'],
      publicAddress: 'split-horizon.seller.example:6882',
      discoveryAddress: '34.134.97.200:6882',
    };
    const stalePeer: PeerInfo = {
      ...freshPeer,
      lastSeen: 1_000,
      discoveryAddress: '34.134.97.10:6882',
    };

    const freshPending = getOrOpenOutboundConnection(manager, freshPeer, caps, () => {});
    await vi.waitFor(() => {
      expect(releaseAdvertisedBlock).toBeDefined();
    });
    const stalePending = getOrOpenOutboundConnection(manager, stalePeer, caps, () => {});

    releaseAdvertisedBlock!();
    const [freshConn, staleConn] = await Promise.all([freshPending, stalePending]);
    expect(freshConn.state).toBe(ConnectionState.Open);
    expect(staleConn).toBe(freshConn);
    expect(dialedEndpoints).toEqual([
      { host: 'split-horizon.seller.example', port: 6882 },
      { host: '34.134.97.200', port: 6882 },
    ]);

    // A later stale caller must also reuse the live fresher connection without downgrading to the stale endpoint.
    const reusedByStale = await getOrOpenOutboundConnection(manager, stalePeer, caps, () => {});
    expect(reusedByStale).toBe(freshConn);
    expect(dialedEndpoints).toHaveLength(2);
    freshConn.close();
  });

  it('routes blocked advertised IP literals through the discoveryAddress fallback without dialing the blocked literal', async () => {
    const dialedEndpoints: Array<{ host: string; port: number }> = [];
    let activeConn: PeerConnection | undefined;
    const caps = new Map<PeerId, Set<string>>();

    const manager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        queueMicrotask(() => conn.setState(ConnectionState.Open));
        return conn;
      }),
    } as unknown as ConnectionManager;

    const peer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: 1_000,
      providers: ['openai'],
      publicAddress: '127.0.0.1:6882',
      discoveryAddress: '34.134.97.133:6882',
    };

    const conn = await getOrOpenOutboundConnection(manager, peer, caps, () => {});
    expect(conn.state).toBe(ConnectionState.Open);
    expect(dialedEndpoints).toEqual([{ host: '34.134.97.133', port: 6882 }]);

    // Reusing the peer with the same blocked literal + fallback does not redial.
    const reused = await getOrOpenOutboundConnection(manager, peer, caps, () => {});
    expect(reused).toBe(conn);
    expect(dialedEndpoints).toHaveLength(1);

    // Blocked literal with no valid discovery fallback still rejects without closing an active socket.
    await expect(
      getOrOpenOutboundConnection(
        manager,
        { ...peer, discoveryAddress: '10.0.0.5:6882' },
        caps,
        () => {},
      ),
    ).rejects.toThrow(BlockedAddressError);
    expect(conn.state).toBe(ConnectionState.Open);
    expect(dialedEndpoints).toHaveLength(1);
    conn.close();
  });

  it('follows mid-dial publicAddress replacements and blocks stale different-host callers from clobbering fresher dials', async () => {
    const dialedEndpoints: Array<{ host: string; port: number }> = [];
    let lastRegistered: { host: string; port: number } | undefined;
    let activeConn: PeerConnection | undefined;
    let releaseOldDial: (() => void) | undefined;
    const caps = new Map<PeerId, Set<string>>();

    const manager = {
      getConnection: vi.fn(() => activeConn),
      registerPeerEndpoint: vi.fn((_peerId: PeerId, endpoint: { host: string; port: number }) => {
        lastRegistered = endpoint;
        dialedEndpoints.push(endpoint);
      }),
      createConnection: vi.fn((config: { remotePeerId: PeerId; isInitiator: boolean }) => {
        const conn = new PeerConnection(config);
        conn.on('error', () => {});
        activeConn = conn;
        if (lastRegistered?.host === 'old.seller.example') {
          releaseOldDial = () => conn.setState(ConnectionState.Open);
        } else {
          queueMicrotask(() => conn.setState(ConnectionState.Open));
        }
        return conn;
      }),
    } as unknown as ConnectionManager;

    const oldPeer: PeerInfo = {
      peerId: sellerIdentity.peerId,
      lastSeen: 1_000,
      providers: ['openai'],
      publicAddress: 'old.seller.example:6882',
    };
    const newPeer: PeerInfo = {
      ...oldPeer,
      lastSeen: 2_000,
      publicAddress: 'new.seller.example:6882',
    };

    // 1. Caller A + Waiter C dialing old.example follow Caller B when publicAddress rotates mid-dial.
    const callerA = getOrOpenOutboundConnection(manager, oldPeer, caps, () => {});
    await vi.waitFor(() => {
      expect(releaseOldDial).toBeDefined();
    });
    const waiterC = getOrOpenOutboundConnection(manager, oldPeer, caps, () => {});
    const callerB = getOrOpenOutboundConnection(manager, newPeer, caps, () => {});
    const [connA, connB, connC] = await Promise.all([callerA, callerB, waiterC]);
    expect(connB.state).toBe(ConnectionState.Open);
    expect(connA).toBe(connB);
    expect(connC).toBe(connB);
    connB.close();

    // 2. A stale caller with a different publicAddress cannot clobber a fresher in-flight dial.
    activeConn = undefined;
    dialedEndpoints.length = 0;
    releaseOldDial = undefined;
    const freshPeer: PeerInfo = { ...oldPeer, lastSeen: 3_000, publicAddress: 'old.seller.example:6882' };
    const stalePeer: PeerInfo = { ...oldPeer, lastSeen: 1_500, publicAddress: 'stale.seller.example:6882' };
    const freshDial = getOrOpenOutboundConnection(manager, freshPeer, caps, () => {});
    await vi.waitFor(() => {
      expect(releaseOldDial).toBeDefined();
    });
    const staleDial = getOrOpenOutboundConnection(manager, stalePeer, caps, () => {});
    releaseOldDial!();
    const [freshConn, staleConn] = await Promise.all([freshDial, staleDial]);
    expect(freshConn.state).toBe(ConnectionState.Open);
    expect(staleConn).toBe(freshConn);
    expect(dialedEndpoints).toEqual([{ host: 'old.seller.example', port: 6882 }]);
    freshConn.close();

    // 3. Equal-lastSeen concurrent different-publicAddress dials mid-connect
    //    must converge onto the single winning replacement without ping-pong livelock.
    activeConn = undefined;
    dialedEndpoints.length = 0;
    releaseOldDial = undefined;
    const sameTsPeerA: PeerInfo = { ...oldPeer, lastSeen: 4_000, publicAddress: 'old.seller.example:6882' };
    const sameTsPeerB: PeerInfo = { ...oldPeer, lastSeen: 4_000, publicAddress: 'new.seller.example:6882' };
    const sameTsA = getOrOpenOutboundConnection(manager, sameTsPeerA, caps, () => {});
    await vi.waitFor(() => {
      expect(releaseOldDial).toBeDefined();
    });
    const sameTsWaiter = getOrOpenOutboundConnection(manager, sameTsPeerA, caps, () => {});
    const sameTsB = getOrOpenOutboundConnection(manager, sameTsPeerB, caps, () => {});
    const [sameConnA, sameConnB, sameConnWaiter] = await Promise.all([sameTsA, sameTsB, sameTsWaiter]);
    expect(sameConnB.state).toBe(ConnectionState.Open);
    expect(sameConnA).toBe(sameConnB);
    expect(sameConnWaiter).toBe(sameConnB);
    // A delayed equal-lastSeen caller for old.seller.example reuses sameConnB instead of oscillating back.
    const delayedSameTsA = await getOrOpenOutboundConnection(manager, sameTsPeerA, caps, () => {});
    expect(delayedSameTsA).toBe(sameConnB);
    expect(dialedEndpoints).toEqual([
      { host: 'old.seller.example', port: 6882 },
      { host: 'new.seller.example', port: 6882 },
    ]);
    sameConnB.close();
  });
});
