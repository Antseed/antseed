import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeRlp, encodeRlp, FallbackProvider, keccak256, toBeArray } from 'ethers';
import { EpochBoundariesClient, encodeBlockHeader, type RpcBlockHeader } from '../src/payments/evm/verification/index.js';

const word = (byte: string) => '0x' + byte.repeat(32);
const base: Omit<RpcBlockHeader, 'hash'> = {
  parentHash: word('01'),
  sha3Uncles: word('02'),
  miner: '0x' + '03'.repeat(20),
  stateRoot: word('04'),
  transactionsRoot: word('05'),
  receiptsRoot: word('06'),
  logsBloom: '0x' + '00'.repeat(256),
  difficulty: '0x0',
  number: '0x1b4',
  gasLimit: '0x1c9c380',
  gasUsed: '0x0',
  timestamp: '0x6553f100',
  extraData: '0x',
  mixHash: word('07'),
  nonce: '0x0000000000000000',
  baseFeePerGas: '0x7',
  withdrawalsRoot: word('08'),
  blobGasUsed: '0x0',
  excessBlobGas: '0x0',
  parentBeaconBlockRoot: word('09'),
};

/** The header the way a node hashes it, built independently of the encoder under test. */
function expected(fields: Omit<RpcBlockHeader, 'hash'>, optional: number): string {
  const q = (hex: string) => (BigInt(hex) === 0n ? '0x' : '0x' + Buffer.from(toBeArray(BigInt(hex))).toString('hex'));
  const list = [
    fields.parentHash, fields.sha3Uncles, fields.miner, fields.stateRoot, fields.transactionsRoot, fields.receiptsRoot,
    fields.logsBloom, q(fields.difficulty), q(fields.number), q(fields.gasLimit), q(fields.gasUsed), q(fields.timestamp),
    fields.extraData, fields.mixHash, fields.nonce,
    q(fields.baseFeePerGas!), fields.withdrawalsRoot!, q(fields.blobGasUsed!), q(fields.excessBlobGas!), fields.parentBeaconBlockRoot!,
  ].slice(0, 15 + optional);
  return encodeRlp(list);
}

describe('encodeBlockHeader', () => {
  it('encodes a Cancun header in canonical field order with minimal integers', () => {
    const rlp = expected(base, 5);
    const encoded = encodeBlockHeader({ ...base, hash: keccak256(rlp) });
    expect(encoded).toBe(rlp);
    const items = decodeRlp(encoded) as string[];
    expect(items).toHaveLength(20);
    expect(items[7]).toBe('0x'); // difficulty 0 is the empty string
    expect(items[8]).toBe('0x01b4');
  });

  it('stops at the first absent optional field (a pre-Cancun header)', () => {
    const shanghai = { ...base, blobGasUsed: undefined, excessBlobGas: undefined, parentBeaconBlockRoot: null };
    const rlp = expected(base, 2);
    expect(encodeBlockHeader({ ...shanghai, hash: keccak256(rlp) })).toBe(rlp);
  });

  it('refuses a header whose encoding does not hash to the block hash', () => {
    expect(() => encodeBlockHeader({ ...base, hash: word('ff') })).toThrow(/does not hash to the block hash/);
  });
});

/** Blocks 0..3, two seconds apart from t=100, chained by parent hash, each hashing to its own header. */
function chain(): Array<RpcBlockHeader & { transactions: string[] }> {
  const blocks: Array<RpcBlockHeader & { transactions: string[] }> = [];
  for (let number = 0; number < 4; number += 1) {
    const fields = {
      ...base,
      parentHash: number === 0 ? word('00') : blocks[number - 1]!.hash,
      number: `0x${number.toString(16)}`,
      timestamp: `0x${(100 + 2 * number).toString(16)}`,
    };
    blocks.push({ ...fields, hash: keccak256(expected(fields, 5)), transactions: [] });
  }
  return blocks;
}

