import { describe, expect, it, vi } from 'vitest';
import { AntseedNode } from '../src/node.js';
import { ConnectionState } from '../src/types/connection.js';
import {
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
  SWEEP_EIP1271_CAPABILITY,
  type SweepRequestPayload,
} from '../src/types/protocol.js';
import { toPeerId } from '../src/types/peer.js';

function makePayload(sigBytes = 65): SweepRequestPayload {
  return {
    version: 1,
    evmChainId: 31337,
    relayAddress: '0x' + '8a'.repeat(20),
    from: '0x' + '11'.repeat(20),
    amount: '5000000',
    validAfter: 0,
    validBefore: 2_000_000_000,
    nonce: '0x' + 'aa'.repeat(32),
    sig3009: '0x' + 'ab'.repeat(sigBytes),
  };
}

describe('AntseedNode sweep broadcast capabilities', () => {
  it('only sends sweep requests to connected peers that advertise sweep relaying', () => {
    const relayPeer = toPeerId('a'.repeat(40));
    const nonRelayPeer = toPeerId('b'.repeat(40));
    const node = new AntseedNode({ role: 'buyer' });
    const sendSweepRequest = vi.fn();

    const connections = new Map([
      [relayPeer, { state: ConnectionState.Open }],
      [nonRelayPeer, { state: ConnectionState.Open }],
    ]);

    (node as unknown as {
      _connectionManager: { getConnection: (peerId: string) => { state: ConnectionState } | undefined };
      _muxes: Map<string, unknown>;
      _peerCapabilities: Map<string, Set<string>>;
      _getOrCreateSweepMux: () => { sendSweepRequest: typeof sendSweepRequest };
    })._connectionManager = {
      getConnection: (peerId: string) => connections.get(peerId),
    };
    (node as unknown as { _muxes: Map<string, unknown> })._muxes = new Map([
      [relayPeer, {}],
      [nonRelayPeer, {}],
    ]);
    (node as unknown as { _peerCapabilities: Map<string, Set<string>> })._peerCapabilities = new Map([
      [relayPeer, new Set([CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1])],
      [nonRelayPeer, new Set()],
    ]);
    (node as unknown as {
      _getOrCreateSweepMux: () => { sendSweepRequest: typeof sendSweepRequest };
    })._getOrCreateSweepMux = () => ({ sendSweepRequest });

    expect(node.broadcastSweepRequest(makePayload())).toBe(1);
    expect(sendSweepRequest).toHaveBeenCalledTimes(1);
  });

  it('only broadcasts EIP-1271 sweeps (requireEip1271 or non-65B sig) to peers advertising SWEEP_EIP1271_CAPABILITY', () => {
    const eip1271Peer = toPeerId('a'.repeat(40));
    const legacyRelayPeer = toPeerId('b'.repeat(40));
    const node = new AntseedNode({ role: 'buyer' });
    const sentPeers: string[] = [];

    const internals = node as unknown as NodeInternals;
    internals._connectionManager = {
      getConnection: () => ({ state: ConnectionState.Open }),
    };
    internals._muxes = new Map([
      [eip1271Peer, {}],
      [legacyRelayPeer, {}],
    ]);
    internals._peerCapabilities = new Map([
      [eip1271Peer, new Set([CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1, SWEEP_EIP1271_CAPABILITY])],
      [legacyRelayPeer, new Set([CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1])],
    ]);
    internals._getOrCreateSweepMux = (peerId: string) => ({
      sendSweepRequest: () => { sentPeers.push(peerId); },
    });

    // 65-byte wrapped sig with explicit requireEip1271
    expect(node.broadcastSweepRequest(makePayload(65), { requireEip1271: true })).toBe(1);
    expect(sentPeers).toEqual([eip1271Peer]);

    // 72-byte wrapped sig automatically requires SWEEP_EIP1271_CAPABILITY even without opts
    sentPeers.length = 0;
    expect(node.broadcastSweepRequest(makePayload(72))).toBe(1);
    expect(sentPeers).toEqual([eip1271Peer]);
  });
});

type NodeInternals = {
  _connectionManager: { getConnection: (peerId: string) => { state: ConnectionState } | undefined };
  _muxes: Map<string, unknown>;
  _peerCapabilities: Map<string, Set<string>>;
  _getOrCreateSweepMux: (peerId: string) => { sendSweepRequest: (payload: SweepRequestPayload) => void };
};

/** Wire up a buyer node with mocked relayer peers. `behavior` maps peerId to
 *  what the peer does when offered a sweep: a receipt status (sent async),
 *  or 'silent' to never respond. Returns the per-peer offer log. */
