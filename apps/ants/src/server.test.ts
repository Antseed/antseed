import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Wallet, id, toBeHex, zeroPadValue, type TransactionReceipt } from 'ethers';
import { AntsContext } from './service/context.js';
import { createAntsServer, type AntsServer } from './server.js';
import { BrowserSigning } from './browser-signer.js';
import { JobRunner } from './jobs.js';
import * as routes from './routes.js';
import * as service from './service/index.js';

// Passes through; one test holds a history write back to force overlapping saves.
vi.mock('node:fs/promises', async (actual) => {
  const fs = await actual<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

const directories: string[] = [];
const servers: AntsServer[] = [];

interface PendingContext {
  server: AntsServer;
  selected: { address: string };
  connect: (address: string) => Promise<unknown>;
  headers: Record<string, string>;
}

describe('selected account browser sessions', () => {
  async function setup() {
    vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
    const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-selected-test-'));
    directories.push(dataDir);
    const selected = Wallet.createRandom();
    const operator = Wallet.createRandom();
    const server = await createAntsServer({ port: 0, dataDir, address: selected.address, selectedAddress: selected.address, signer: selected,
      chain: { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '' } });
    servers.push(server);
    const getOperator = vi.fn(async () => operator.address);
    vi.spyOn(server.context, 'deposits').mockReturnValue({ getOperator } as never);
    const headers = { authorization: `Bearer ${server.token}` };
    const connect = (address: string, chainId = 31337) => server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { address, chainId } });
    const action = async (url: string, payload: object = {}) => {
      const response = await server.app.inject({ method: 'POST', url, headers, payload });
      expect(response.statusCode).toBe(200);
      const id = response.json().data.id;
      await vi.waitFor(() => expect(server.busy).toBe(false));
      return (await server.app.inject({ url: `/api/jobs/${id}`, headers })).json().data;
    };
    return { server, selected, operator, getOperator, connect, action, headers };
  }

  it('pins reads to the selected address without ever using the integrated signer', async () => {
    const { server, selected, operator, connect, headers } = await setup();
    expect(server.context.address).toBe(selected.address);
    expect(server.context.signer).toBeUndefined();
    expect((await connect(operator.address)).statusCode).toBe(200);
    expect(server.context.address).toBe(selected.address);
    expect(server.context.buyerAddress).toBe(selected.address);
    expect(await server.context.signer!.getAddress()).toBe(operator.address);
    const config = (await server.app.inject({ url: '/api/config', headers })).json().data;
    expect(config).toMatchObject({ selectedAddress: selected.address, walletAddress: operator.address, readOnly: false, canAuthorize: false });
    await server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { disconnect: true } });
    expect(server.context.address).toBe(selected.address);
    expect(server.context.signer).toBeUndefined();
  });

  it('rejects unrelated wallets and wrong networks and clears an idle old signer', async () => {
    const { server, selected, operator, connect } = await setup();
    await connect(selected.address);
    const mismatch = await connect(Wallet.createRandom().address);
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error).toContain('Wallet mismatch');
    expect(mismatch.json().error).toContain(operator.address);
    expect(server.context.signer).toBeUndefined();
    expect((await connect(operator.address, 1)).json().error).toContain('network');
    expect(server.context.address).toBe(selected.address);
  });

  it('allows the selected seller without an operator, but rejects unauthorized buyer writes', async () => {
    const { selected, getOperator, connect, action } = await setup();
    getOperator.mockResolvedValue('0x0000000000000000000000000000000000000000');
    const register = vi.spyOn(service, 'registerBinding').mockResolvedValue({} as never);
    const claim = vi.spyOn(service, 'claim').mockResolvedValue({} as never);
    expect((await connect(selected.address.toLowerCase())).statusCode).toBe(200);
    expect((await action('/api/seller/register')).status).toBe('done');
    expect(register).toHaveBeenCalledOnce();
    const rejected = await action('/api/rewards/claim', { scope: 'buyer', buckets: ['buyer'] });
    expect(rejected.error).toContain('authorize a wallet first');
    expect(claim).not.toHaveBeenCalled();
  });

  it('allows buyer-only actions for the operator, not seller or position actions', async () => {
    const { operator, connect, action } = await setup();
    const claim = vi.spyOn(service, 'claim').mockResolvedValue({} as never);
    const register = vi.spyOn(service, 'registerBinding').mockResolvedValue({} as never);
    const stake = vi.spyOn(service, 'stake').mockResolvedValue({} as never);
    await connect(operator.address);
    expect((await action('/api/rewards/claim', { scope: 'buyer', buckets: ['buyer', 'legacy'] })).status).toBe('done');
    expect(claim).toHaveBeenCalledOnce();
    for (const url of ['/api/seller/register', '/api/positions/stake', '/api/rewards/compound']) {
      expect((await action(url)).error).toContain('selected account wallet');
    }
    expect(register).not.toHaveBeenCalled();
    expect(stake).not.toHaveBeenCalled();
  });

  it('rechecks operator permissions before actions and fails closed on RPC errors', async () => {
    const { operator, getOperator, connect, action } = await setup();
    const claim = vi.spyOn(service, 'claim').mockResolvedValue({} as never);
    await connect(operator.address);
    getOperator.mockResolvedValue(Wallet.createRandom().address);
    expect((await action('/api/rewards/claim', { scope: 'buyer', buckets: ['buyer'] })).error).toContain('authorized wallet');
    getOperator.mockRejectedValue(new Error('Operator RPC unavailable'));
    expect((await action('/api/rewards/claim', { scope: 'buyer', buckets: ['buyer'] })).error).toContain('Operator RPC unavailable');
    expect((await connect(operator.address)).statusCode).toBe(400);
    expect(claim).not.toHaveBeenCalled();
  });

  it('allows both roles when the selected wallet is also the operator', async () => {
    const { selected, getOperator, connect, action } = await setup();
    getOperator.mockResolvedValue(selected.address);
    vi.spyOn(service, 'claim').mockResolvedValue({} as never);
    await connect(selected.address);
    expect((await action('/api/rewards/claim', { buckets: ['seller', 'buyer'] })).status).toBe('done');
  });

  it('does not cancel or switch wallets while an action is pending', async () => {
    const { server, selected, operator, connect, headers } = await setup();
    let finish!: () => void;
    vi.spyOn(service, 'registerBinding').mockImplementation(() => new Promise(resolve => { finish = () => resolve({} as never); }));
    await connect(selected.address);
    await server.app.inject({ method: 'POST', url: '/api/seller/register', headers, payload: {} });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect((await connect(operator.address)).statusCode).toBe(409);
    expect(await server.context.signer!.getAddress()).toBe(selected.address);
    finish();
    await vi.waitFor(() => expect(server.busy).toBe(false));
  });

  /** Start an action whose single transaction waits on the browser wallet; resolves once its request is pending. */
  async function pendingRequest(context: PendingContext, receipt?: object) {
    const { server, selected, connect, headers } = context;
    const destination = Wallet.createRandom().address;
    const hash = `0x${'ab'.repeat(32)}`;
    let confirmReceipt: ((receipt: { status: number; logs: [] }) => void) | undefined;
    const provider = {
      getNetwork: async () => ({ chainId: 31337n }),
      getTransactionCount: async () => 0,
      call: async () => '0x',
      waitForTransaction: () => new Promise(resolve => { confirmReceipt = resolve; }),
      getTransaction: async () => ({ from: selected.address, to: destination, chainId: 31337n, nonce: 0, data: '0x', value: 0n, hash }),
      getTransactionReceipt: async () => receipt ?? null,
    };
    vi.spyOn(server.context, 'provider').mockReturnValue(provider as never);
    vi.spyOn(service, 'registerBinding').mockImplementation(async () => {
      const transaction = await server.context.requireSigner().sendTransaction({ to: destination });
      return { hash: transaction.hash } as never;
    });
    await connect(selected.address);
    const jobId: string = (await server.app.inject({ method: 'POST', url: '/api/seller/register', headers, payload: {} })).json().data.id;
    let requestId = '';
    await vi.waitFor(async () => {
      const pending = (await server.app.inject({ url: '/api/wallet/request', headers })).json().data;
      expect(pending).not.toBeNull();
      requestId = pending.id;
    });
    const post = (url: string, payload: object) => server.app.inject({ method: 'POST', url, headers, payload });
    return {
      hash,
      jobId,
      requestId,
      begin: () => post('/api/wallet/begin', { id: requestId }),
      submit: () => post('/api/wallet/result', { id: requestId, hash }),
      cancel: () => post('/api/wallet/cancel', { id: requestId }),
      pending: async () => (await server.app.inject({ url: '/api/wallet/request', headers })).json().data,
      job: async () => (await server.app.inject({ url: `/api/jobs/${jobId}`, headers })).json().data,
      confirm: async () => {
        await vi.waitFor(() => expect(confirmReceipt).toBeTypeOf('function'));
        confirmReceipt!({ status: 1, logs: [] });
      },
    };
  }

  it.each(['unopened', 'opened', 'submitted'])('handles disconnect during an %s wallet request safely', async phase => {
    const context = await setup();
    const { server, selected, headers } = context;
    const request = await pendingRequest(context);
    if (phase !== 'unopened') await request.begin();
    if (phase === 'submitted') await request.submit();
    const disconnected = await server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { disconnect: true } });
    expect(disconnected.statusCode).toBe(200);
    expect(server.context.signer).toBeUndefined();
    expect(server.context.address).toBe(selected.address);
    if (phase !== 'unopened') {
      expect(server.busy).toBe(true);
      if (phase === 'opened') await request.submit();
      await request.confirm();
    }
    await vi.waitFor(() => expect(server.busy).toBe(false));
    const job = await request.job();
    expect(job.status).toBe(phase === 'unopened' ? 'failed' : 'done');
    if (phase === 'unopened') expect(job.error).toContain('Wallet or network changed');
  });

  it.each(['unopened', 'opened'])('never leaves an %s wallet request blocking the session', async phase => {
    const context = await setup();
    const { server, operator, connect } = context;
    const request = await pendingRequest(context);
    if (phase === 'opened') {
      await request.begin();
      // The wallet prompt may still be open, so a switch waits; the user can cancel the lost request.
      expect((await connect(operator.address)).statusCode).toBe(409);
      expect((await request.cancel()).statusCode).toBe(200);
      await vi.waitFor(() => expect(server.busy).toBe(false));
    }
    expect((await connect(operator.address)).statusCode).toBe(200);
    expect(await server.context.signer!.getAddress()).toBe(operator.address);
    await vi.waitFor(() => expect(server.busy).toBe(false));
    const job = await request.job();
    expect(job.status).toBe('failed');
    expect(job.error).toContain(phase === 'opened' ? 'You cancelled this wallet request' : 'Wallet or network changed');
  });

  it('records a transaction the wallet sends after its open request was cancelled', async () => {
    const context = await setup();
    const { server } = context;
    const request = await pendingRequest(context);
    await request.begin();
    expect((await request.cancel()).statusCode).toBe(200);
    await vi.waitFor(() => expect(server.busy).toBe(false));
    expect((await request.job()).error).toContain('your wallet may still send it');
    // The session is free for a new action while the old request can still be reconciled.
    expect(await request.pending()).toBeNull();
    expect((await request.submit()).statusCode).toBe(200);
    await request.confirm();
    await vi.waitFor(async () => expect((await request.job()).steps.map((step: { hash?: string }) => step.hash)).toContain(request.hash));
    const job = await request.job();
    expect(job.status).toBe('failed');
    expect(job.error).toContain('your wallet sent it anyway and it confirmed on-chain');
  });

  it('keeps serving when the late confirmation cannot be saved to Activity', async () => {
    const context = await setup();
    const { server } = context;
    const request = await pendingRequest(context);
    await request.begin();
    await request.cancel();
    await vi.waitFor(() => expect(server.busy).toBe(false));
    const persist = vi.spyOn(JobRunner.prototype as unknown as { persist: () => void }, 'persist').mockImplementation(() => { throw new Error('Disk full'); });
    await request.submit();
    await request.confirm();
    await vi.waitFor(async () => expect((await request.job()).error).toContain('Activity could not be saved'));
    expect(persist).toHaveBeenCalled();
    expect((await request.job()).steps.map((step: { hash?: string }) => step.hash)).toContain(request.hash);
  });

  it('forgets a cancelled unopened request instead of reconciling it', async () => {
    const context = await setup();
    const request = await pendingRequest(context);
    expect((await request.cancel()).statusCode).toBe(200);
    await vi.waitFor(() => expect(context.server.busy).toBe(false));
    expect((await request.job()).error).toContain('No transaction was submitted');
    expect((await request.submit()).statusCode).toBe(400);
  });

  it('rejects an unrelated wallet without dropping the pending request', async () => {
    const context = await setup();
    const { server, selected, connect } = context;
    const request = await pendingRequest(context);
    const mismatch = await connect(Wallet.createRandom().address);
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error).toContain('Wallet mismatch');
    expect((await request.pending())?.id).toBe(request.requestId);
    expect(await server.context.signer!.getAddress()).toBe(selected.address);
    expect(server.busy).toBe(true);
    await request.cancel();
    await vi.waitFor(() => expect(server.busy).toBe(false));
  });

  it('remembers a late position for the wallet that started the action after a switch', async () => {
    vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
    const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-late-owner-test-'));
    directories.push(dataDir);
    const first = Wallet.createRandom();
    const pools = Wallet.createRandom().address;
    const server = await createAntsServer({ port: 0, dataDir, address: first.address,
      chain: { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '', sellerPoolsAddress: pools } });
    servers.push(server);
    const headers = { authorization: `Bearer ${server.token}` };
    const connect = (address: string) => server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { address, chainId: 31337 } });
    const topic = (value: string | bigint) => zeroPadValue(toBeHex(value), 32);
    const minted = { from: first.address, status: 1, blockNumber: 5, logs: [{ address: pools, topics: [id('Transfer(address,address,uint256)'), topic(0n), topic(first.address), topic(42n)] }] };
    vi.spyOn(server.context, 'requirePools').mockReturnValue({ positionsBatch: async () => [{ id: 42, owner: first.address }] } as never);
    const request = await pendingRequest({ server, selected: first, connect, headers }, minted);
    await request.begin();
    await request.cancel();
    await vi.waitFor(() => expect(server.busy).toBe(false));
    // The user switches wallets before the cancelled transaction confirms.
    expect((await connect(Wallet.createRandom().address)).statusCode).toBe(200);
    await request.submit();
    await request.confirm();
    await vi.waitFor(async () => expect((await request.job()).steps.map((step: { hash?: string }) => step.hash)).toContain(request.hash));
    expect(server.context.localPositionIds.get(42)).toBe(first.address);
  });

  it('refuses to cancel a submitted wallet transaction', async () => {
    const context = await setup();
    const request = await pendingRequest(context);
    await request.begin();
    await request.submit();
    const cancelled = await request.cancel();
    expect(cancelled.statusCode).toBe(409);
    expect(cancelled.json().error).toContain('already submitted');
    await request.confirm();
    await vi.waitFor(() => expect(context.server.busy).toBe(false));
    expect((await request.job()).status).toBe('done');
  });
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

