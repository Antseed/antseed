import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { ChannelsClient, DepositsClient, loadOrCreateIdentity, type StoredChannel } from '@antseed/node';
import { openChannelStore } from '../../payment-utils.js';
import { createBuyerIdentity } from '../../../buyer-identities/store.js';
import { registerBuyerChannelsCommand } from './channels.js';
import { registerBuyerWithdrawCommand } from './withdraw.js';
import { MISSING_ON_CHAIN, buyerChannel, buyerCommandHarness, onChain, stubChannelsContract } from './test-helpers.js';
import {
  CHANNEL_CLOSE_GRACE_PERIOD_SECONDS,
  resolveBuyerChannelById,
  secondsUntilChannelWithdrawReady,
} from './channel-withdraw.js';

function channel(sessionId: string): StoredChannel {
  return {
    sessionId,
    peerId: 'peer',
    role: 'buyer',
    sellerEvmAddr: '0x' + '11'.repeat(20),
    buyerEvmAddr: '0x' + '22'.repeat(20),
    nonce: 0,
    authMax: '1000000',
    previousConsumption: '0',
    tokensDelivered: '0',
    deadline: 0,
    previousSessionId: '',
    requestCount: 0,
    reservedAt: 0,
    settledAt: null,
    settledAmount: null,
    status: 'active',
    latestBuyerSig: null,
    latestSpendingAuthSig: null,
    latestMetadata: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

test('resolveBuyerChannelById accepts exact ids and unique prefixes', () => {
  const first = channel('0x' + 'aa'.repeat(32));
  const second = channel('0x' + 'bb'.repeat(32));

  assert.equal(resolveBuyerChannelById([first, second], first.sessionId), first);
  assert.equal(resolveBuyerChannelById([first, second], '0xaaaa'), first);
});

test('resolveBuyerChannelById rejects ambiguous prefixes', () => {
  const first = channel('0xaaaa' + '11'.repeat(30));
  const second = channel('0xaaaa' + '22'.repeat(30));

  assert.throws(
    () => resolveBuyerChannelById([first, second], '0xaaaa'),
    /ambiguous/i,
  );
});

test('secondsUntilChannelWithdrawReady tracks 15 minute timeout grace period', () => {
  assert.equal(
    secondsUntilChannelWithdrawReady(0n, 100),
    CHANNEL_CLOSE_GRACE_PERIOD_SECONDS,
  );
  assert.equal(
    secondsUntilChannelWithdrawReady(100n, 100 + CHANNEL_CLOSE_GRACE_PERIOD_SECONDS - 1),
    1,
  );
  assert.equal(
    secondsUntilChannelWithdrawReady(100n, 100 + CHANNEL_CLOSE_GRACE_PERIOD_SECONDS),
    0,
  );
});

for (const operation of ['list', 'request-close', 'withdraw', 'close'] as const) {
  test(`${operation} includes one-off channels from the current buyer's store`, async (context) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'antseed-channel-recovery-'));
    context.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const identity = await loadOrCreateIdentity(dataDir);
    const videoChannel = {
      ...channel('0x' + 'cc'.repeat(32)),
      buyerEvmAddr: identity.wallet.address,
      channelKind: 'one_off' as const,
      oneOffRequestId: 'video-1',
      reserveMaxAmount: '4200000',
      confirmedReserveAmount: '4200000',
    };
    const store = openChannelStore(dataDir);
    try {
      store.upsertChannel(videoChannel);
      store.upsertChannel({ ...videoChannel, sessionId: 'free', channelKind: 'free' });
      store.upsertChannel({ ...videoChannel, sessionId: 'other-buyer', buyerEvmAddr: '0x' + '33'.repeat(20) });
    } finally {
      store.close();
    }
    const configPath = join(dataDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ payments: { crypto: { chainId: 'base-local' } } }));
    stubChannelsContract(context);
    context.mock.method(ChannelsClient.prototype, 'getSession', async () => ({
      buyer: identity.wallet.address,
      status: 1,
      deposit: 4_200_000n,
      settled: 850_000n,
      closeRequestedAt: operation === 'withdraw' ? BigInt(Math.floor(Date.now() / 1000) - 901) : 0n,
    }));
    context.mock.method(DepositsClient.prototype, 'getOperator', async () => identity.wallet.address);
    const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
    const withdraw = context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');
    const output = context.mock.method(console, 'log', () => {});
    const errors = context.mock.method(console, 'error', () => {});
    context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`Unexpected process.exit(${code})`); });
    const program = new Command()
      .option('--data-dir <path>', '', dataDir)
      .option('--config <path>', '', configPath);
    registerBuyerChannelsCommand(program.command('buyer'));

    const args = ['buyer', 'channels', ...(operation === 'list' ? ['--json'] : [operation, videoChannel.sessionId])];
    if (operation === 'close') {
      await assert.rejects(program.parseAsync(args, { from: 'user' }), /process.exit\(1\)/);
      assert.match(errors.mock.calls.map((call) => call.arguments.join(' ')).join('\n'), /request-close/);
      assert.equal(requestClose.mock.callCount(), 0);
      assert.equal(withdraw.mock.callCount(), 0);
      return;
    }

    await program.parseAsync(args, { from: 'user' });

    if (operation === 'list') {
      const result = JSON.parse(String(output.mock.calls.at(-1)!.arguments[0]));
      assert.deepEqual(result.map((entry: StoredChannel) => entry.sessionId), [videoChannel.sessionId]);
    } else {
      const transaction = operation === 'request-close' ? requestClose : withdraw;
      assert.equal(transaction.mock.callCount(), 1);
      assert.equal(transaction.mock.calls[0]!.arguments[1], videoChannel.sessionId);
      if (operation === 'withdraw') assert.match(String(output.mock.calls.at(-1)!.arguments[0]), /3\.35 USDC/);
    }
  });
}

