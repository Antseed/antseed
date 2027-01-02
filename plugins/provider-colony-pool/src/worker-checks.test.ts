import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { poolSocketUrl, PoolWorker, queryWorkerStats, type PoolWorkerOptions } from './worker.js';
import { sealedService } from './sealed-service.js';

describe('pool connection URL', () => {
  it('takes wss:// anywhere, and ws:// only to a pool on this machine', () => {
    expect(poolSocketUrl('wss://pool.example.com')).toBe('wss://pool.example.com/');
    for (const local of ['ws://127.0.0.1:8790', 'ws://localhost:8790', 'ws://[::1]:8790', 'ws://127.8.9.10:8790']) {
      expect(() => poolSocketUrl(local)).not.toThrow();
    }
    // The control frames the worker acts on would cross the network in the clear.
    for (const remote of ['ws://pool.example.com', 'ws://10.0.0.5:8790', 'ws://127.0.0.1.example.com']) {
      expect(() => poolSocketUrl(remote)).toThrow(/must use wss:\/\//);
    }
    expect(() => poolSocketUrl('https://pool.example.com')).toThrow(/must be wss:\/\//);
  });

  it('refuses a plaintext remote pool for serving and for stats', () => {
    const key = Wallet.createRandom().privateKey;
    expect(() => new PoolWorker({
      poolUrl: 'ws://pool.example.com', sealedService: sealedService('127.0.0.1:1'), services: ['s'], privateKey: key,
    })).toThrow(/must use wss:\/\//);
    expect(() => queryWorkerStats('ws://pool.example.com', key)).toThrow(/must use wss:\/\//);
  });
});

describe('local-model workers', () => {
  it('can no longer be built: a worker with its own key and model server is refused', () => {
    const local = { poolUrl: 'ws://127.0.0.1:1', baseUrl: 'http://127.0.0.1:8080', services: ['s'], privateKey: Wallet.createRandom().privateKey };
    expect(() => new PoolWorker(local as unknown as PoolWorkerOptions)).toThrow(/only through a sealed service/);
  });
});