it('keeps every position when two confirmations save history at the same time', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const registration = vi.spyOn(routes, 'registerRoutes');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-history-race-test-'));
  directories.push(dataDir);
  const address = Wallet.createRandom().address;
  const pools = Wallet.createRandom().address;
  // A read-only session for `address`, so positions belong to it without connecting a browser wallet.
  const options = { port: 0, dataDir, address, browserWallet: false, readOnly: true, chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '', sellerPoolsAddress: pools } };
  const server = await createAntsServer(options);
  servers.push(server);
  const topic = (value: string | bigint) => zeroPadValue(toBeHex(value), 32);
  const minted = (position: bigint) => ({ from: address, status: 1, blockNumber: 5, logs: [{ address: pools, topics: [id('Transfer(address,address,uint256)'), topic(0n), topic(address), topic(position)] }] }) as unknown as TransactionReceipt;
  vi.spyOn(server.context.provider(), 'getTransactionReceipt').mockImplementation(async (hash) => minted(hash === `0x${'ab'.repeat(32)}` ? 7n : 8n));
  // The second confirmation reads its position only after the first save took its snapshot,
  // and the first save is held back, so an unordered second save would land first and be overwritten.
  let readSecond!: () => void;
  const secondRead = new Promise<void>(resolve => { readSecond = resolve; });
  vi.spyOn(server.context, 'requirePools').mockReturnValue({ positionsBatch: async (ids: number[]) => {
    if (ids.includes(8)) await secondRead;
    return ids.map(position => ({ id: position, owner: address }));
  } } as never);
  const { writeFile: realWriteFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let finishFirst!: () => void;
  const firstHeld = new Promise<void>(resolve => { finishFirst = resolve; });
  vi.mocked(writeFile).mockImplementationOnce(async (...args: Parameters<typeof realWriteFile>) => { await firstHeld; return realWriteFile(...args); });
  const rememberTransaction = registration.mock.calls[0]![1].rememberTransaction!;
  const saves = Promise.all([rememberTransaction(`0x${'ab'.repeat(32)}`), rememberTransaction(`0x${'cd'.repeat(32)}`)]);
  await vi.waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
  readSecond();
  await new Promise(resolve => setTimeout(resolve, 50));
  finishFirst();
  await saves;
  await server.close();
  servers.pop();
  const restarted = await createAntsServer(options);
  servers.push(restarted);
  expect([...restarted.context.localPositionIds.keys()].sort()).toEqual([7, 8]);
});