// The chain can hold a reserve for a channel this data directory has no row for; its full id is enough to exit it.
test('channels request-close starts the exit for a full channel id the store has no row for', async (context) => {
  const harness = await buyerCommandHarness(context);
  const id = '0x' + 'B4'.repeat(32);
  const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
  context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`Unexpected process.exit(${code})`); });

  const { stdout } = await harness.run(registerBuyerChannelsCommand, ['channels', 'request-close', id, '--json'], { [id.toLowerCase()]: onChain(harness.buyer, 1) });

  assert.deepEqual(JSON.parse(stdout), { channelId: id.toLowerCase(), transaction: 'close-tx', withdrawAfterSeconds: CHANNEL_CLOSE_GRACE_PERIOD_SECONDS });
  assert.equal(requestClose.mock.calls[0]!.arguments[1], id.toLowerCase());
});

test('channels withdraw releases the reserve of a full channel id the store has no row for', async (context) => {
  const harness = await buyerCommandHarness(context);
  const id = '0x' + 'b5'.repeat(32);
  const withdraw = context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');
  context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`Unexpected process.exit(${code})`); });

  const { stdout } = await harness.run(registerBuyerChannelsCommand, ['channels', 'withdraw', id, '--json'], {
    [id]: { ...onChain(harness.buyer, 1, 250_000n), closeRequestedAt: BigInt(Math.floor(Date.now() / 1000) - 901) },
  });

  assert.deepEqual(JSON.parse(stdout), { channelId: id, transaction: 'withdraw-tx', deposit: '1000000', settled: '250000', estimatedRefund: '750000' });
  assert.equal(withdraw.mock.calls[0]!.arguments[1], id);
});

for (const operation of ['request-close', 'withdraw'] as const) {
  test(`channels ${operation} refuses a full channel id that belongs to another buyer on-chain`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const id = '0x' + 'b6'.repeat(32);
    const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
    const withdraw = context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');

    const message = await runFailing(context, () => harness.run(registerBuyerChannelsCommand, ['channels', operation, id], { [id]: onChain('0x' + '77'.repeat(20), 1) }));

    assert.match(message, /is not the on-chain buyer for this channel/);
    assert.equal(requestClose.mock.callCount() + withdraw.mock.callCount(), 0);
  });

  test(`channels ${operation} still refuses a prefix or a short id the store has no row for`, async (context) => {
    const harness = await buyerCommandHarness(context);
    harness.seed(buyerChannel('0x' + 'b7'.repeat(32), harness.buyer));
    context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`process.exit(${code})`); });

    await assert.rejects(
      harness.run(registerBuyerChannelsCommand, ['channels', operation, '0xb8b8'], {}),
      /No local buyer channel found for 0xb8b8/,
    );
  });
}

