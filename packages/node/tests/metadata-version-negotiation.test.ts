import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectionManager, parseMetadataVersionHeader } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { HttpMetadataResolver } from '../src/discovery/http-metadata-resolver.js';
import { METADATA_VERSION } from '../src/discovery/peer-metadata.js';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { PeerAnnouncer, type AnnouncerConfig } from '../src/discovery/announcer.js';
import { SERVED_METADATA_VERSIONS, encodeMetadataForSigning, negotiateMetadataVersion } from '../src/discovery/metadata-codec.js';
import { bytesToHex, hexToBytes, verifySignature } from '../src/p2p/identity.js';
import { toPeerId } from '../src/types/peer.js';

const sellerIdentity = identityFromPrivateKeyHex('33'.repeat(32));
const managers: ConnectionManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.closeAll();
    await manager.stopListening();
  }
});

async function listen(seen: Array<number | undefined>): Promise<number> {
  const manager = new ConnectionManager();
  managers.push(manager);
  manager.setLocalIdentity(sellerIdentity);
  manager.setMetadataProvider((requestedVersion) => {
    seen.push(requestedVersion);
    return { version: requestedVersion ?? 12 };
  });
  await manager.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });
  return manager.getListeningPort()!;
}

function send(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write(request));
    let received = '';
    socket.on('data', (chunk) => { received += chunk.toString(); });
    socket.on('close', () => resolve(received));
    socket.on('error', reject);
  });
}

describe('metadata version negotiation', () => {
  it('reads the requested version from the request header, case-insensitively', () => {
    expect(parseMetadataVersionHeader(Buffer.from('Host: x\r\nX-Antseed-Metadata-Version: 13\r\n\r\n'))).toBe(13);
    expect(parseMetadataVersionHeader(Buffer.from('Host: x\r\n\r\nx-antseed-metadata-version: 13\r\n'))).toBeUndefined();
    expect(parseMetadataVersionHeader(Buffer.from('x-antseed-metadata-version: thirteen\r\n\r\n'))).toBeUndefined();
    expect(parseMetadataVersionHeader(Buffer.from('\r\n'))).toBeUndefined();
  });

  it('passes the header to the metadata provider, and nothing for legacy buyers', async () => {
    const seen: Array<number | undefined> = [];
    const port = await listen(seen);
    expect(await send(port, 'GET /metadata HTTP/1.1\r\nHost: localhost\r\n\r\n')).toContain('{"version":12}');
    expect(await send(port, 'GET /metadata HTTP/1.1\r\nHost: localhost\r\nx-antseed-metadata-version: 13\r\n\r\n')).toContain('{"version":13}');
    expect(seen).toEqual([undefined, 13]);
  });

  it('waits for headers split across packets', async () => {
    const seen: Array<number | undefined> = [];
    const port = await listen(seen);
    const response = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.write('GET /metadata HTTP/1.1\r\nHost: localhost\r\n');
        setTimeout(() => socket.write('x-antseed-metadata-version: 13\r\n\r\n'), 20);
      });
      let received = '';
      socket.on('data', (chunk) => { received += chunk.toString(); });
      socket.on('close', () => resolve(received));
      socket.on('error', reject);
    });
    expect(response).toContain('{"version":13}');
  });

  it('makes the buyer resolver ask for its newest version', async () => {
    const seen: Array<number | undefined> = [];
    const port = await listen(seen);
    await new HttpMetadataResolver({ failureCooldownMs: 0 }).resolve({ host: '127.0.0.1', port });
    expect(seen).toEqual([METADATA_VERSION]);
  });
});

describe('metadata v20 negotiation', () => {
  function sellerWithTiers(): PeerAnnouncer {
    const wallet = new Wallet('0x' + bytesToHex(randomBytes(32)));
    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const config: AnnouncerConfig = {
      identity: { peerId, privateKey: new Uint8Array(32), wallet } as unknown as AnnouncerConfig['identity'],
      dht: { announce: async () => undefined } as unknown as AnnouncerConfig['dht'],
      providers: [{ provider: 'openai', services: ['flat', 'long'], maxConcurrency: 4 }],
      region: 'us',
      pricing: new Map([['openai', {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: {
          flat: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          long: {
            inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75,
            contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5 }],
          },
        },
      }]]),
      reannounceIntervalMs: 60_000,
      signalingPort: 0,
    };
    return new PeerAnnouncer(config);
  }

  const verifies = (metadata: { peerId: string; signature: string }) => {
    const received = JSON.parse(JSON.stringify(metadata));
    return verifySignature(received.peerId, hexToBytes(received.signature), encodeMetadataForSigning(received));
  };

  it('serves and negotiates v20', () => {
    expect(METADATA_VERSION).toBe(20);
    expect(SERVED_METADATA_VERSIONS).toContain(20);
    expect(negotiateMetadataVersion(20)).toBe(20);
    expect(negotiateMetadataVersion(21)).toBe(20);
    expect(negotiateMetadataVersion(19)).toBe(19);
  });

  it('answers header 20 with the extended service, 19 and no header without it', async () => {
    const announcer = sellerWithTiers();
    await announcer.refreshMetadata();

    const v20 = announcer.getMetadataForVersion(20)!;
    expect(v20.version).toBe(20);
    expect(v20.providers[0]!.services).toEqual(['flat', 'long']);
    expect(v20.providers[0]!.servicePricing?.long?.contextTiers).toHaveLength(1);
    expect(v20.providers[0]!.servicePricing?.long?.cacheWriteUsdPerMillion).toBe(3.75);
    expect(verifies(v20)).toBe(true);

    for (const [requested, version] of [[19, 19], [undefined, 12]] as const) {
      const older = announcer.getMetadataForVersion(requested)!;
      expect(older.version).toBe(version);
      expect(older.providers[0]!.services).toEqual(['flat']);
      expect(Object.keys(older.providers[0]!.servicePricing ?? {})).toEqual(['flat']);
      expect(verifies(older)).toBe(true);
    }
  });
});