/** A JSON-RPC endpoint on chain 31337 that knows `blocks`, or one that fails every request. */
async function rpcServer(blocks: ReturnType<typeof chain> | 'down', chainId = '0x7a69'): Promise<{ url: string; server: Server; methods: string[] }> {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      methods.push(method);
      if (blocks === 'down') {
        response.writeHead(503).end('unavailable');
        return;
      }
      const result = method === 'eth_chainId' ? chainId
        : method === 'eth_blockNumber' ? `0x${(blocks.length - 1).toString(16)}`
        : method === 'eth_getBlockByNumber' ? blocks[Number(BigInt(params[0] as string))] ?? null
        : undefined;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result === undefined
        ? { jsonrpc: '2.0', id, error: { code: -32601, message: `${method} not served` } }
        : { jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, methods };
}

describe('EpochBoundariesClient.buildBoundaryProof', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  it('builds the proof through a multi-RPC fallback provider, which has no send()', async () => {
    const blocks = chain();
    const down = await rpcServer('down');
    const up = await rpcServer(blocks);
    servers.push(down.server, up.server);
    const client = new EpochBoundariesClient({
      rpcUrl: down.url,
      fallbackRpcUrls: [up.url],
      contractAddress: '0x' + '0a'.repeat(20),
      evmChainId: 31337,
    });
    const provider = (client as unknown as { _provider: unknown })._provider;
    expect(provider).toBeInstanceOf(FallbackProvider);
    expect(typeof (provider as { send?: unknown }).send).toBe('undefined');
    // The epoch starts at t=103: block 2 (t=104) is its first block, block 1 (t=102) the one before.
    vi.spyOn(client, 'epochStartTime').mockResolvedValue(103n);

    const proof = await client.buildBoundaryProof(7n);

    expect(proof).toMatchObject({ epoch: 7n, blockNumber: 2n, blockHash: blocks[2]!.hash });
    expect(keccak256(proof!.firstHeader)).toBe(blocks[2]!.hash);
    expect(keccak256(proof!.previousHeader)).toBe(blocks[1]!.hash);
    // The headers came from the backend that answers, after the one that is down failed its chain check.
    expect(down.methods).toContain('eth_chainId');
    expect(up.methods).toContain('eth_getBlockByNumber');
  });

  it('takes no header from a fallback backend on another chain', async () => {
    const blocks = chain();
    const elsewhere = await rpcServer(chain().map((block) => ({ ...block, miner: '0x' + 'ff'.repeat(20) })), '0x1');
    const right = await rpcServer(blocks);
    servers.push(elsewhere.server, right.server);
    const client = new EpochBoundariesClient({
      rpcUrl: elsewhere.url, fallbackRpcUrls: [right.url], contractAddress: '0x' + '0a'.repeat(20), evmChainId: 31337,
    });
    vi.spyOn(client, 'epochStartTime').mockResolvedValue(103n);
    await expect(client.buildBoundaryProof(7n)).resolves.toMatchObject({ blockHash: blocks[2]!.hash });
    expect(elsewhere.methods).not.toContain('eth_getBlockByNumber');
  });

  it.each<[string, (blocks: ReturnType<typeof chain>) => Array<RpcBlockHeader>, RegExp]>([
    ['blocks of other numbers', (blocks) => [blocks[3]!, blocks[2]!], /returned blocks 3 and 2 for blocks 2 and 1/],
    ['another parent number', (blocks) => [blocks[2]!, blocks[0]!], /returned blocks 2 and 0 for blocks 2 and 1/],
    ['a first block from before the epoch', (blocks) => [{ ...blocks[2]!, timestamp: '0x66' }, blocks[1]!], /block 2 is before the start of epoch 7/],
    ['a previous block inside the epoch', (blocks) => [blocks[2]!, { ...blocks[1]!, timestamp: '0x67' }], /block 1 is not before the start of epoch 7/],
  ])('refuses %s from an RPC that changed its answer', async (_name, served, message) => {
    const client = new EpochBoundariesClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: '0x' + '0a'.repeat(20), evmChainId: 31337 });
    vi.spyOn(client, 'epochStartTime').mockResolvedValue(103n);
    vi.spyOn(client, 'firstBlockAtOrAfter').mockResolvedValue(2n);
    const [first, previous] = served(chain());
    vi.spyOn((client as unknown as { _provider: { send: (...args: unknown[]) => Promise<unknown> } })._provider, 'send')
      .mockImplementation(async (_method, params) => ((params as unknown[])[0] === '0x2' ? first : previous));
    await expect(client.buildBoundaryProof(7n)).rejects.toThrow(message);
  });
});
