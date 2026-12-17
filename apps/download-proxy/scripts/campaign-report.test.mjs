import {describe, expect, it} from 'vitest';
import {blockAtOrAfter, campaignReport, formatUsdc, parseClaims} from './campaign-report.mjs';

const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const C = `0x${'c3'.repeat(20)}`;
const topic = (address) => `0x${address.slice(2).padStart(64, '0')}`;
const words = (...values) => `0x${values.map((value) => BigInt(value).toString(16).padStart(64, '0')).join('')}`;

/** A chain of one block per second from time 1,000,000, whose logs come in the order given. */
function fakeRpc(latest, {deposits = [], settlements = []}) {
  const asLog = (block, topics, data) => ({blockNumber: `0x${block.toString(16)}`, topics, data});
  return async (method, params) => {
    if (method === 'eth_blockNumber') return `0x${latest.toString(16)}`;
    if (method === 'eth_getBlockByNumber') return {timestamp: `0x${(1_000_000 + Number(params[0])).toString(16)}`};
    const [{fromBlock, toBlock, topics}] = params;
    expect(Number(toBlock) - Number(fromBlock)).toBeLessThan(50_000);
    const isSettlement = topics.length === 3;
    const wanted = new Set(topics.at(-1));
    return (isSettlement
      ? settlements.map(([block, buyer, delta]) => [block, buyer, asLog(block, [topics[0], words(1), topic(buyer), topic(C)], words(999, delta, 999, 0))])
      : deposits.map(([block, buyer, amount]) => [block, buyer, asLog(block, [topics[0], topic(buyer)], words(amount))]))
      .filter(([block, buyer]) => wanted.has(topic(buyer)) && block >= Number(fromBlock) && block <= Number(toBlock))
      .map(([, , log]) => log);
  };
}

describe('campaign report', () => {
  it('reads the GA4 export: the first claim per wallet, from the day before, without the totals', () => {
    const csv = [
      '# ----------------', '# Campaign claims', '',
      'Wallet,Campaign code,Date,Event count',
      `${A},kr-02,20260105,1`, `${A},kr-01,20260102,1`, `"${B}","kr-01","2026-01-03",2`,
      // Claims from before the dimension existed, or grouped by GA4, name no campaign.
      `${A},(not set),20260101,1`, `${B},(other),20260101,1`,
      '(other),kr-01,20260103,4', '(not set),,,1', ',,,8',
    ].join('\r\n');
    expect(parseClaims(csv)).toEqual({
      claims: [
        {wallet: A, code: 'kr-01', claimedAt: Date.UTC(2026, 0, 1) / 1000},
        {wallet: B, code: 'kr-01', claimedAt: Date.UTC(2026, 0, 2) / 1000},
      ],
      skipped: 5,
    });
    expect(parseClaims(`wallet,campaign_code,date\n${A},kr-01,20260102`).claims).toHaveLength(1);
    expect(() => parseClaims('a,b\n1,2')).toThrow('wallet, campaign_code and date');
  });

  it('finds the first block at or after a time', async () => {
    const rpc = fakeRpc(5_000, {});
    expect(await blockAtOrAfter(rpc, 1_000_123, 5_000)).toBe(123);
    expect(await blockAtOrAfter(rpc, 1_005_001, 5_000)).toBeNull();
  });

  it('asks for no block much older than the claim, which public nodes refuse', async () => {
    const chain = fakeRpc(60_000_000, {});
    const rpc = async (method, params) => {
      if (Number(params[0]) < 47_000_000) throw new Error('Archive requests require a personal token');
      return chain(method, params);
    };
    expect(await blockAtOrAfter(rpc, 1_000_000 + 59_500_123, 60_000_000)).toBe(59_500_123);
    // Almost as old as the node's history: doubling steps from the newest block would overshoot it.
    expect(await blockAtOrAfter(rpc, 1_000_000 + 47_100_000, 60_000_000)).toBe(47_100_000);
  });

  it('counts each wallet from its own claim, per code', async () => {
    const claims = [
      {wallet: A, code: 'kr-01', claimedAt: 1_000_100},
      {wallet: B, code: 'kr-01', claimedAt: 1_060_000},
      {wallet: C, code: 'kr-02', claimedAt: 1_000_100},
    ];
    const rpc = fakeRpc(120_000, {
      // B's first deposit is before its claim.
      deposits: [[100, A, 5_000_000], [90_000, A, 1_000_000], [59_999, B, 7_000_000], [60_000, B, 2_000_000]],
      settlements: [[99, A, 400_000], [110_000, A, 250_001]],
    });
    expect(await campaignReport(claims, rpc)).toEqual([
      {code: 'kr-01', wallets: 2, deposited: 2, paid: 1, usdcDeposited: 8_000_000n, usdcSpent: 250_001n},
      {code: 'kr-02', wallets: 1, deposited: 0, paid: 0, usdcDeposited: 0n, usdcSpent: 0n},
    ]);
  });

  it('prints base units as USDC', () => {
    expect(formatUsdc(250_001n)).toBe('0.250001');
    expect(formatUsdc(12_000_000n)).toBe('12.000000');
  });
});
