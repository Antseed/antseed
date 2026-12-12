import { Interface, Wallet, getAddress, id } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVITY_PROBE_TAG,
  ACTIVITY_QUORUM_AUDITS_ABI,
  ACTIVITY_STATE_AUDITS_ABI,
  ACTIVITY_STATE_RULE,
  ACTIVITY_STORE_ABI,
  ACTIVITY_VERDICT,
  ActivityAuditsClient,
  activityProbeMessageHash,
  decodeProbeProof,
  encodeProbeProof,
  isValidActivityEvidenceUri,
  observationArgs,
  stagedSubmissionId,
} from '../src/payments/evm/activity-audits-client.js';
import { VERIFICATION_RESULTS_ABI, VerificationResultsClient } from '../src/payments/evm/verification-results-client.js';
import { VerifierClient } from '../src/payments/evm/verifier-client.js';
import { UsageAccountingClient } from '../src/payments/evm/usage-accounting-client.js';
import { DepositsClient } from '../src/payments/evm/deposits-client.js';

const STORE = '0x' + '10'.repeat(20);
const STATE = '0x' + '20'.repeat(20);
const QUORUM = '0x' + '30'.repeat(20);
const RESULTS = '0x' + '40'.repeat(20);
const AUDITOR = '0x' + '44'.repeat(20);
const SERVICE_ID = id('example-model');
const CHANNEL_ID = '0x' + 'ab'.repeat(32);

type Answers = Record<string, Record<string, (args: unknown[]) => unknown[]>>;

/** Answers eth_call for every activity contract and the results layer from `answers[address][method]`. */
function stubProvider(client: { withProvider(provider: never): unknown }, answers: Answers, extraAbi: readonly string[] = []) {
  const ifaces = [ACTIVITY_STORE_ABI, ACTIVITY_STATE_AUDITS_ABI, ACTIVITY_QUORUM_AUDITS_ABI, VERIFICATION_RESULTS_ABI, extraAbi]
    .map((abi) => new Interface(abi));
  const calls: Array<{ to: string; method: string; args: unknown[] }> = [];
  const call = vi.fn(async (tx: { to: string; data: string }) => {
    const to = tx.to.toLowerCase();
    for (const iface of ifaces) {
      const parsed = iface.parseTransaction({ data: tx.data });
      const answer = parsed && answers[to]?.[parsed.name];
      if (!parsed || !answer) continue;
      calls.push({ to, method: parsed.name, args: [...parsed.args] });
      return iface.encodeFunctionResult(parsed.fragment, answer([...parsed.args]));
    }
    throw new Error(`unexpected call to ${to}`);
  });
  const provider = {
    call,
    resolveName: async (name: string) => name,
    getNetwork: async () => ({ chainId: 8453n }),
    provider: undefined as unknown,
  };
  provider.provider = provider;
  client.withProvider(provider as never);
  return calls;
}

function client(overrides: Partial<ConstructorParameters<typeof ActivityAuditsClient>[0]> = {}) {
  return new ActivityAuditsClient({
    rpcUrl: 'http://127.0.0.1:1',
    storeAddress: STORE,
    stateAuditsAddress: STATE,
    quorumAuditsAddress: QUORUM,
    ...overrides,
  });
}

describe('activity probe proofs', () => {
  it('uses the contract tag', () => {
    expect(ACTIVITY_PROBE_TAG).toBe('0x4c532eac2034d80840ce88e2496c6bc6cbc47f2f3308d5129761dbff1fbe1217');
  });

  it('hashes the probe message as the contract does', () => {
    // keccak256(abi.encode(PROBE_TAG, 8453, quorum, 12, auditor, 7, channelId)), computed with cast.
    expect(activityProbeMessageHash({
      chainId: 8453,
      quorumAddress: '0x' + '30'.repeat(20),
      epoch: 12,
      auditor: AUDITOR,
      agentId: 7,
      channelId: CHANNEL_ID,
    })).toBe('0x24a9c89da268e4f03091a49016b348423916528d904151a05c8da308f2dd027f');
  });

  it('round-trips a probe proof', () => {
    const signature = '0x' + '11'.repeat(65);
    expect(decodeProbeProof(encodeProbeProof(CHANNEL_ID, signature))).toEqual({ channelId: CHANNEL_ID, buyerSignature: signature });
  });
});

