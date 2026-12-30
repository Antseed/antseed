import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AntseedNode, BlockedAddressError, toPeerId } from '@antseed/node';
import { configFromObject } from './loader.js';
import { networkNodeOptions } from './network.js';

test('an unset network section adds nothing to the node options beyond explicit dial policy', () => {
  assert.deepEqual(networkNodeOptions(undefined), { allowPrivateAddresses: false });
  assert.deepEqual(networkNodeOptions({ bootstrapNodes: [] }), { allowPrivateAddresses: false });
  assert.deepEqual(networkNodeOptions(configFromObject({}).network), { allowPrivateAddresses: false });
});

test('network settings reach the node options, and port 0 counts as a setting', () => {
  const network = configFromObject({
    network: {
      bootstrapNodes: ['127.0.0.1:40000'],
      dhtPort: 0,
      signalingPort: 0,
      bindHost: '127.0.0.1',
      natTraversal: false,
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
      dhtOperationTimeoutMs: 5000,
    },
  }).network;
  assert.deepEqual(networkNodeOptions(network), {
    dhtPort: 0,
    signalingPort: 0,
    bindHost: '127.0.0.1',
    natTraversal: false,
    noOfficialBootstrap: true,
    allowPrivateIPs: true,
    allowPrivateAddresses: true,
    dhtOperationTimeoutMs: 5000,
  });
});

test('a port flag wins over the config, 0 included; an unparsable flag leaves the config value', () => {
  const network = { bootstrapNodes: [], dhtPort: 7000, signalingPort: 7001 };
  assert.deepEqual(networkNodeOptions(network, { dhtPort: 0, signalingPort: 7101 }), { dhtPort: 0, signalingPort: 7101, allowPrivateAddresses: false });
  assert.deepEqual(networkNodeOptions(network, { dhtPort: Number.NaN }), { dhtPort: 7000, signalingPort: 7001, allowPrivateAddresses: false });
});

test('invalid network and auth-duration settings are refused', () => {
  assert.throws(() => configFromObject({ network: { dhtPort: 70000 } }), /network\.dhtPort must be an integer in range 0-65535/);
  assert.throws(() => configFromObject({ network: { signalingPort: -1 } }), /network\.signalingPort must be an integer in range 0-65535/);
  assert.throws(() => configFromObject({ network: { bindHost: ' ' } }), /network\.bindHost must be a non-empty string/);
  assert.throws(() => configFromObject({ network: { natTraversal: 'no' } }), /network\.natTraversal must be a boolean/);
  assert.throws(() => configFromObject({ network: { noOfficialBootstrap: 1 } }), /network\.noOfficialBootstrap must be a boolean/);
  assert.throws(() => configFromObject({ network: { allowPrivateIPs: 'yes' } }), /network\.allowPrivateIPs must be a boolean/);
  assert.throws(() => configFromObject({ network: { dhtOperationTimeoutMs: 0 } }), /network\.dhtOperationTimeoutMs must be an integer >= 1/);
  assert.throws(() => configFromObject({ payments: { defaultAuthDurationSecs: 0 } }), /payments\.defaultAuthDurationSecs must be an integer >= 1/);
  for (const bad of ['0.50', '-1', '', 500000, null]) {
    assert.throws(() => configFromObject({ payments: { maxTotalBudgetUsdc: bad } }), /payments\.maxTotalBudgetUsdc must be a whole number of USDC base units/);
  }
  assert.equal(configFromObject({ payments: { maxTotalBudgetUsdc: '500000' } }).payments.maxTotalBudgetUsdc, '500000');
});

test('custom public bootstrap nodes alone keep the outbound private-address guard enabled', async () => {
  const customPublicNetwork = configFromObject({
    network: {
      bootstrapNodes: ['bootstrap.example:6881'],
      noOfficialBootstrap: true,
    },
  }).network;
  assert.equal(networkNodeOptions(customPublicNetwork).allowPrivateAddresses, false);
  assert.equal(networkNodeOptions(configFromObject({}).network).allowPrivateAddresses, false);
  assert.equal(networkNodeOptions(configFromObject({ network: { allowPrivateIPs: true } }).network).allowPrivateAddresses, false);
  assert.equal(
    networkNodeOptions(configFromObject({ network: { noOfficialBootstrap: true, allowPrivateIPs: false } }).network).allowPrivateAddresses,
    false,
  );

  let acceptedSockets = 0;
  const openSockets: net.Socket[] = [];
  let onAccepted: (() => void) | undefined;
  const accepted = new Promise<void>((resolve) => { onAccepted = resolve; });
  const listener = net.createServer((socket) => {
    acceptedSockets += 1;
    openSockets.push(socket);
    onAccepted?.();
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address() as net.AddressInfo;

  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-cli-network-test-'));
  // Mirror `buyer/start.ts`, which supplies `allowPrivateIPs: true` before `networkNodeOptions(...)`.
  const guardedBuyer = new AntseedNode({
    role: 'buyer',
    dataDir,
    dhtPort: 0,
    bootstrapNodes: [],
    allowPrivateIPs: true,
    ...networkNodeOptions(customPublicNetwork),
  });
  const isolatedLocalNetwork = configFromObject({
    network: {
      bootstrapNodes: ['127.0.0.1:40000'],
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
    },
  }).network;
  assert.equal(networkNodeOptions(isolatedLocalNetwork).allowPrivateAddresses, true);
  const localBuyer = new AntseedNode({
    role: 'buyer',
    dataDir,
    dhtPort: 0,
    bootstrapNodes: [],
    allowPrivateIPs: true,
    ...networkNodeOptions(isolatedLocalNetwork),
  });

  const peer = {
    peerId: toPeerId('a'.repeat(40)),
    lastSeen: Date.now(),
    providers: [],
    publicAddress: `127.0.0.1:${port}`,
  };

  try {
    await guardedBuyer.start();
    await assert.rejects(() => guardedBuyer.connectToPeer(peer), BlockedAddressError);
    assert.equal(acceptedSockets, 0);

    await localBuyer.start();
    await localBuyer.connectToPeer(peer);
    await accepted;
    assert.equal(acceptedSockets, 1);
  } finally {
    await guardedBuyer.stop().catch(() => {});
    await localBuyer.stop().catch(() => {});
    for (const socket of openSockets) socket.destroy();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});