test('channels withdraw says when no channel with the id is recorded on-chain', async (context) => {
  const harness = await buyerCommandHarness(context);
  const id = '0x' + 'b9'.repeat(32);
  const withdraw = context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');

  const message = await runFailing(context, () => harness.run(registerBuyerChannelsCommand, ['channels', 'withdraw', id], { [id]: MISSING_ON_CHAIN }));

  assert.match(message, /On-chain channel is none; nothing active remains to withdraw/);
  assert.equal(withdraw.mock.callCount(), 0);
});

// `channels` declares --json too, so commander gives it the flag: every placement a user can type must print JSON.
for (const placement of ['after the subcommand', 'before the subcommand'] as const) {
  const argv = (subcommand: string, ...rest: string[]) => (placement === 'after the subcommand'
    ? ['channels', subcommand, ...rest, '--json']
    : ['channels', '--json', subcommand, ...rest]);

  test(`channels list prints JSON with --json ${placement}`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const id = '0x' + 'a1'.repeat(32);
    harness.seed(buyerChannel(id, harness.buyer));
    const { stdout } = await harness.run(registerBuyerChannelsCommand, argv('list'), { [id]: onChain(harness.buyer, 1) });
    assert.deepEqual(JSON.parse(stdout).map((entry: StoredChannel) => entry.sessionId), [id]);
  });

  test(`channels request-close prints JSON with --json ${placement}`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const id = '0x' + 'a2'.repeat(32);
    harness.seed(buyerChannel(id, harness.buyer));
    context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
    const { stdout } = await harness.run(registerBuyerChannelsCommand, argv('request-close', id), { [id]: onChain(harness.buyer, 1) });
    assert.deepEqual(JSON.parse(stdout), { channelId: id, transaction: 'close-tx', withdrawAfterSeconds: CHANNEL_CLOSE_GRACE_PERIOD_SECONDS });
  });

  test(`channels withdraw prints JSON with --json ${placement}`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const id = '0x' + 'a3'.repeat(32);
    harness.seed(buyerChannel(id, harness.buyer));
    context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');
    const closing = { ...onChain(harness.buyer, 1, 250_000n), closeRequestedAt: BigInt(Math.floor(Date.now() / 1000) - CHANNEL_CLOSE_GRACE_PERIOD_SECONDS - 1) };
    const { stdout } = await harness.run(registerBuyerChannelsCommand, argv('withdraw', id), { [id]: closing });
    assert.deepEqual(JSON.parse(stdout), { channelId: id, transaction: 'withdraw-tx', deposit: '1000000', settled: '250000', estimatedRefund: '750000' });
  });
}

for (const placement of ['after the subcommand', 'before the subcommand'] as const) {
  const argv = (...flags: string[]) => (placement === 'after the subcommand'
    ? ['channels', 'list', ...flags, '--json']
    : ['channels', ...flags, 'list', '--json']);

  test(`channels list honours --status ${placement}`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const active = '0x' + 'b1'.repeat(32);
    const settled = '0x' + 'b2'.repeat(32);
    harness.seed(buyerChannel(active, harness.buyer), buyerChannel(settled, harness.buyer, { status: 'settled' }));
    const { stdout } = await harness.run(registerBuyerChannelsCommand, argv('--status', 'settled'), { [active]: onChain(harness.buyer, 1), [settled]: onChain(harness.buyer, 2) });
    assert.deepEqual(JSON.parse(stdout).map((entry: StoredChannel) => entry.sessionId), [settled]);
  });

  test(`channels list honours --limit ${placement}`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const newest = '0x' + 'b3'.repeat(32);
    const oldest = '0x' + 'b4'.repeat(32);
    harness.seed(buyerChannel(newest, harness.buyer), buyerChannel(oldest, harness.buyer));
    const { stdout } = await harness.run(registerBuyerChannelsCommand, argv('--limit', '1'), { [newest]: onChain(harness.buyer, 1), [oldest]: onChain(harness.buyer, 1) });
    assert.equal(JSON.parse(stdout).length, 1);
  });
}

