#!/usr/bin/env node
/**
 * End-to-end colony pool demo on a local chain:
 *   anvil + full protocol → AntseedColonyPool (staked seller façade)
 *   → seller node running the colony-pool provider
 *   → two workers serving a real local model through Ollama
 *   → buyer node: encrypted requests, buyer-signed per-worker attribution
 *   → each Mac owner links a payout wallet (the Mac's signed setPayout)
 *   → settlement through the pool → owners claim their USDC
 *   → a week later, the pool's ANTS for that (emissions contract, epoch) are
 *     pulled and owners claim their share.
 *
 * Each component logs to its own file in a fresh directory of the run's own,
 * created inside DEMO_LOG_DIR when that is set (for side-by-side viewing); the
 * narration goes to stdout, starting with that directory's path.
 *
 * Requires: anvil + forge on PATH, `ollama serve` with OLLAMA_MODEL pulled,
 * and a built workspace (`pnpm run build`).
 */

import { spawn } from 'node:child_process';
import { createWriteStream, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AbiCoder, Contract, JsonRpcProvider, MaxUint256, NonceManager, Wallet, ZeroAddress, formatUnits, getBytes, id, keccak256 } from 'ethers';

import { AntseedNode, ChannelsClient, loadOrCreateIdentity, toPeerId } from '@antseed/node';
import { ColonyPoolClient, parseWorkerPayoutLink } from '@antseed/node/payments';
import { DHTNode } from '@antseed/node/discovery';
import { WORKER_E2E_CAPABILITY, generateWorkerEncryptionKey } from '@antseed/node/worker-e2e';

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const pluginDist = join(repoRoot, 'plugins', 'provider-colony-pool', 'dist');
const { WorkerLedger, ColonyPool, ColonyPoolProvider } = await import(join(pluginDist, 'index.js'));
const { PoolWorker } = await import(join(pluginDist, 'worker.js'));
const { decodeWorkerTail } = await import(join(repoRoot, 'packages', 'protocol', 'dist', 'worker-attribution.js'));

const RPC_URL = 'http://127.0.0.1:8545';
const CHAIN_ID = 31337;
const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'qwen2.5:0.5b';
/** The service buyers request. A Mac that joins is told to offer it (the LAN command below). */
const SERVICE = process.env.DEMO_SERVICE ?? 'qwen2.5-0.5b';
const POOL_PORT = 8790;
const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? 1500);
/**
 * The address a Mac on the LAN reaches this machine on over SSH, for its tunnel command. The chain and
 * pool always listen on loopback: the tunnel reaches them there, and no other device can.
 */
const SSH_HOST = process.env.DEMO_SSH_HOST;
/** Workers this script runs itself; the rest are external (e.g. the Mac app on another machine). */
const LOCAL_WORKERS = Number(process.env.DEMO_LOCAL_WORKERS ?? 2);
const EXPECT_WORKERS = Number(process.env.DEMO_EXPECT_WORKERS ?? LOCAL_WORKERS);
/**
 * Video mode: the external Mac app's owner links and claims through the real
 * dashboards. Starts the ANTS dashboard for that owner's wallet and the seller
 * dashboard for the pool operator, and writes their login links to a private
 * directory of their own (never DEMO_LOG_DIR, which may be shared).
 */
const VIDEO = process.env.DEMO_VIDEO === '1';
const BUYERS = [
  { name: 'alice', prompts: ['In one sentence: why do bees dance?', 'Write a haiku about a Mac earning money while its owner sleeps.'] },
  // A third request on one channel: its workers serve it only once bob's signed payments cover their earlier answers.
  { name: 'bob', prompts: ['In one sentence: what is end-to-end encryption?', 'Name three uses for idle computers, comma separated, no explanation.', 'In one word: is a sealed prompt readable by the pool?'] },
];

/**
 * Each run logs to a fresh owner-only directory (mkdtemp), inside DEMO_LOG_DIR when it is set, so a
 * shared DEMO_LOG_DIR never has its files, or files its links point to, overwritten.
 */
async function freshLogDir() {
  const parent = process.env.DEMO_LOG_DIR;
  if (!parent) return mkdtemp(join(tmpdir(), 'colony-pool-demo-'));
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, 'colony-pool-demo-'));
}
const logDir = await freshLogDir();
const streams = new Map();
const stamp = () => new Date().toISOString().slice(11, 19);
function logTo(name, line) {
  let stream = streams.get(name);
  if (stream === undefined) {
    stream = createWriteStream(join(logDir, `${name}.log`), { flags: 'wx' });
    // A log that can't be written (a directory in its place, a full disk) stops the demo through its
    // teardown, reported on stderr; later lines for it are dropped.
    stream.on('error', (err) => {
      streams.set(name, null);
      console.error(`\n${C.yellow}demo failed:${C.reset} cannot write ${join(logDir, `${name}.log`)}: ${err.message}`);
      void shutdown(1);
    });
    streams.set(name, stream);
  }
  if (stream && !stream.writableEnded) stream.write(`${stamp()} ${line}\n`);
}
/**
 * Aborted when shutdown begins (the demo's end, Ctrl+C or SIGTERM): pauses and polling stop, and a
 * resource that finishes starting after it is closed at once instead of outliving the demo.
 */
const stopping = new AbortController();
const cleanup = [];
/** Registers `close` for shutdown; once shutdown has begun, closes the resource now and stops startup. */
async function own(close) {
  if (stopping.signal.aborted) {
    await Promise.resolve().then(close).catch(() => {});
    throw stopping.signal.reason;
  }
  cleanup.push(close);
}
const pause = (ms) => sleep(ms, undefined, { signal: stopping.signal });

const C = { dim: '\x1b[2m', bold: '\x1b[1m', green: '\x1b[32m', cyan: '\x1b[36m', yellow: '\x1b[33m', magenta: '\x1b[35m', reset: '\x1b[0m' };
async function step(title) {
  stopping.signal.throwIfAborted();
  console.log(`\n${C.bold}${C.cyan}▸ ${title}${C.reset}`);
  await pause(PAUSE_MS);
}
const say = (line) => console.log(`  ${line}`);
const short = (text, n = 72) => (text.length > n ? `${text.slice(0, n)}…` : text);
const usdc = (units) => `$${formatUnits(units, 6)}`;

/**
 * The environment Forge runs in: the demo's own deployer and reserve, never a deployment key or Foundry
 * setting exported in this shell (DEPLOYER_PRIVATE_KEY, PROTOCOL_RESERVE, FOUNDRY_*, ETH_*).
 */
function forgeEnv() {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(FOUNDRY_|DAPP_|ETH_)/.test(key) && key !== 'DEPLOYER_PRIVATE_KEY' && key !== 'PROTOCOL_RESERVE'));
  return { ...env, DEPLOYER_PRIVATE_KEY: DEPLOYER_KEY, PROTOCOL_RESERVE: new Wallet(DEPLOYER_KEY).address };
}

const FORGE_TIMEOUT_MS = Number(process.env.DEMO_FORGE_TIMEOUT_MS ?? 15 * 60_000);

/**
 * Runs Forge to completion and returns its output. Shutdown (or the timeout) stops it and the compilers it
 * started, before the chain is stopped.
 */