describe('activity evidence links', () => {
  it('accepts what the contract accepts', () => {
    expect(isValidActivityEvidenceUri('')).toBe(true);
    expect(isValidActivityEvidenceUri('ipfs://bafyexample')).toBe(true);
    expect(isValidActivityEvidenceUri('https://example.com/evidence.json')).toBe(true);
  });

  it('rejects what the contract rejects', () => {
    for (const uri of [
      'http://example.com/t',
      'ipfs://',
      'https://',
      'ipfs://with space',
      'https://example.com/<script>',
      'https://example.com/"x"',
      'javascript:alert(1)',
      `ipfs://${'a'.repeat(194)}`,
    ]) {
      expect(isValidActivityEvidenceUri(uri), uri).toBe(false);
    }
    expect(isValidActivityEvidenceUri(`ipfs://${'a'.repeat(193)}`)).toBe(true);
  });
});

describe('observationArgs', () => {
  const base = { epoch: 12n, agentId: 7n, moduleIdx: 1, serviceId: SERVICE_ID };

  it('orders a BAD observation as the contract takes it', () => {
    expect(observationArgs({
      ...base, verdict: ACTIVITY_VERDICT.BAD, evidenceHash: '0x' + '99'.repeat(32), evidenceUri: 'ipfs://bafyexample',
    })).toEqual([12n, 7n, 1, 2, SERVICE_ID, '0x' + '99'.repeat(32), 'ipfs://bafyexample', '0x']);
  });

  it('sends the probe proof only with GOOD', () => {
    const proof = encodeProbeProof(CHANNEL_ID, '0x' + '11'.repeat(65));
    expect(observationArgs({ ...base, verdict: ACTIVITY_VERDICT.GOOD, probeProof: proof }))
      .toEqual([12n, 7n, 1, 1, SERVICE_ID, '0x' + '00'.repeat(32), '', proof]);
  });

  it('rejects inputs the contract would revert on', () => {
    expect(() => observationArgs({ ...base, verdict: ACTIVITY_VERDICT.EVIDENCE })).toThrow(/GOOD or BAD/);
    expect(() => observationArgs({ ...base, verdict: ACTIVITY_VERDICT.BAD, evidenceUri: 'ipfs://x' })).toThrow(/evidence hash/);
    expect(() => observationArgs({ ...base, verdict: ACTIVITY_VERDICT.BAD, evidenceHash: '0x' + '99'.repeat(32) })).toThrow(/evidence hash/);
    expect(() => observationArgs({
      ...base, verdict: ACTIVITY_VERDICT.BAD, evidenceHash: '0x' + '99'.repeat(32), evidenceUri: 'http://x',
    })).toThrow(/Evidence link/);
    expect(() => observationArgs({ ...base, verdict: ACTIVITY_VERDICT.GOOD })).toThrow(/probe proof/);
    expect(() => observationArgs({ ...base, serviceId: '0x' + '00'.repeat(32), verdict: ACTIVITY_VERDICT.GOOD, probeProof: '0x01' }))
      .toThrow(/serviceId/);
  });

  it('rejects agent 0, module slots past 15 and malformed evidence hashes before they reach the chain', () => {
    const good = { ...base, verdict: ACTIVITY_VERDICT.GOOD, probeProof: '0x01' };
    expect(() => observationArgs({ ...good, agentId: 0n })).toThrow(/agentId/);
    expect(() => observationArgs({ ...good, moduleIdx: 16 })).toThrow(/moduleIdx/);
    expect(() => observationArgs({ ...good, moduleIdx: -1 })).toThrow(/moduleIdx/);
    expect(() => observationArgs({ ...good, moduleIdx: 1.5 })).toThrow(/moduleIdx/);
    expect(observationArgs({ ...good, moduleIdx: 15 })[2]).toBe(15);
    expect(() => observationArgs({ ...base, verdict: ACTIVITY_VERDICT.BAD, evidenceHash: '0x1234', evidenceUri: 'ipfs://bafyexample' }))
      .toThrow(/evidenceHash/);
    expect(() => observationArgs({ ...base, verdict: ACTIVITY_VERDICT.BAD, evidenceHash: 'zz'.repeat(32), evidenceUri: 'ipfs://bafyexample' }))
      .toThrow(/evidenceHash/);
  });
});