it('remembers the latest confirmed transaction in the current dashboard session', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const registration = vi.spyOn(routes, 'registerRoutes');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-checkpoint-test-'));
  directories.push(dataDir);
  const address = Wallet.createRandom().address;
  const options = { port: 0, dataDir, address, chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '' } };
  const server = await createAntsServer(options);
  servers.push(server);
  const receipt = { from: address, status: 1, blockNumber: 100, logs: [] } as unknown as TransactionReceipt;
  const getReceipt = vi.spyOn(server.context.provider(), 'getTransactionReceipt').mockResolvedValue(receipt);
  const rememberTransaction = registration.mock.calls[0]![1].rememberTransaction!;
  await rememberTransaction(`0x${'ab'.repeat(32)}`);
  getReceipt.mockResolvedValue({ ...receipt, blockNumber: 90 } as TransactionReceipt);
  await rememberTransaction(`0x${'cd'.repeat(32)}`);
  getReceipt.mockResolvedValue({ ...receipt, status: 0, blockNumber: 110 } as TransactionReceipt);
  await rememberTransaction(`0x${'ef'.repeat(32)}`);
  const barrier = server.context.positionReadBarriers.get(address.toLowerCase());
  expect(barrier).toEqual({ block: 100, at: expect.any(Number) });
  await server.close();
  servers.pop();
  const restarted = await createAntsServer(options);
  servers.push(restarted);
  expect([...restarted.context.positionReadBarriers]).toEqual([]);
});

