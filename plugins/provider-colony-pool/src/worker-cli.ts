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
import { checkpointFilesDigest, engineWitnessAttester, loadOrCreateAttestationKey, parseModelDirs, readEngineKey } from './worker-attester.js';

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
                        another machine needs https, since it gets decrypted prompts
  --concurrency <n>     Requests to run at once (default 1)
  --engine-key-file <path>
                        File holding the API key the local model server requires
                        (TensorFold's --api-key-file): its first line, the bare key or
                        an "Authorization: Bearer <key>" line. Sent on every request to
                        that server and nowhere else
  --attest              Sign an attestation of each service's checkpoint files and the
                        local TensorFold engine's execution witness (serve
                        --execution-witness), with a P-256 key kept as <key-file>.attest.pem.
                        Needs --models and --model-dirs for every service. Self-reported:
                        this machine's owner can change it
  --model-dirs <list>   With --attest: service=/path/to/checkpoint,... whose files are
                        hashed (cached in <key-file>.digests.json) and attested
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
      'engine-key-file': { type: 'string' },
      attest: { type: 'boolean', default: false },
      'model-dirs': { type: 'string' },
      'key-file': { type: 'string', default: join(homedir(), '.antseed-worker', 'key') },
      'rpc-url': { type: 'string' },
      'chain-id': { type: 'string', default: 'base-mainnet' },
      'channels-address': { type: 'string' },
      'no-serve-free': { type: 'boolean', default: false },
      'free-per-hour': { type: 'string' },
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
  const keyFile = values['key-file']!;
  const engineApiKey = values['engine-key-file'] !== undefined ? readEngineKey(values['engine-key-file']) : undefined;
  let attester;
  if (values.attest) {
    const dirs = parseModelDirs(values['model-dirs']);
    for (const service of Object.keys(dirs)) if (!(service in services)) throw new Error(`--model-dirs: ${service} is not one of --services`);
    const attested: Record<string, { model: string; sha256: string }> = {};
    for (const service of Object.keys(services)) {
      const model = models[service];
      const dir = dirs[service];
      if (!model || !dir) throw new Error(`--attest needs --models and --model-dirs for ${service}`);
      console.log(`digesting the files of ${model} for ${service} in ${dir}`);
      attested[service] = { model, sha256: await checkpointFilesDigest(dir, `${keyFile}.digests.json`, (line) => console.log(line)) };
      console.log(`${service}: ${model}, files sha256 ${attested[service].sha256}`);
    }
    attester = engineWitnessAttester({
      baseUrl: values['base-url']!,
      ...(engineApiKey ? { apiKey: engineApiKey } : {}),
      models: attested,
      key: loadOrCreateAttestationKey(`${keyFile}.attest.pem`),
      log: (line) => console.log(line),
    });
  } else if (values['model-dirs'] !== undefined) {
    throw new Error('--model-dirs is only read with --attest');
  }
  const worker = new PoolWorker({
    poolUrl: values.pool,
    baseUrl: values['base-url']!,
    services,
    ...(Object.keys(models).length > 0 ? { models } : {}),
    ...(attester ? { attester } : {}),
    ...(engineApiKey ? { engineApiKey } : {}),
    privateKey: loadOrCreateKey(values['key-file']!),
    encryptionKey: loadOrCreateEncryptionKey(`${values['key-file']!}.p256`),
    channelVerifier: workerChannelVerifier(values['chain-id']!, values['rpc-url'], values['channels-address']),
    channelsDomain: workerChannelsDomain(values['chain-id']!, values['channels-address']),
    poolCredit: workerPoolCreditReader(values['chain-id']!, values['rpc-url'], values['channels-address']),
    poolCode: workerPoolCodeReader(values['chain-id']!, values['rpc-url']),
    ledgerStore: fileLedgerStore(`${values['key-file']!}.payments.json`),
    maxConcurrency: concurrency,
    serveFree: !values['no-serve-free'],
    ...(freePerHour !== undefined ? { freePerHour } : {}),
    log: (line) => console.log(line),
  });
  console.log(`worker address: ${worker.address} (earnings go here until you link a payout wallet with --link-payout)`);
  worker.start();

  const shutdown = (): void => {
    worker.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
