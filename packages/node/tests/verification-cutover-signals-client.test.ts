import { describe, expect, it, vi } from 'vitest';
import { Interface, type AbstractProvider } from 'ethers';
import { VerificationCutoverSignalsClient } from '../src/payments/evm/verification-cutover-signals-client.js';

const REGISTRY = `0x${'11'.repeat(20)}`;
const V1_POLICY = `0x${'22'.repeat(20)}`;
const IFACE = new Interface(['function isPolicyRegistered(address policy) view returns (bool)']);

/** A chain without Multicall3 whose points policy registry answers `registered()` for the V1 policy only. */
function setup(registered: () => boolean | 'fail') {
  const provider = {
    getCode: vi.fn(async () => '0x'),
    call: vi.fn(async (tx: { to: string; data: string }) => {
      const answer = registered();
      if (answer === 'fail') throw new Error('rpc down');
      expect(tx.to.toLowerCase()).toBe(REGISTRY);
      expect(String(IFACE.decodeFunctionData('isPolicyRegistered', tx.data)[0]).toLowerCase()).toBe(V1_POLICY);
      return IFACE.encodeFunctionResult('isPolicyRegistered', [answer]);
    }),
  } as unknown as AbstractProvider;
  const v1 = { readServiceVerdicts: vi.fn(async () => new Map([[7, { diff: ['v1-diff'], same: [] }]])) };
  const v2 = { readServiceVerdicts: vi.fn(async () => new Map([[7, { diff: ['v2-diff'], same: [] }]])) };
  const client = new VerificationCutoverSignalsClient(provider, v1, v2, { pointsPolicyRegistry: REGISTRY, v1PointsPolicy: V1_POLICY });
  return { client, v1, v2 };
}

describe('VerificationCutoverSignalsClient', () => {
  const queries = [{ agentId: 7, services: ['v1-diff', 'v2-diff'] }];

  it('keeps live V1 DIFFs while the V1 points policy is registered, and reads V2 once it is swapped out', async () => {
    let registered = true;
    const { client, v2 } = setup(() => registered);
    expect((await client.readServiceVerdicts(queries)).get(7)?.diff).toEqual(['v1-diff']);
    expect(v2.readServiceVerdicts).not.toHaveBeenCalled();
    registered = false;
    expect((await client.readServiceVerdicts(queries)).get(7)?.diff).toEqual(['v2-diff']);
  });

  it('throws when the registration cannot be read, so the node keeps its last good answer', async () => {
    const { client, v1, v2 } = setup(() => 'fail');
    await expect(client.readServiceVerdicts(queries)).rejects.toThrow(/isPolicyRegistered read failed/);
    expect(v1.readServiceVerdicts).not.toHaveBeenCalled();
    expect(v2.readServiceVerdicts).not.toHaveBeenCalled();
  });
});