function makeDispatchNode(
  peers: Array<{
    peerId: string;
    behavior: 'submitted' | 'confirmed' | 'rejected' | 'silent' | 'submitted-then-failed' | 'submitted-then-failed-later';
    capable?: boolean;
    capabilities?: string[];
  }>,
): { node: AntseedNode; offers: string[] } {
  const node = new AntseedNode({ role: 'buyer' });
  const offers: string[] = [];
  const internals = node as unknown as NodeInternals;

  internals._connectionManager = {
    getConnection: () => ({ state: ConnectionState.Open }),
  };
  internals._muxes = new Map(peers.map((p) => [p.peerId, {}]));
  internals._peerCapabilities = new Map(peers.map((p) => [
    p.peerId,
    new Set(p.capabilities ?? (p.capable === false ? [] : [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1])),
  ]));
  internals._getOrCreateSweepMux = (peerId: string) => ({
    sendSweepRequest: (payload: SweepRequestPayload) => {
      offers.push(peerId);
      const behavior = peers.find((p) => p.peerId === peerId)?.behavior;
      if (behavior === 'silent' || behavior === undefined) return;
      setTimeout(() => {
        if (behavior === 'submitted-then-failed-later') {
          // The send is refused a moment after the relayer accepted (e.g. no ETH for gas).
          node.emit('sweep:receipt', { peerId, payload: { version: 1, authNonce: payload.nonce, status: 'submitted' } });
          setTimeout(() => {
            node.emit('sweep:receipt', { peerId, payload: { version: 1, authNonce: payload.nonce, status: 'rejected', reason: 'submission failed' } });
          }, 20);
          return;
        }
        if (behavior === 'submitted-then-failed') {
          // Both receipts in one read: emitted back to back, before dispatch resumes.
          node.emit('sweep:receipt', { peerId, payload: { version: 1, authNonce: payload.nonce, status: 'submitted' } });
          node.emit('sweep:receipt', { peerId, payload: { version: 1, authNonce: payload.nonce, status: 'rejected', reason: 'submission failed' } });
          return;
        }
        node.emit('sweep:receipt', {
          peerId,
          payload: { version: 1, authNonce: payload.nonce, status: behavior },
        });
      }, 5);
    },
  });
  return { node, offers };
}

