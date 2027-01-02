#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isAddress, Wallet } from 'ethers';
import { encodeWorkerPayoutLink } from '@antseed/node/payments';
import { parseWorkerModels, PoolWorker, queryWorkerStats } from './worker.js';
import { workerChannelsDomain, workerChannelVerifier, workerPoolClient, workerPoolCodeReader, workerPoolCreditReader } from './worker-chain.js';
import { fileLedgerStore } from './worker-ledger-store.js';
import { sealedService } from './sealed-service.js';
import { ALWAYS_WINDOW, ComputeWindowScheduler, parseComputeWindows } from './engine/compute-windows.js';

const USAGE = `Usage: antseed-pool-worker --pool <wss://url> --sealed-service <host:port> --services <service,...> [options]
       antseed-pool-worker --link-payout <wallet> --pool-contract <address> [--key-file, --chain-id, --rpc-url]

Joins an Antseed colony pool in front of a sealed inference service
(Antseed/spark-seal), which holds the only decryption key. This worker passes
requests, answers and the proof that the machine is locked on, and can read
none of them. Buyers encrypt to no worker whose proof they have not verified. It
is paid from the usage receipts the sealed service signs.

Options:
  --pool <url>          Pool WebSocket URL: wss://, or ws:// only to a pool on this
                        machine (the worker acts on its control frames)
  --sealed-service <host:port>
                        The sealed service. It must be on this machine (localhost,
                        127.0.0.1 or [::1]): reach another with ssh -L
  --services <list>     Services to serve; the sealed service picks its own model
  --models <list>       The model each service runs, as service=repo@revision with a
                        pinned revision; reported to the pool, which may require it
  --concurrency <n>     Requests to run at once (default 1)
  --compute-windows <spec>
                        Serve only within these local-time windows; semicolon-separated
                        "<days> <HH:MM>-<HH:MM>" entries, days a comma list of day names
                        (mon..sun), ranges (mon-fri) or "daily", e.g.
                        "mon-fri 09:00-18:00;sat,sun 10:00-14:00". A window ends by
                        24:00; split an overnight one in two. Outside a window the
                        worker stays joined but takes no new work; a window ending aborts
                        work still in flight after 2 minutes
  --key-file <path>     Worker key; created on first run (default ~/.antseed-worker/key).
                        What each channel paid this worker is kept next to it as
                        <path>.payments.json.
  --rpc-url <url>       RPC the worker checks each buyer request's channel on
                        (default: the chain's public RPC). Buyer requests whose
                        channel can't be checked are refused.
  --chain-id <id>       Chain whose Channels contract those checks read
                        (base-mainnet, base-sepolia, base-local; default base-mainnet)
  --channels-address <address>
                        Channels contract to read instead of the chain's default
  --no-serve-free       Refuse free requests. By default a pool that prices a model at
                        zero gets this worker's answers for it in full, for nothing
  --free-per-hour <n>   Most free requests to serve an hour (default: no cap)
  --stats               Print this worker's earnings and exit
  --link-payout <wallet>
                        Sign a link of this worker's earnings to <wallet> and print
                        its code; submit it from that wallet in the ANTS dashboard
                        (Rewards, Link a Mac). Needs --pool-contract. Sends nothing.
  --pool-contract <address>
                        The pool's contract (its seller address, from its operator)
`;

/** A link code is valid this long: long enough to open the dashboard, short enough not to linger. */
const PAYOUT_LINK_TTL_SECONDS = 7 * 24 * 3600;