it('keeps a colony pool linked through the dashboard after a restart', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-colony-pools-test-'));
  directories.push(dataDir);
  const configured = Wallet.createRandom().address.toLowerCase();
  const linked = Wallet.createRandom().address;
  const options = () => ({ port: 0, dataDir, address: Wallet.createRandom().address, chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '', colonyPoolAddresses: [configured] } });
  const server = await createAntsServer(options());
  servers.push(server);
  await server.context.rememberColonyPool(linked);
  await server.close();
  servers.pop();
  const restarted = await createAntsServer(options());
  servers.push(restarted);
  expect(restarted.context.colonyPoolAddresses()).toEqual([configured, linked.toLowerCase()]);
});

it('keeps each dashboard session\'s linked colony pools its own, though they share one chain config', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-colony-pools-sessions-test-'));
  directories.push(dataDir);
  const configured = Wallet.createRandom().address.toLowerCase();
  const linked = Wallet.createRandom().address;
  // One chain object for every session, as the gateway console passes it.
  const chain = { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '', colonyPoolAddresses: [configured] };
  const session = async (stateKey: string) => {
    const server = await createAntsServer({ port: 0, dataDir, address: Wallet.createRandom().address, chain, stateKey });
    servers.push(server);
    return server;
  };
  const first = await session('member-a');
  const second = await session('member-b');
  await first.context.rememberColonyPool(linked);
  expect(first.context.colonyPoolAddresses()).toEqual([configured, linked.toLowerCase()]);
  expect(second.context.colonyPoolAddresses()).toEqual([configured]);
  expect(chain.colonyPoolAddresses).toEqual([configured]);
  // A session started later, and one restarted, see only what was linked under their own key.
  expect((await session('member-c')).context.colonyPoolAddresses()).toEqual([configured]);
  expect((await session('member-a')).context.colonyPoolAddresses()).toEqual([configured, linked.toLowerCase()]);
  await second.context.forgetColonyPool(configured).catch(() => undefined);
  expect(first.context.colonyPoolAddresses()).toEqual([configured, linked.toLowerCase()]);
});