describe('results client', () => {
  const limitOf = (client: object) => (client as unknown as { _receiptWaitLimitMs: number | null })._receiptWaitLimitMs;

  it('waits for reward claim receipts as long as its own writes do', async () => {
    const activity = new ActivityAuditsClient({
      rpcUrl: 'http://127.0.0.1:1', storeAddress: STORE, quorumAuditsAddress: QUORUM, resultsAddress: RESULTS, receiptWaitLimitMs: 1_234,
    });
    expect(limitOf(await activity.resultsClient())).toBe(1_234);
    const kbf = new VerifierClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: STATE, resultsAddress: RESULTS, receiptWaitLimitMs: 4_321 });
    expect(limitOf(await kbf.resultsClient())).toBe(4_321);
    const unlimited = new VerifierClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: STATE, resultsAddress: RESULTS });
    expect(limitOf(await unlimited.resultsClient())).toBeNull();
  });
});

describe('stagedSubmissionId', () => {
  it('reads the id from the state audits contract log only', () => {
    const iface = new Interface(ACTIVITY_STATE_AUDITS_ABI);
    const subId = '0x' + '5a'.repeat(32);
    const log = iface.encodeEventLog('StateAuditStaged', [subId, 12n, 7n, 0, AUDITOR]);
    expect(stagedSubmissionId([{ address: STATE, ...log }], STATE)).toBe(subId);
    expect(stagedSubmissionId([{ address: QUORUM, ...log }], STATE)).toBeNull();
    expect(stagedSubmissionId([], STATE)).toBeNull();
  });
});

describe('ActivityAuditsClient reads', () => {
  it('decodes module configs and verdicts from the store', async () => {
    const c = client();
    const config = [1, true, 1, 3, 4, 300, 3600, true, true, 2, false, 100_000_000n, '0x' + '00'.repeat(32), QUORUM];
    const calls = stubProvider(c, {
      [STORE]: {
        moduleConfig: () => [config],
        verdictAt: () => [[2, 1, 4, 12n, 13n]],
        currentEpoch: () => [12n],
        genesis: () => [1_000n],
        epochDuration: () => [100n],
      },
    });
    await expect(c.moduleConfig(1)).resolves.toMatchObject({
      kind: 1, enabled: true, validityEpochs: 1, configVersion: 4, zeroesSellerOnBad: true, minEpochPoints: 100_000_000n,
      submitter: getAddress(QUORUM),
    });
    await expect(c.verdictAt(12, 7, 1)).resolves.toEqual({
      verdict: ACTIVITY_VERDICT.BAD, tier: 1, configVersion: 4, auditedEpoch: 12n, validUntilEpoch: 13n,
    });
    await expect(c.currentEpochWindow()).resolves.toEqual({ epoch: 12n, startedAt: 2_200, endsAt: 2_300 });
    expect(calls.find((entry) => entry.method === 'verdictAt')).toMatchObject({ to: STORE, args: [12n, 7n, 1n] });
  });

  it('reads quorum progress under the observation key', async () => {
    const c = client();
    const key = '0x' + '6b'.repeat(32);
    const calls = stubProvider(c, {
      [QUORUM]: {
        observationKey: () => [key],
        badReports: () => [2n],
        goodReports: () => [0n],
        badConfirmed: () => [true],
        goodRecorded: () => [false],
      },
    });
    await expect(c.quorumProgress(12, 7, 1)).resolves.toEqual({
      key, badReports: 2n, goodReports: 0n, badConfirmed: true, goodRecorded: false,
    });
    expect(calls.find((entry) => entry.method === 'goodReports')?.args).toEqual([key]);
  });

  it('discovers the results layer from the quorum contract and reads rewards for the quorum audit', async () => {
    const c = client();
    const calls = stubProvider(c, {
      [QUORUM]: { results: () => [RESULTS] },
      [RESULTS]: {
        pendingAuditorReward: () => [9n],
        auditorEpochCredits: () => [3n],
        epochCredits: () => [10n],
      },
    });
    await expect(c.pendingAuditorReward(AUDITOR, 8)).resolves.toBe(9n);
    await expect(c.auditCredits(AUDITOR, 8)).resolves.toEqual({ auditor: 3n, total: 10n });
    expect(calls.filter((entry) => entry.method === 'results')).toHaveLength(1);
    expect(calls.find((entry) => entry.method === 'pendingAuditorReward')).toMatchObject({
      to: RESULTS, args: [getAddress(QUORUM), getAddress(AUDITOR), 8n],
    });
  });

  it('throws a clear error when a contract is not configured', () => {
    const c = client({ stateAuditsAddress: undefined, quorumAuditsAddress: undefined });
    expect(() => c.stateAuditsAddress).toThrow(/activityStateAuditsAddress/);
    expect(() => c.quorumAuditsAddress).toThrow(/activityQuorumAuditsAddress/);
  });
});