function loadOrCreateKey(path: string): string {
  if (existsSync(path)) return readFileSync(path, 'utf-8').trim();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const key = Wallet.createRandom().privateKey;
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return key;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      pool: { type: 'string' },
      services: { type: 'string' },
      models: { type: 'string' },
      'sealed-service': { type: 'string' },
      concurrency: { type: 'string', default: '1' },
      'key-file': { type: 'string', default: join(homedir(), '.antseed-worker', 'key') },
      'rpc-url': { type: 'string' },
      'chain-id': { type: 'string', default: 'base-mainnet' },
      'channels-address': { type: 'string' },
      'no-serve-free': { type: 'boolean', default: false },
      'free-per-hour': { type: 'string' },
      'compute-windows': { type: 'string' },
      stats: { type: 'boolean', default: false },
      'link-payout': { type: 'string' },
      'pool-contract': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values['link-payout'] !== undefined) {
    const wallet = values['link-payout'];
    const pool = values['pool-contract'];
    if (!isAddress(wallet)) throw new Error('--link-payout must be a wallet address (0x…)');
    if (!pool || !isAddress(pool)) throw new Error('--link-payout needs --pool-contract <address>');
    const signer = new Wallet(loadOrCreateKey(values['key-file']!));
    const deadline = Math.floor(Date.now() / 1000) + PAYOUT_LINK_TTL_SECONDS;
    const link = await workerPoolClient(values['chain-id']!, pool, values['rpc-url']).signPayoutAuthorization(signer, wallet, deadline);
    console.log(`worker ${link.worker} → payout ${link.payout} (valid 7 days)`);
    console.log('Submit this code from that wallet in the ANTS dashboard (Rewards, Link a Mac):');
    console.log(encodeWorkerPayoutLink(link));
    return;
  }
  if (values.help || !values.pool || (!values.stats && (!values.services || !values['sealed-service']))) {
    process.stdout.write(USAGE);
    process.exit(values.help ? 0 : 1);
  }
  if (values.stats) {
    const stats = await queryWorkerStats(values.pool, loadOrCreateKey(values['key-file']!));
    const usdc = (units: string): string => (Number(units) / 1e6).toFixed(6);
    console.log(`worker address: ${stats.address}`);
    console.log(`earned today ${usdc(stats.earnedToday)} · 7 days ${usdc(stats.earnedLast7Days)} · total ${usdc(stats.earnedTotal)} USDC`);
    console.log(`${stats.requestsTotal} requests · earnings are the pool's estimates; claimable USDC is on the pool contract`);
    return;
  }
  const concurrency = Number.parseInt(values.concurrency!, 10);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('--concurrency must be a positive whole number');

  const rawFreePerHour = values['free-per-hour'];
  if (rawFreePerHour !== undefined && !/^\d+$/.test(rawFreePerHour)) throw new Error('--free-per-hour must be a whole number');
  const freePerHour = rawFreePerHour === undefined ? undefined : Number(rawFreePerHour);

  const services = values.services!.split(',').map((name) => name.trim()).filter(Boolean);
  if (services.some((name) => name.includes('='))) throw new Error('A sealed service picks its own model: give --services plain names, not service=localModel');
  const models = parseWorkerModels(values.models, services);
  const log = (line: string): void => console.log(line);
  const sealed = sealedService(values['sealed-service']!);
  // Parsed up front, before anything that needs cleanup on failure starts: a malformed spec must
  // never leave an already-running engine behind with nothing left to stop it.
  const explicitWindows = values['compute-windows'] !== undefined ? parseComputeWindows(values['compute-windows']) : undefined;

  const poolWorker = new PoolWorker({
    poolUrl: values.pool,
    sealedService: sealed,
    services,
    ...(Object.keys(models).length > 0 ? { models } : {}),
    privateKey: loadOrCreateKey(values['key-file']!),
    refreshSchedule: () => scheduler?.evaluateNow(),
    channelVerifier: workerChannelVerifier(values['chain-id']!, values['rpc-url'], values['channels-address']),
    channelsDomain: workerChannelsDomain(values['chain-id']!, values['channels-address']),
    poolCredit: workerPoolCreditReader(values['chain-id']!, values['rpc-url'], values['channels-address']),
    poolCode: workerPoolCodeReader(values['chain-id']!, values['rpc-url']),
    ledgerStore: fileLedgerStore(`${values['key-file']!}.payments.json`),
    maxConcurrency: concurrency,
    serveFree: !values['no-serve-free'],
    ...(freePerHour !== undefined ? { freePerHour } : {}),
    log,
  });
  console.log(`worker address: ${poolWorker.address} (earnings go here until you link a payout wallet with --link-payout)`);

  // Started before worker.start(), so the worker begins paused and takes nothing before the sealed
  // service serves (and, with --compute-windows, outside them).
  const scheduler = new ComputeWindowScheduler({
    windows: explicitWindows ?? [ALWAYS_WINDOW],
    setPaused: (paused) => poolWorker.setPaused(paused),
    isReady: async () => (await sealed.key()).serving,
    onDrainComplete: () => poolWorker.drainActiveWork(),
    log,
  });
  scheduler.start();
  poolWorker.start();

  const shutdown = (): void => {
    scheduler.stop();
    poolWorker.stop();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, shutdown);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
