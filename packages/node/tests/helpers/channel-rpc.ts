import { createServer, type Server } from 'node:http';
import { AbiCoder, id } from 'ethers';

/** One block: what an RPC that has it says of every channel there. */
export interface RpcBlock { number: number; hash: string; timeSec: number; channel: { buyer: string; deposit: bigint; settled: bigint; status: number } }

/** A JSON-RPC endpoint that has one finalized block. It answers an `eth_call` as of that block, by number or by the hash in the form of EIP-1898, and fails one of a block it does not have, or that names the bare hash. */
export class ChannelRpc {
  /** The `[method, last parameter]` of each block or channel read asked for. */
  readonly asked: Array<[string, unknown]> = [];
  /** While set, every read of a channel fails. */
  callsFail = false;
  url = '';
  private _server: Server | null = null;

  constructor(readonly block: RpcBlock, private readonly _chainId = 31337) {}

  async listen(): Promise<this> {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const { id: requestId, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, ...this._answer(method, params) }));
      });
    });
    this._server = server;
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    this.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return this;
  }

  async close(): Promise<void> {
    this._server?.closeAllConnections();
    await new Promise((resolve) => { this._server?.close(resolve); });
  }

  private _answer(method: string, params: unknown[]): { result: unknown } | { error: { code: number; message: string } } {
    const { number, hash, timeSec, channel } = this.block;
    const height = `0x${number.toString(16)}`;
    if (method === 'eth_chainId') return { result: `0x${this._chainId.toString(16)}` };
    if (method === 'eth_getBlockByNumber') {
      this.asked.push([method, params[0]]);
      return { result: {
        number: height, hash, parentHash: `0x${'22'.repeat(32)}`, timestamp: `0x${timeSec.toString(16)}`, nonce: '0x0000000000000000', difficulty: '0x0',
        gasLimit: '0x1', gasUsed: '0x0', miner: `0x${'00'.repeat(20)}`, extraData: '0x', baseFeePerGas: '0x1', transactions: [],
      } };
    }
    const [call, tag] = params as [{ data: string }, unknown];
    // The contract has no `channelsAddress()`, so the client reads it directly.
    if (!call.data.startsWith(id('channels(bytes32)').slice(0, 10))) return { error: { code: 3, message: 'execution reverted' } };
    this.asked.push([method, tag]);
    if (this.callsFail) return { error: { code: -32000, message: 'rate limited' } };
    if (typeof tag === 'string' && tag.length === hash.length) return { error: { code: -32602, message: 'invalid argument 1: hex number > 64 bits' } };
    const named = tag as { blockHash?: string; requireCanonical?: boolean };
    if (tag !== height && !(named.blockHash === hash && named.requireCanonical === true)) return { error: { code: -32000, message: 'header not found' } };
    return { result: AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint128', 'uint128', 'bytes32', 'uint256', 'uint256', 'uint256', 'uint8'],
      [channel.buyer, `0x${'22'.repeat(20)}`, channel.deposit, channel.settled, `0x${'00'.repeat(32)}`, 0, 0, 0, channel.status],
    ) };
  }
}