it('saves a re-link from a session that still shows a pool another session of the same key forgot', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-colony-pools-relink-test-'));
  directories.push(dataDir);
  const linked = Wallet.createRandom().address;
  const options = () => ({ port: 0, dataDir, address: Wallet.createRandom().address, stateKey: 'member-a', chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '' } });
  const setup = await createAntsServer(options());
  servers.push(setup);
  await setup.context.rememberColonyPool(linked);
  // Two sessions of the same member and workspace start with the pool; the first forgets it.
  const [first, second] = [await createAntsServer(options()), await createAntsServer(options())];
  servers.push(first, second);
  await first.context.forgetColonyPool(linked);
  // The second still shows it: linking it again there saves it again rather than skip the save.
  expect(second.context.colonyPoolAddresses()).toEqual([linked.toLowerCase()]);
  await second.context.rememberColonyPool(linked);
  expect(second.context.colonyPoolAddresses()).toEqual([linked.toLowerCase()]);
  expect((await createAntsServer(options()).then((server) => { servers.push(server); return server; })).context.colonyPoolAddresses()).toEqual([linked.toLowerCase()]);
});

it('forgets a linked colony pool, also after a restart, but never a configured one', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-colony-pools-forget-test-'));
  directories.push(dataDir);
  const configured = Wallet.createRandom().address.toLowerCase();
  const linked = Wallet.createRandom().address;
  const options = () => ({ port: 0, dataDir, address: Wallet.createRandom().address, chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '', colonyPoolAddresses: [configured] } });
  const server = await createAntsServer(options());
  servers.push(server);
  await server.context.rememberColonyPool(linked);
  const forget = (pool: string) => server.app.inject({ method: 'POST', url: '/api/colony-pools/forget', headers: { authorization: `Bearer ${server.token}` }, payload: { pool } });
  expect((await forget(configured)).json()).toMatchObject({ ok: false, error: expect.stringMatching(/linked from this dashboard/) });
  expect((await forget(linked)).json()).toEqual({ ok: true, data: { pool: linked.toLowerCase() } });
  expect(server.context.colonyPoolAddresses()).toEqual([configured]);
  await server.close();
  servers.pop();
  const restarted = await createAntsServer(options());
  servers.push(restarted);
  expect(restarted.context.colonyPoolAddresses()).toEqual([configured]);
});

