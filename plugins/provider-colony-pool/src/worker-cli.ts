#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isAddress, Wallet } from 'ethers';
import { encodeWorkerPayoutLink } from '@antseed/node/payments';
import { generateWorkerEncryptionKey, type WorkerEncryptionKey } from '@antseed/node/worker-e2e';
import { parseWorkerModels, PoolWorker, queryWorkerStats } from './worker.js';
import { workerChannelsDomain, workerChannelVerifier, workerPoolClient, workerPoolCodeReader, workerPoolCreditReader } from './worker-chain.js';
import { fileLedgerStore } from './worker-ledger-store.js';
import { ComputeWindowScheduler, parseComputeWindows } from './engine/compute-windows.js';
import { RamLedger, resolveRamOnly } from './engine/ram-ledger.js';
import { TensorFoldEngine } from './engine/tensorfold-driver.js';

const USAGE = `Usage: antseed-pool-worker --pool <wss://url> --services <service[=localModel],...> [options]
       antseed-pool-worker --link-payout <wallet> --pool-contract <address> [--key-file, --chain-id, --rpc-url]

Joins an Antseed colony pool and serves its requests from a local
OpenAI-compatible model server (mlx_lm.server, Ollama, llama.cpp).

Options:
  --pool <url>          Pool WebSocket URL: wss://, or ws:// only to a pool on this
                        machine (the worker trusts its control frames for what it is owed)
  --services <list>     Services to serve, each optionally mapped to a local model name
  --models <list>       The model each service runs, as service=repo@revision with a
                        pinned revision; reported to the pool, which may require it
  --base-url <url>      Local model server (default http://127.0.0.1:8080); one on
                        another machine needs https, since it gets decrypted prompts.
                        Ignored with --tensorfold-binary
  --tensorfold-binary <path>
                        Run this TensorFold binary as the local engine instead of
                        --base-url, reached only over an owner-only Unix socket.
                        Needs --tensorfold-sha256 and --tensorfold-model;
                        --services must name exactly one service, served as that
                        service's local model name
  --tensorfold-sha256 <hex>
                        The SHA-256 --tensorfold-binary must match; refused otherwise,
                        never run unverified
  --tensorfold-model <repo>
                        The checkpoint the engine loads (a Hugging Face repo id or
                        local path), as "tensorfold-native serve" takes it
  --tensorfold-socket <path>
                        Where to bind the engine's Unix socket (default next to --key-file)
  --tensorfold-arg <flag>
                        An extra flag passed to "tensorfold-native serve", e.g.
                        --tensorfold-arg=--context=8192; repeatable
  --concurrency <n>     Requests to run at once (default 1)
  --ram-only            Refuse paid, channel-bound buyer requests and serve only free
                        ones. Default with --tensorfold-binary (it has no hardware
                        attestation yet, so a pool has nothing but its own word to
                        trust it on); off by default with --base-url, matching how
                        this worker always behaved before this flag existed.
                        Conflicts with --allow-paid-channels
  --allow-paid-channels
                        Accept paid, channel-bound buyer requests even with
                        --tensorfold-binary, overriding its --ram-only default
  --compute-windows <spec>
                        Serve only within these local-time windows; semicolon-separated
                        "<days> <HH:MM>-<HH:MM>" entries, days a comma list of day names
                        (mon..sun), ranges (mon-fri) or "daily", e.g.
                        "mon-fri 09:00-18:00;sat,sun 10:00-14:00". Outside a window the
                        worker stays joined but takes no new work; a window ending gives
                        work in flight 2 minutes before new work stays refused, and a
                        window starting waits for the engine to report ready before
                        taking new work. Serves continuously without this flag
  --key-file <path>     Worker key; created on first run (default ~/.antseed-worker/key).
                        The encryption key is kept next to it as <path>.p256, and
                        what each channel paid this worker as <path>.payments.json.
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

function loadOrCreateEncryptionKey(path: string): WorkerEncryptionKey {
  if (existsSync(path)) {
    const stored = JSON.parse(readFileSync(path, 'utf-8')) as { publicKey: string; privateKey: string };
    return { publicKey: Buffer.from(stored.publicKey, 'hex'), privateKey: Buffer.from(stored.privateKey, 'hex') };
  }
  const key = generateWorkerEncryptionKey();
  writeFileSync(path, `${JSON.stringify({ publicKey: Buffer.from(key.publicKey).toString('hex'), privateKey: Buffer.from(key.privateKey).toString('hex') })}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return key;
}