async function forge(args, cwd) {
  stopping.signal.throwIfAborted();
  // Its own process group, so stopping it stops its solc subprocesses too.
  const child = spawn('forge', args, { cwd, env: forgeEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const done = new Promise((resolveDone) => {
    child.once('error', (err) => resolveDone(err));
    child.once('close', (code, signal) => resolveDone(code ?? signal));
  });
  const signalGroup = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
  const stop = async () => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    signalGroup('SIGTERM');
    const kill = setTimeout(() => signalGroup('SIGKILL'), 3000);
    await done;
    clearTimeout(kill);
  };
  await own(stop);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void stop(); }, FORGE_TIMEOUT_MS);
  const status = await done.finally(() => clearTimeout(timer));
  stopping.signal.throwIfAborted();
  if (status instanceof Error) throw new Error(`forge could not start: ${status.message}`);
  if (timedOut) throw new Error(`forge ${args[0]} timed out after ${FORGE_TIMEOUT_MS / 1000}s (DEMO_FORGE_TIMEOUT_MS)`);
  if (status !== 0) throw new Error(`forge ${args.join(' ')} failed:\n${output}`);
  return output;
}

/**
 * Polls `fn` until it returns a value. Its errors count as "not yet" (an RPC or peer still coming up),
 * unless `strict`: a check that reads only local state has no such errors, and fails the demo on one.
 */
async function waitFor(fn, label, timeoutMs = 30_000, intervalMs = 250, { strict = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    stopping.signal.throwIfAborted();
    const value = strict ? await fn() : await fn().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await pause(intervalMs);
  }
}

/**
 * The node internals the demo reads to know when a channel is paid up (no public API has them).
 * Checked as each node starts, so a renamed one stops the demo by name instead of as a timeout.
 */
function requireInternals(owner, label, members) {
  for (const [path, kind] of members) {
    const value = path.split('.').reduce((object, key) => object?.[key], owner);
    if (kind === 'method' ? typeof value !== 'function' : !(value instanceof kind)) {
      throw new Error(`the demo reads ${label}.${path} (${kind === 'method' ? 'a method' : `a ${kind.name}`}), which this build does not have; update the demo`);
    }
  }
}

/** This machine's LAN address, to suggest as DEMO_SSH_HOST. */
function lanAddress() {
  return Object.values(networkInterfaces()).flat().find((net) => net && net.family === 'IPv4' && !net.internal)?.address;
}