test('channels list without --status or --limit lists every channel', async (context) => {
  const harness = await buyerCommandHarness(context);
  const first = '0x' + 'b5'.repeat(32);
  const second = '0x' + 'b6'.repeat(32);
  harness.seed(buyerChannel(first, harness.buyer), buyerChannel(second, harness.buyer, { status: 'settled' }));
  const { stdout } = await harness.run(registerBuyerChannelsCommand, ['channels', 'list', '--json'], { [first]: onChain(harness.buyer, 1), [second]: onChain(harness.buyer, 2) });
  assert.equal(JSON.parse(stdout).length, 2);
});

test('channels request-close without --json prints text', async (context) => {
  const harness = await buyerCommandHarness(context);
  const id = '0x' + 'a4'.repeat(32);
  harness.seed(buyerChannel(id, harness.buyer));
  context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
  const { stdout } = await harness.run(registerBuyerChannelsCommand, ['channels', 'request-close', id], { [id]: onChain(harness.buyer, 1) });
  assert.match(stdout, /Transaction: close-tx/);
  assert.throws(() => JSON.parse(stdout));
});

test('channels --status active leaves out a channel the seller settled on-chain', async (context) => {
  const harness = await buyerCommandHarness(context);
  const settledId = '0x' + 'ee'.repeat(32);
  harness.seed(buyerChannel(settledId, harness.buyer));

  const { stdout } = await harness.run(registerBuyerChannelsCommand, ['channels', '--status', 'active', '--json'], {
    [settledId]: onChain(harness.buyer, 2, 400_000n),
  });

  assert.deepEqual(JSON.parse(stdout), []);
});

const NO_AUTHORIZED_WALLET = '0x' + '00'.repeat(20);
const OTHER_WALLET = '0x' + '55'.repeat(20);

/** The command exits 1: return what the failing spinner printed (ora writes to stderr directly). */
async function runFailing(context: TestContext, run: () => Promise<unknown>): Promise<string> {
  const written: string[] = [];
  context.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
  context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`process.exit(${code})`); });
  await assert.rejects(run(), /process\.exit\(1\)/);
  return written.join('');
}

for (const step of ['request-close', 'withdraw'] as const) {
  test(`channels ${step} with no authorized wallet says how to set one and sends nothing`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const id = '0x' + 'c1'.repeat(32);
    harness.seed(buyerChannel(id, harness.buyer, { status: 'ghost' }));
    const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
    const withdraw = context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');
    const state = step === 'withdraw'
      ? { ...onChain(harness.buyer, 1), closeRequestedAt: BigInt(Math.floor(Date.now() / 1000) - CHANNEL_CLOSE_GRACE_PERIOD_SECONDS - 1) }
      : onChain(harness.buyer, 1);

    const printed = await runFailing(context, () => harness.run(
      registerBuyerChannelsCommand, ['channels', step, '0xc1c1'], { [id]: state }, { authorizedWallet: NO_AUTHORIZED_WALLET },
    ));

    assert.match(printed, /No authorized wallet is set/);
    assert.match(printed, /antseed buyer set-authorized-wallet --self/);
    assert.equal(requestClose.mock.callCount(), 0);
    assert.equal(withdraw.mock.callCount(), 0);
  });
}

test('channels request-close and withdraw --identity exit with that identity\'s wallet, and the next step names it', async (context) => {
  const harness = await buyerCommandHarness(context);
  const team = (await createBuyerIdentity(harness.dataDir, 'team-a')).address!;
  const id = '0x' + 'c3'.repeat(32);
  const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
  const withdraw = context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');
  const run = (step: string, closeRequestedAt: bigint, authorizedWallet = team) => harness.run(
    registerBuyerChannelsCommand, ['channels', step, id, '--identity', 'team-a'], { [id]: { ...onChain(team, 1), closeRequestedAt } }, { authorizedWallet },
  );
  const signer = async (call: { arguments: unknown[] }) => (call.arguments[0] as { address: string }).address;

  const { stdout } = await run('request-close', 0n);
  assert.match(stdout, new RegExp(`channels withdraw ${id} --identity team-a`));
  await run('withdraw', BigInt(Math.floor(Date.now() / 1000) - 901));
  assert.deepEqual([await signer(requestClose.mock.calls[0]!), await signer(withdraw.mock.calls[0]!)], [team, team]);

  const printed = await runFailing(context, () => run('request-close', 0n, NO_AUTHORIZED_WALLET));
  // Not the advice to fund the workspace's signing key and hand it the deposits.
  assert.match(printed, /Authorize a separate wallet in the Gateway Console/);
  assert.doesNotMatch(printed, /--self/);
  // A gateway's Default workspace has an identity too.
  const printedDefault = await runFailing(context, () => harness.run(
    registerBuyerChannelsCommand, ['channels', 'request-close', id, '--identity', 'default'], { [id]: onChain(harness.buyer, 1) }, { authorizedWallet: NO_AUTHORIZED_WALLET },
  ));
  assert.match(printedDefault, /Authorize a separate wallet in the Gateway Console/);
  assert.doesNotMatch(printedDefault, /--self/);
});

