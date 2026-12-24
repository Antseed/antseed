import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntseedNode } from '../src/node.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { decodeFreeTierDelegationsHeader, type FreeTierDelegation } from '../src/payments/free-tier-delegation.js';
import {
  computeFreeUsageChannelId,
  FREE_USAGE_OPEN_TYPES,
  makeFreeUsageDomain,
} from '../src/payments/evm/signatures.js';

const dirs: string[] = [];
const nodes: AntseedNode[] = [];

afterEach(async () => {
  for (const node of nodes.splice(0)) await node.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function defaultHandlerHeader(node: AntseedNode): string | null {
  const handler = (node as unknown as { _buyerHandler: { _deps: { freeTierDelegationsHeader?: () => string | null } } })._buyerHandler;
  return handler._deps.freeTierDelegationsHeader?.() ?? null;
}

describe('default buyer free-tier delegations', () => {
  it('sends the configured delegations and picks up replacements', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'antseed-free-tier-node-'));
    dirs.push(dataDir);
    const node = new AntseedNode({ role: 'buyer', dataDir, bootstrapNodes: [], noOfficialBootstrap: true });
    nodes.push(node);
    await node.start();
    expect(defaultHandlerHeader(node)).toBeNull();

    const delegation: FreeTierDelegation = {
      staker: `0x${'aa'.repeat(20)}`,
      buyer: node.identity!.wallet.address,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      signature: `0x${'11'.repeat(65)}`,
    };
    node.setFreeTierDelegations([delegation]);
    expect(decodeFreeTierDelegationsHeader(defaultHandlerHeader(node)!, delegation.buyer)).toEqual([delegation]);
  });
});

describe('seller free-tier service classification', () => {
  it('counts a unit-priced service as paid, like the request handler does', () => {
    const node = new AntseedNode({ role: 'seller', bootstrapNodes: [], noOfficialBootstrap: true });
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    node.registerProvider({
      name: 'images',
      services: ['paid-image', 'free-image', 'paid-chat', 'free-chat'],
      pricing: { defaults: free, services: { 'paid-chat': { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.1 } } },
      serviceUnitBillingModels: {
        'paid-image': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.02 }] } },
        'free-image': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } },
      },
      maxConcurrency: 1,
      handleRequest: async () => { throw new Error('unused'); },
      getCapacity: () => ({ current: 0, max: 1 }),
    } as never);
    const offered = (node as unknown as { _offeredServicesByPrice(): { paid: string[]; free: string[] } })._offeredServicesByPrice();
    expect(offered.paid.sort()).toEqual(['paid-chat', 'paid-image']);
    expect(offered.free.sort()).toEqual(['free-chat', 'free-image']);
  });

  it('keeps a free route eligible when another provider charges for the same model and supports protocol-level free routes', () => {
    const node = new AntseedNode({ role: 'seller', bootstrapNodes: [], noOfficialBootstrap: true });
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const paid = { inputUsdPerMillion: 1, outputUsdPerMillion: 5 };
    node.registerProvider({
      name: 'paid-provider',
      services: ['shared-model'],
      pricing: { defaults: paid },
      maxConcurrency: 1,
      handleRequest: async () => { throw new Error('unused'); },
      getCapacity: () => ({ current: 0, max: 1 }),
    } as never);
    node.registerProvider({
      name: 'free-provider',
      services: ['shared-model', 'mixed-protocol-model'],
      pricing: { defaults: free },
      serviceApiProtocols: { 'mixed-protocol-model': ['openai-chat-completions', 'openai-images'] },
      serviceUnitBillingModels: {
        'mixed-protocol-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.02 }] } },
      },
      maxConcurrency: 1,
      handleRequest: async () => { throw new Error('unused'); },
      getCapacity: () => ({ current: 0, max: 1 }),
    } as never);

    const offered = (node as unknown as { _offeredServicesByPrice(): { paid: string[]; free: string[] } })._offeredServicesByPrice();
    expect(offered.paid.sort()).toEqual(['mixed-protocol-model', 'shared-model']);
    expect(offered.free.sort()).toEqual(['mixed-protocol-model', 'shared-model']);
  });

  it('admits FreeUsageOpen without restart after a free service becomes available on a dynamic provider', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'antseed-dynamic-free-'));
    dirs.push(dataDir);
    const freeUsageAddress = '0x0165878A594ca255338adfa4d48449f69242Eb8F';
    const chainId = 31337;
    const dynamicServices: string[] = [];
    const node = new AntseedNode({
      role: 'seller',
      dataDir,
      dhtPort: 0,
      signalingPort: 0,
      bindHost: '127.0.0.1',
      natTraversal: false,
      bootstrapNodes: [],
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
      dhtOperationTimeoutMs: 200,
      freeTier: { maxRequestsPerAddress: 5, maxRequestsPerIp: 5 },
      payments: {
        enabled: true,
        rpcUrl: 'http://127.0.0.1:8545',
        chainId,
        freeUsageAddress,
      } as never,
    });
    nodes.push(node);
    node.registerProvider({
      name: 'colony-pool',
      services: dynamicServices,
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      maxConcurrency: 1,
      handleRequest: async () => { throw new Error('unused'); },
      getCapacity: () => ({ current: 0, max: 1 }),
    } as never);

    await node.start();
    const manager = node.sellerFreeUsageManager!;
    expect(manager).not.toBeNull();
    const open = vi.spyOn(manager.client, 'open').mockResolvedValue('0xopen');
    const send = vi.fn();
    const mux = new PaymentMux({ send } as unknown as ConstructorParameters<typeof PaymentMux>[0]);
    const buyer = identityFromPrivateKeyHex('22'.repeat(32));

    const signOpen = async (saltByte: string) => {
      const salt = '0x' + saltByte.repeat(32);
      const channelId = computeFreeUsageChannelId(buyer.wallet.address, node.identity!.wallet.address, salt);
      const deadline = Math.floor(Date.now() / 1000) + 3600;
      const openSig = await buyer.wallet.signTypedData(
        makeFreeUsageDomain(chainId, freeUsageAddress),
        FREE_USAGE_OPEN_TYPES,
        { channelId, deadline: BigInt(deadline) },
      );
      return { channelId, salt, deadline, openSig };
    };
    const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

    // At startup no free services exist, so FreeUsageOpen is refused before spending gas.
    manager.handleOpen(buyer.peerId, await signOpen('11'), mux, '192.0.2.10');
    await drain();
    expect(open).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    // A free worker connects at runtime without restarting the node.
    dynamicServices.push('free-worker-model');
    manager.handleOpen(buyer.peerId, await signOpen('22'), mux, '192.0.2.10');
    await drain();
    expect(open).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });
});
