import { describe, expect, it, vi } from 'vitest';
const debug = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('../src/utils/debug.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/utils/debug.js')>(),
  debugLog: debug.log,
}));
import { Interface, JsonRpcProvider, Wallet, id, recoverAddress } from 'ethers';
import { DepositRelayClient } from '../src/payments/evm/deposit-relay-client.js';

const RELAY = '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318';
const BUYER = '0x1111111111111111111111111111111111111111';
const RELAYER = '0x2222222222222222222222222222222222222222';
const NONCE = '0x' + 'aa'.repeat(32);
const TX_HASH = '0x' + '77'.repeat(32);

const FEED = '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70';
const RELAYER_WALLET = new Wallet('0x' + 'b2'.repeat(32));
const FEED_IFACE = new Interface([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);
const SWEEP_PARAMS = {
  from: BUYER,
  amount: 99_410_000n,
  validAfter: 0n,
  validBefore: 9_999_999_999n,
  nonce: NONCE,
  sig3009: '0x' + '11'.repeat(65),
};

const RELAY_IFACE = new Interface([
  'event SweepExecuted(address indexed buyer, address indexed relayer, uint256 deposited, uint256 fee, bytes32 authNonce)',
]);

function makeClientWithReceipt(receipt: unknown): DepositRelayClient {
  const client = new DepositRelayClient({
    rpcUrl: 'http://127.0.0.1:1',
    contractAddress: RELAY,
    evmChainId: 31337,
  });
  vi.spyOn(client.provider, 'getTransactionReceipt').mockResolvedValue(receipt as never);
  return client;
}

describe('DepositRelayClient', () => {
  it('confirms a matching SweepExecuted event from a transaction receipt', async () => {
    const encoded = RELAY_IFACE.encodeEventLog(
      RELAY_IFACE.getEvent('SweepExecuted')!,
      [BUYER, RELAYER, 4_950_000n, 50_000n, NONCE],
    );
    const client = makeClientWithReceipt({
      status: 1,
      hash: TX_HASH,
      blockNumber: 123,
      logs: [{ address: RELAY, topics: encoded.topics, data: encoded.data }],
    });

    const confirmation = await client.getSweepConfirmation(TX_HASH, {
      buyer: BUYER,
      deposited: 4_950_000n,
      fee: 50_000n,
      authNonce: NONCE,
    });

    expect(confirmation).toEqual({
      txHash: TX_HASH,
      blockNumber: 123,
      buyer: BUYER,
      relayer: RELAYER,
      deposited: 4_950_000n,
      fee: 50_000n,
      authNonce: NONCE,
    });
  });

  it('does not confirm receipts whose relay event does not match the requested nonce', async () => {
    const encoded = RELAY_IFACE.encodeEventLog(
      RELAY_IFACE.getEvent('SweepExecuted')!,
      [BUYER, RELAYER, 4_950_000n, 50_000n, NONCE],
    );
    const client = makeClientWithReceipt({
      status: 1,
      hash: TX_HASH,
      blockNumber: 123,
      logs: [{ address: RELAY, topics: encoded.topics, data: encoded.data }],
    });

    await expect(client.getSweepConfirmation(TX_HASH, {
      buyer: BUYER,
      deposited: 4_950_000n,
      fee: 50_000n,
      authNonce: '0x' + 'bb'.repeat(32),
    })).resolves.toBeNull();
  });
});

const MWEI = 1_000_000n;
const NOW = 1_795_000_000;
const ETH_USD_E8 = 165_266_541_925n; // Chainlink ETH/USD on 20 Nov 2026: $1,652.67
const FALLBACK_USD_E8 = 1_000_000_000_000n;

/**
 * A relay client on a mocked Base: the latest block, the tip RPCs suggest (no fee history), the
 * relay's FEE and the Chainlink ETH/USD feed.
 */
function makeEstimatingClient(opts: {
  baseFee?: bigint;
  feed?: { answer: bigint; updatedAt: number } | 'reverts' | null;
  balanceWei?: bigint;
}) {
  const baseFee = opts.baseFee ?? 25_600_000n;
  const tip = MWEI;
  const client = new DepositRelayClient({
    rpcUrl: 'http://127.0.0.1:1',
    contractAddress: RELAY,
    evmChainId: 8453,
    ...(opts.feed === null ? {} : { ethUsdPriceFeedAddress: FEED }),
  });
  const provider = client.provider as JsonRpcProvider;
  vi.spyOn(provider, 'estimateGas').mockResolvedValue(165_000n);
  vi.spyOn(provider, 'getBlock').mockResolvedValue({ baseFeePerGas: baseFee, timestamp: NOW } as never);
  vi.spyOn(provider, 'getBalance').mockResolvedValue(opts.balanceWei ?? 10n ** 15n);
  vi.spyOn(provider, '_perform').mockImplementation(async (req) => {
    if (req.method === 'getPriorityFee') return '0x' + tip.toString(16);
    throw new Error(`unexpected ${req.method}`);
  });
  vi.spyOn(provider, 'send').mockRejectedValue(new Error('no fee history'));
  vi.spyOn(client, 'fee').mockResolvedValue(50_000n);
  const call = vi.spyOn(provider, 'call').mockImplementation(async (tx) => {
    const feed = opts.feed;
    if (String(tx.to).toLowerCase() !== FEED.toLowerCase() || !feed || feed === 'reverts') {
      throw new Error('execution reverted');
    }
    return FEED_IFACE.encodeFunctionResult('latestRoundData', [1n, feed.answer, BigInt(feed.updatedAt), BigInt(feed.updatedAt), 1n]);
  });
  return { client, call };
}

describe('DepositRelayClient.estimateSweepProfit', () => {
  it('prices a sweep at the expected gas cost and the Chainlink ETH price (base fee 25.6 Mwei, ETH $1,652.67)', async () => {
    const { client } = makeEstimatingClient({ feed: { answer: ETH_USD_E8, updatedAt: NOW - 600 } });

    const estimate = await client.estimateSweepProfit(RELAYER_WALLET, SWEEP_PARAMS);

    // (25.6 Mwei x 1.25 + 1 Mwei) x 165,000 gas x $1,652.67 = $0.0090 against the 0.05 USDC fee.
    // Priced at maxFeePerGas (52.2 Mwei) and $10,000 it was $0.086, and the relayer refused.
    expect({ estGasCostUsdc: estimate.estGasCostUsdc, profitUsdc: estimate.profitUsdc })
      .toEqual({ estGasCostUsdc: 8_998n, profitUsdc: 41_002n });
    expect(estimate.gasPriceWei).toBe(33_000_000n);
    expect(estimate.ethPriceUsdE8).toBe(ETH_USD_E8);
    // Speed-ups of a stalled sweep stop where the gas would eat the whole fee: 0.05 / (165,000 x $1,652.67) = 183.4 Mwei.
    expect(estimate.maxFeePerGasWei).toBe(183_358_530n);
  });

  it.each([
    ['stale', { answer: ETH_USD_E8, updatedAt: NOW - 3 * 60 * 60 }],
    ['reverting', 'reverts'],
    ['zero', { answer: 0n, updatedAt: NOW }],
    ['missing', null],
  ] as const)('falls back to a cautious $10,000 when the feed is %s', async (_name, feed) => {
    const { client } = makeEstimatingClient({ feed });

    const estimate = await client.estimateSweepProfit(RELAYER_WALLET, SWEEP_PARAMS);

    expect(estimate.ethPriceUsdE8).toBe(FALLBACK_USD_E8);
    // 33 Mwei x 165,000 gas x $10,000
    expect(estimate.estGasCostUsdc).toBe(54_450n);
  });

  it('keeps a keyed RPC URL out of the log when the feed read fails', async () => {
    const { client, call } = makeEstimatingClient({ feed: { answer: ETH_USD_E8, updatedAt: NOW } });
    // ethers puts the request URL in the message of an HTTP error.
    call.mockRejectedValue(new Error('server response 500 (request={ }, response={ }, error=null, info={ "requestUrl": "https://base.example.com/v2/secret-api-key" })'));
    debug.log.mockClear();

    const estimate = await client.estimateSweepProfit(RELAYER_WALLET, SWEEP_PARAMS);

    expect(estimate.ethPriceUsdE8).toBe(FALLBACK_USD_E8);
    const logged = debug.log.mock.calls.map((args) => String(args[0])).join('\n');
    expect(logged).toContain('ETH/USD feed read failed');
    expect(logged).not.toContain('secret-api-key');
  });

  it('uses an ETH price the caller passes over the feed', async () => {
    const { client, call } = makeEstimatingClient({ feed: { answer: ETH_USD_E8, updatedAt: NOW } });

    const estimate = await client.estimateSweepProfit(RELAYER_WALLET, SWEEP_PARAMS, { ethPriceUsd: 2_500n });

    expect(estimate.ethPriceUsdE8).toBe(250_000_000_000n);
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses to price a sweep when the latest block has no base fee', async () => {
    const { client } = makeEstimatingClient({ feed: { answer: ETH_USD_E8, updatedAt: NOW } });
    vi.spyOn(client.provider as JsonRpcProvider, 'getBlock').mockResolvedValue({ baseFeePerGas: null, timestamp: NOW } as never);

    await expect(client.estimateSweepProfit(RELAYER_WALLET, SWEEP_PARAMS)).rejects.toThrow('base fee');
  });

  it('reports the ETH the sweep reserves when sent and the wallet balance', async () => {
    // 2.5 µETH: a relayer wallet seen on Base accepting sweeps it could not send.
    const { client } = makeEstimatingClient({ feed: { answer: ETH_USD_E8, updatedAt: NOW }, balanceWei: 2_500_000_000_000n });

    const estimate = await client.estimateSweepProfit(RELAYER_WALLET, SWEEP_PARAMS);

    // Gas limit 165,000 x 1.3 = 214,500 at max fee 2 x 25.6 + 1 = 52.2 Mwei.
    expect(estimate.upfrontGasCostWei).toBe(214_500n * 52_200_000n);
    expect(estimate.balanceWei).toBe(2_500_000_000_000n);
    expect(estimate.balanceWei).toBeLessThan(estimate.upfrontGasCostWei);
  });

  it('keeps refusing when the expected gas cost is above the fee', async () => {
    // A congested Base: 300 Mwei base fee, at the real ETH price.
    const { client } = makeEstimatingClient({ baseFee: 300_000_000n, feed: { answer: ETH_USD_E8, updatedAt: NOW } });

    const estimate = await client.estimateSweepProfit(RELAYER_WALLET, SWEEP_PARAMS);

    expect(estimate.profitUsdc).toBeLessThan(0n);
  });
});

describe('DepositRelayClient.refusesPlainSignature', () => {
  const IFACE = new Interface(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
  const callError = (extra: object) => Object.assign(new Error('call failed'), { code: 'CALL_EXCEPTION', data: null, ...extra });
  const probe = (call: () => Promise<string>, code: () => Promise<string> = async () => '0x') => {
    const client = new DepositRelayClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: RELAY, evmChainId: 31337 });
    const spy = vi.spyOn(client.provider, 'call').mockImplementation(call as never);
    vi.spyOn(client.provider, 'getCode').mockImplementation(code as never);
    return { spy, result: client.refusesPlainSignature(RELAYER_WALLET, RELAY) };
  };

  it.each([
    ['a wallet without code', async () => '0x', false],
    ['the magic value', async () => '0x1626ba7e' + '0'.repeat(56), false],
    ['another value', async () => '0xffffffff' + '0'.repeat(56), true],
    ['a revert with data', async () => { throw callError({ data: '0x' }); }, true],
    ['a revert reported without data', async () => { throw callError({ info: { error: { code: -32000, message: 'execution reverted' } } }); }, true],
    ['an RPC that refuses the request', async () => { throw callError({ info: { error: { code: -32005, message: 'rate limit exceeded' } } }); }, false],
    ['an RPC that does not answer', async () => { throw new Error('timeout'); }, false],
  ])('%s', async (_name, call, expected) => {
    expect(await probe(call as () => Promise<string>).result).toBe(expected);
  });

  it('refuses for a wallet whose code answers nothing, unless the code cannot be read', async () => {
    expect(await probe(async () => '0x', async () => '0xef0100' + '61'.repeat(20)).result).toBe(true);
    expect(await probe(async () => '0x', async () => { throw new Error('timeout'); }).result).toBe(false);
  });

  it('keeps a clear refusal through failed checks until the wallet clearly accepts', async () => {
    const client = new DepositRelayClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: RELAY, evmChainId: 31337 });
    const call = vi.spyOn(client.provider, 'call');
    const getCode = vi.spyOn(client.provider, 'getCode').mockRejectedValue(new Error('timeout'));
    const refuses = () => client.refusesPlainSignature(RELAYER_WALLET, RELAY);

    call.mockResolvedValue('0xffffffff' + '0'.repeat(56));
    expect(await refuses()).toBe(true);
    call.mockRejectedValue(new Error('timeout'));
    expect(await refuses()).toBe(true);
    call.mockResolvedValue('0x');
    expect(await refuses()).toBe(true);
    getCode.mockResolvedValue('0x');
    expect(await refuses()).toBe(false);
    expect(getCode).toHaveBeenLastCalledWith(RELAYER_WALLET.address, 'pending');
    call.mockRejectedValue(new Error('timeout'));
    expect(await refuses()).toBe(false);
  });

  it('asks as USDC does, about a signature by the wallet that is not a USDC authorization', async () => {
    const { spy, result } = probe(async () => '0x');
    await result;
    const tx = spy.mock.calls[0]![0] as { from: string; to: string; data: string };
    expect([tx.from, tx.to]).toEqual([RELAY, RELAYER_WALLET.address]);
    const [digest, signature] = IFACE.decodeFunctionData('isValidSignature', tx.data);
    expect(digest).toBe(id('antseed:eip1271-probe:v1'));
    expect(recoverAddress(digest, signature)).toBe(RELAYER_WALLET.address);
  });
});