test('channels request-close when another wallet is authorized names it and sends nothing', async (context) => {
  const harness = await buyerCommandHarness(context);
  const id = '0x' + 'c2'.repeat(32);
  harness.seed(buyerChannel(id, harness.buyer));
  const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');

  const printed = await runFailing(context, () => harness.run(
    registerBuyerChannelsCommand, ['channels', 'request-close', id], { [id]: onChain(harness.buyer, 1) }, { authorizedWallet: OTHER_WALLET },
  ));

  assert.match(printed, new RegExp(`Only the authorized wallet ${OTHER_WALLET}`));
  assert.equal(requestClose.mock.callCount(), 0);
});

// The buyer's record can be ahead of the chain: a refused video's channel is stored as settled before the seller's close lands.
for (const status of ['settled', 'timeout', 'ghost'] as const) {
  test(`channels request-close goes out for a channel stored as ${status} that is still open on-chain`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const id = '0x' + 'd1'.repeat(32);
    harness.seed(buyerChannel(id, harness.buyer, { status, channelKind: 'one_off', oneOffRequestId: 'video-1' }));
    const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
    context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`process.exit(${code})`); });

    const { stdout } = await harness.run(registerBuyerChannelsCommand, ['channels', 'request-close', id, '--json'], { [id]: onChain(harness.buyer, 1) });

    assert.equal(JSON.parse(stdout).transaction, 'close-tx');
    assert.deepEqual(requestClose.mock.calls.map((call) => call.arguments[1]), [id]);
  });
}

for (const [label, state] of [
  ['settled', (buyer: string) => onChain(buyer, 2)],
  ['timed out', (buyer: string) => onChain(buyer, 3)],
  ['none', () => MISSING_ON_CHAIN],
] as const) {
  test(`channels request-close names the on-chain status "${label}" and sends nothing`, async (context) => {
    const harness = await buyerCommandHarness(context);
    const id = '0x' + 'd2'.repeat(32);
    harness.seed(buyerChannel(id, harness.buyer, { status: 'settled' }));
    const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');

    const printed = await runFailing(context, () => harness.run(
      registerBuyerChannelsCommand, ['channels', 'request-close', id], { [id]: state(harness.buyer) },
    ));

    assert.match(printed, new RegExp(`On-chain channel is ${label}, not active`));
    assert.equal(requestClose.mock.callCount(), 0);
  });
}

test('buyer withdraw with no authorized wallet says how to set one and sends nothing', async (context) => {
  const harness = await buyerCommandHarness(context);
  const withdraw = context.mock.method(DepositsClient.prototype, 'withdraw', async () => 'withdraw-tx');

  const printed = await runFailing(context, () => harness.run(
    registerBuyerWithdrawCommand, ['withdraw', '1'], {}, { authorizedWallet: NO_AUTHORIZED_WALLET },
  ));

  assert.match(printed, /antseed buyer set-authorized-wallet --self/);
  assert.equal(withdraw.mock.callCount(), 0);
});