it('retries a link or forget whose save failed, and keeps what the retry saved after a restart', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-colony-pools-retry-test-'));
  directories.push(dataDir);
  const [linked, forgotten] = [Wallet.createRandom().address, Wallet.createRandom().address];
  const mac = Wallet.createRandom().address;
  const options = () => ({ port: 0, dataDir, address: Wallet.createRandom().address, chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '' } });
  const server = await createAntsServer(options());
  servers.push(server);
  const { context } = server;
  await context.rememberColonyPool(forgotten);
  // Each save fails once (a full disk, say), then works.
  const failOnce = <A extends unknown[]>(save: ((...args: A) => Promise<void>) | undefined) => {
    let failed = false;
    return async (...args: A) => {
      if (!failed) { failed = true; throw new Error('disk full'); }
      await save!(...args);
    };
  };
  context.saveColonyPool = failOnce(context.saveColonyPool);
  context.saveColonyPoolWorker = failOnce(context.saveColonyPoolWorker);
  await expect(context.rememberColonyPool(linked)).rejects.toThrow('disk full');
  expect(context.colonyPoolAddresses()).toEqual([forgotten.toLowerCase()]);
  await context.rememberColonyPool(linked);
  await expect(context.rememberColonyPoolWorker(linked, mac)).rejects.toThrow('disk full');
  expect(context.colonyPoolWorkers(linked)).toEqual([]);
  await context.rememberColonyPoolWorker(linked, mac);
  context.saveColonyPool = failOnce(context.saveColonyPool);
  await expect(context.forgetColonyPool(forgotten)).rejects.toThrow('disk full');
  // Still shown, so Forget can be chosen again.
  expect(context.isLinkedColonyPool(forgotten)).toBe(true);
  await context.forgetColonyPool(forgotten);
  await server.close();
  servers.pop();
  const restarted = await createAntsServer(options());
  servers.push(restarted);
  expect(restarted.context.colonyPoolAddresses()).toEqual([linked.toLowerCase()]);
  expect(restarted.context.colonyPoolWorkers(linked)).toEqual([mac.toLowerCase()]);
});

it('keeps both of two overlapping forgets after a restart', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-colony-pools-overlap-test-'));
  directories.push(dataDir);
  const kept = Wallet.createRandom().address;
  const [first, second] = [Wallet.createRandom().address, Wallet.createRandom().address];
  const options = () => ({ port: 0, dataDir, address: Wallet.createRandom().address, chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '' } });
  const server = await createAntsServer(options());
  servers.push(server);
  for (const pool of [kept, first, second]) await server.context.rememberColonyPool(pool);
  const forget = (pool: string) => server.app.inject({ method: 'POST', url: '/api/colony-pools/forget', headers: { authorization: `Bearer ${server.token}` }, payload: { pool } });
  const answers = await Promise.all([forget(first), forget(second)]);
  expect(answers.map((answer) => answer.json().ok)).toEqual([true, true]);
  await server.close();
  servers.pop();
  const restarted = await createAntsServer(options());
  servers.push(restarted);
  expect(restarted.context.colonyPoolAddresses()).toEqual([kept.toLowerCase()]);
});

