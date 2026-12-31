import { describe, expect, it } from 'vitest';
import { AntseedNode } from '../src/node.js';
import { encodeMetadataForSigning } from '../src/discovery/metadata-codec.js';
import { validateMetadata } from '../src/discovery/metadata-validator.js';
import { METADATA_VERSION, SERVICE_UNIT_BILLING_METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';
import { bytesToHex, hexToBytes, identityFromPrivateKeyHex, signData, verifySignature } from '../src/p2p/identity.js';
import { parsePeerAddress } from '../src/p2p/outbound-connection.js';

function buildMetadata(overrides?: Partial<PeerMetadata>): PeerMetadata {
  return {
    peerId: 'a'.repeat(40) as any,
    version: METADATA_VERSION,
    providers: [
      {
        provider: 'openai',
        services: ['kimi-2.5-social'],
        defaultPricing: {
          inputUsdPerMillion: 2,
          outputUsdPerMillion: 8,
        },
        maxConcurrency: 10,
        currentLoad: 0,
      },
    ],
    region: 'test',
    timestamp: Date.now(),
    signature: 'b'.repeat(130),
    ...overrides,
  };
}

describe('AntseedNode publicAddress override', () => {
  it('removes decorative icons from discovered peer display names', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({ displayName: '▲ Example Seller ✅ 🌐' }),
    });

    expect(peer.displayName).toBe('Example Seller');
  });

  it('prefers metadata publicAddress over the DHT source host and retains discoveryAddress fallback', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '34.27.100.162:6882' }),
    });

    expect(peer.publicAddress).toBe('34.27.100.162:6882');
    expect(peer.discoveryAddress).toBe('34.134.97.133:6882');
  });

  it('falls back to the DHT source host when metadata publicAddress is absent', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata(),
    });

    expect(peer.publicAddress).toBe('34.134.97.133:6882');
    expect(peer.discoveryAddress).toBeUndefined();
  });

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
      '::1:8377',
      '[fc00::1]:6882',
      '[::ffff:127.0.0.1]:8377',
      '::ffff:127.0.0.1:8377',
      'localhost:8377',
    ];

    for (const publicAddress of blockedOverrides) {
      const peer = node['_lookupResultToPeerInfo']({
        host: '34.134.97.133',
        port: 6882,
        metadata: buildMetadata({ publicAddress }),
      });
      expect(peer.publicAddress, publicAddress).toBe('34.134.97.133:6882');
    }
  });

  it('still blocks private metadata publicAddress on public DHT even when allowPrivateIPs is set', () => {
    const node = new AntseedNode({ role: 'buyer', allowPrivateIPs: true });
    const peer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '169.254.169.254:80' }),
    });
    expect(peer.publicAddress).toBe('34.134.97.133:6882');
  });

  it('drops publicAddress when both metadata and DHT host are private by default', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peer = node['_lookupResultToPeerInfo']({
      host: '127.0.0.1',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '127.0.0.1:8377' }),
    });
    expect(peer.publicAddress).toBeUndefined();
  });

  it('allows private addresses when explicitly opted in or in isolated local DHT mode', () => {
    const explicit = new AntseedNode({ role: 'buyer', allowPrivateAddresses: true });
    const explicitPeer = explicit['_lookupResultToPeerInfo']({
      host: '127.0.0.1',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '127.0.0.1:8377' }),
    });
    expect(explicitPeer.publicAddress).toBe('127.0.0.1:8377');

    const isolated = new AntseedNode({ role: 'buyer', allowPrivateIPs: true, noOfficialBootstrap: true });
    const isolatedPeer = isolated['_lookupResultToPeerInfo']({
      host: '127.0.0.1',
      port: 6882,
      metadata: buildMetadata(),
    });
    expect(isolatedPeer.publicAddress).toBe('127.0.0.1:6882');
  });

  it('keeps legacy unbracketed IPv6 signed announcements valid and canonicalizes endpoints for dialing', () => {
    const seller = identityFromPrivateKeyHex('11'.repeat(32));
    const unsigned = buildMetadata({
      peerId: seller.peerId,
      publicAddress: '2001:4860:4860::1:8377',
    });
    const signed: PeerMetadata = {
      ...unsigned,
      signature: bytesToHex(signData(seller.wallet, encodeMetadataForSigning(unsigned))),
    };

    expect(validateMetadata(signed)).toEqual([]);
    expect(verifySignature(seller.peerId, hexToBytes(signed.signature), encodeMetadataForSigning(signed))).toBe(true);

    const node = new AntseedNode({ role: 'buyer' });
    const legacyPeer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: signed,
    });
    expect(legacyPeer.publicAddress).toBe('[2001:4860:4860::1]:8377');
    expect(parsePeerAddress(legacyPeer.publicAddress!)).toEqual({ host: '2001:4860:4860::1', port: 8377 });

    const bracketedPeer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({ publicAddress: '[2001:4860:4860::1]:8377' }),
    });
    expect(bracketedPeer.publicAddress).toBe('[2001:4860:4860::1]:8377');
    expect(parsePeerAddress(bracketedPeer.publicAddress!)).toEqual({ host: '2001:4860:4860::1', port: 8377 });

    const v6DhtPeer = node['_lookupResultToPeerInfo']({
      host: '2001:4860:4860::8888',
      port: 14532,
      metadata: buildMetadata(),
    });
    expect(v6DhtPeer.publicAddress).toBe('[2001:4860:4860::8888]:14532');
    expect(parsePeerAddress(v6DhtPeer.publicAddress!)).toEqual({ host: '2001:4860:4860::8888', port: 14532 });
  });

  it('maps service unit billing models only when v11 metadata includes them', () => {
    const node = new AntseedNode({ role: 'buyer' });
    const v10Peer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({
        providers: [
          {
            provider: 'openai',
            services: ['gpt-image-1'],
            defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
            serviceApiProtocols: { 'gpt-image-1': ['openai-images'] },
            maxConcurrency: 10,
            currentLoad: 0,
          },
        ],
      }),
    });
    const v11Peer = node['_lookupResultToPeerInfo']({
      host: '34.134.97.133',
      port: 6882,
      metadata: buildMetadata({
        version: SERVICE_UNIT_BILLING_METADATA_VERSION,
        providers: [
          {
            provider: 'openai',
            services: ['gpt-image-1'],
            defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
            serviceApiProtocols: { 'gpt-image-1': ['openai-images'] },
            serviceUnitBillingModels: {
              'gpt-image-1': {
                'openai-images': {
                  version: 1,
                  components: [{ unit: 'output_images', priceUsd: 0.04 }],
                },
              },
            },
            maxConcurrency: 10,
            currentLoad: 0,
          },
        ],
      }),
    });

    expect(v10Peer.providerServiceUnitBillingModels).toBeUndefined();
    expect(v11Peer.providerServiceUnitBillingModels?.openai?.services['gpt-image-1']?.['openai-images']).toEqual({
      version: 1,
      components: [{ unit: 'output_images', priceUsd: 0.04 }],
    });
  });
});
