import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
const debug = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('../src/utils/debug.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/utils/debug.js')>(),
  debugLog: debug.log,
}));
import { Interface, JsonRpcProvider, Wallet, getAddress, keccak256, makeError, toUtf8Bytes } from 'ethers';
import {
  DepositRelayClient,
  EIP1271_PROBE_DIGEST,
  checkEip3009SignerSupport,
  parseEip7702Delegate,
} from '../src/payments/evm/deposit-relay-client.js';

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

const DELEGATE_ADDR = getAddress('0x3333333333333333333333333333333333333333');
const USDC_ADDR = getAddress('0x4444444444444444444444444444444444444444');
const DELEGATION_CODE = `0xef0100${DELEGATE_ADDR.slice(2).toLowerCase()}`;
const PROBE_DIGEST = '0x' + 'cc'.repeat(32);
const PROBE_SIG = '0x' + 'dd'.repeat(65);
const EIP1271_MAGIC_WORD = '0x1626ba7e' + '0'.repeat(56);
const EIP1271_MAGIC_64_BYTES = EIP1271_MAGIC_WORD + 'ab'.repeat(32);
const EIP1271_INVALID_WORD = '0xffffffff' + '0'.repeat(56);

function makeProbeProvider() {
  const provider = new JsonRpcProvider('http://127.0.0.1:1', 8453, { staticNetwork: true });
  const getCode = vi.spyOn(provider, 'getCode');
  const call = vi.spyOn(provider, 'call');
  return { provider, getCode, call };
}

type FakeRpcHandler = (req: { method: string; params: unknown[] }) =>
  | { httpStatus: number; body?: string }
  | { result: unknown }
  | { error: { code: number; message: string; data?: string } };

/**
 * Ephemeral local JSON-RPC HTTP server so ethers' real JsonRpcProvider transport
 * and getRpcError() mapping execute end to end (no provider.call mocks).
 */
async function startFakeRpcServer(handler: FakeRpcHandler): Promise<{
  url: string;
  requests: Array<{ method: string; params: unknown[] }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; params: unknown[] }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] };
      const entry = { method: payload.method, params: payload.params ?? [] };
      requests.push(entry);
      const outcome = handler(entry);
      if ('httpStatus' in outcome) {
        res.statusCode = outcome.httpStatus;
        res.setHeader('content-type', 'text/plain');
        res.end(outcome.body ?? 'Service Unavailable');
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, ...outcome }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('EIP1271_PROBE_DIGEST', () => {
  it('matches the fixed non-spendable probe preimage', () => {
    expect(EIP1271_PROBE_DIGEST).toBe(keccak256(toUtf8Bytes('antseed:eip1271-probe:v1')));
  });
});

describe('parseEip7702Delegate', () => {
  it('extracts a checksummed target address from a valid EIP-7702 designator', () => {
    const rawAddr = '0xabcdef0123456789abcdef0123456789abcdef01';
    expect(parseEip7702Delegate(`0xef0100${rawAddr.slice(2)}`)).toBe(getAddress(rawAddr));
    expect(parseEip7702Delegate(`0xEF0100${rawAddr.slice(2).toUpperCase()}`)).toBe(getAddress(rawAddr));
  });

  it('returns undefined for empty code, non-7702 bytecode, or malformed designators', () => {
    expect(parseEip7702Delegate('0x')).toBeUndefined();
    expect(parseEip7702Delegate('')).toBeUndefined();
    expect(parseEip7702Delegate('0x6080604052')).toBeUndefined();
    expect(parseEip7702Delegate('0xef01001234')).toBeUndefined();
    expect(parseEip7702Delegate(`${DELEGATION_CODE}00`)).toBeUndefined();
  });
});

describe('checkEip3009SignerSupport', () => {
  it('passes pure EOAs without calling isValidSignature', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue('0x');

    const result = await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: true, hasCode: false });
    expect(call).not.toHaveBeenCalled();
  });

  it('passes compatible EIP-7702 delegates returning 32-byte or 64-byte magic word', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue(DELEGATION_CODE);
    call.mockResolvedValueOnce(EIP1271_MAGIC_WORD).mockResolvedValueOnce(EIP1271_MAGIC_64_BYTES);

    expect(await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG, { from: USDC_ADDR }))
      .toEqual({ supported: true, hasCode: true, delegatedTo: DELEGATE_ADDR });
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ from: USDC_ADDR, to: BUYER }));

    expect(await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG))
      .toEqual({ supported: true, hasCode: true, delegatedTo: DELEGATE_ADDR });
  });

  it('rejects incompatible EIP-7702 delegates returning 0xffffffff', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue(DELEGATION_CODE);
    call.mockResolvedValue(EIP1271_INVALID_WORD);

    const result = await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: false, hasCode: true, delegatedTo: DELEGATE_ADDR });
  });

  it('rejects incompatible EIP-7702 delegates that revert with CALL_EXCEPTION revert data', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue(DELEGATION_CODE);
    call.mockRejectedValue(makeError('execution reverted', 'CALL_EXCEPTION', {
      action: 'call',
      data: '0x151d90fe',
      reason: null,
      invocation: null,
      revert: null,
      transaction: { to: BUYER, data: '0x1626ba7e' },
    }));

    const result = await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: false, hasCode: true, delegatedTo: DELEGATE_ADDR });
  });

  it('fails open on CALL_EXCEPTION with missing revert data and non-revert RPC message', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue(DELEGATION_CODE);
    call.mockRejectedValue(makeError('missing revert data', 'CALL_EXCEPTION', {
      action: 'call',
      data: null,
      reason: null,
      invocation: null,
      revert: null,
      transaction: { to: BUYER, data: '0x1626ba7e' },
      info: { error: { code: -32000, message: 'header not found' } },
    }));

    const result = await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: true, hasCode: true, delegatedTo: DELEGATE_ADDR, indeterminate: true });
  });

  it.each([
    ['empty 0x', '0x'],
    ['unpadded 4-byte magic', '0x1626ba7e'],
    ['dirty trailing bits in first word', '0x1626ba7e' + '0'.repeat(55) + '1'],
    ['trailing non-hex garbage', EIP1271_MAGIC_WORD + 'zz'],
    ['malformed hex', 'not-hex'],
  ])('rejects EIP-7702 delegates returning %s', async (_label, raw) => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue(DELEGATION_CODE);
    call.mockResolvedValue(raw);

    const result = await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: false, hasCode: true, delegatedTo: DELEGATE_ADDR });
  });

  it('checks non-7702 smart contracts without setting delegatedTo', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue('0x6080604052');
    call.mockResolvedValueOnce(EIP1271_MAGIC_WORD).mockResolvedValueOnce('0x');

    expect(await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG))
      .toEqual({ supported: true, hasCode: true });
    expect(await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG))
      .toEqual({ supported: false, hasCode: true });
  });

  it('fails open with indeterminate=true on transient getCode RPC error', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockRejectedValue(makeError('request timeout', 'TIMEOUT'));

    const result = await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: true, hasCode: false, indeterminate: true });
    expect(call).not.toHaveBeenCalled();
  });

  it('fails open with indeterminate=true on transient eth_call RPC error', async () => {
    const { provider, getCode, call } = makeProbeProvider();
    getCode.mockResolvedValue(DELEGATION_CODE);
    call.mockRejectedValue(makeError('server response 503', 'SERVER_ERROR', { request: {} as never }));

    const result = await checkEip3009SignerSupport(provider, BUYER, PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: true, hasCode: true, delegatedTo: DELEGATE_ADDR, indeterminate: true });
  });
});