describe('ActivityAuditsClient writes', () => {
  it('sends observations, witness chunks and finalization to their contracts', async () => {
    const c = client();
    const writerPrototype = Object.getPrototypeOf(Object.getPrototypeOf(c)) as { _execWrite: unknown };
    const spy = vi.spyOn(writerPrototype as { _execWrite(...args: unknown[]): Promise<string> }, '_execWrite')
      .mockImplementation(async function (this: { contractAddress: string }, ..._args: unknown[]) { return `0x${this.contractAddress.slice(2, 6)}`; });
    try {
      const signer = Wallet.createRandom();
      const evidence = { evidenceHash: '0x' + '99'.repeat(32), evidenceUri: 'ipfs://bafyexample' };
      await expect(c.submitObservation(signer, { epoch: 12, agentId: 7, moduleIdx: 1, verdict: ACTIVITY_VERDICT.BAD, serviceId: SERVICE_ID, ...evidence }))
        .resolves.toBe('0x3030');
      expect(spy.mock.calls[0]).toEqual([
        signer, ACTIVITY_QUORUM_AUDITS_ABI, 'submitObservation', 12n, 7n, 1, 2, SERVICE_ID, evidence.evidenceHash, evidence.evidenceUri, '0x',
      ]);

      const buyers = ['0x' + '01'.repeat(20)];
      await expect(c.addWitnessChunk(signer, ACTIVITY_STATE_RULE.CAPTIVE_BASE, '0x' + '5a'.repeat(32), buyers, [[]])).resolves.toBe('0x2020');
      expect(spy.mock.calls[1]?.[2]).toBe('addCaptiveWitnessChunk');
      await c.addWitnessChunk(signer, ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS, '0x' + '5a'.repeat(32), buyers, [[101n, 102n]]);
      expect(spy.mock.calls[2]?.[2]).toBe('addEstablishedWitnessChunk');
      await expect(c.finalizeStateAudit(signer, '0x' + '5a'.repeat(32))).resolves.toBe('0x2020');
      expect(() => c.addWitnessChunk(signer, ACTIVITY_STATE_RULE.NONE, '0x' + '5a'.repeat(32), buyers, [[]])).toThrow(/No witness/);
    } finally {
      spy.mockRestore();
    }
  });

  it('claims quorum rewards on the results layer, one transaction per epoch', async () => {
    const c = client({ resultsAddress: RESULTS });
    const writerPrototype = Object.getPrototypeOf(Object.getPrototypeOf(c)) as { _execWrite: unknown };
    const spy = vi.spyOn(writerPrototype as { _execWrite(...args: unknown[]): Promise<string> }, '_execWrite')
      .mockImplementation(async function (this: { contractAddress: string }) { return `claim:${this.contractAddress}`; });
    try {
      const signer = Wallet.createRandom();
      await expect(c.claimAuditorRewards(signer, [3, 4n])).resolves.toEqual([`claim:${getAddress(RESULTS)}`, `claim:${getAddress(RESULTS)}`]);
      expect(spy.mock.calls.map((callArgs) => callArgs.slice(2))).toEqual([
        ['claimAuditorReward', getAddress(QUORUM), 3n],
        ['claimAuditorReward', getAddress(QUORUM), 4n],
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('VerificationResultsClient', () => {
  it('passes the audit contract to every reward read', async () => {
    const results = new VerificationResultsClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: RESULTS });
    const calls = stubProvider(results, {
      [RESULTS]: {
        rewardsStartEpoch: () => [5n],
        auditShareBpsAt: () => [2_500n],
        maxAuditorShareBps: () => [1_000n],
        auditorEpochClaimed: () => [true],
      },
    });
    await expect(results.rewardSettings(QUORUM, 6)).resolves.toEqual({ rewardsStartEpoch: 5n, shareBps: 2_500, maxAuditorShareBps: 1_000 });
    await expect(results.auditorEpochClaimed(QUORUM, AUDITOR, 6)).resolves.toBe(true);
    expect(calls.find((entry) => entry.method === 'auditShareBpsAt')?.args).toEqual([getAddress(QUORUM), 6n]);
    expect(calls.find((entry) => entry.method === 'auditorEpochClaimed')?.args).toEqual([getAddress(QUORUM), 6n, getAddress(AUDITOR)]);
  });
});

describe('usage and deposits reads for state audits', () => {
  const BUYER = '0x' + '0b'.repeat(20);

  it('reads a buyer\'s lifetime and epoch points with one agent', async () => {
    const usage = new UsageAccountingClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: STORE });
    const calls = stubProvider(usage, {
      [STORE]: {
        buyerAgentUsageTotal: () => [[500n, 450n]],
        buyerAgentEpochUsage: () => [[20n, 18n]],
      },
    }, [
      'function buyerAgentUsageTotal(address buyer, uint256 agentId) external view returns (tuple(uint256 points, uint256 weightedPoints))',
      'function buyerAgentEpochUsage(uint256 epoch, address buyer, uint256 agentId) external view returns (tuple(uint256 points, uint256 weightedPoints))',
    ]);
    await expect(usage.buyerAgentUsageTotal(BUYER, 7)).resolves.toEqual({ points: 500n, weightedPoints: 450n });
    await expect(usage.buyerAgentEpochUsage(12, BUYER, 7)).resolves.toEqual({ points: 20n, weightedPoints: 18n });
    expect(calls.map((entry) => entry.args)).toEqual([[getAddress(BUYER), 7n], [12n, getAddress(BUYER), 7n]]);
  });

  it('reads total buyer-side points for one agent in an epoch', async () => {
    const usage = new UsageAccountingClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: STORE });
    const calls = stubProvider(usage, {
      [STORE]: {
        agentEpochBuyerUsage: () => [[20n, 18n]],
      },
    }, [
      'function agentEpochBuyerUsage(uint256 epoch, uint256 agentId) external view returns (tuple(uint256 points, uint256 weightedPoints))',
    ]);
    await expect(usage.agentEpochBuyerUsage(12, 7)).resolves.toEqual({ points: 20n, weightedPoints: 18n });
    expect(calls[0]?.args).toEqual([12n, 7n]);
  });

  it('reads the buyer account record and distinct charged sellers', async () => {
    const deposits = new DepositsClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: STORE, usdcAddress: STATE });
    stubProvider(deposits, {
      [STORE]: {
        buyers: () => [1_000n, 200n, 50n, 1_700_000_000n, AUDITOR, 3n],
        uniqueSellersCharged: () => [4n],
      },
    }, [
      'function buyers(address buyer) external view returns (uint256 balance, uint256 reserved, uint256 lastActivityAt, uint256 firstChannelAt, address operator, uint256 operatorNonce)',
      'function uniqueSellersCharged(address buyer) external view returns (uint256)',
    ]);
    await expect(deposits.getBuyerAccount(BUYER)).resolves.toEqual({
      balance: 1_000n, reserved: 200n, lastActivityAt: 50n, firstChannelAt: 1_700_000_000n, operator: getAddress(AUDITOR), operatorNonce: 3n,
    });
    await expect(deposits.uniqueSellersCharged(BUYER)).resolves.toBe(4n);
  });
});