function parseServices(raw: string): Record<string, string> {
  return Object.fromEntries(raw.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [service, localModel] = entry.split('=', 2) as [string, string | undefined];
    return [service.trim(), (localModel ?? service).trim()];
  }));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      pool: { type: 'string' },
      services: { type: 'string' },
      models: { type: 'string' },
      'base-url': { type: 'string', default: 'http://127.0.0.1:8080' },
      concurrency: { type: 'string', default: '1' },
      'key-file': { type: 'string', default: join(homedir(), '.antseed-worker', 'key') },
      'rpc-url': { type: 'string' },
      'chain-id': { type: 'string', default: 'base-mainnet' },
      'channels-address': { type: 'string' },
      'no-serve-free': { type: 'boolean', default: false },
      'free-per-hour': { type: 'string' },
      'tensorfold-binary': { type: 'string' },
      'tensorfold-sha256': { type: 'string' },
      'tensorfold-model': { type: 'string' },
      'tensorfold-socket': { type: 'string' },
      'tensorfold-arg': { type: 'string', multiple: true, default: [] },
      'allow-paid-channels': { type: 'boolean', default: false },
      'ram-only': { type: 'boolean', default: false },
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
  if (values.help || !values.pool || (!values.services && !values.stats)) {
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

  const services = parseServices(values.services!);
  const models = parseWorkerModels(values.models, Object.keys(services));
  const log = (line: string): void => console.log(line);

  if (values['ram-only'] && values['allow-paid-channels']) throw new Error('--ram-only and --allow-paid-channels conflict: pick one');

  let engine: TensorFoldEngine | undefined;
  let baseUrl = values['base-url']!;
  let upstreamHeaders: Record<string, string> | undefined;
  if (values['tensorfold-binary'] !== undefined) {
    if (!values['tensorfold-sha256']) throw new Error('--tensorfold-binary needs --tensorfold-sha256');
    if (!values['tensorfold-model']) throw new Error('--tensorfold-binary needs --tensorfold-model');
    const serviceNames = Object.keys(services);
    if (serviceNames.length !== 1) throw new Error('--tensorfold-binary serves one checkpoint per process: --services must name exactly one service');
    const socketPath = values['tensorfold-socket'] ?? `${values['key-file']!}.tensorfold.sock`;
    engine = await TensorFoldEngine.start({
      binaryPath: values['tensorfold-binary'],
      expectedSha256: values['tensorfold-sha256'],
      model: values['tensorfold-model'],
      socketPath,
      extraArgs: ['--name', services[serviceNames[0]!]!, ...values['tensorfold-arg']!],
      log,
    });
    baseUrl = engine.baseUrl;
    upstreamHeaders = engine.bridgeHeaders;
    const capabilities = await engine.capabilities().catch(() => ({ ready: false }));
    log(`tensorfold engine: ${JSON.stringify(capabilities)}`);
  }

  const ramOnly = resolveRamOnly({
    usingTensorFoldEngine: engine !== undefined,
    ramOnlyFlag: values['ram-only']!,
    allowPaidChannelsFlag: values['allow-paid-channels']!,
  });
  const ramLedger = new RamLedger(ramOnly);
  if (!ramLedger.allowsPaidChannels) log('--ram-only: refusing paid, channel-bound buyer requests; pass --allow-paid-channels to accept them');

  const worker = new PoolWorker(ramLedger.apply({
    poolUrl: values.pool,
    baseUrl,
    ...(upstreamHeaders ? { upstreamHeaders } : {}),
    services,
    ...(Object.keys(models).length > 0 ? { models } : {}),
    privateKey: loadOrCreateKey(values['key-file']!),
    encryptionKey: loadOrCreateEncryptionKey(`${values['key-file']!}.p256`),
    channelVerifier: workerChannelVerifier(values['chain-id']!, values['rpc-url'], values['channels-address']),
    channelsDomain: workerChannelsDomain(values['chain-id']!, values['channels-address']),
    poolCredit: workerPoolCreditReader(values['chain-id']!, values['rpc-url'], values['channels-address']),
    poolCode: workerPoolCodeReader(values['chain-id']!, values['rpc-url']),
    ledgerStore: fileLedgerStore(`${values['key-file']!}.payments.json`),
    maxConcurrency: concurrency,
    serveFree: !values['no-serve-free'],
    servePaid: ramLedger.allowsPaidChannels,
    ...(freePerHour !== undefined ? { freePerHour } : {}),
    log,
  }));
  console.log(`worker address: ${worker.address} (earnings go here until you link a payout wallet with --link-payout)`);

  // Started before worker.start(), whenever it applies: beginning paused the
  // instant it is configured, so the very first hello the worker ever sends
  // already reflects it, rather than announcing full availability for the
  // moment it takes to connect and let the scheduler catch up.
  let scheduler: ComputeWindowScheduler | undefined;
  if (values['compute-windows'] !== undefined) {
    scheduler = new ComputeWindowScheduler({
      windows: parseComputeWindows(values['compute-windows']),
      setPaused: (paused) => worker.setPaused(paused),
      isReady: engine ? async () => (await engine!.capabilities().catch(() => ({ ready: false }))).ready : undefined,
      log,
    });
    scheduler.start();
  }

  worker.start();

  const shutdown = (): void => {
    scheduler?.stop();
    worker.stop();
    if (engine) void engine.stop().finally(() => process.exit(0));
    else process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