describe('checkEip3009SignerSupport over real JsonRpcProvider transport', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function makeRealTransportClient(handler: FakeRpcHandler) {
    const server = await startFakeRpcServer(handler);
    const client = new DepositRelayClient({
      rpcUrl: server.url,
      contractAddress: RELAY,
      evmChainId: 8453,
      usdcAddress: USDC_ADDR,
    });
    cleanups.push(async () => {
      client.provider.destroy();
      await server.close();
    });
    return { client, server };
  }

  it('sends from=usdcAddress on eth_call and accepts a 64-byte magic return', async () => {
    const { client, server } = await makeRealTransportClient(({ method }) => {
      if (method === 'eth_getCode') return { result: DELEGATION_CODE };
      if (method === 'eth_call') return { result: EIP1271_MAGIC_64_BYTES };
      return { error: { code: -32601, message: `unexpected ${method}` } };
    });

    const result = await client.checkSignerSupport(BUYER, EIP1271_PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: true, hasCode: true, delegatedTo: DELEGATE_ADDR });
    const callReq = server.requests.find((r) => r.method === 'eth_call');
    expect(callReq).toBeDefined();
    expect((callReq!.params[0] as { from?: string; to?: string }).from?.toLowerCase()).toBe(USDC_ADDR.toLowerCase());
    expect((callReq!.params[0] as { to?: string }).to?.toLowerCase()).toBe(BUYER.toLowerCase());
  });

  it.each([
    ['JSON-RPC code 3 with custom error data', { code: 3, message: 'execution reverted', data: '0x151d90fe' }],
    ['bare execution reverted (-32000)', { code: -32000, message: 'execution reverted' }],
    ['invalid opcode (-32000)', { code: -32000, message: 'invalid opcode: INVALID' }],
  ])('classifies real RPC %s as supported=false', async (_label, rpcError) => {
    const { client } = await makeRealTransportClient(({ method }) => {
      if (method === 'eth_getCode') return { result: DELEGATION_CODE };
      if (method === 'eth_call') return { error: rpcError };
      return { error: { code: -32601, message: `unexpected ${method}` } };
    });

    const result = await client.checkSignerSupport(BUYER, EIP1271_PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: false, hasCode: true, delegatedTo: DELEGATE_ADDR });
  });

  it.each([
    ['-32000 header not found', { code: -32000, message: 'header not found' }],
    ['-32603 Internal error', { code: -32603, message: 'Internal error' }],
    ['-32002 request timed out', { code: -32002, message: 'request timed out' }],
    ['-32000 request reverted by proxy', { code: -32000, message: 'request reverted by proxy' }],
    ['-32000 out of gas credits for this key', { code: -32000, message: 'out of gas credits for this key' }],
  ])('fails open with indeterminate=true on real transient JSON-RPC error %s', async (_label, rpcError) => {
    const { client } = await makeRealTransportClient(({ method }) => {
      if (method === 'eth_getCode') return { result: DELEGATION_CODE };
      if (method === 'eth_call') return { error: rpcError };
      return { error: { code: -32601, message: `unexpected ${method}` } };
    });

    const result = await client.checkSignerSupport(BUYER, EIP1271_PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: true, hasCode: true, delegatedTo: DELEGATE_ADDR, indeterminate: true });
  });

  it('fails open with indeterminate=true on real HTTP 503 response', async () => {
    const { client } = await makeRealTransportClient(({ method }) => {
      if (method === 'eth_getCode') return { result: DELEGATION_CODE };
      if (method === 'eth_call') return { httpStatus: 503, body: 'Service Unavailable' };
      return { error: { code: -32601, message: `unexpected ${method}` } };
    });

    const result = await client.checkSignerSupport(BUYER, EIP1271_PROBE_DIGEST, PROBE_SIG);

    expect(result).toEqual({ supported: true, hasCode: true, delegatedTo: DELEGATE_ADDR, indeterminate: true });
  });
});