test('channels request-close and withdraw --identity normalize full ids without local rows and print no success text on failed checks', async (context) => {
  const harness = await buyerCommandHarness(context);
  const workspace = (await createBuyerIdentity(harness.dataDir, 'workspace-a')).address!;
  const canonicalId = '0x' + 'ab'.repeat(32);
  const paddedUpperId = `  0X${'AB'.repeat(32)}  `;
  const readyCloseAt = BigInt(Math.floor(Date.now() / 1000) - CHANNEL_CLOSE_GRACE_PERIOD_SECONDS - 1);

  const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx');
  const withdraw = context.mock.method(ChannelsClient.prototype, 'withdraw', async () => 'withdraw-tx');
  context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`process.exit(${code})`); });

  const rc = await harness.run(
    registerBuyerChannelsCommand,
    ['channels', 'request-close', paddedUpperId, '--identity', 'workspace-a', '--json'],
    { [canonicalId]: onChain(workspace, 1) },
    { authorizedWallet: workspace },
  );
  assert.deepEqual(JSON.parse(rc.stdout), {
    channelId: canonicalId,
    transaction: 'close-tx',
    withdrawAfterSeconds: CHANNEL_CLOSE_GRACE_PERIOD_SECONDS,
  });

  const wd = await harness.run(
    registerBuyerChannelsCommand,
    ['channels', 'withdraw', paddedUpperId, '--identity', 'workspace-a', '--json'],
    { [canonicalId]: { ...onChain(workspace, 1, 200_000n), closeRequestedAt: readyCloseAt } },
    { authorizedWallet: workspace },
  );
  assert.deepEqual(JSON.parse(wd.stdout), {
    channelId: canonicalId,
    transaction: 'withdraw-tx',
    deposit: '1000000',
    settled: '200000',
    estimatedRefund: '800000',
  });
  assert.deepEqual(
    [await requestClose.mock.calls[0]!.arguments[0]!.getAddress(), requestClose.mock.calls[0]!.arguments[1]],
    [workspace, canonicalId],
  );
  assert.deepEqual(
    [await withdraw.mock.calls[0]!.arguments[0]!.getAddress(), withdraw.mock.calls[0]!.arguments[1]],
    [workspace, canonicalId],
  );

  const successText = /Close requested|Requested timeout close|Reserve returned|Withdrew reserved funds/i;
  for (const step of ['request-close', 'withdraw'] as const) {
    const validState = step === 'withdraw' ? { ...onChain(workspace, 1), closeRequestedAt: readyCloseAt } : onChain(workspace, 1);

    const runCheckedFailure = async (state: typeof validState, setup?: () => Array<{ mock: { restore(): void } }>): Promise<string> => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const writeMock = context.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
      const extraMocks: Array<{ mock: { restore(): void } }> = [];
      try {
        await assert.rejects(
          async () => {
            const runPromise = harness.run(
              registerBuyerChannelsCommand,
              ['channels', step, canonicalId, '--identity', 'workspace-a'],
              { [canonicalId]: state },
              { authorizedWallet: workspace },
            );
            extraMocks.push(context.mock.method(console, 'log', (...args: unknown[]) => { stdout.push(args.join(' ')); }));
            if (setup) extraMocks.push(...setup());
            await runPromise;
          },
          /process\.exit\(1\)/,
        );
      } finally {
        for (const mock of extraMocks.reverse()) mock.mock.restore();
        writeMock.mock.restore();
      }
      return `${stdout.join('\n')}\n${stderr.join('\n')}`;
    };

    const txCallsBefore = requestClose.mock.callCount() + withdraw.mock.callCount();

    // 1. Wrong on-chain buyer.
    const wrongBuyerOut = await runCheckedFailure({ ...validState, buyer: OTHER_WALLET });
    assert.match(wrongBuyerOut, /is not the on-chain buyer/);
    assert.doesNotMatch(wrongBuyerOut, successText);
    assert.equal(requestClose.mock.callCount() + withdraw.mock.callCount(), txCallsBefore);

    // 2. Authorized-wallet lookup failure.
    const opFailOut = await runCheckedFailure(validState, () => [
      context.mock.method(DepositsClient.prototype, 'getOperator', async () => { throw new Error('rpc unavailable'); }),
    ]);
    assert.match(opFailOut, /rpc unavailable/);
    assert.doesNotMatch(opFailOut, successText);
    assert.equal(requestClose.mock.callCount() + withdraw.mock.callCount(), txCallsBefore);

    // 3. Transaction gas-estimation failure.
    const gasFailOut = await runCheckedFailure(validState, () => [
      context.mock.method(ChannelsClient.prototype, step === 'request-close' ? 'requestClose' : 'withdraw', async () => {
        throw new Error('estimateGas failed');
      }),
    ]);
    assert.match(gasFailOut, /estimateGas failed/);
    assert.doesNotMatch(gasFailOut, successText);
  }
});
