import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Interface, JsonRpcProvider } from 'ethers';
import { multicallRead } from './multicall.js';

const AGGREGATE3 = new Interface([
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])',
]);
const TARGET_IFACE = new Interface(['function value(uint256) view returns (uint256)']);
const TARGET = '0x0000000000000000000000000000000000000001';
const REQUESTS = Array.from({ length: 4 }, (_, index) => ({ target: TARGET, iface: TARGET_IFACE, method: 'value', args: [index] }));

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function startRaw413Server(statusLine: string): Promise<{ url: string; aggCalls: () => number }> {
  let callsSeen = 0;
  const server: NetServer = createNetServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const headers = buffer.subarray(0, headerEnd).toString('utf8');
      const lengthMatch = /content-length:\s*(\d+)/i.exec(headers);
      const length = lengthMatch ? Number(lengthMatch[1]) : 0;
      if (buffer.length < headerEnd + 4 + length) return;
      const rawBody = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
      buffer = buffer.subarray(headerEnd + 4 + length);
      const rpc = JSON.parse(rawBody) as { id: number; method: string; params: [{ data: string }] };
      const reply = (line: string, body: string) => {
        socket.write(`HTTP/1.1 ${line}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        socket.end();
      };
      if (rpc.method === 'eth_chainId') {
        reply('200 OK', JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: '0x2105' }));
        return;
      }
      if (rpc.method === 'eth_call') {
        callsSeen++;
        const [calls] = AGGREGATE3.decodeFunctionData('aggregate3', rpc.params[0].data) as unknown as [Array<{ callData: string }>];
        if (calls.length > 2) {
          reply(statusLine, '{"error":"too large"}');
          return;
        }
        const encoded = AGGREGATE3.encodeFunctionResult('aggregate3', [
          calls.map(({ callData }) => [true, TARGET_IFACE.encodeFunctionResult('value', [TARGET_IFACE.decodeFunctionData('value', callData)[0]])]),
        ]);
        reply('200 OK', JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: encoded }));
        return;
      }
      reply('200 OK', JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: '0x' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, aggCalls: () => callsSeen };
}

async function startJsonRpcCapacityServer(errorMessage: string): Promise<{ url: string; aggCalls: () => number }> {
  let callsSeen = 0;
  const server: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params: [{ data: string }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      if (rpc.method === 'eth_chainId') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: '0x2105' }));
        return;
      }
      if (rpc.method === 'eth_call') {
        callsSeen++;
        const [calls] = AGGREGATE3.decodeFunctionData('aggregate3', rpc.params[0].data) as unknown as [Array<{ callData: string }>];
        if (calls.length > 2) {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: errorMessage } }));
          return;
        }
        const encoded = AGGREGATE3.encodeFunctionResult('aggregate3', [
          calls.map(({ callData }) => [true, TARGET_IFACE.encodeFunctionResult('value', [TARGET_IFACE.decodeFunctionData('value', callData)[0]])]),
        ]);
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: encoded }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: '0x' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, aggCalls: () => callsSeen };
}

describe('multicallRead batch-capacity splitting on JsonRpcProvider', () => {
  it.each([
    ['413 Content Too Large', 'RFC 9110'],
    ['413 Request Entity Too Large', 'nginx/Cloudflare'],
    ['413 ', 'HTTP/2 empty reason phrase'],
  ])('splits aggregate3 batches on plain JsonRpcProvider HTTP %s (%s)', async (statusLine) => {
    const server = await startRaw413Server(statusLine);
    const provider = new JsonRpcProvider(server.url, 8453, { staticNetwork: true, batchMaxCount: 1 });
    cleanups.push(async () => provider.destroy());

    const results = await multicallRead(provider, REQUESTS, { assumeDeployed: true, chunkSize: 10 });
    expect(results).toEqual([[0n], [1n], [2n], [3n]]);
    expect(server.aggCalls()).toBe(3);
  });

  it.each([
    'Request Entity Too Large',
    'Content Too Large',
    'request too large',
  ])('splits aggregate3 batches when JSON-RPC -32000 "%s" is carried in ethers error.info.error.message', async (rpcError) => {
    const server = await startJsonRpcCapacityServer(rpcError);
    const provider = new JsonRpcProvider(server.url, 8453, { staticNetwork: true, batchMaxCount: 1 });
    cleanups.push(async () => provider.destroy());

    const results = await multicallRead(provider, REQUESTS, { assumeDeployed: true, chunkSize: 10 });
    expect(results).toEqual([[0n], [1n], [2n], [3n]]);
    expect(server.aggCalls()).toBe(3);
  });
});