/** A logging pass-through in front of Ollama: shows what each worker's local model receives. */
function startModelTap(name) {
  const server = createServer((req, res) => {
    // The worker gave up on this request (timeout, cancel) or the demo is stopping: stop Ollama too,
    // so a cancelled generation doesn't keep the shared model busy.
    const upstreamAbort = new AbortController();
    const cancel = () => upstreamAbort.abort();
    const onClose = () => { if (!res.writableFinished) cancel(); };
    res.once('close', onClose);
    stopping.signal.addEventListener('abort', cancel, { once: true });
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      tap(Buffer.concat(chunks), req, res, upstreamAbort.signal).catch((err) => {
        if (upstreamAbort.signal.aborted) {
          logTo(name, `${C.yellow}[local model]${C.reset} request cancelled; stopped the local model`);
          res.destroy();
          return;
        }
        // An Ollama failure answers this request instead of crashing the demo before its cleanup.
        logTo(name, `${C.yellow}[local model]${C.reset} upstream failed: ${err instanceof Error ? err.message : err}`);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'upstream_failed' }));
        else res.destroy();
      }).finally(() => {
        res.off('close', onClose);
        stopping.signal.removeEventListener('abort', cancel);
      });
    });
  });
  async function tap(body, req, res, signal) {
    const parsed = JSON.parse(body.toString());
    const prompt = parsed.messages?.at(-1)?.content ?? '';
    logTo(name, `${C.magenta}[local model]${C.reset} prompt in plaintext: "${short(String(prompt), 80)}"`);
    const upstream = await fetch(`${OLLAMA_URL}${req.url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    let text = '';
    for await (const chunk of upstream.body) {
      res.write(chunk);
      text += Buffer.from(chunk).toString();
    }
    res.end();
    const answer = text.includes('data:')
      ? text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '').join('')
      : JSON.parse(text).choices?.[0]?.message?.content ?? '';
    logTo(name, `${C.magenta}[local model]${C.reset} answer: "${short(answer.replace(/\s+/g, ' '), 80)}"`);
  }
  return new Promise((resolveServer) => server.listen(0, '127.0.0.1', () => resolveServer(server)));
}

/** The link code the Mac app copies (PayoutAuthorization.swift): the worker key signs "pay my earnings to `payout`". */
async function payoutLinkCode(workerWallet, poolAddress, payout, nonce) {
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const digest = keccak256(AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint256', 'address', 'address', 'address', 'uint256', 'uint256'],
    [id('antseed-worker-payout/v1'), CHAIN_ID, poolAddress, workerWallet.address, payout, nonce, deadline],
  ));
  const signature = await workerWallet.signMessage(getBytes(digest));
  const json = JSON.stringify({ chainId: CHAIN_ID, pool: poolAddress, worker: workerWallet.address, payout, deadline, signature });
  return { code: `antseed-link:${Buffer.from(json).toString('base64url')}`, digest, deadline };
}

/**
 * The dashboards' links carry their login tokens (the ANTS one signs as the Mac owner), so they go to
 * fresh owner-only files in a directory of their own (mkdtemp makes it owner-only), removed at
 * shutdown, never to the demo's logs.
 */
let linksDir = null;
async function writeLink(name, url) {
  if (!linksDir) {
    linksDir = await mkdtemp(join(tmpdir(), 'colony-pool-demo-links-'));
    await own(() => rm(linksDir, { recursive: true, force: true }));
  }
  writeFileSync(join(linksDir, name), `${url}\n`, { mode: 0o600, flag: 'wx' });
}

/** Video mode: the Mac owner's ANTS dashboard and the operator's seller dashboard, on the real servers. */
async function startVideoDashboards({ provider, A, poolAddress, sellerDir, sellerNode }) {
  const { createAntsServer } = await import(join(repoRoot, 'apps', 'ants', 'dist', 'server.js'));
  const { startSellerDashboard } = await import(join(repoRoot, 'apps', 'cli', 'dist', 'seller-monitor', 'dashboard-server.js'));
  const cliVersion = JSON.parse(await readFile(join(repoRoot, 'apps', 'cli', 'package.json'), 'utf8')).version;
  const owner = Wallet.createRandom().connect(provider);
  await provider.send('anvil_setBalance', [owner.address, '0xDE0B6B3A7640000']);
  writeFileSync(join(logDir, 'mac-owner.txt'), owner.address, { flag: 'wx' });
  const antsDir = await mkdtemp(join(tmpdir(), 'pool-ants-'));
  await own(() => rm(antsDir, { recursive: true, force: true }));
  const chain = {
    chainId: 'base-local', evmChainId: CHAIN_ID, rpcUrl: RPC_URL, fallbackRpcUrls: [],
    registryContractAddress: A.registry, depositsContractAddress: A.deposits, channelsContractAddress: A.channels, usdcContractAddress: A.usdc,
    identityRegistryAddress: A.identity, stakingContractAddress: A.staking, emissionsContractAddress: A.emissions, antsTokenAddress: A.ants,
    colonyPoolAddresses: [],
  };
  // Local signing stands in for the browser wallet's approval.
  const ants = await createAntsServer({ port: 3133, dataDir: antsDir, browserWallet: false, signer: owner, address: owner.address, chain, selectRpc: false });
  await ants.listen();
  await own(() => ants.close());
  await writeLink('ants-url', ants.url);

  // The seller dashboard reads the seller's data dir: daemon state, metering and the pool ledger.
  const startedAt = Date.now();
  const writeState = () => writeFileSync(join(sellerDir, 'daemon.state.json'), JSON.stringify({
    peerId: sellerNode.peerId, provider: 'colony-pool', startedAt, updatedAt: Date.now(), activeChannels: BUYERS.length, capacityUsedPercent: 12, notices: [],
  }));
  writeState();
  const stateTimer = setInterval(writeState, 2000);
  await own(() => clearInterval(stateTimer));
  writeFileSync(join(sellerDir, 'config.json'), JSON.stringify({ identity: { displayName: 'Demo Mac pool' } }));
  const seller = await startSellerDashboard({
    dataDir: sellerDir, configPath: join(sellerDir, 'config.json'), version: cliVersion, port: 3134,
    network: async () => ({ rows: [], source: 'demo' }), explorerUrl: async () => null,
  });
  await own(() => seller.close());
  await writeLink('seller-url', seller.url);
  say(`dashboard links (with their login tokens): ${linksDir}`);
  return owner;
}

async function main() {
  console.log(`${C.bold}Antseed colony pool — end-to-end demo${C.reset}`);
  console.log(`${C.dim}logs: ${logDir}${C.reset}`);

  // ── chain ──
  await step('Start a local chain and deploy the Antseed protocol');
  // No read cache: the block heights that bound the settlement's events must be read after it lands.
  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, pollingInterval: 250, cacheTimeout: -1 });
  // The demo deploys and mints on its chain: never on another one already listening there.
  if (await provider.getBlockNumber().then(() => true, () => false)) {
    throw new Error(`Something already answers on ${RPC_URL}; stop it (another anvil?) so the demo can start its own chain`);
  }
  const anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', '8545', '--chain-id', String(CHAIN_ID)], { stdio: ['ignore', 'pipe', 'pipe'] });
  // Awaited, so the next run finds the RPC port free.
  await own(() => anvil.exitCode !== null || anvil.signalCode !== null ? undefined : new Promise((resolve) => {
    anvil.once('exit', resolve);
    anvil.kill('SIGTERM');
    setTimeout(() => { anvil.kill('SIGKILL'); resolve(); }, 3000).unref();
  }));
  anvil.stdout.on('data', () => {});
  anvil.stderr.on('data', (chunk) => logTo('chain', chunk.toString().trimEnd()));
  // Deploy only while the anvil this demo started is alive: one that failed to start must not leave the demo to another chain.
  let anvilExit = null;
  const anvilEnded = new Promise((_, reject) => {
    anvil.once('error', (err) => { anvilExit = err; reject(new Error(`anvil could not start: ${err.message}`)); });
    anvil.once('exit', (code, signal) => { anvilExit = code ?? signal; reject(new Error(`anvil exited (${code ?? signal}) before the demo finished; see ${logDir}`)); });
  });
  anvilEnded.catch(() => {});
  await Promise.race([waitFor(() => provider.getBlockNumber().then(() => anvilExit === null), 'anvil'), anvilEnded]);
  const contractsDir = join(repoRoot, 'packages', 'contracts');
  const deployOut = await forge(['script', 'script/Deploy.s.sol', '--rpc-url', RPC_URL, '--broadcast', '--slow', '--skip', 'test'], contractsDir);
  const addr = (label) => deployOut.match(new RegExp(`${label}:\\s+(0x[0-9a-fA-F]{40})`))[1];
  const A = {
    usdc: addr('MockUSDC'), identity: addr('MockERC8004Registry'), ants: addr('ANTSToken'), registry: addr('AntseedRegistry'),
    staking: addr('AntseedStaking'), deposits: addr('AntseedDeposits'), channels: addr('AntseedChannels'), emissions: addr('AntseedEmissions'),
  };
  for (const [k, v] of Object.entries(A)) logTo('chain', `deployed ${k.padEnd(9)} ${v}`);
  say(`Channels ${A.channels}  ·  Deposits ${A.deposits}  ·  Staking ${A.staking}`);

  const deployerWallet = new Wallet(DEPLOYER_KEY, provider);
  const deployer = new NonceManager(deployerWallet);
  deployer.address = deployerWallet.address;
  const send = async (contract, method, ...args) => (await contract[method](...args)).wait();
  const erc20 = (a, signer = deployer) => new Contract(a, ['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'], signer);
  const usdcToken = erc20(A.usdc);

  // ── identities ──
  const sellerDir = await mkdtemp(join(tmpdir(), 'pool-seller-'));
  await own(() => rm(sellerDir, { recursive: true, force: true }));
  const sellerIdentity = await loadOrCreateIdentity(sellerDir);
  const operator = sellerIdentity.wallet.address;
  for (const buyer of BUYERS) {
    buyer.dir = await mkdtemp(join(tmpdir(), `pool-buyer-${buyer.name}-`));
    await own(() => rm(buyer.dir, { recursive: true, force: true }));
    buyer.identity = await loadOrCreateIdentity(buyer.dir);
    buyer.address = buyer.identity.wallet.address;
  }

  // ── pool contract ──
  await step('Deploy AntseedColonyPool — the on-chain seller that splits revenue between Macs');
  const poolOut = await forge(['create', 'staking/AntseedColonyPool.sol:AntseedColonyPool', '--rpc-url', RPC_URL, '--private-key', DEPLOYER_KEY, '--broadcast', '--skip', 'test', '--constructor-args', A.registry, operator], contractsDir);
  const poolAddress = poolOut.match(/Deployed to:\s+(0x[0-9a-fA-F]{40})/)[1];
  deployer.reset();
  logTo('chain', `deployed pool     ${poolAddress} (operator = seller node ${operator})`);
  say(`pool contract ${C.green}${poolAddress}${C.reset}  operator = seller node ${operator}`);

  // The pool owns its ERC-8004 agent (minted through the pool by its owner) and is staked like any seller façade.
  // On the seller-pool stack the owner would then call registerSeller(agentId) and stake ANTS for the agent;
  // this local stack still uses USDC staking.
  const poolAdmin = new Contract(poolAddress, ['function registerAgent(string) returns (uint256)', 'event AgentRegistered(uint256 indexed agentId)'], deployer);
  const registered = await send(poolAdmin, 'registerAgent', 'antseed:colony-pool-demo');
  const agentId = registered.logs.map((log) => { try { return poolAdmin.interface.parseLog(log); } catch { return null; } })
    .find((log) => log?.name === 'AgentRegistered').args.agentId;
  const STAKE = 10_000_000n;
  await send(usdcToken, 'mint', deployer.address, STAKE);
  await send(usdcToken, 'approve', A.staking, STAKE);
  const staking = new Contract(A.staking, ['function stakeFor(address,uint256,uint256)', 'function getStake(address) view returns (uint256)'], deployer);
  await send(staking, 'stakeFor', poolAddress, agentId, STAKE);
  const pool = new Contract(poolAddress, [
    'function setRemainderRecipient(address)', 'function usdcBalance(address) view returns (uint256)', 'function claimUsdc()',
    'function workerCredit(bytes32,address) view returns (uint128 settled, uint128 credited)',
    'function heldUnattributed(bytes32) view returns (uint256 gross, uint256 net)',
    'function payoutOf(address) view returns (address)',
    // The credit weighs in `epoch` of the emissions contract `emissions` (no epoch: MaxUint256).
    'event UsdcCredited(address indexed account, bytes32 indexed channelId, uint256 indexed epoch, address emissions, uint256 amount)',
  ], deployer);
  await send(pool, 'setRemainderRecipient', operator);
  const settledOn = async (channelId) => (await pool.workerCredit(channelId, ZeroAddress)).settled;
  say(`agent #${agentId} owned by the pool · staked ${usdc(await staking.getStake(poolAddress))} USDC`);

  // ── buyer funds ──
  await step('Fund two buyers: 5 USDC deposited for each');
  const DEPOSIT = 5_000_000n;
  const deposits = new Contract(A.deposits, ['function deposit(address,uint256)', 'function setCreditLimitOverride(address,uint256)', 'function getBuyerBalance(address) view returns (uint256,uint256,uint256)'], deployer);
  await provider.send('anvil_setBalance', [operator, '0xDE0B6B3A7640000']);
  for (const buyer of BUYERS) {
    await send(deposits, 'setCreditLimitOverride', buyer.address, 1_000_000_000n);
    await send(usdcToken, 'mint', deployer.address, DEPOSIT);
    await send(usdcToken, 'approve', A.deposits, DEPOSIT);
    await send(deposits, 'deposit', buyer.address, DEPOSIT);
    say(`${buyer.name.padEnd(5)} ${buyer.address} balance ${usdc((await deposits.getBuyerBalance(buyer.address))[0])}`);
    logTo('chain', `deposit ${usdc(DEPOSIT)} for buyer ${buyer.name} ${buyer.address}`);
  }

  // ── seller node + pool ──
  await step('Start the seller node with the colony-pool provider');
  const bootstrap = new DHTNode({ peerId: toPeerId('0'.repeat(40)), port: 0, bootstrapNodes: [], reannounceIntervalMs: 60_000, operationTimeoutMs: 5_000 });
  await bootstrap.start();
  await own(() => bootstrap.stop());
  const bootstrapNodes = [{ host: '127.0.0.1', port: bootstrap.getPort() }];
  const payments = (channelsAddress) => ({
    // minSettleDelta 0: the demo's channels carry cents, below the default settlement minimum.
    enabled: true, paymentMethod: 'crypto', rpcUrl: RPC_URL, chainId: CHAIN_ID, settlementIdleMs: 10 * 60_000, minSettleDelta: '0',
    depositsAddress: A.deposits, channelsAddress, usdcAddress: A.usdc, identityRegistryAddress: A.identity, stakingAddress: A.staking,
  });
  const ledger = new WorkerLedger(join(sellerDir, 'colony-pool.db'));
  const PRICE = { inputUsdPerMillion: 20, outputUsdPerMillion: 80 };
  // DEMO_MODELS=service=repo@commit,… pins models (COLONY_POOL_MODELS); Antseed Colony offers them to pick from.
  const pins = new Map((process.env.DEMO_MODELS ?? '').split(',').filter(Boolean).map((entry) => {
    const at = entry.indexOf('=');
    return [entry.slice(0, at), entry.slice(at + 1)];
  }));
  // A pool that pins SERVICE routes it only to workers reporting that model. The local workers run
  // Ollama's OLLAMA_MODEL, whose repo@revision the demo can't know: DEMO_LOCAL_MODEL states it, and
  // must match the pin; without it, a pin on SERVICE leaves only external workers (DEMO_LOCAL_WORKERS=0).
  const localModel = process.env.DEMO_LOCAL_MODEL;
  if (pins.has(SERVICE) && LOCAL_WORKERS > 0 && localModel !== pins.get(SERVICE)) {
    throw new Error(`DEMO_MODELS pins ${SERVICE} to ${pins.get(SERVICE)}, which the local workers can only serve with `
      + `DEMO_LOCAL_MODEL=${pins.get(SERVICE)} (the model Ollama runs as ${OLLAMA_MODEL}); or set DEMO_LOCAL_WORKERS=0 to use only Antseed Colony`);
  }
  const catalog = [...new Set([SERVICE, ...pins.keys()])];
  const colonyPool = new ColonyPool({
    // Workers are told the price, to check buyers' payments cover their answers at it.
    poolId: 'demo-pool', seller: poolAddress.toLowerCase(), catalog, prices: Object.fromEntries(catalog.map((service) => [service, PRICE])), workerShareBps: 9000, ledger,
    port: POOL_PORT, host: '127.0.0.1', verifyOnJoin: true, log: (line) => logTo('pool', line),
    ...(pins.size ? { models: pins } : {}),
    // DEMO_ATTEST_INTERVAL_MS shortens re-attestation.
    ...(process.env.DEMO_ATTEST_INTERVAL_MS ? { attestationIntervalMs: Number(process.env.DEMO_ATTEST_INTERVAL_MS) } : {}),
  });
  const poolProvider = new ColonyPoolProvider({
    pool: colonyPool, ledger, workerShareBps: 9000, maxConcurrency: 16,
    pricing: { defaults: PRICE },
    serviceApiProtocols: { [SERVICE]: ['openai-chat-completions'] },
  });
  // Show exactly what the seller handles: ciphertext in, ciphertext out.
  for (const method of ['handleRequest', 'handleRequestStream']) {
    const original = poolProvider[method].bind(poolProvider);
    poolProvider[method] = async (req, callbacks) => {
      const outer = JSON.parse(new TextDecoder().decode(req.body));
      if (outer.antseed_e2e) {
        const recipients = outer.antseed_e2e.recipients.map((r) => `${r.worker.slice(0, 10)}…`).join(', ');
        logTo('pool', `${C.yellow}request ${req.requestId.slice(0, 8)}${C.reset} → sealed for ${recipients} (tried in rank order) model=${outer.model}`);
        logTo('pool', `  ${C.dim}body the pool sees: ct=${outer.antseed_e2e.ct.slice(0, 48)}…${C.reset}`);
      }
      const response = await original(req, callbacks);
      const text = new TextDecoder().decode(response.body);
      const ct = text.match(/"ct":"([^"]{1,48})/)?.[1];
      if (ct) logTo('pool', `  ${C.dim}answer the pool sees: ct=${ct}…  (usage in clear for billing)${C.reset}`);
      return response;
    };
  }
  await colonyPool.start();
  await own(() => colonyPool.stop());
  const sellerNode = new AntseedNode({
    role: 'seller', dataDir: sellerDir, identity: sellerIdentity, dhtPort: 0, signalingPort: 0, bootstrapNodes, noOfficialBootstrap: true, allowPrivateIPs: true,
    sellerContract: { sellerContract: poolAddress }, payments: payments(poolAddress),
  });
  sellerNode.registerProvider(poolProvider);
  await sellerNode.start();
  await own(() => sellerNode.stop());
  requireInternals(sellerNode, 'seller node', [
    ['_announcer.announce', 'method'], ['_sellerPaymentManager._latestAuth', Map], ['_sellerPaymentManager.getCumulativeSpend', 'method'],
    ['_sellerPaymentManager.hasInFlightRequests', 'method'], ['_sellerPaymentManager.settleSession', 'method'],
  ]);
  logTo('pool', `seller node ${sellerNode.peerId} up; workers connect to ws://127.0.0.1:${POOL_PORT}`);
  let macOwner = null;
  if (VIDEO) macOwner = await startVideoDashboards({ provider, A, poolAddress, sellerDir, sellerNode });
  say(`seller peer ${sellerNode.peerId.slice(0, 16)}… announces capability ${WORKER_E2E_CAPABILITY}`);

  // ── workers ──
  await step(EXPECT_WORKERS > LOCAL_WORKERS
    ? 'Macs join the pool: one local worker, plus Antseed Colony on another Mac (TensorFold)'
    : 'Two Macs join the pool (each with its own key and a local model)');
  const workers = [];
  for (const name of ['worker-a', 'worker-b'].slice(0, LOCAL_WORKERS)) {
    const tap = await startModelTap(name);
    await own(() => tap.close());
    const wallet = Wallet.createRandom();
    const worker = new PoolWorker({
      poolUrl: `ws://127.0.0.1:${POOL_PORT}`,
      baseUrl: `http://127.0.0.1:${tap.address().port}`,
      services: { [SERVICE]: OLLAMA_MODEL },
      ...(pins.has(SERVICE) ? { models: { [SERVICE]: localModel } } : {}),
      privateKey: wallet.privateKey,
      encryptionKey: generateWorkerEncryptionKey(),
      agent: `antseed-mac/${name}`,
      channelVerifier: async (channel, buyer, seller) => {
        // The deployed Channels contract, never one the pool names.
        const session = await new ChannelsClient({ rpcUrl: RPC_URL, contractAddress: A.channels, evmChainId: CHAIN_ID }).getSession(channel);
        if (/^0x0+$/.test(session.buyer)) return null;
        // Only an Active channel (status 1) pays for work; a closed one keeps its buyer and seller.
        const ok = session.status === 1 && session.buyer.toLowerCase() === buyer.toLowerCase() && session.seller.toLowerCase() === seller.toLowerCase();
        logTo(name, `${ok ? C.green : C.yellow}on-chain check${C.reset}: channel ${channel.slice(0, 12)}… buyer=${session.buyer.slice(0, 10)}… seller=pool → ${ok ? 'genuine buyer' : 'MISMATCH'}`);
        // Its reserve bounds what the buyer's payments for this worker's answers can redeem.
        return ok ? { deposit: session.deposit } : false;
      },
      // Buyers sign SpendingAuths for this contract; the worker checks they pay for its earlier answers.
      channelsDomain: { chainId: CHAIN_ID, channelsAddress: A.channels },
      log: (line) => logTo(name, line),
    });
    worker.start();
    await own(() => worker.stop());
    workers.push({ name, wallet, worker });
    logTo(name, `worker address (payout) ${wallet.address}`);
    say(`${name}: ${wallet.address}`);
  }
  if (EXPECT_WORKERS > LOCAL_WORKERS) {
    // The app joins plaintext ws:// only on loopback (window and --pool alike), so a Mac on the LAN reaches
    // this machine's pool and chain through an SSH tunnel, as its own 127.0.0.1. It joins through --pool
    // and checks channels on this demo's chain (--rpc, --channels) rather than Base. It offers SERVICE
    // (--service): with the pool's pin for it as --model, or else the app's default model, which an
    // unpinned service accepts. A new instance (-n) with a fresh --data-dir keeps the demo away from the
    // installed app's state: its pool, identity, payments and any payout link it has not submitted yet.
    // In video mode, --link-payout has the app sign a link to the demo owner's wallet once it joins: it
    // copies the code and writes it to its --log, for the owner to paste in the ANTS dashboard. (The app's
    // Link wallet button opens its payments page instead, which links the browser wallet it connects.)
    const macModel = pins.has(SERVICE) ? ` --model ${pins.get(SERVICE).split('#')[0]}` : '';
    const macLink = macOwner ? ` --log "$d/activity.log" --link-payout ${macOwner.address}` : '';
    say(`waiting for the Mac app to join. On that Mac, quit Antseed Colony if it is running, then run:`);
    if (SSH_HOST) say(`  ${C.bold}ssh -N -L ${POOL_PORT}:127.0.0.1:${POOL_PORT} -L 8545:127.0.0.1:8545 ${userInfo().username}@${SSH_HOST} &${C.reset}  ${C.dim}(skip on this Mac)${C.reset}`);
    say(`  ${C.bold}d="$(mktemp -d -t colony-demo)"; open -n -a "Antseed Colony" --args --data-dir "$d" --pool ws://127.0.0.1:${POOL_PORT} --rpc http://127.0.0.1:8545 --channels ${A.channels} --service ${SERVICE}${macModel}${macLink}${C.reset}`);
    say(`${C.dim}(a throwaway data directory: the demo never touches the app's usual state)${C.reset}`);
    if (!SSH_HOST) say(`${C.dim}(for a Mac on the LAN, run this with DEMO_SSH_HOST=${lanAddress() ?? '<this machine\'s LAN address>'} for its tunnel command)${C.reset}`);
  }
  // Only workers verified for SERVICE count, and the same set is linked and paid below.
  const ready = await waitFor(async () => {
    if (!poolProvider.services.includes(SERVICE)) return null;
    const serving = colonyPool.workerSummaries().filter((w) => w.services.includes(SERVICE));
    return serving.length >= EXPECT_WORKERS ? serving : null;
  }, `${EXPECT_WORKERS} workers verified for ${SERVICE}`, Number(process.env.DEMO_WORKER_WAIT_MS ?? 300_000), 500);
  const readyAddresses = new Set(ready.map((summary) => summary.address));
  for (const w of workers.filter((x) => !readyAddresses.has(x.wallet.address.toLowerCase()))) {
    workers.splice(workers.indexOf(w), 1);
    say(`${w.name}: not verified for ${SERVICE} yet; left out of this run`);
  }
  for (const summary of ready) {
    if (workers.some((w) => w.wallet.address.toLowerCase() === summary.address)) continue;
    workers.push({ name: 'mac-app', wallet: { address: summary.address }, external: true, agent: summary.agent });
    say(`mac-app: ${summary.address}  ${C.dim}(${summary.agent} · ${summary.attested ? 'attested hardened Mac' : 'not attested as hardened'})${C.reset}`);
  }
  say(`${C.green}all ${workers.length} workers passed the encrypted join check${C.reset} → seller now announces ${SERVICE}`);

  // ── payout wallets ──
  await step("Each Mac's owner links the wallet its earnings go to (Rewards → Link a Mac)");
  const poolClient = new ColonyPoolClient({ rpcUrl: RPC_URL, contractAddress: poolAddress, evmChainId: CHAIN_ID });
  const poolReader = new Contract(poolAddress, ['function payoutNonce(address) view returns (uint256)', 'function payoutDigest(address,address,uint256) view returns (bytes32)'], provider);
  for (const w of workers) {
    if (w.external && macOwner) {
      say(`${w.name.padEnd(9)} the app signed a link for ${macOwner.address} when it joined (--link-payout) and copied its code`);
      say(`          ${C.dim}(also in "$d/activity.log" on that Mac, after "link code"): paste it in the ANTS dashboard, Rewards → Link a Mac…${C.reset}`);
      await waitFor(async () => (await poolClient.payoutOf(w.wallet.address)).toLowerCase() === macOwner.address.toLowerCase(), 'the Mac owner to link', 600_000, 500);
      w.owner = macOwner;
      logTo('chain', `setPayout mac-app → owner ${macOwner.address} (submitted from the ANTS dashboard)`);
      say(`${w.name.padEnd(9)} pays to owner ${C.green}${macOwner.address}${C.reset}  ${C.dim}(linked in the ANTS dashboard)${C.reset}`);
      continue;
    }
    if (w.external) {
      // The app's Link wallet button opens its payments page, which links the browser wallet it connects;
      // until then, credits stay with the Mac's key. Settlement is checked against whatever payout the pool records by then.
      say(`${w.name.padEnd(9)} not linked here ${C.dim}(its owner can press Link wallet in the app to link a browser wallet)${C.reset}`);
      continue;
    }
    w.owner = Wallet.createRandom().connect(provider);
    await provider.send('anvil_setBalance', [w.owner.address, '0xDE0B6B3A7640000']);
    const { code, digest, deadline } = await payoutLinkCode(w.wallet, poolAddress, w.owner.address, await poolReader.payoutNonce(w.wallet.address));
    if (digest !== await poolReader.payoutDigest(w.wallet.address, w.owner.address, deadline)) throw new Error('payout digest differs from the contract');
    // What the ANTS dashboard does with the pasted code: parse it, then submit from the owner's wallet.
    const authorization = parseWorkerPayoutLink(code);
    const hash = await poolClient.setPayout(w.owner, authorization);
    logTo('chain', `setPayout ${w.name} → owner ${w.owner.address} (tx ${hash.slice(0, 12)}…)`);
    logTo(w.name, `earnings now pay to owner wallet ${w.owner.address}`);
    say(`${w.name.padEnd(9)} pays to owner ${C.green}${w.owner.address}${C.reset}  ${C.dim}(${short(code, 40)})${C.reset}`);
    if ((await poolClient.payoutOf(w.wallet.address)).toLowerCase() !== w.owner.address.toLowerCase()) throw new Error('payout not set');
  }

  // ── buyers ──
  const enc = new TextEncoder();
  const nameOf = (w) => {
    const owner = workers.find((x) => (x.payout ?? x.owner?.address)?.toLowerCase() === w.toLowerCase() && x.wallet.address.toLowerCase() !== w.toLowerCase());
    return owner ? `${owner.name} owner` : workers.find((x) => x.wallet.address.toLowerCase() === w.toLowerCase())?.name ?? w;
  };
  for (const buyer of BUYERS) {
    await step(`Buyer ${buyer.name} discovers the seller on the DHT and gets its top-ranked Macs assigned`);
    buyer.node = new AntseedNode({ role: 'buyer', dataDir: buyer.dir, identity: buyer.identity, dhtPort: 0, bootstrapNodes, noOfficialBootstrap: true, allowPrivateIPs: true, payments: payments(A.channels) });
    await buyer.node.start();
    await own(() => buyer.node.stop());
    requireInternals(buyer.node, `buyer ${buyer.name}`, [
      ['buyerPaymentManager.getActiveSession', 'method'], ['buyerPaymentManager.latestSpendingAuth', 'method'],
      ['buyerPaymentManager._requestLedgers', Map], ['buyerPaymentManager._workerCreditDue', Map],
      ['buyerPaymentManager._workerDeliveries.hasOutstanding', 'method'],
    ]);
    buyer.peer = await waitFor(async () => {
      await sellerNode._announcer.announce().catch(() => undefined);
      const peers = await buyer.node.discoverPeers(SERVICE);
      return peers.find((p) => p.peerId === sellerNode.peerId && (p.capabilities ?? []).includes(WORKER_E2E_CAPABILITY));
    }, 'seller discovery', 60_000, 1000);
    say(`found ${buyer.peer.peerId.slice(0, 16)}… · seller contract 0x${buyer.peer.metadata?.sellerContract} · capability ${WORKER_E2E_CAPABILITY}`);

    for (const [i, prompt] of buyer.prompts.entries()) {
      const stream = i === 1;
      const request = {
        requestId: `${buyer.name}-${i + 1}-${Date.now().toString(36)}`, method: 'POST', path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ model: SERVICE, stream, max_tokens: 60, messages: [{ role: 'user', content: prompt }] })),
      };
      console.log(`\n  ${C.bold}${buyer.name}:${C.reset} ${prompt}`);
      process.stdout.write(`  ${C.bold}${C.green}model:${C.reset} `);
      // Every prompt must get a complete answer: a failed one ends the demo rather than settle earlier payments.
      const failed = (why) => new Error(`${buyer.name}'s request ${i + 1} failed: ${why}`);
      if (stream) {
        let buffered = '';
        let text = '';
        let finished = false;
        const response = await buyer.node.sendRequestStream(buyer.peer, request, {
          onResponseChunk: (chunk) => {
            buffered += new TextDecoder().decode(chunk.data);
            const events = buffered.split('\n\n');
            buffered = events.pop() ?? '';
            for (const event of events) {
              const data = event.replace(/^data: /, '');
              if (!data.startsWith('{')) continue;
              const choice = JSON.parse(data).choices?.[0];
              if (choice?.finish_reason) finished = true;
              const delta = choice?.delta?.content;
              if (delta) {
                text += delta;
                process.stdout.write(delta.replace(/\n/g, ' '));
              }
            }
          },
        });
        if (response.statusCode !== 200) throw failed(`HTTP ${response.statusCode} ${short(new TextDecoder().decode(response.body), 200)}`);
        if (!finished || !text.trim()) throw failed('the stream ended without a complete answer');
        console.log(`  ${C.dim}(streamed, decrypted by the buyer)${C.reset}`);
      } else {
        const response = await buyer.node.sendRequest(buyer.peer, request);
        const body = new TextDecoder().decode(response.body);
        if (response.statusCode !== 200) throw failed(`HTTP ${response.statusCode} ${short(body, 200)}`);
        const choice = JSON.parse(body).choices?.[0];
        const text = choice?.message?.content ?? '';
        if (!choice?.finish_reason || !text.trim()) throw failed('the answer is incomplete');
        console.log(`${text.replace(/\s+/g, ' ').trim()}  ${C.dim}(decrypted by the buyer)${C.reset}`);
      }
      await pause(PAUSE_MS / 2);
    }
    buyer.channelId = buyer.node.buyerPaymentManager.getActiveSession(sellerNode.peerId).sessionId;
  }

  // ── attribution ──
  await step('What each buyer signed: per-worker totals inside its SpendingAuth metadata');
  // The seller asks for each answer's payment (NeedAuth) only after sending it, so the buyer's last
  // SpendingAuth can still be on its way: settle only once the seller holds the auth the buyer signed last
  // and it covers every answer served on the channel, with no answer still waiting for its worker's credit.
  const spm = sellerNode._sellerPaymentManager;
  const paidUp = (buyer) => {
    const bpm = buyer.node.buyerPaymentManager;
    const latest = spm._latestAuth.get(buyer.channelId);
    const signed = bpm.latestSpendingAuth(sellerNode.peerId);
    const covered = latest && signed && signed.channelId === buyer.channelId
      && latest.spendingAuthSig === signed.signature
      && latest.cumulativeAmount >= spm.getCumulativeSpend(buyer.channelId)
      && !spm.hasInFlightRequests(buyer.node.peerId)
      && !bpm._requestLedgers.get(sellerNode.peerId)?.size
      && !bpm._workerCreditDue.get(sellerNode.peerId)?.size
      && !bpm._workerDeliveries.hasOutstanding(sellerNode.peerId);
    return covered ? latest : null;
  };
  for (const buyer of BUYERS) {
    const latest = await waitFor(async () => paidUp(buyer), `${buyer.name}'s payment for its last answer`, 30_000, 250, { strict: true });
    buyer.signed = BigInt(latest.cumulativeAmount);
    buyer.attributed = decodeWorkerTail(latest.metadata) ?? [];
    say(`${buyer.name.padEnd(5)} channel ${buyer.channelId.slice(0, 14)}…  signed ${usdc(latest.cumulativeAmount)}`);
    for (const entry of buyer.attributed) {
      say(`      ↳ ${nameOf(entry.worker).padEnd(9)} ${entry.worker}  ${usdc(entry.cumulativeAmount)}`);
    }
    // A zero authorization would settle "exactly" and prove nothing: the buyer must have paid workers.
    if (buyer.signed === 0n || !buyer.attributed.some((entry) => BigInt(entry.cumulativeAmount) > 0n)) {
      throw new Error(`${buyer.name} signed no payment to any worker (${usdc(buyer.signed)} in total)`);
    }
  }

  // ── settlement ──
  await step('The seller settles both channels through the pool contract, which splits the payout');
  const operatorBefore = await usdcToken.balanceOf(operator);
  const fromBlock = await provider.getBlockNumber();
  for (const buyer of BUYERS) await sellerNode._sellerPaymentManager.settleSession(buyer.node.peerId, { settleOnly: true });
  // Each channel on its own: the pool must have settled exactly what that buyer signed.
  for (const buyer of BUYERS) {
    await waitFor(async () => (await settledOn(buyer.channelId)) === buyer.signed, `${buyer.name}'s channel to settle`, 30_000, 500)
      .catch(async () => {
        throw new Error(`${buyer.name}'s channel settled ${usdc(await settledOn(buyer.channelId))} of the ${usdc(buyer.signed)} it signed`);
      });
  }
  // Read after both settlements verified, so the credit scan below includes their blocks.
  const settledBlock = await provider.getBlockNumber();
  if (settledBlock <= fromBlock) throw new Error(`The chain is at block ${settledBlock}, not past ${fromBlock}, after both channels settled`);
  // Each worker's credits go to the payout wallet the pool records for it (the worker itself when none is
  // linked), which an external Mac's owner may have linked in the app, outside this script.
  for (const w of workers) {
    const linked = await pool.payoutOf(w.wallet.address, { blockTag: settledBlock });
    w.payout = linked === ZeroAddress ? w.wallet.address : linked;
  }
  const channelIds = new Set(BUYERS.map((b) => b.channelId.toLowerCase()));
  const credits = (await pool.queryFilter(pool.filters.UsdcCredited(), fromBlock + 1, settledBlock))
    .filter((e) => channelIds.has(e.args.channelId.toLowerCase()));
  // What no worker was attributed is held for later tails until 7 days after the channel ends.
  let held = 0n;
  for (const buyer of BUYERS) held += (await pool.heldUnattributed(buyer.channelId)).net;
  for (const event of credits) {
    const who = event.args.account.toLowerCase() === operator.toLowerCase() ? 'remainder' : nameOf(event.args.account);
    logTo('chain', `${C.green}UsdcCredited${C.reset} ${who} ${usdc(event.args.amount)} (channel ${event.args.channelId.slice(0, 12)}…, tx ${event.transactionHash.slice(0, 12)}…)`);
  }
  const gross = BUYERS.reduce((sum, b) => sum + b.signed, 0n);
  const operatorFee = (await usdcToken.balanceOf(operator)) - operatorBefore;
  // Read the credits from the contract's events: a worker may claim before we look at its balance.
  const creditOf = (address) => credits
    .filter((e) => e.args.account.toLowerCase() === address.toLowerCase())
    .reduce((sum, e) => sum + e.args.amount, 0n);
  const credited = credits.reduce((sum, e) => sum + e.args.amount, 0n);
  say(`buyers paid             ${usdc(gross)}`);
  say(`protocol fee (Channels) ${usdc(gross - operatorFee - credited - held)}`);
  say(`operator fee (10%)      ${usdc(operatorFee)} → operator wallet`);
  const linkedPayout = (w) => w.payout.toLowerCase() !== w.wallet.address.toLowerCase();
  for (const w of workers) say(`${w.name.padEnd(9)} credited ${C.green}${usdc(creditOf(w.payout))}${C.reset}${linkedPayout(w) ? `  ${C.dim}→ payout wallet ${w.payout}${C.reset}` : ''}`);
  // Each worker the buyers paid must be credited on-chain what they signed for it, at its payout wallet.
  for (const buyer of BUYERS) {
    for (const entry of buyer.attributed) {
      const { credited: onChain } = await pool.workerCredit(buyer.channelId, entry.worker);
      if (onChain < BigInt(entry.cumulativeAmount)) {
        throw new Error(`the pool credited ${nameOf(entry.worker)} ${usdc(onChain)} of the ${usdc(entry.cumulativeAmount)} ${buyer.name} signed for it`);
      }
    }
  }
  const paidWorkers = new Set(BUYERS.flatMap((b) => b.attributed.filter((e) => BigInt(e.cumulativeAmount) > 0n).map((e) => e.worker.toLowerCase())));
  for (const w of workers) {
    if (paidWorkers.has(w.wallet.address.toLowerCase()) && creditOf(w.payout) === 0n) {
      throw new Error(`${w.name} was paid by buyers but its payout ${w.payout} received no USDC credit`);
    }
    // A worker this script linked must pay the owner it linked.
    if (w.owner && w.payout.toLowerCase() !== w.owner.address.toLowerCase()) {
      throw new Error(`${w.name}'s payout is ${w.payout}, not the owner ${w.owner.address} it linked`);
    }
  }
  const remainder = creditOf(operator);
  if (remainder > 0n) say(`remainder credited ${usdc(remainder)} (rounding)`);
  if (held > 0n) say(`held for later tails  ${usdc(held)} (unattributed; the remainder's once the channels close)`);

  await step('Owners claim their Macs\' USDC from the pool (Rewards → Claim to wallet)');
  /** Workers whose owner claims from a wallet this script can't sign for or watch: their claims are not verified. */
  const unclaimed = [];
  // External Macs the demo owner's wallet is linked to, grouped by that wallet: the pool pays a payout
  // wallet's USDC and ANTS for all its Macs in one claim, so each wallet's claim is checked once.
  const ownedMacs = [...Map.groupBy(workers.filter((w) => w.external && w.owner), (w) => w.owner.address.toLowerCase()).values()]
    .map((macs) => ({ owner: macs[0].owner, macs, label: macs.length > 1 ? `${macs.length} Macs` : macs[0].name }));
  for (const { owner, macs, label } of ownedMacs) {
    // Ranked routing may send every request to other workers: then there is nothing to claim.
    if (creditOf(owner.address) === 0n && (await pool.usdcBalance(owner.address)) === 0n) {
      say(`${label.padEnd(9)} served no paid requests this run (the pool routed them to higher-ranked workers): nothing to claim`);
      continue;
    }
    say(`${label.padEnd(9)} owner claims in the ANTS dashboard (Rewards → Claim to wallet)…${macs.length > 1 ? `  ${C.dim}(one claim for all ${macs.length} Macs linked to ${owner.address})${C.reset}` : ''}`);
    const after = await waitFor(async () => {
      const [owed, balance] = await Promise.all([pool.usdcBalance(owner.address), usdcToken.balanceOf(owner.address)]);
      return owed === 0n && balance > 0n ? balance : null;
    }, 'the Mac owner to claim', 600_000, 500);
    say(`${label.padEnd(9)} owner wallet USDC $0.0 → ${C.green}${usdc(after)}${C.reset}  ${C.dim}(claimed in the ANTS dashboard)${C.reset}`);
  }
  for (const w of workers) {
    if (!w.owner) {
      // An external Mac linked in the app: its owner claims from that wallet, which this script can't sign for.
      const owed = await pool.usdcBalance(w.payout);
      if (owed > 0n) unclaimed.push(w.name);
      if (linkedPayout(w)) say(`${w.name.padEnd(9)} ${usdc(owed)} available to claim for its payout wallet ${w.payout} in Rewards`);
      else say(`${w.name.padEnd(9)} ${usdc(owed)} held for the Mac until its owner links a wallet`);
      continue;
    }
    if (w.external) continue; // its wallet's claim was checked above
    const before = await usdcToken.balanceOf(w.owner.address);
    const owed = await poolClient.usdcBalance(w.owner.address);
    if (owed > 0n) {
      const hash = await poolClient.claimUsdc(w.owner);
      logTo('chain', `claimUsdc by ${w.name} owner (tx ${hash.slice(0, 12)}…)`);
    } else if (paidWorkers.has(w.wallet.address.toLowerCase())) {
      throw new Error(`${w.name}'s owner has nothing to claim, though buyers paid that worker`);
    }
    const after = await usdcToken.balanceOf(w.owner.address);
    if (after - before !== owed || (await poolClient.usdcBalance(w.owner.address)) !== 0n) {
      throw new Error(`${w.name}'s owner claimed ${usdc(after - before)} of the ${usdc(owed)} the pool owed`);
    }
    say(`${w.name.padEnd(9)} owner wallet USDC ${usdc(before)} → ${C.green}${usdc(after)}${C.reset}`);
    logTo(w.name, `${C.green}owner claimed ${usdc(after - before)} USDC from the pool contract${C.reset}`);
  }

  await step('A week on: pull the pool\'s ANTS for the epoch the credits weigh in, and owners claim their share');
  // The pool keeps its ANTS ledger per (emissions contract, epoch): every credit names both.
  const antsEpochs = [...new Map(credits.filter((e) => e.args.epoch !== MaxUint256).map((e) =>
    [`${e.args.emissions.toLowerCase()}:${e.args.epoch}`, { emissions: e.args.emissions, epoch: Number(e.args.epoch) }])).values()];
  if (antsEpochs.length === 0) throw new Error('no credit weighed in an emissions epoch');
  for (const { emissions, epoch } of antsEpochs) {
    for (const w of workers) {
      const weight = await poolClient.epochWeight(emissions, epoch, w.payout);
      logTo('chain', `epochWeight(${emissions.slice(0, 10)}…, ${epoch}, ${w.name}'s payout) = ${usdc(weight)}`);
      if (paidWorkers.has(w.wallet.address.toLowerCase()) && weight === 0n) {
        throw new Error(`${w.name}'s payout has no ANTS weight in epoch ${epoch} of ${emissions}, though buyers paid it`);
      }
    }
  }
  // Weights are final once the epoch ends: move the chain a week on (the emissions epoch is 7 days here).
  await provider.send('evm_increaseTime', [7 * 24 * 3600 + 1]);
  await provider.send('evm_mine', []);
  // Anyone may pull; the deployer pays the gas here.
  for (const { emissions, epoch } of antsEpochs) {
    const hash = await poolClient.claimEpochEmissions(deployerWallet, emissions, [epoch]);
    deployer.reset();
    const pulled = await poolClient.epochAnts(emissions, epoch);
    logTo('chain', `claimEpochEmissions(${emissions}, [${epoch}]) (tx ${hash.slice(0, 12)}…): ${formatUnits(pulled, 18)} ANTS for the workers`);
    say(`epoch ${epoch} of emissions ${emissions.slice(0, 10)}…: ${C.green}${formatUnits(pulled, 18)} ANTS${C.reset} pulled into the pool for its workers`);
    if (pulled === 0n) throw new Error(`the pool pulled no ANTS for epoch ${epoch} of ${emissions}`);
  }
  // ANTS transfers are still closed on this chain: the token's owner lets the pool pay them out.
  const antsToken = new Contract(A.ants, ['function setTransferWhitelist(address,bool)', 'function balanceOf(address) view returns (uint256)'], deployer);
  await send(antsToken, 'setTransferWhitelist', poolAddress, true);
  for (const w of workers) {
    if (!w.owner) {
      // A wallet this script can't sign for or watch claim: its ANTS are only shown as claimable.
      for (const { emissions, epoch } of antsEpochs) {
        const owed = await poolClient.pendingAnts(w.payout, emissions, [epoch]);
        if (owed > 0n) {
          unclaimed.push(w.name);
          say(`${w.name.padEnd(9)} ${formatUnits(owed, 18)} ANTS available to claim for ${w.payout} in Rewards`);
        }
      }
      continue;
    }
    if (w.external) continue; // its wallet's claim is checked below, once for all its Macs
    for (const { emissions, epoch } of antsEpochs) {
      const owed = await poolClient.pendingAnts(w.owner.address, emissions, [epoch]);
      if (owed === 0n) {
        if (paidWorkers.has(w.wallet.address.toLowerCase())) throw new Error(`${w.name}'s owner has no ANTS to claim for epoch ${epoch}, though buyers paid that worker`);
        continue;
      }
      const before = await antsToken.balanceOf(w.owner.address);
      const hash = await poolClient.claimAnts(w.owner, emissions, [epoch]);
      logTo('chain', `claimAnts(${emissions.slice(0, 10)}…, [${epoch}]) by ${w.name} owner (tx ${hash.slice(0, 12)}…)`);
      const after = await antsToken.balanceOf(w.owner.address);
      if (after - before !== owed || (await poolClient.pendingAnts(w.owner.address, emissions, [epoch])) !== 0n) {
        throw new Error(`${w.name}'s owner claimed ${formatUnits(after - before, 18)} of the ${formatUnits(owed, 18)} ANTS the pool owed`);
      }
      say(`${w.name.padEnd(9)} owner wallet ANTS ${formatUnits(before, 18)} → ${C.green}${formatUnits(after, 18)}${C.reset}`);
      logTo(w.name, `${C.green}owner claimed ${formatUnits(owed, 18)} ANTS from the pool contract${C.reset}`);
    }
  }

  for (const { owner, macs, label } of ownedMacs) {
    // The demo owner's wallet claims in the ANTS dashboard: done once nothing is pending and its balance
    // grew by what was owed.
    const pending = () => Promise.all(antsEpochs.map(({ emissions, epoch }) => poolClient.pendingAnts(owner.address, emissions, [epoch])))
      .then((owed) => owed.reduce((sum, x) => sum + x, 0n));
    const owed = await pending();
    if (owed === 0n) {
      const paid = macs.filter((w) => paidWorkers.has(w.wallet.address.toLowerCase()));
      if (paid.length > 0) throw new Error(`the owner of ${paid.map((w) => w.wallet.address).join(', ')} has no ANTS to claim, though buyers paid ${paid.length > 1 ? 'those workers' : 'that worker'}`);
      say(`${label.padEnd(9)} served no paid requests this run: no ANTS to claim`);
      continue;
    }
    const before = await antsToken.balanceOf(owner.address);
    say(`${label.padEnd(9)} ${formatUnits(owed, 18)} ANTS owed: owner claims in the ANTS dashboard (Rewards → Claim to wallet)…`);
    const after = await waitFor(async () => {
      const [left, balance] = await Promise.all([pending(), antsToken.balanceOf(owner.address)]);
      return left === 0n && balance - before >= owed ? balance : null;
    }, 'the Mac owner to claim ANTS', 600_000, 500);
    if (after - before !== owed) throw new Error(`the owner of ${label} received ${formatUnits(after - before, 18)} of the ${formatUnits(owed, 18)} ANTS the pool owed`);
    say(`${label.padEnd(9)} owner wallet ANTS ${formatUnits(before, 18)} → ${C.green}${formatUnits(after, 18)}${C.reset}  ${C.dim}(claimed in the ANTS dashboard)${C.reset}`);
  }

  const claims = unclaimed.length ? `owner claims verified except ${[...new Set(unclaimed)].join(', ')} (left to claim in Rewards)` : 'owner USDC and ANTS claims';
  console.log(`\n${C.bold}${C.green}✓ Done:${C.reset} encrypted requests, buyer-signed attribution, payout links, on-chain split, ${claims}.`);
  await pause(Number(process.env.DEMO_HOLD_MS ?? 3000));
}

/** Stop everything the demo started, once: on its end, and on Ctrl+C or a supervisor's SIGTERM. */
let shuttingDown = null;
function shutdown(code) {
  if (process.exitCode === undefined || code !== 0) process.exitCode = code;
  stopping.abort(new Error('the demo is stopping'));
  shuttingDown ??= (async () => {
    for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {});
    for (const s of streams.values()) s?.end();
    setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
  })();
  return shuttingDown;
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    console.error(`\n${C.yellow}${signal}: stopping the demo's chain, nodes and workers…${C.reset}`);
    void shutdown(130);
  });
}

main()
  .then(() => shutdown(0), (err) => {
    // A signal stopped startup: shutdown is already under way with its own exit code.
    if (stopping.signal.aborted && shuttingDown) return shuttingDown;
    console.error(`\n${C.yellow}demo failed:${C.reset}`, err instanceof Error ? err.stack : err);
    return shutdown(1);
  });
