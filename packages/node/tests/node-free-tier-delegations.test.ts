import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntseedNode } from '../src/node.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { decodeFreeTierDelegationsHeader, type FreeTierDelegation } from '../src/payments/free-tier-delegation.js';
import { createSignedFreeUsageOpen } from './helpers/signed-free-usage-open.js';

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

function testProvider(catalog: Omit<Provider, 'maxConcurrency' | 'handleRequest' | 'getCapacity'>): Provider {
  return {
    ...catalog,
    maxConcurrency: 1,
    handleRequest: async () => { throw new Error('unused'); },
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

describe('seller free-tier service classification', () => {
  it('counts a unit-priced service as paid, like the request handler does', () => {
    const node = new AntseedNode({ role: 'seller', bootstrapNodes: [], noOfficialBootstrap: true });
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    node.registerProvider(testProvider({
      name: 'images',
      services: ['paid-image', 'free-image', 'paid-chat', 'free-chat'],
      pricing: { defaults: free, services: { 'paid-chat': { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.1 } } },
      serviceUnitBillingModels: {
        'paid-image': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.02 }] } },
        'free-image': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } },
      },
    }));
    const offered = (node as unknown as { _offeredServicesByPrice(): { paid: string[]; free: string[] } })._offeredServicesByPrice();
    expect(offered.paid.sort()).toEqual(['paid-chat', 'paid-image']);
    expect(offered.free.sort()).toEqual(['free-chat', 'free-image']);
  });

  it('keeps a free route eligible when another provider charges for the same model and supports protocol-level free routes', () => {
    const node = new AntseedNode({ role: 'seller', bootstrapNodes: [], noOfficialBootstrap: true });
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const paid = { inputUsdPerMillion: 1, outputUsdPerMillion: 5 };
    node.registerProvider(testProvider({
      name: 'paid-provider',
      services: ['shared-model'],
      pricing: { defaults: paid },
    }));
    node.registerProvider(testProvider({
      name: 'free-provider',
      services: ['shared-model', 'mixed-protocol-model'],
      pricing: { defaults: free },
      serviceApiProtocols: { 'mixed-protocol-model': ['openai-chat-completions', 'openai-images'] },
      serviceUnitBillingModels: {
        'mixed-protocol-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.02 }] } },
      },
    }));

    const offered = (node as unknown as { _offeredServicesByPrice(): { paid: string[]; free: string[] } })._offeredServicesByPrice();
    expect(offered.paid.sort()).toEqual(['mixed-protocol-model', 'shared-model']);
    expect(offered.free.sort()).toEqual(['mixed-protocol-model', 'shared-model']);
  });

  it('distinguishes omitted vs explicitly empty serviceApiProtocols to match request billing fallback', () => {
    const node = new AntseedNode({ role: 'seller', bootstrapNodes: [], noOfficialBootstrap: true });
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const paidUnit = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.02 }] };
    const freeUnit = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0 }] };
    node.registerProvider(testProvider({
      name: 'unit-fallback',
      services: ['omitted-protocols', 'empty-protocols-paid-first', 'empty-protocols-free-first'],
      pricing: { defaults: free },
      serviceApiProtocols: {
        // Explicit empty protocol lists fall back only to the first configured unit-billing key.
        'empty-protocols-paid-first': [],
        'empty-protocols-free-first': [],
      },
      serviceUnitBillingModels: {
        'omitted-protocols': { 'openai-images': paidUnit, 'openai-audio-speech': freeUnit },
        'empty-protocols-paid-first': { 'openai-images': paidUnit, 'openai-audio-speech': freeUnit },
        'empty-protocols-free-first': { 'openai-audio-speech': freeUnit, 'openai-images': paidUnit },
      },
    }));

    const offered = (node as unknown as { _offeredServicesByPrice(): { paid: string[]; free: string[] } })._offeredServicesByPrice();
    // Omitted protocol list exposes all unit-billing protocols (includes free audio-speech).
    // Empty protocol list falls back only to the first key (paid -> not free; free -> free).
    expect(offered.free.sort()).toEqual(['empty-protocols-free-first', 'omitted-protocols']);
  });

  it('admits FreeUsageOpen without restart after a free service becomes available and enforces blockedBuyers', async () => {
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
      },
    });
    nodes.push(node);
    node.registerProvider(testProvider({
      name: 'colony-pool',
      services: dynamicServices,
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    }));

    await node.start();
    const manager = node.sellerFreeUsageManager!;
    expect(manager).not.toBeNull();
    const open = vi.spyOn(manager.client, 'open').mockResolvedValue('0xopen');
    const send = vi.fn();
    const mux = new PaymentMux({ send } as unknown as ConstructorParameters<typeof PaymentMux>[0]);
    const buyer = identityFromPrivateKeyHex('22'.repeat(32));
    const blockedBuyer = identityFromPrivateKeyHex('33'.repeat(32));

    const signOpen = (saltByte: string, signer = buyer) => createSignedFreeUsageOpen({
      buyerWallet: signer.wallet,
      sellerAddress: node.identity!.wallet.address,
      chainId,
      freeUsageContractAddress: freeUsageAddress,
      saltByte,
    });
    const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

    // At startup no free services exist, so FreeUsageOpen is refused before spending gas.
    manager.handleOpen(buyer.peerId, await signOpen('11'), mux, '192.0.2.10');
    await drain();
    expect(open).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    // A free worker connects at runtime without restarting the node.
    dynamicServices.push('free-worker-model');

    // A blocked buyer is still refused without calling open() or ACK.
    node.setBlockedBuyers([blockedBuyer.peerId]);
    manager.handleOpen(blockedBuyer.peerId, await signOpen('21', blockedBuyer), mux, '192.0.2.10');
    await drain();
    expect(open).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    // An eligible buyer is admitted without restart.
    manager.handleOpen(buyer.peerId, await signOpen('22'), mux, '192.0.2.10');
    await drain();
    expect(open).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });
});
