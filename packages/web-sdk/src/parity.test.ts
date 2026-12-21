/**
 * Guards the shared-protocol wiring: @antseed/node must re-export the exact
 * same implementations the SDK uses from @antseed/protocol, and the SDK's
 * hello envelope must be accepted by the node-side verifier.
 */

import { describe, it, expect } from 'vitest';
import { Wallet } from 'ethers';
import {
  verifyUtf8,
  encodeFrame as nodeEncodeFrame,
  FrameDecoder as NodeFrameDecoder,
  decodeSpendingAuth as nodeDecodeSpendingAuth,
} from '@antseed/node/p2p';
import {
  toPeerId,
  MessageType as NodeMessageType,
  clampVideoDownloadMaxBytes as nodeClampVideoDownloadMaxBytes,
  headerValue as nodeHeaderValue,
} from '@antseed/node';
import {
  computeChannelId as nodeComputeChannelId,
  computeMetadataHash as nodeComputeMetadataHash,
  signSpendingAuth as nodeSignSpendingAuth,
  ZERO_METADATA_HASH as NODE_ZERO_METADATA_HASH,
} from '@antseed/node/payments';
import {
  NonceReplayGuard as NodeNonceReplayGuard,
  buildSdpAuthEnvelope as nodeBuildSdpAuthEnvelope,
  verifyConnectionAuthEnvelope as nodeVerifyConnectionAuthEnvelope,
  verifySdpAuthEnvelope as nodeVerifySdpAuthEnvelope,
} from '../../node/src/p2p/connection-auth.js';
import {
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  MessageType,
  FrameDecoder,
  NonceReplayGuard,
  encodeFrame,
  parseSignalingRefusal,
  decodeSpendingAuth,
  computeChannelId,
  computeMetadataHash,
  signSpendingAuth,
  ZERO_METADATA_HASH,
  buildConnectionAuthPayload,
  clampVideoDownloadMaxBytes,
  headerValue,
} from '@antseed/protocol';
import { buildHelloEnvelope, buildSdpAuthEnvelope, verifySdpAuthEnvelope } from './identity.js';

const wallet = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

describe('shared protocol wiring', () => {
  it('node re-exports the identical implementations', () => {
    expect(nodeEncodeFrame).toBe(encodeFrame);
    expect(NodeFrameDecoder).toBe(FrameDecoder);
    expect(nodeDecodeSpendingAuth).toBe(decodeSpendingAuth);
    expect(NodeMessageType).toBe(MessageType);
    expect(nodeComputeChannelId).toBe(computeChannelId);
    expect(nodeComputeMetadataHash).toBe(computeMetadataHash);
    expect(nodeSignSpendingAuth).toBe(signSpendingAuth);
    expect(NODE_ZERO_METADATA_HASH).toBe(ZERO_METADATA_HASH);
    expect(nodeHeaderValue).toBe(headerValue);
    expect(nodeClampVideoDownloadMaxBytes).toBe(clampVideoDownloadMaxBytes);
    expect(NodeNonceReplayGuard).toBe(NonceReplayGuard);
    expect(parseSignalingRefusal({ type: 'refused', reason: 'x'.repeat(300) })).toEqual({
      reason: 'x'.repeat(256),
    });
    expect(parseSignalingRefusal({ type: 'refused', reason: '' })).toEqual({ reason: '' });
    expect(parseSignalingRefusal({ type: 'refused', reason: 42 })).toEqual({ reason: undefined });
    expect(parseSignalingRefusal({ type: 'sdp', sdp: 'v=0' })).toBeNull();
    expect(parseSignalingRefusal(null)).toBeNull();
  });
});

describe('hello and sdp auth envelopes', () => {
  it('v1 hello envelope is accepted by the node-side verifier', async () => {
    const envelope = await buildHelloEnvelope(wallet);
    expect(envelope.peerId).toBe(wallet.address.slice(2).toLowerCase());
    expect(envelope.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(envelope.sig).toMatch(/^[0-9a-f]{130}$/);
    const payload = buildConnectionAuthPayload('hello', envelope.peerId, envelope.ts, envelope.nonce);
    expect(verifyUtf8(toPeerId(envelope.peerId), payload, envelope.sig)).toBe(true);
  });

  it('v2 capability-bound hello envelope is accepted by the node-side verifier', async () => {
    const capabilities = [CONNECTION_CAPABILITY_SIGNED_SDP_V1];
    const envelope = await buildHelloEnvelope(wallet, capabilities);
    expect(envelope.v).toBe(2);
    expect(nodeVerifyConnectionAuthEnvelope({
      type: 'hello',
      auth: envelope,
      wireCapabilities: capabilities,
    }).ok).toBe(true);
    expect(nodeVerifyConnectionAuthEnvelope({
      type: 'hello',
      auth: envelope,
      wireCapabilities: [],
    }).ok).toBe(false);
  });

  it('sdp auth envelopes interoperate bidirectionally with @antseed/node', async () => {
    const sdp = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
    const browserOffer = await buildSdpAuthEnvelope(wallet, 'offer', sdp);
    expect(nodeVerifySdpAuthEnvelope({
      auth: browserOffer,
      expectedPeerId: toPeerId(browserOffer.peerId),
      descriptionType: 'offer',
      sdp,
    }).ok).toBe(true);

    const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
    const nodeAnswer = nodeBuildSdpAuthEnvelope(peerId, wallet, 'answer', sdp);
    expect((await verifySdpAuthEnvelope({
      auth: nodeAnswer,
      expectedPeerId: peerId,
      descriptionType: 'answer',
      sdp,
    })).ok).toBe(true);
  });
});