describe('AntseedNode sequential sweep dispatch', () => {
  it('stops offering once a relayer reports submitted', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999); // keep candidate order stable
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: a, behavior: 'submitted' },
      { peerId: b, behavior: 'submitted' },
    ]);

    const result = await node.dispatchSweepRequest(makePayload(), { perPeerTimeoutMs: 200, submitFailureGraceMs: 20 });
    expect(result).toEqual({ offered: 1, accepted: true });
    expect(offers).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it('passes the offer to the next relayer on rejection', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: a, behavior: 'rejected' },
      { peerId: b, behavior: 'confirmed' },
    ]);

    const result = await node.dispatchSweepRequest(makePayload(), { perPeerTimeoutMs: 200 });
    expect(result).toEqual({ offered: 2, accepted: true });
    expect(offers).toEqual([a, b]);
    vi.restoreAllMocks();
  });

  it('moves on after a silent relayer times out', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: a, behavior: 'silent' },
      { peerId: b, behavior: 'submitted' },
    ]);

    const result = await node.dispatchSweepRequest(makePayload(), { perPeerTimeoutMs: 50, submitFailureGraceMs: 20 });
    expect(result).toEqual({ offered: 2, accepted: true });
    expect(offers).toEqual([a, b]);
    vi.restoreAllMocks();
  });

  it('offers sweeps last to a relayer that accepted one and then failed to submit it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: a, behavior: 'submitted' },
      { peerId: b, behavior: 'submitted' },
    ]);

    const first = makePayload();
    expect(await node.dispatchSweepRequest(first, { perPeerTimeoutMs: 200, submitFailureGraceMs: 20 })).toEqual({ offered: 1, accepted: true });
    node.emit('sweep:receipt', { peerId: a, payload: { version: 1, authNonce: first.nonce, status: 'rejected', reason: 'submission failed' } });

    const second = { ...makePayload(), nonce: '0x' + 'bb'.repeat(32) };
    expect(await node.dispatchSweepRequest(second, { perPeerTimeoutMs: 200, submitFailureGraceMs: 20 })).toEqual({ offered: 1, accepted: true });
    expect(offers).toEqual([a, b]);
    vi.restoreAllMocks();
  });

  it('gives the sweep to the next relayer when a failure arrives together with the acceptance', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: a, behavior: 'submitted-then-failed' },
      { peerId: b, behavior: 'submitted' },
    ]);

    const opts = { perPeerTimeoutMs: 200, submitFailureGraceMs: 20 };
    expect(await node.dispatchSweepRequest(makePayload(), opts)).toEqual({ offered: 2, accepted: true });
    // a failed after accepting, so the next sweep goes to b first.
    expect(await node.dispatchSweepRequest({ ...makePayload(), nonce: '0x' + 'cc'.repeat(32) }, opts)).toEqual({ offered: 1, accepted: true });
    expect(offers).toEqual([a, b, b]);
    vi.restoreAllMocks();
  });

  it('gives the sweep to the next relayer when one fails moments after accepting it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: a, behavior: 'submitted-then-failed-later' },
      { peerId: b, behavior: 'confirmed' },
    ]);

    expect(await node.dispatchSweepRequest(makePayload(), { perPeerTimeoutMs: 200, submitFailureGraceMs: 500 })).toEqual({ offered: 2, accepted: true });
    expect(offers).toEqual([a, b]);
    vi.restoreAllMocks();
  });

  it('reports no acceptance when every relayer accepts and then fails', async () => {
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node } = makeDispatchNode([
      { peerId: a, behavior: 'submitted-then-failed-later' },
      { peerId: b, behavior: 'submitted-then-failed' },
    ]);

    expect(await node.dispatchSweepRequest(makePayload(), { perPeerTimeoutMs: 200, submitFailureGraceMs: 500 })).toEqual({ offered: 2, accepted: false });
  });

  it('reports no acceptance when every relayer declines', async () => {
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node } = makeDispatchNode([
      { peerId: a, behavior: 'rejected' },
      { peerId: b, behavior: 'rejected' },
    ]);

    const result = await node.dispatchSweepRequest(makePayload(), { perPeerTimeoutMs: 200 });
    expect(result).toEqual({ offered: 2, accepted: false });
  });

  it('never offers to peers without the relay capability', async () => {
    const a = toPeerId('a'.repeat(40));
    const b = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: a, behavior: 'rejected', capable: false },
      { peerId: b, behavior: 'submitted' },
    ]);

    const result = await node.dispatchSweepRequest(makePayload(), { perPeerTimeoutMs: 200, submitFailureGraceMs: 20 });
    expect(result).toEqual({ offered: 1, accepted: true });
    expect(offers).toEqual([b]);
  });

  it('does not offer an authorization that is about to expire', async () => {
    const a = toPeerId('a'.repeat(40));
    const { node, offers } = makeDispatchNode([{ peerId: a, behavior: 'submitted' }]);

    const payload = { ...makePayload(), validBefore: Math.floor(Date.now() / 1000) + 5 };
    const result = await node.dispatchSweepRequest(payload, { perPeerTimeoutMs: 200 });
    expect(result).toEqual({ offered: 0, accepted: false });
    expect(offers).toHaveLength(0);
  });

  it('never offers EIP-1271 sweeps to legacy relayers lacking SWEEP_EIP1271_CAPABILITY', async () => {
    const legacy = toPeerId('a'.repeat(40));
    const upgraded = toPeerId('b'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: legacy, behavior: 'submitted', capabilities: [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1] },
      { peerId: upgraded, behavior: 'confirmed', capabilities: [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1, SWEEP_EIP1271_CAPABILITY] },
    ]);

    const res65 = await node.dispatchSweepRequest(makePayload(65), { perPeerTimeoutMs: 200, requireEip1271: true });
    expect(res65).toEqual({ offered: 1, accepted: true });
    expect(offers).toEqual([upgraded]);

    offers.length = 0;
    const res72 = await node.dispatchSweepRequest(makePayload(72), { perPeerTimeoutMs: 200 });
    expect(res72).toEqual({ offered: 1, accepted: true });
    expect(offers).toEqual([upgraded]);
  });

  it('returns offered=0 when EIP-1271 sweep has only legacy relayers connected', async () => {
    const legacy = toPeerId('a'.repeat(40));
    const { node, offers } = makeDispatchNode([
      { peerId: legacy, behavior: 'submitted', capabilities: [CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1] },
    ]);

    expect(await node.dispatchSweepRequest(makePayload(65), { perPeerTimeoutMs: 200, requireEip1271: true }))
      .toEqual({ offered: 0, accepted: false });
    expect(await node.dispatchSweepRequest(makePayload(72), { perPeerTimeoutMs: 200 }))
      .toEqual({ offered: 0, accepted: false });
    expect(offers).toEqual([]);
  });
});