it('keeps the pools and Macs each of two sessions sharing one state file linked, and a forget in either', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-colony-pools-shared-test-'));
  directories.push(dataDir);
  const [fromA, fromB, forgotten] = [Wallet.createRandom().address, Wallet.createRandom().address, Wallet.createRandom().address];
  const [macA, macB] = [Wallet.createRandom().address, Wallet.createRandom().address];
  // Two sign-in sessions of one member and workspace: the same state key, so the same files.
  const options = () => ({ port: 0, dataDir, address: Wallet.createRandom().address, stateKey: 'console-m_1-ws_1', chain: { chainId: 'base-local' as const, evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '' } });
  const a = await createAntsServer(options());
  const b = await createAntsServer(options());
  servers.push(a, b);
  await a.context.rememberColonyPool(forgotten);
  await Promise.all([a.context.rememberColonyPool(fromA), b.context.rememberColonyPool(fromB)]);
  await Promise.all([a.context.rememberColonyPoolWorker(fromA, macA), b.context.rememberColonyPoolWorker(fromA, macB)]);
  // B never saw `forgotten`; A forgets it, and B's next save must not bring it back.
  await a.context.forgetColonyPool(forgotten);
  await b.context.rememberColonyPool(fromB);
  const restarted = await createAntsServer(options());
  servers.push(restarted);
  expect(restarted.context.colonyPoolAddresses()).toEqual([fromA.toLowerCase(), fromB.toLowerCase()]);
  expect(restarted.context.colonyPoolWorkers(fromA)).toEqual([macA.toLowerCase(), macB.toLowerCase()]);
});

it.each([true, false])('correlates a wallet request only with its running owner job (active=%s)', async active => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-wallet-job-test-'));
  directories.push(dataDir);
  const address = Wallet.createRandom().address;
  const transaction = { id: 'request-1', from: address, to: address, data: '0x', value: '0', chainId: 31337 };
  vi.spyOn(BrowserSigning.prototype, 'request', 'get').mockReturnValue(transaction);
  const running = vi.spyOn(JobRunner.prototype, 'runningFor').mockReturnValue(active ? { id: 'job-1', kind: 'move', owner: address, status: 'running', steps: [], startedAt: Date.now() } : undefined);
  const server = await createAntsServer({ port: 0, dataDir, address, chain: { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [] } });
  servers.push(server);
  const response = await server.app.inject({ method: 'GET', url: '/api/wallet/request', headers: { authorization: `Bearer ${server.token}` } });
  expect(response.json()).toEqual({ ok: true, data: { ...transaction, ...(active ? { jobId: 'job-1' } : {}) } });
  expect(running).toHaveBeenCalledWith(address);
  expect(transaction).not.toHaveProperty('jobId');
});

describe('explicit local service harness', () => {
  it('uses the host signer/config and an assigned local port with authenticated same-origin access', async () => {
    vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
    const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-host-test-'));
    directories.push(dataDir);
    const signer = Wallet.createRandom();
    const chain = { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:1', fallbackRpcUrls: [], explorerApiUrl: '' };
    const server = await createAntsServer({ port: 0, dataDir, browserWallet: false, signer, address: signer.address, chain });
    servers.push(server);
    const url = await server.listen();
    expect(new URL(url).port).not.toBe('0');
    expect(server.url).toBe(url);
    expect(server.context.signer).toBe(signer);
    // Its own copy of the chain config, with its own (here empty) list of colony pools.
    expect(server.context.chain).toEqual({ ...chain, colonyPoolAddresses: [] });
    const origin = new URL(url).origin;
    const unauthorized = await fetch(`${origin}/api/config`);
    expect(unauthorized.status).toBe(401);
    const response = await fetch(`${origin}/api/config`, { headers: { Authorization: `Bearer ${server.token}`, Origin: origin } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    expect(JSON.stringify(await response.json())).toContain(signer.address);
    const foreign = await fetch(`${origin}/api/config`, { headers: { Authorization: `Bearer ${server.token}`, Origin: 'https://untrusted.example' } });
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
    server.pauseWrites();
    expect(server.busy).toBe(false);
    await server.close();
    servers.pop();
    await expect(fetch(`${origin}/api/config`)).rejects.toThrow();
  });
});

it('browser sessions ignore host signing keys and retain the original buyer across wallet changes', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-browser-test-'));
  directories.push(dataDir);
  const buyer = Wallet.createRandom();
  const external = Wallet.createRandom();
  const server = await createAntsServer({ port: 0, dataDir, signer: buyer, address: buyer.address,
    chain: { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:8545', fallbackRpcUrls: [], explorerApiUrl: '' } });
  servers.push(server);
  // The external wallet is the buyer's authorized operator, so buyer reads stay on the originating buyer.
  vi.spyOn(server.context, 'deposits').mockReturnValue({ getOperator: async () => external.address } as never);
  const invalidate = vi.spyOn(server.context, 'invalidate');
  const noChange = await server.app.inject({ method: 'POST', url: '/api/wallet', headers: { authorization: `Bearer ${server.token}` }, payload: {} });
  expect(noChange.json().data).toEqual({ changed: false });
  expect(invalidate).not.toHaveBeenCalled();
  await server.app.inject({ method: 'POST', url: '/api/wallet', headers: { authorization: `Bearer ${server.token}` }, payload: { refresh: true } });
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(server.context.signer).toBeUndefined();
  expect(server.context.buyerAddress).toBe(buyer.address);
  const headers = { authorization: `Bearer ${server.token}` };
  expect((await server.app.inject({ method: 'POST', url: '/api/wallet', payload: { address: external.address, chainId: 31337 } })).statusCode).toBe(401);
  expect((await server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { address: external.address, chainId: 8453 } })).statusCode).toBe(400);
  expect(server.context.signer).toBeUndefined();
  expect((await server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { address: external.address, chainId: 31337 } })).statusCode).toBe(200);
  expect(await server.context.signer?.getAddress()).toBe(external.address);
  expect(server.context.buyerAddress).toBe(buyer.address);
  expect(server.context.signer).not.toBe(buyer);
  // A wallet-less sync (second tab, extension still reconnecting) keeps the connected signer.
  expect((await server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: {} })).json().data).toEqual({ changed: false });
  expect(await server.context.signer?.getAddress()).toBe(external.address);
  await server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { disconnect: true } });
  expect(server.context.signer).toBeUndefined();
  expect(server.context.address).toBe(external.address);
  const disconnectedConfig = (await server.app.inject({ url: '/api/config', headers })).json().data;
  expect(disconnectedConfig).toMatchObject({ readOnly: true, address: external.address });
});

it('shows a connected wallet its own buyer rewards unless it operates the originating buyer', async () => {
  vi.spyOn(AntsContext.prototype, 'selectRpc').mockResolvedValue();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ants-buyer-test-'));
  directories.push(dataDir);
  const buyer = Wallet.createRandom();
  const operator = Wallet.createRandom();
  const other = Wallet.createRandom();
  const server = await createAntsServer({ port: 0, dataDir, signer: buyer, address: buyer.address, onAuthorize: async () => {},
    chain: { chainId: 'base-local', evmChainId: 31337, rpcUrl: 'http://127.0.0.1:8545', fallbackRpcUrls: [], explorerApiUrl: '' } });
  servers.push(server);
  vi.spyOn(server.context, 'deposits').mockReturnValue({ getOperator: async () => operator.address } as never);
  const headers = { authorization: `Bearer ${server.token}` };
  const connect = (address: string) => server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { address, chainId: 31337 } });
  const config = async () => (await server.app.inject({ url: '/api/config', headers })).json().data;

  await connect(other.address);
  expect(server.context.buyerAddress).toBe(other.address);
  expect(await config()).toMatchObject({ buyerAddress: other.address, canAuthorize: false });
  expect((await server.app.inject({ method: 'POST', url: '/api/wallet/authorize', headers })).statusCode).toBe(400);

  await connect(operator.address);
  expect(server.context.buyerAddress).toBe(buyer.address);
  expect(await config()).toMatchObject({ buyerAddress: buyer.address, canAuthorize: true });

  await connect(buyer.address);
  expect(server.context.buyerAddress).toBe(buyer.address);

  await server.app.inject({ method: 'POST', url: '/api/wallet', headers, payload: { disconnect: true } });
  expect(server.context.buyerAddress).toBe(buyer.address);
});
