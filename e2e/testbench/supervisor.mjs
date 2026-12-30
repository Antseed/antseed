#!/usr/bin/env node
// Long-lived testbench owner: Anvil (Base fork or local chain), private bootstrap, mocks, seller workers, buyer + proxy, control API.
// Started detached by `pnpm testbench up`; stopped by `pnpm testbench down` (POST /shutdown) or SIGTERM.
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuyerRouter } from './lib/buyer-router.mjs';
import { bindUpstream, listModels, repriceProviders, workspacePluginDirs } from './lib/config.mjs';
import { blocksInUse, copyIn, pruneCache, resolveForkBlock, seedFromLegacy, writeBack } from './lib/cache.mjs';
import { ANVIL_FEE_ARGS, chainReader, closeBuyerChannels, prepareChain, prepareLocalChain } from './lib/chain.mjs';
import { chainContracts, deployLocalStack, killForge, localGenesisTimestamp } from './lib/local-deploy.mjs';
import { assertShutdownTarget, createBuyerControl, newToken, startControlServer } from './lib/control.mjs';
import { startRpcRelay } from './lib/rpc-relay.mjs';
import { DEFAULT_IDLE_MINUTES, DEFAULT_START_TIMEOUT_SECONDS, startupDecision, STARTUP_WATCH_INTERVAL_MS, watchdogDecision, WATCHDOG_INTERVAL_MS } from './lib/watchdog.mjs';
import { assertSellerPaymentsOn, assertSingleBootstrap, buyerProxyListening, cliArgs, cliBuyerClient, cliNodeEnv, CLI_STOP_GRACE_MS, crashChild, linkPlugins, sellerReady, spawnCliNode, stopWithGrace, waitForCliReady } from './lib/cli-node.mjs';
import { crashStateAfterKill, crashStateAfterRestart, emptyCrashState, failpointCrashOfExit, failpointFileName, failpointSharedStatePath, graceFor, normalizeFailpointSpec, restartDelayFor } from './lib/failpoints.mjs';
import { readJournal } from './lib/failpoint-journal.mjs';
import { createFailpointRestarts } from './lib/failpoint-restarts.mjs';
import { anvilExitMessage, assertLocalUrl, freePort, isAddressInUse, isolatedEnv, listenWithRetry, redactingStream, supervisorEnvs } from './lib/env.mjs';
import { acquireLock, isOwnedProcessAlive, ownProcessEntry, processStartTime, releaseLock } from './lib/lock.mjs';
import { readJson, saveJson, validateManifest, MANIFEST_VERSION, TESTBENCH_CHAIN_IDS } from './lib/manifest.mjs';
import { startMock } from './lib/mock.mjs';
import { assertCliConfig, cliBuyerConfig, cliSellerConfig, paymentsConfig, TESTBENCH_PEER_REFRESH_INTERVAL_MS, testbenchNodeOptions } from './lib/node-options.mjs';
import { resetRunState, testbenchPaths } from './lib/paths.mjs';
import { logOffsets, peerLogs } from './lib/stress.mjs';
import { createPrng, derive } from './lib/prng.mjs';
import { buyerRoutingPreferences, MAX_BLOCK_TIME_SEC, MAX_MOCK_LATENCY_MS, normalizeMockVideo } from './lib/topology.mjs';
import { startRpcProxy } from '../stress/rpc-proxy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const [root, name] = process.argv.slice(2);
const paths = testbenchPaths(root, name);
const plan = JSON.parse(await readFile(join(paths.config, 'plan.json'), 'utf8'));
// The CLI finds its plugins under HOME, so sellers from another tree than the buyer need a HOME of their own.
const sellerHome = plan.trees.seller.path === plan.trees.buyer.path ? paths.home : paths.sellerHome;
// Secrets never go into plan.json: the fork RPC URL and live API keys arrive via env and are read before it is cleaned.
const forkUrl = process.env.ANTSEED_TESTBENCH_FORK_URL;
// forge needs the real HOME for its solc cache (~/.svm, ~/.foundry); every AntSeed process keeps the private one.
const toolHome = process.env.ANTSEED_TESTBENCH_TOOL_HOME;
const target = plan.target ?? 'fork';
const local = target === 'local';
const cliMode = plan.mode === 'cli';
const liveEnv = Object.fromEntries((plan.liveKeys ?? []).map((key) => [key, process.env[key]]));
const log = (message) => console.log(`[supervisor] ${new Date().toISOString()} ${message}`);
/** Polls `check`; `signal` (the start-up abort, for waits during the start) ends the wait at once. */
const waitFor = async (check, label, timeoutMs = 60_000, intervalMs = 200, signal = null) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

/** Rejects with the start-up abort reason as soon as the start is aborted; for racing the start's longer waits. */
const untilAborted = (signal) => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

const state = {
  anvil: null, rpcRelay: null, bootstrap: null, mocks: new Map(), workers: new Map(), buyer: null, buyerStarting: false, proxy: null, control: null, reader: null,
  // forge processes of the local deploy that are still running.
  tools: new Set(),
  needAuthLoss: { remaining: 0, lost: [] },
  // Chain links per node ('buyer', 'seller:<id>') when the topology asks for Base-like RPCs.
  rpcLinks: new Map(),
  // What the payment stress harness fails a run on besides money: crashes, unexpected exits, stops that needed SIGKILL.
  // failpointCrashes: nodes a fail point killed (expected, and restarted by the supervisor), kept apart from unexpectedExits.
  health: { unexpectedExits: [], forcedStops: [], unhandledRejections: [], failpointCrashes: [] },
  // Seller start specs by id.
  sellerSpecs: new Map(),
};
/** How long a node killed by a fail point stays down before the supervisor starts it again, unless its spec draws the time (restartDelayMs). */
const FAILPOINT_RESTART_DELAY_MS = 1000;
const failpointsOn = cliMode && plan.topology.failpoints === true;
const failpointsDir = join(paths.dir, 'failpoints');
/** A node's fail point spec file (its journal lies next to it); undefined unless the topology turns fail points on. */
const failpointsFile = (who) => (failpointsOn ? join(failpointsDir, failpointFileName(who)) : undefined);
const readFailpointJournal = (who) => readJournal(failpointsFile(who));
/**
 * The crash state all armed nodes share (lib/failpoints.mjs, crashBlocked): who a fail point killed and is not back
 * yet, and until when the grace window after the latest restart runs. Written whole, then moved into place.
 */
let crashState = emptyCrashState();
const noteCrashState = (next) => {
  crashState = next;
  if (!failpointsOn) return;
  const file = failpointSharedStatePath(join(failpointsDir, 'x.json'));
  try {
    writeFileSync(`${file}.tmp`, `${JSON.stringify(crashState)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch { /* the handlers then see the state before this change */ }
};
/** How long the shutdown after a failed start may take before the supervisor exits regardless. */
const FAILED_START_SHUTDOWN_MS = 90_000;
/**
 * How long an aborted start gets to end before the shutdown begins. Its waits end on the abort, so this is normally
 * instant; a step without an abort check (a node starting, the chain setup) may run on until its own bound.
 */
const ABORTED_START_SETTLE_MS = 60_000;
let manifest = null;
let lockEntry = null;
let shuttingDown = null;
// The `run` or `up` driving this testbench, its last heartbeat, and the last two control requests (the previous one
// is what `status` reports: its own request is always the latest).
const watch = { starter: plan.starter ?? null, idleMinutes: plan.idleMinutes ?? DEFAULT_IDLE_MINUTES, heartbeatAt: Date.now(), lastRequestAt: Date.now(), previousRequestAt: Date.now() };
/**
 * Start-up, from launch to READY. It is bounded: `watchStartup` aborts it when it outlives `timeoutMs` or when the
 * command that started it is gone, and SIGTERM aborts it too. An abort is handled like any other start-up failure.
 * It ends main() at its next `step()`, so the shutdown does not run next to a main() that keeps starting things; a
 * child from a step main() was still in is registered with the reaper, which stops it when the supervisor exits.
 */
const startup = { active: true, step: 'taking the slot', startedAt: Date.now(), timeoutMs: (plan.startTimeoutSeconds ?? DEFAULT_START_TIMEOUT_SECONDS) * 1000, abort: new AbortController(), patch: {}, timer: null };

/** Names the step main() is entering (the timeout error says where a start was stuck) and stops an aborted start there. */
function step(name) {
  startup.abort.signal.throwIfAborted();
  startup.step = name;
}

function abortStartup(message, patch = {}) {
  if (!startup.active || startup.abort.signal.aborted) return;
  startup.patch = patch;
  startup.abort.abort(new Error(message));
}

function watchStartup() {
  startup.timer = setInterval(() => {
    const decision = startupDecision({
      starter: !watch.starter ? 'none' : isOwnedProcessAlive(watch.starter) ? 'alive' : 'dead',
      elapsedMs: Date.now() - startup.startedAt,
      timeoutMs: startup.timeoutMs,
    });
    if (decision === 'keep') return;
    const reason = decision.slice('stop:'.length);
    const message = reason === 'start-timeout'
      ? `Start-up did not finish within ${startup.timeoutMs / 1000} s (it was ${startup.step}); pass --timeout SECONDS if this machine only needs longer`
      : `The command that started this testbench (pid ${watch.starter.pid}) is gone, so the start was stopped (it was ${startup.step})`;
    log(`Watchdog: ${message}`);
    abortStartup(message, { stoppedBy: 'watchdog', reason });
  }, STARTUP_WATCH_INTERVAL_MS);
}

function startupDone() {
  startup.active = false;
  clearInterval(startup.timer);
}

let reaper = null;
// The cleaned environment every child starts from (set in main): no fork URL, no live keys, no buyer-only switches.
let baseEnv = null;
let envs = null;

let manifestFinal = false;
/** Updates manifest.json; nothing after the shutdown's final write, which a step of an aborted start could still attempt. */
async function writeManifest(patch) {
  if (manifestFinal) return;
  manifest = { ...manifest, ...patch, updatedAt: new Date().toISOString() };
  await saveJson(paths.manifest, manifest);
}

/** Starts lib/reaper.mjs; `reap(child)` hands it a child to stop if this process dies by SIGKILL. */
function startReaper() {
  reaper = spawn(process.execPath, [join(here, 'lib/reaper.mjs')], { env: baseEnv, stdio: ['pipe', 'inherit', 'inherit'] });
  reaper.stdin.on('error', () => {});
  reaper.stdin.unref();
  reaper.unref();
}

function reap(child, { group = false } = {}) {
  reaper?.stdin.write(`${JSON.stringify({ pid: child.pid, startedAt: processStartTime(child.pid), ...(group ? { group: true } : {}) })}\n`);
}

/**
 * Anvil on a free loopback port: a Base fork at `block` when forkUrl is set, otherwise an empty chain 31337 (whose
 * genesis is `timestamp` when given, see localGenesisTimestamp).
 */
async function startAnvil(forkUrl, block, { timestamp } = {}) {
  const logStream = createWriteStream(join(paths.logs, 'anvil.log'), { flags: 'a' });
  const expectedChainId = `0x${(forkUrl ? TESTBENCH_CHAIN_IDS.fork : TESTBENCH_CHAIN_IDS.local).toString(16)}`;
  const { port, value: child } = await listenWithRetry(async (candidate) => {
    const args = [
      ...(forkUrl
        ? ['--fork-url', forkUrl, '--fork-block-number', String(block), '--chain-id', String(TESTBENCH_CHAIN_IDS.fork), '--no-rate-limit', '--retries', '20', '--timeout', '120000']
        : ['--chain-id', String(TESTBENCH_CHAIN_IDS.local), ...(timestamp ? ['--timestamp', String(timestamp)] : [])]),
      '--host', '127.0.0.1', '--port', String(candidate),
      ...ANVIL_FEE_ARGS,
    ];
    const spawned = spawn('anvil', args, { env: isolatedEnv(baseEnv, paths.anvilHome), stdio: ['ignore', 'pipe', 'pipe'] });
    reap(spawned);
    spawned.stdout.pipe(redactingStream(forkUrl)).pipe(logStream, { end: false });
    spawned.stderr.pipe(redactingStream(forkUrl)).pipe(logStream, { end: false });
    // Kept only to classify an early exit; never printed (it can contain the fork URL).
    let output = '';
    const keep = (chunk) => { output = (output + chunk.toString('utf8')).slice(-8192); };
    spawned.stdout.on('data', keep);
    spawned.stderr.on('data', keep);
    const rpcUrl = `http://127.0.0.1:${candidate}`;
    try {
      await waitFor(async () => {
        if (spawned.exitCode !== null) {
          const error = new Error(anvilExitMessage(spawned.exitCode, output, { fork: Boolean(forkUrl), logPath: join(paths.logs, 'anvil.log') }));
          if (isAddressInUse(output)) error.code = 'EADDRINUSE';
          throw error;
        }
        try {
          const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(2000) });
          return (await response.json()).result === expectedChainId;
        } catch {
          return false;
        }
      }, 'Anvil RPC', 60_000, 200, startup.abort.signal);
    } catch (error) {
      spawned.kill('SIGKILL');
      throw error;
    }
    return spawned;
  });
  return { child, port, rpcUrl: `http://127.0.0.1:${port}` };
}

/**
 * Per-model prices for a seller's mock, so its delivery ledger costs each response the way the seller bills it:
 * provider defaults merged with the service's pricing, plus the per-image price of an openai-images unit model.
 * Keyed by service id and upstream model (whichever name reaches the mock).
 */
function mockPricing(providers) {
  const pricing = {};
  for (const provider of Object.values(providers)) {
    for (const [serviceId, service] of Object.entries(provider.services ?? {})) {
      const price = { ...(provider.defaults ?? {}), ...(service.pricing ?? {}) };
      const image = service.unitBillingModels?.['openai-images']?.components?.find((component) => component.unit === 'output_images');
      if (image) price.imageUsd = image.priceUsd;
      pricing[serviceId] = price;
      if (service.upstreamModel) pricing[service.upstreamModel] = price;
    }
  }
  return pricing;
}

function spawnSeller(seller, env) {
  const logStream = createWriteStream(join(paths.logs, `seller-${seller.id}.log`), { flags: 'a' });
  const child = fork(join(here, 'seller-worker.mjs'), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  reap(child);
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  return child;
}

async function startSellerWorker(seller) {
  const env = envs.sdkSeller(seller.env);
  const child = spawnSeller(seller, env);
  const ready = new Promise((resolveReady, rejectReady) => {
    const onMessage = (message) => {
      if (message.type === 'ready') { child.off('message', onMessage); resolveReady(message); }
      if (message.type === 'error') { child.off('message', onMessage); rejectReady(new Error(`seller ${seller.id}: ${message.message}`)); }
    };
    child.on('message', onMessage);
    child.once('exit', (code) => rejectReady(new Error(`seller ${seller.id} exited with ${code} (see logs/seller-${seller.id}.log)`)));
  });
  // A restarted seller keeps its ports, like a real one (and like cli mode): a buyer still reaches it at the address it has.
  child.send({ type: 'start', id: seller.id, dataDir: seller.dataDir, configPath: seller.configPath, bootstrapNodes: seller.bootstrapNodes, payments: seller.payments, ports: seller.ports });
  let timer;
  try {
    const info = await Promise.race([ready, untilAborted(startup.abort.signal), new Promise((_, rejectTimeout) => { timer = setTimeout(() => rejectTimeout(new Error(`seller ${seller.id} start timeout`)), 120_000); })]);
    seller.ports = { dhtPort: info.dhtPort, signalingPort: info.signalingPort };
    return trackSeller(seller.id, child, info);
  } catch (error) {
    // Not in state.workers yet, so the shutdown would not see it: stop it here, before the start's failure is handled.
    ready.catch(() => {});
    await stopWithGrace(child, { graceMs: 5000, onForced: () => log(`Seller ${seller.id} did not stop within 5s of a failed start; SIGKILL`) });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function trackSeller(id, child, info) {
  const entry = { child, info, process: { pid: child.pid, startedAt: processStartTime(child.pid) }, stopping: false };
  child.on('exit', (code, signal) => {
    log(`Seller ${cliMode ? 'process' : 'worker'} ${id} (${child.pid}) exited (${code ?? signal})`);
    if (state.workers.get(id) === entry) state.workers.delete(id);
    if (!entry.stopping && !shuttingDown) nodeExited(`seller:${id}`, child.pid, { code, signal });
  });
  state.workers.set(id, entry);
  return entry;
}

/**
 * A node exited on its own. When it died of SIGKILL and its fail point journal holds a crash trigger of this very
 * process that no earlier record stands for, the exit is expected: it goes to health.failpointCrashes (with `spec`,
 * the id of the arming that killed it) and the node is started again. Anything else is an unexpected exit.
 */
function nodeExited(who, pid, { code, signal }) {
  const crash = failpointsOn ? failpointCrashOfExit(readFailpointJournal(who), { pid, signal }, state.health.failpointCrashes) : null;
  if (!crash) {
    state.health.unexpectedExits.push({ who, code, signal, at: new Date().toISOString() });
    return;
  }
  const crashNumber = state.health.failpointCrashes.filter((entry) => entry.who === who).length + 1;
  const armed = readFailpointSpec(failpointsFile(who));
  const restartDelayMs = restartDelayFor(armed, { who, crashNumber, specId: crash.spec, fallbackMs: FAILPOINT_RESTART_DELAY_MS });
  const graceMs = graceFor(armed, { who, crashNumber, specId: crash.spec });
  // The handlers read the shared state before a crash, but two nodes can decide in the same instant:
  // a crash while another node is down is recorded as such, never hidden.
  const alsoDown = Object.keys(crashState.down).filter((other) => other !== who);
  const record = {
    who, point: crash.point, hit: crash.hit, at: crash.at, pid, ...(crash.spec !== undefined ? { spec: crash.spec } : {}),
    restartDelayMs, graceMs, ...(alsoDown.length ? { overlapped: true, alsoDown } : {}),
  };
  state.health.failpointCrashes.push(record);
  noteCrashState(crashStateAfterKill(crashState, who, crash.at));
  log(`Fail point ${crash.point} (hit ${crash.hit}) killed ${who} (${pid})${alsoDown.length ? ` while ${alsoDown.join(', ')} was down` : ''}; restarting it in ${restartDelayMs} ms`);
  void failpointRestarts.schedule(who, record);
}

/**
 * Starts the nodes a fail point killed, the way the control routes start one. A node that does not come back is
 * recorded on its crash (`restartError`), which tb.assertNoCrashes() fails on. A start request and the shutdown wait for
 * a restart in progress, so a node is never started twice or left behind. A stop or crash request cancels it instead: the
 * node is already down, and waiting could outlast the request and then stop a node that had just come back.
 */
const failpointRestarts = createFailpointRestarts({
  stopping: () => Boolean(shuttingDown),
  start: async (who, signal) => {
    if (who === 'buyer') {
      if (!state.buyer) await startBuyerAgain({ signal });
    } else {
      const id = who.slice('seller:'.length);
      if (!state.workers.has(id)) await startSellerAgain(id, { signal });
    }
  },
  onSettled: (who, record) => {
    if (record.restartError) {
      log(`Restart of ${who} after fail point ${record.point} failed: ${record.restartError}`);
      return;
    }
    // A cancelled restart leaves the node down on request, like any stopped node: it holds back no other node's crash.
    const graceMs = record.restartedAt ? record.graceMs : 0;
    noteCrashState(crashStateAfterRestart(crashState, who, Date.now(), graceMs));
    log(record.restartedAt
      ? `Restarted ${who} after fail point ${record.point}${graceMs ? `; no fail point crash for ${graceMs} ms` : ''}`
      : `Restart of ${who} after fail point ${record.point} cancelled (control request)`);
  },
});

/** Starts a stopped seller on its spec and, unless `refreshBuyer` is false, lets the buyer find it again (POST /sellers/:id/start, a fail point restart). */
async function startSellerAgain(id, { refreshBuyer = true, signal } = {}) {
  const worker = await startSeller(state.sellerSpecs.get(id), { signal });
  await writeManifest({ sellers: manifest.sellers.map((seller) => (seller.id === id ? { ...seller, process: worker.process, online: true, dhtPort: worker.info.dhtPort, signalingPort: worker.info.signalingPort } : seller)) });
  if (refreshBuyer) await discover([id], signal);
}

/** Starts the buyer again on its proxy port and rediscovers the online sellers (POST /buyer/start, a fail point restart); false when it was running. */
async function startBuyerAgain({ signal } = {}) {
  const { started, limits: effectiveBuyerLimits } = await buyerControl.start(manifest.proxyPort, { signal });
  if (!started) return false;
  const status = await (await fetch(`${manifest.proxyUrl}/_antseed/status`)).json();
  await writeManifest({ buyerOnline: true, buyerStartedAt: status.startedAt, effectiveBuyerLimits });
  await discover(manifest.sellers.filter((seller) => state.workers.has(seller.id)).map((seller) => seller.id), signal);
  return true;
}

/** Records a CLI process as soon as it exists, so `down --force` finds it even if the supervisor dies during startup. */
async function recordNodeProcess(who, child) {
  await writeManifest({ nodeProcesses: { ...manifest.nodeProcesses, [who]: { pid: child.pid, startedAt: processStartTime(child.pid) } } });
}

/**
 * Spawns a CLI process and waits until `ready` says it is up; one that fails to come up is killed, not left behind.
 * Refuses a node that sees more than the private bootstrap node. `signal` ends the launch, besides the start-up abort.
 */
async function launchCliNode(spec, ready, { signal } = {}) {
  const node = spawnCliNode(spec);
  reap(node.child);
  await recordNodeProcess(spec.who, node.child);
  try {
    const value = await waitForCliReady(node, () => ready(node), { signal: signal ? AbortSignal.any([startup.abort.signal, signal]) : startup.abort.signal });
    assertSingleBootstrap(node.output(), spec.who);
    node.stopCapture();
    return { node, value };
  } catch (error) {
    // Waits for the exit: whoever cancelled the launch may start the node again on the same ports and data dir.
    await crashChild(node.child).catch((stopError) => log(stopError.message));
    throw error;
  }
}

/** cli mode: `antseed seller start` on the seller's data dir. A restarted seller keeps its ports, like a real one. */
async function startSellerProcess(seller, { signal } = {}) {
  // A build from another tree may ignore the config's port 0 and take the default ports; every version honours the flags.
  if (!seller.ports && plan.topology.trees?.seller) seller.ports = { dhtPort: await freePort(), signalingPort: await freePort() };
  const ports = seller.ports ? ['--dht-port', String(seller.ports.dhtPort), '--signaling-port', String(seller.ports.signalingPort)] : [];
  const statePath = join(seller.dataDir, 'daemon.state.json');
  const { node, value: daemon } = await launchCliNode({
    who: `seller:${seller.id}`,
    args: cliArgs(plan.trees.seller.path, seller.dataDir, ['seller', 'start', '--no-dashboard', ...ports]),
    env: cliNodeEnv(baseEnv, sellerHome, seller.env, plan.trees.seller.path, { failpointsFile: failpointsFile(`seller:${seller.id}`) }),
    logPath: join(paths.logs, `seller-${seller.id}.log`),
  }, async (candidate) => sellerReady(candidate.output(), await readJson(statePath).catch(() => null), candidate.child.pid), { signal });
  assertSellerPaymentsOn(node.output(), `seller:${seller.id}`);
  seller.ports = { dhtPort: daemon.dhtPort, signalingPort: daemon.signalingPort };
  log(`Seller process ${seller.id} (${node.child.pid}) peer=${daemon.peerId} dht=${daemon.dhtPort} signaling=${daemon.signalingPort}`);
  return trackSeller(seller.id, node.child, { peerId: daemon.peerId, dhtPort: daemon.dhtPort, signalingPort: daemon.signalingPort });
}

const startSeller = (seller, options) => (cliMode ? startSellerProcess(seller, options) : startSellerWorker(seller));

async function stopSellerWorker(id) {
  const worker = state.workers.get(id);
  if (!worker) return false;
  state.workers.delete(id);
  worker.stopping = true;
  const graceMs = cliMode ? CLI_STOP_GRACE_MS : 15_000;
  await stopWithGrace(worker.child, {
    graceMs,
    // Only a forked worker has an IPC channel; a CLI process stops on SIGTERM.
    requestStop: () => (cliMode ? worker.child.kill('SIGTERM') : worker.child.send({ type: 'stop' })),
    onForced: (afterMs) => {
      state.health.forcedStops.push({ who: `seller:${id}`, afterMs, at: new Date().toISOString() });
      log(`Seller ${id} did not stop within ${graceMs / 1000}s; SIGKILL`);
    },
  });
  return true;
}

/**
 * Crashes a seller (control request): SIGKILL, no graceful shutdown, so it neither settles nor closes its channels,
 * the way a seller that loses power leaves them. Deliberate, so it is not an unexpected exit; the seller stays offline
 * until POST /sellers/:id/start. Graceful stops go through stopSellerWorker.
 */
async function crashSellerWorker(id) {
  const worker = state.workers.get(id);
  if (!worker) return false;
  state.workers.delete(id);
  worker.stopping = true;
  await crashChild(worker.child);
  log(`Seller ${id} crashed (SIGKILL, control request)`);
  return true;
}

let buyerRuntime = null;
let failpointArmings = 0;

/** The spec file of the node a /failpoints request names; 409 unless this testbench's nodes carry the fail point handler. */
function failpointTarget(who) {
  if (!cliMode) throw Object.assign(new Error('Fail points are armed in a node\'s own process; this testbench runs its nodes inside the supervisor and its workers (--mode sdk), use --mode cli'), { statusCode: 409 });
  if (!failpointsOn) throw Object.assign(new Error('This testbench\'s nodes were started without the fail point handler; its topology needs failpoints: true'), { statusCode: 409 });
  const file = failpointsFile(who);
  const known = who === 'buyer' || state.sellerSpecs.has(who.slice('seller:'.length));
  if (!known) throw Object.assign(new Error(`Unknown node ${who}`), { statusCode: 404 });
  return file;
}

function readFailpointSpec(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * Fault hook behind POST /faults/buyer/need-auth-loss: the buyer drops the next N NeedAuth frames from
 * sellers, as if they were lost on the wire. The node has no public seam for losing a payment frame,
 * so this wraps the buyer payment manager's public handleNeedAuth, which the negotiator calls per frame.
 * Every buyer start disarms the fault and forgets earlier losses.
 */
function injectNeedAuthLoss(bpm) {
  state.needAuthLoss = { remaining: 0, lost: [] };
  if (!bpm) {
    log('Fault hook not installed: the buyer has no payment manager');
    return;
  }
  const handleNeedAuth = bpm.handleNeedAuth.bind(bpm);
  bpm.handleNeedAuth = async (sellerPeerId, payload, paymentMux) => {
    if (state.needAuthLoss.remaining === 0) return handleNeedAuth(sellerPeerId, payload, paymentMux);
    state.needAuthLoss.remaining -= 1;
    state.needAuthLoss.lost.push({ sellerPeerId, ...payload, lostAt: new Date().toISOString() });
    log(`Fault: lost NeedAuth required=${payload.requiredCumulativeAmount} lastRequestCost=${payload.lastRequestCost ?? 'none'}`);
  };
}

/** cli mode: `antseed buyer start` (on `port`, or a free one the first time). state.buyer gets the node's API over the proxy. */
async function startBuyerProcess(port, { signal } = {}) {
  const { peerId, bootstrapNodes, payments, chain, routingPreferences, maxVideoDownloadBytes, maxVideoDownloads } = buyerRuntime;
  const launch = async (candidatePort) => {
    await saveJson(manifest.buyerConfig, assertCliConfig(cliBuyerConfig({ proxyPort: candidatePort, routingPreferences, maxPricing: plan.topology.buyer.maxPricing, requestTimeoutMs: plan.topology.buyer.requestTimeoutMs, chain, bootstrapNodes, payments, peerRefreshIntervalMs: plan.topology.buyer.peerRefreshIntervalMs, maxVideoDownloadBytes, maxVideoDownloads }), 'buyer'));
    const url = `http://127.0.0.1:${candidatePort}`;
    const { node } = await launchCliNode({
      who: 'buyer',
      args: cliArgs(plan.trees.buyer.path, paths.buyer, ['buyer', 'start', '--port', String(candidatePort), '--no-verifier']),
      env: cliNodeEnv(baseEnv, paths.home, plan.topology.buyer.env, plan.trees.buyer.path, { failpointsFile: failpointsFile('buyer') }),
      logPath: join(paths.logs, 'buyer.log'),
    }, async (candidate) => {
      if (!buyerProxyListening(candidate.output(), candidatePort)) return false;
      return (await fetch(`${url}/_antseed/status`, { signal: AbortSignal.timeout(2000) }).then((response) => response.json()).catch(() => null))?.ok === true;
    }, { signal });
    const entry = { ...cliBuyerClient(url), peerId, stopping: false };
    entry.stop = async () => {
      entry.stopping = true;
      await stopWithGrace(node.child, {
        onForced: (afterMs) => {
          state.health.forcedStops.push({ who: 'buyer', afterMs, at: new Date().toISOString() });
          log(`Buyer did not stop within ${CLI_STOP_GRACE_MS / 1000}s; SIGKILL`);
        },
      });
    };
    node.child.on('exit', (code, signal) => {
      log(`Buyer process (${node.child.pid}) exited (${code ?? signal})`);
      if (state.buyer === entry) state.buyer = null;
      if (!entry.stopping && !shuttingDown) nodeExited('buyer', node.child.pid, { code, signal });
    });
    return entry;
  };
  if (port) {
    state.buyer = await launch(port);
    return port;
  }
  const started = await listenWithRetry(launch);
  state.buyer = started.value;
  return started.port;
}

/** Starts the buyer node and its BuyerProxy (on `port`, or a free one the first time). */
async function startBuyerInProcess(port) {
  const { sdk, BuyerProxy, bootstrapNodes, payments, chain, routingPreferences, maxVideoDownloadBytes, maxVideoDownloads } = buyerRuntime;
  const videoLimits = {
    ...(maxVideoDownloadBytes !== undefined ? { maxVideoDownloadBytes } : {}),
    ...(maxVideoDownloads !== undefined ? { maxVideoDownloads } : {}),
  };
  const buyerChain = { ...chain, rpcUrl: payments.rpcUrl };
  state.buyer = new sdk.AntseedNode({
    ...testbenchNodeOptions({ role: 'buyer', dataDir: paths.buyer, bootstrapNodes, payments }),
    ...(maxVideoDownloadBytes !== undefined ? { maxVideoDownloadBytes } : {}),
  });
  await state.buyer.start();
  injectNeedAuthLoss(state.buyer.buyerPaymentManager);
  const launch = async (candidatePort) => {
    await saveJson(manifest.buyerConfig, {
      buyer: {
        proxyPort: candidatePort, minPeerReputation: 0, routingPreferences,
        ...(plan.topology.buyer.maxPricing ? { maxPricing: plan.topology.buyer.maxPricing } : {}),
        ...videoLimits,
      },
      payments: { crypto: { ...buyerChain, explorerApiUrl: '' } },
      network: { bootstrapNodes: bootstrapNodes.map((n) => `${n.host}:${n.port}`) },
      relayer: { enabled: false },
    });
    const { loadConfig } = await import(join(repo, 'apps/cli/dist/config/loader.js'));
    const loaded = await loadConfig(manifest.buyerConfig);
    // As `antseed buyer start` does, so maxPricing and the reputation floor apply here too; set before the proxy serves.
    state.buyer.setRouter(await createBuyerRouter(repo, loaded));
    const candidate = new BuyerProxy({
      node: state.buyer, port: candidatePort, dataDir: paths.buyer, configPath: manifest.buyerConfig,
      routingPreferences: loaded.buyer.routingPreferences,
      backgroundRefreshIntervalMs: plan.topology.buyer.peerRefreshIntervalMs ?? TESTBENCH_PEER_REFRESH_INTERVAL_MS,
      ...videoLimits,
    });
    await candidate.start();
    return candidate;
  };
  if (port) {
    state.proxy = await launch(port);
    return port;
  }
  const started = await listenWithRetry(launch);
  state.proxy = started.value;
  return started.port;
}

const launchBuyer = (port, options) => (cliMode ? startBuyerProcess(port, options) : startBuyerInProcess(port));

/** Stops the buyer proxy and node; sellers see the peer disconnect (settle-on-disconnect). */
async function stopBuyerProcess() {
  if (!state.buyer) return false;
  await state.proxy?.stop();
  await state.buyer.stop();
  state.proxy = null;
  state.buyer = null;
  return true;
}

const buyerControl = createBuyerControl({
  state,
  getRuntime: () => buyerRuntime,
  launchBuyer,
  stopBuyerProcess,
});

async function discover(sellerIds, signal = null) {
  if (!state.buyer) return;
  await waitFor(async () => {
    // A worker announces on request; a CLI seller has no such channel and announces on its own when it starts.
    if (!cliMode) for (const id of sellerIds) state.workers.get(id)?.child.send({ type: 'announce' });
    const peers = await state.buyer.discoverPeers();
    return sellerIds.every((id) => peers.some((peer) => peer.peerId === state.workers.get(id)?.info.peerId));
  }, 'buyer discovering testbench sellers', 90_000, 1000, startup.active ? startup.abort.signal : signal);
  const response = await fetch(`${manifest.proxyUrl}/_antseed/peers/refresh`, { method: 'POST', signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
  assert(response.ok, 'proxy peer refresh failed');
}

/** Closes the sellers' channels. `scoped`: only those are waited for; otherwise (close-all, shutdown) the whole reserve must reach zero. */
async function closeChannels(sellerIds, { scoped = false } = {}) {
  return closeBuyerChannels({
    sellerIds,
    sellers: manifest.sellers,
    buyer: state.buyer,
    isSellerOnline: (id) => state.workers.has(id),
    reader: state.reader,
    buyerAddress: manifest.buyer.address,
    scoped,
    waitFor,
  });
}

async function liveStatus() {
  const balance = await state.reader.buyerBalance(manifest.buyer.address);
  const sellers = [];
  for (const seller of manifest.sellers) {
    sellers.push({ id: seller.id, peerId: seller.peerId, address: seller.address, online: state.workers.has(seller.id), usdcMicro: String(await state.reader.usdcBalance(seller.address)), mockLatencyMs: state.mocks.get(seller.id)?.state.latencyMs ?? null });
  }
  let peers = [];
  try {
    const response = await fetch(`${manifest.proxyUrl}/_antseed/peers`, { signal: AbortSignal.timeout(5000) });
    peers = (await response.json()).peers.map((peer) => peer.peerId);
  } catch { /* proxy busy */ }
  return {
    manifest,
    live: {
      buyer: { address: manifest.buyer.address, availableMicroUsdc: String(balance.available), reservedMicroUsdc: String(balance.reserved), usdcMicro: String(await state.reader.usdcBalance(manifest.buyer.address)) },
      sellers,
      peersSeenByBuyer: peers,
      buyerOnline: Boolean(state.buyer),
      channels: await Promise.resolve(state.buyer?.getActiveBuyerChannels() ?? []).catch(() => []),
      chainBlock: await state.reader.provider.getBlockNumber(),
      health: state.health,
      rpc: rpcStats(),
      watchdog: watchdogStatus(),
    },
  };
}

/** Per-link counters of the Base-like RPC proxies (calls, 429s, stale reads, missed receipts); empty for direct links. */
function rpcStats() {
  return Object.fromEntries([...state.rpcLinks].map(([who, link]) => [who, { ...link.stats }]));
}

/**
 * The chain URL a node uses: Anvil itself, or under `chain.rpc: 'base'` its own proxy that behaves like a public
 * Base RPC (e2e/stress/rpc-proxy.mjs). All links share one chain clock, so a transaction through the seller's
 * link makes the buyer's reads lag too, as on a load-balanced public endpoint.
 */
const chainClock = { lastTxAt: 0 };
/**
 * Base's usual priority fee (0.001 gwei). Anvil suggests 1 gwei, a thousand times more, at which a seller prices every
 * deposit sweep it would relay as a loss; a seller that relays sweeps reads this tip instead.
 */
const BASE_PRIORITY_FEE_WEI = 1_000_000n;
/** A link that only rewrites the tip: no latency, rate limit or lag. */
const PASS_THROUGH_LINK = Object.freeze({ latencyMinMs: 0, latencyMaxMs: 0, slowTailRate: 0, ratePerSec: 1e9, burst: 1e9, staleReadRate: 0, receiptMissRate: 0 });

async function chainLink(who, { baseTip = false } = {}) {
  const baseLike = plan.topology.chain?.rpc === 'base';
  if (!baseLike && !baseTip) return state.anvil.rpcUrl;
  const existing = state.rpcLinks.get(who);
  if (existing) return existing.url;
  const link = await startRpcProxy({
    upstream: state.anvil.rpcUrl, seed: derive(plan.seed, `rpc:${who}`), chain: chainClock,
    ...(baseLike ? {} : PASS_THROUGH_LINK),
    ...(baseTip ? { priorityFeeWei: BASE_PRIORITY_FEE_WEI } : {}),
  });
  assertLocalUrl(link.url, `${who} RPC link`);
  state.rpcLinks.set(who, link);
  log(`${baseLike ? 'Base-like RPC link' : 'RPC link with Base\'s tip'} for ${who} on ${link.url}`);
  return link.url;
}

function watchdogStatus() {
  const now = Date.now();
  return { starter: watch.starter, idleMinutes: watch.idleMinutes, heartbeatAgoMs: now - watch.heartbeatAt, lastControlRequestAgoMs: now - watch.previousRequestAt };
}

const isStarter = (entry) => Boolean(watch.starter) && entry.pid === watch.starter.pid && entry.startedAt === watch.starter.startedAt;

/** Runs only once startup is done; until then watchStartup() watches the start, which has to be aborted, not shut down. */
function startWatchdog() {
  watch.heartbeatAt = Date.now();
  watch.lastRequestAt = Date.now();
  watch.previousRequestAt = Date.now();
  const timer = setInterval(() => {
    if (shuttingDown) { clearInterval(timer); return; }
    const now = Date.now();
    const decision = watchdogDecision({
      starter: !watch.starter ? 'none' : isOwnedProcessAlive(watch.starter) ? 'alive' : 'dead',
      heartbeatAgeMs: now - watch.heartbeatAt,
      lastControlAgeMs: now - watch.lastRequestAt,
      idleMs: watch.idleMinutes * 60_000,
    });
    if (decision === 'keep') return;
    clearInterval(timer);
    const reason = decision.slice('stop:'.length);
    log(`Watchdog: ${reason === 'idle' ? `no control request for ${watch.idleMinutes} min` : `starter ${watch.starter.pid} is gone`}; stopping (${reason})`);
    void writeManifest({ stoppedBy: 'watchdog', reason }).finally(() => shutdown(reason));
  }, WATCHDOG_INTERVAL_MS);
}

/**
 * Stops forge when a start is aborted during the local deploy: it is compiling, broadcasting or waiting for receipts.
 * Signals its whole process group, so the solc processes a compile is running go with it.
 */
async function stopTools() {
  for (const tool of [...state.tools]) {
    await stopWithGrace(tool, { graceMs: 5000, requestStop: () => killForge(tool, 'SIGTERM'), onForced: () => killForge(tool, 'SIGKILL') });
  }
}

async function shutdown(reason) {
  if (shuttingDown) return shuttingDown;
  shuttingDown = (async () => {
    log(`Shutting down (${reason})`);
    const errors = [];
    const stopStep = async (label, action) => {
      try { await action(); } catch (error) { errors.push(`${label}: ${error.message}`); log(`${label} failed: ${error.message}`); }
    };
    if (manifest?.running) await writeManifest({ running: false, stoppingAt: new Date().toISOString() });
    // A node being restarted after a fail point crash is tracked only once it is up: wait, so it is stopped below.
    await failpointRestarts.done();
    if (state.buyer && state.reader && manifest?.sellers) {
      await stopStep('settle and close channels', async () => {
        // Every seller, so a stopped one with an open channel is named (seller-offline) instead of timing out the wait.
        const summary = await closeChannels(manifest.sellers.map((seller) => seller.id));
        log(`Channels: ${JSON.stringify(summary.results)} reserved=${summary.buyer.reservedMicroUsdc}`);
        await writeManifest({ finalBalances: summary.buyer, closeResults: summary.results });
      });
    }
    await stopStep('forge', stopTools);
    await stopStep('control', async () => state.control?.stop());
    await stopStep('proxy', async () => state.proxy?.stop());
    await stopStep('buyer', async () => state.buyer?.stop());
    for (const id of [...state.workers.keys()]) await stopStep(`seller ${id}`, () => stopSellerWorker(id));
    await stopStep('bootstrap', async () => state.bootstrap?.stop());
    for (const [who, link] of state.rpcLinks) await stopStep(`rpc link ${who}`, () => link.close());
    for (const [id, mock] of state.mocks) await stopStep(`mock ${id}`, () => mock.stop());
    state.reader?.close();
    if (state.anvil?.child && state.anvil.child.exitCode === null) {
      await stopStep('anvil', async () => {
        const exited = once(state.anvil.child, 'exit');
        state.anvil.child.kill('SIGTERM');
        const timer = setTimeout(() => state.anvil.child.kill('SIGKILL'), 30_000);
        try { await exited; } finally { clearTimeout(timer); }
      });
    }
    if (state.rpcRelay) await stopStep('stop fork RPC relay', () => state.rpcRelay.close());
    if (manifest?.forkBlock) {
      await stopStep('cache write-back', async () => log(`Fork cache write-back: ${await writeBack(plan.cacheHome, paths.anvilHome, manifest.forkBlock)}`));
      await stopStep('cache prune', async () => {
        const inUse = await blocksInUse(paths.root);
        inUse.add(manifest.forkBlock);
        const removed = await pruneCache(plan.cacheHome, { inUse });
        if (removed.length) log(`Pruned fork cache blocks ${removed.join(', ')}`);
      });
    }
    if (manifest) await writeManifest({ running: false, starting: false, stoppedAt: new Date().toISOString(), shutdownErrors: errors });
    manifestFinal = true;
    // Only the supervisor that holds the lock owns control.json; a loser of a start race must not wipe the winner's.
    if (lockEntry) await saveJson(paths.control, {}).catch(() => {});
    if (lockEntry) await releaseLock(paths.lock, lockEntry);
    log(errors.length ? `Stopped with errors: ${errors.join('; ')}` : 'Stopped cleanly');
    process.exitCode = errors.length ? 1 : 0;
    setTimeout(() => process.exit(process.exitCode), 200).unref();
  })();
  return shuttingDown;
}

async function main() {
  const lock = await acquireLock(paths.lock, { name, role: 'supervisor' });
  if (lock.state !== 'acquired') throw new Error(`Testbench ${name} is already running (pid ${lock.holder.pid})`);
  lockEntry = lock.entry;
  const wiped = await resetRunState(paths);
  for (const dir of [paths.home, join(paths.home, '.antseed'), sellerHome, join(sellerHome, '.antseed'), paths.anvilHome, paths.buyer, paths.sellers, paths.logs, paths.reports]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  // Specs and journals of an earlier run would arm this one's nodes and explain exits that are not theirs.
  await rm(failpointsDir, { recursive: true, force: true });
  if (failpointsOn) await mkdir(failpointsDir, { recursive: true, mode: 0o700 });
  noteCrashState(emptyCrashState());
  log(`Fresh ${target} run: cleared ${wiped.length} stale state entries (identities kept)`);
  // Secrets (fork URL, live keys) were read above; sellers get their keys from bindUpstream, nobody else needs them.
  envs = supervisorEnvs(process.env, paths.home, { verbose: Boolean(plan.verbose), buyerEnv: plan.topology.buyer.env, liveKeys: plan.liveKeys, cliMode });
  baseEnv = envs.base;
  // This process hosts the sdk-mode buyer, so its own env carries the buyer's switches; children start from baseEnv.
  const ownEnv = envs.own;
  for (const key of Object.keys(process.env)) if (!(key in ownEnv)) delete process.env[key];
  Object.assign(process.env, ownEnv);
  startReaper();

  manifest = {
    version: MANIFEST_VERSION, name, target, mode: plan.mode, running: false, starting: true, dir: paths.dir, worktree: plan.worktree, trees: plan.trees,
    supervisor: ownProcessEntry(), starter: watch.starter, idleMinutes: watch.idleMinutes, home: paths.home, ...(sellerHome === paths.home ? {} : { sellerHome }), buyerDir: paths.buyer, buyerConfig: join(paths.buyer, 'config.json'),
    chainId: TESTBENCH_CHAIN_IDS[target], configHash: plan.configHash, configOrigin: plan.configOrigin, upstream: plan.upstream,
    topology: plan.topology, seed: plan.seed, startedAt: new Date().toISOString(), logStart: logOffsets(peerLogs(paths.logs).all),
    rpcUrl: 'http://127.0.0.1:1', proxyUrl: 'http://127.0.0.1:1', sellers: [],
  };
  await saveJson(paths.manifest, manifest);

  if (local) {
    step('starting Anvil');
    state.anvil = await startAnvil(null, undefined, { timestamp: localGenesisTimestamp(plan.topology.chain?.contracts ?? 'full') });
    await writeManifest({ rpcUrl: state.anvil.rpcUrl, anvil: { pid: state.anvil.child.pid, startedAt: processStartTime(state.anvil.child.pid), port: state.anvil.port } });
    const layout = plan.topology.chain?.contracts ?? 'full';
    log(`Local Anvil (chain ${TESTBENCH_CHAIN_IDS.local}) on ${state.anvil.rpcUrl}; deploying packages/contracts from source (${layout} layout)`);
    const deployed = await deployLocalStack({
      repo, rpcUrl: state.anvil.rpcUrl, env: baseEnv, layout, logPath: join(paths.logs, 'forge.log'), broadcastDir: join(paths.anvilHome, 'broadcast'), toolHome, log,
      onStep: (label) => step(`deploying the contracts: ${label}`),
      onSpawn: (child) => {
        reap(child, { group: true });
        state.tools.add(child);
        child.once('exit', () => state.tools.delete(child));
      },
    });
    await writeManifest({ localDeploy: { layout, timingsMs: deployed.timings } });
    log(`Contracts deployed (${layout}): ${Object.entries(deployed.timings).map(([step, ms]) => `${step} ${(ms / 1000).toFixed(1)}s`).join(', ')}`);
  } else {
    step('preparing the fork (cache, fork block, Anvil)');
    log(`Seeded shared fork cache: ${(await seedFromLegacy(plan.cacheHome, plan.legacyCacheHome)) ?? 'not needed'}`);
    const fork = await resolveForkBlock({ forkUrl: forkUrl, cacheHome: plan.cacheHome, explicitBlock: plan.topology.chain.block });
    const copied = await copyIn(plan.cacheHome, paths.anvilHome, fork.block);
    log(`Fork block ${fork.block} (${fork.source}); private cache copy: ${copied ? 'warm' : 'cold'}`);
    await writeManifest({ forkBlock: fork.block, forkCache: { ...fork, copied } });
    state.rpcRelay = await startRpcRelay(forkUrl);
    state.anvil = await startAnvil(state.rpcRelay.url, fork.block);
    await writeManifest({ rpcUrl: state.anvil.rpcUrl, anvil: { pid: state.anvil.child.pid, startedAt: processStartTime(state.anvil.child.pid), port: state.anvil.port } });
    log(`Anvil fork on ${state.anvil.rpcUrl}`);
  }

  step('setting up the chain (identities, stakes, deposit)');
  const sdk = await import(join(repo, 'packages/node/dist/index.js'));
  const BuyerProxy = cliMode ? null : (await import(join(repo, 'apps/cli/dist/proxy/buyer-proxy.js'))).BuyerProxy;
  const buyerIdentity = await sdk.loadOrCreateIdentity(paths.buyer);
  const sellerIdentities = [];
  for (const seller of plan.topology.sellers) {
    await mkdir(paths.seller(seller.id), { recursive: true, mode: 0o700 });
    sellerIdentities.push({ id: seller.id, identity: await sdk.loadOrCreateIdentity(paths.seller(seller.id)) });
  }
  const chainState = await (local ? prepareLocalChain : prepareChain)({
    rpcUrl: state.anvil.rpcUrl, sdk, sellers: sellerIdentities, buyer: buyerIdentity,
    depositMicros: BigInt(plan.topology.buyer.depositMicros), topUpThresholdBps: plan.topology.chain?.topUpThresholdBps, log,
    ...(local ? { layout: plan.topology.chain?.contracts ?? 'full' } : {}),
  });
  state.reader = chainReader(state.anvil.rpcUrl, chainState.chain);
  const chainTimestamp = Number((await state.reader.provider.getBlock('latest')).timestamp);
  const paymentOptions = { chainTimestamp, ...(plan.topology.payments?.settlementIdleMs ? { settlementIdleMs: plan.topology.payments.settlementIdleMs } : {}) };
  // Setup ran on automine; Base-like runs then switch Anvil to fixed block times (Base: 2 s) for the rest of the testbench.
  if (plan.topology.chain?.blockTimeSec) {
    await state.reader.provider.send('evm_setIntervalMining', [plan.topology.chain.blockTimeSec]);
    log(`Anvil mines a block every ${plan.topology.chain.blockTimeSec}s`);
  }

  step('starting the private bootstrap node');
  state.bootstrap = new sdk.DHTNode({ peerId: sdk.toPeerId('0'.repeat(40)), port: 0, bindHost: '127.0.0.1', bootstrapNodes: [], reannounceIntervalMs: 60_000, operationTimeoutMs: 5000, allowPrivateIPs: true });
  await state.bootstrap.start();
  const bootstrapNodes = [{ host: '127.0.0.1', port: state.bootstrap.getPort() }];
  log(`Private bootstrap DHT on 127.0.0.1:${state.bootstrap.getPort()}`);

  if (cliMode) {
    const providerPlugins = workspacePluginDirs(plan.topology);
    await linkPlugins(paths.home, plan.trees.buyer.path, ['router-local', ...providerPlugins]);
    if (sellerHome !== paths.home) await linkPlugins(sellerHome, plan.trees.seller.path, ['router-local', ...providerPlugins]);
  }
  const sellers = [];
  for (const seller of plan.topology.sellers) {
    step(`starting seller ${seller.id}`);
    let mockUrl;
    if (plan.upstream === 'mock') {
      const mock = await startMock({ models: [...new Set(Object.values(seller.providers).flatMap((p) => Object.keys(p.services)))], label: `testbench seller ${seller.id}`, ...seller.mock, pricing: mockPricing(seller.providers), random: createPrng(derive(plan.seed, `mock:${seller.id}`)) });
      state.mocks.set(seller.id, mock);
      mockUrl = mock.url;
    }
    const { providers, sellerEnv } = bindUpstream({ seller: { providers: seller.providers } }, { mode: plan.upstream, mockUrl, env: liveEnv });
    const configPath = join(paths.seller(seller.id), 'config.json');
    const sellerRpc = await chainLink(`seller:${seller.id}`, { baseTip: seller.relaySweeps === true });
    const spec = { id: seller.id, dataDir: paths.seller(seller.id), configPath, bootstrapNodes, payments: { ...paymentsConfig(chainState.chain, sellerRpc, paymentOptions), ...(plan.topology.payments?.minBudgetPerRequestMicros ? { minBudgetPerRequest: plan.topology.payments.minBudgetPerRequestMicros } : {}) }, env: { ...seller.env, ...sellerEnv } };
    if (cliMode) {
      await saveJson(configPath, assertCliConfig(cliSellerConfig({ id: seller.id, providers, chain: chainState.chain, bootstrapNodes, payments: spec.payments, freeTier: seller.freeTier, relaySweeps: seller.relaySweeps === true }), 'seller'));
      // The CLI reads the idle-settle timer from this variable only.
      if (paymentOptions.settlementIdleMs) spec.env = { ...spec.env, ANTSEED_SETTLEMENT_IDLE_MS: String(paymentOptions.settlementIdleMs) };
    } else {
      await saveJson(configPath, { seller: { providers }, payments: { crypto: { ...chainState.chain, rpcUrl: sellerRpc, explorerApiUrl: '' } }, network: { bootstrapNodes: bootstrapNodes.map((n) => `${n.host}:${n.port}`) }, relayer: { enabled: false } });
    }
    const worker = await startSeller(spec);
    assert.equal(worker.info.peerId, sellerIdentities.find((entry) => entry.id === seller.id).identity.peerId, `seller ${seller.id} started with another identity`);
    const chainSeller = chainState.sellers.find((entry) => entry.id === seller.id);
    sellers.push({ id: seller.id, peerId: worker.info.peerId, address: chainSeller.address, agentId: chainSeller.agentId, dhtPort: worker.info.dhtPort, signalingPort: worker.info.signalingPort, process: worker.process, mockUrl: mockUrl ?? null, models: listModels({ seller: { providers } }), spec });
    log(`Seller ${seller.id} peer ${worker.info.peerId}`);
  }

  step('starting the buyer');
  const routingPreferences = buyerRoutingPreferences(plan.topology, sellers.map((seller) => seller.peerId));
  const buyerCaps = { ...(plan.topology.buyer.maxReserveMicros ? { maxReserveAmountUsdc: plan.topology.buyer.maxReserveMicros } : {}), ...(plan.topology.buyer.maxPerRequestMicros ? { maxPerRequestUsdc: plan.topology.buyer.maxPerRequestMicros } : {}) };
  const buyerPayments = { ...paymentsConfig(chainState.chain, await chainLink('buyer'), paymentOptions), ...buyerCaps };
  buyerRuntime = {
    sdk, BuyerProxy, peerId: buyerIdentity.peerId, bootstrapNodes, payments: buyerPayments, chain: chainState.chain, routingPreferences,
    maxVideoDownloadBytes: plan.topology.buyer.maxVideoDownloadBytes,
    maxVideoDownloads: plan.topology.buyer.maxVideoDownloads,
  };
  const { port: proxyPort, limits: effectiveBuyerLimits } = await buyerControl.start();
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  assertLocalUrl(proxyUrl, 'proxyUrl');
  const buyerStatus = await (await fetch(`${proxyUrl}/_antseed/status`, { signal: AbortSignal.timeout(30_000) })).json();
  await copyFile(join(paths.buyer, 'identity.key'), join(paths.home, '.antseed', 'identity.key'));
  await chmod(join(paths.home, '.antseed', 'identity.key'), 0o600);

  await writeManifest({
    proxyUrl, proxyPort, buyerStartedAt: buyerStatus.startedAt, effectiveBuyerLimits,
    buyer: { peerId: state.buyer.peerId, address: chainState.buyer, dhtPort: state.buyer.dhtPort },
    sellers: sellers.map(({ spec, ...rest }) => rest),
    bootstrap: { host: '127.0.0.1', port: state.bootstrap.getPort() },
    chain: { deposits: chainState.chain.depositsContractAddress, channels: chainState.chain.channelsContractAddress, usdc: chainState.chain.usdcContractAddress, contracts: chainContracts(chainState.chain, local ? plan.topology.chain?.contracts ?? 'full' : null) },
    stakeToken: chainState.stakeToken,
    chainStartBlock: chainState.startBlock, sellerUsdcBefore: chainState.sellerUsdcBefore, depositMicros: chainState.depositMicros, stake: chainState.stake,
    ownerSettings: chainState.ownerSettings, rpcProfile: plan.topology.chain?.rpc ?? 'direct',
    rpcLinks: Object.fromEntries([...state.rpcLinks].map(([who, link]) => [who, link.url])),
    desktopInstance: name.slice(0, 40),
  });
  const specs = state.sellerSpecs;
  for (const seller of sellers) specs.set(seller.id, seller.spec);
  /** A seller's Base-like RPC link; only `chain.rpc: 'base'` has one. */
  const sellerRpcLink = (id) => {
    if (!specs.has(id)) throw Object.assign(new Error(`Unknown seller ${id}`), { statusCode: 404 });
    const link = state.rpcLinks.get(`seller:${id}`);
    if (!link) throw Object.assign(new Error(`Seller ${id} has no RPC link to hold a topUp() on; it needs chain.rpc: 'base'`), { statusCode: 409 });
    return link;
  };
  step('waiting for the buyer to discover the sellers');
  await discover(sellers.map((seller) => seller.id));
  log('Buyer discovered all testbench sellers');

  step('starting the control API');
  const token = newToken();
  state.control = await startControlServer({
    token, log,
    onRequest: () => { watch.previousRequestAt = watch.lastRequestAt; watch.lastRequestAt = Date.now(); },
    routes: {
      // Any driver's beat counts as a control request; only the starter's holds off the watchdog's grace.
      'POST /heartbeat': ({ body }) => {
        if (isStarter(body)) watch.heartbeatAt = Date.now();
        return watchdogStatus();
      },
      'POST /starter/release': async ({ body }) => {
        if (isStarter(body)) {
          log(`Starter ${watch.starter.pid} released the testbench; the idle budget applies now`);
          watch.starter = null;
          await writeManifest({ starter: null });
        }
        return watchdogStatus();
      },
      'GET /status': () => liveStatus(),
      'POST /channels/close': ({ body }) => (body.sellerId ? closeChannels([body.sellerId], { scoped: true }) : closeChannels(manifest.sellers.map((seller) => seller.id))),
      'POST /chain/warp': async ({ body }) => {
        const seconds = Number(body.seconds);
        if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 365 * 86_400) throw Object.assign(new Error('seconds must be 1..31536000'), { statusCode: 400 });
        await state.reader.warp(seconds);
        return { block: await state.reader.provider.getBlockNumber() };
      },
      'POST /chain/block-time': async ({ body }) => {
        const seconds = Number(body.seconds);
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_BLOCK_TIME_SEC) throw Object.assign(new Error(`seconds must be 1..${MAX_BLOCK_TIME_SEC}`), { statusCode: 400 });
        await state.reader.provider.send('evm_setIntervalMining', [seconds]);
        log(`Anvil mines a block every ${seconds}s (control request)`);
        return { blockTimeSec: seconds };
      },
      'POST /sellers/:id/stop': async ({ params }) => {
        if (!specs.has(params.id)) throw Object.assign(new Error(`Unknown seller ${params.id}`), { statusCode: 404 });
        await failpointRestarts.cancel(`seller:${params.id}`);
        const stopped = await stopSellerWorker(params.id);
        await writeManifest({ sellers: manifest.sellers.map((seller) => (seller.id === params.id ? { ...seller, process: undefined, online: false } : seller)) });
        return { stopped };
      },
      'POST /sellers/:id/crash': async ({ params }) => {
        if (!specs.has(params.id)) throw Object.assign(new Error(`Unknown seller ${params.id}`), { statusCode: 404 });
        await failpointRestarts.cancel(`seller:${params.id}`);
        const crashed = await crashSellerWorker(params.id);
        await writeManifest({ sellers: manifest.sellers.map((seller) => (seller.id === params.id ? { ...seller, process: undefined, online: false } : seller)) });
        return { crashed };
      },
      // `refreshBuyer: false` leaves the buyer's peer cache alone: it keeps the announcement it had until its own refresh.
      'POST /sellers/:id/start': async ({ params, body }) => {
        if (!specs.has(params.id)) throw Object.assign(new Error(`Unknown seller ${params.id}`), { statusCode: 404 });
        await failpointRestarts.done(`seller:${params.id}`);
        if (state.workers.has(params.id)) return { started: false };
        await startSellerAgain(params.id, { refreshBuyer: body.refreshBuyer !== false });
        return { started: true };
      },
      // A seller reads its pricing when it starts, so a new price is set while it is stopped and applies from its next start.
      'POST /sellers/:id/pricing': async ({ params, body }) => {
        const spec = specs.get(params.id);
        if (!spec) throw Object.assign(new Error(`Unknown seller ${params.id}`), { statusCode: 404 });
        if (state.workers.has(params.id)) throw Object.assign(new Error(`Seller ${params.id} is running; stop it before changing its pricing`), { statusCode: 409 });
        const config = await readJson(spec.configPath);
        let providers;
        try {
          providers = repriceProviders(config.seller.providers, body);
        } catch (error) {
          throw Object.assign(error, { statusCode: 400 });
        }
        config.seller.providers = providers;
        await saveJson(spec.configPath, cliMode ? assertCliConfig(config, 'seller') : config);
        state.mocks.get(params.id)?.setPricing(mockPricing(providers));
        const pricing = Object.fromEntries(Object.entries(providers).map(([name, provider]) => [name, { defaults: provider.defaults ?? null, services: Object.fromEntries(Object.entries(provider.services).map(([id, service]) => [id, service.pricing ?? null])) }]));
        log(`Seller ${params.id} pricing ${JSON.stringify(pricing)} from its next start (control request)`);
        return { pricing };
      },
      'POST /buyer/stop': async () => {
        await failpointRestarts.cancel('buyer');
        const stopped = await buyerControl.stop();
        await writeManifest({ buyerOnline: false });
        log('Buyer node and proxy stopped (control request)');
        return { stopped };
      },
      'POST /buyer/start': async () => {
        await failpointRestarts.done('buyer');
        if (!await startBuyerAgain()) return { started: false };
        log('Buyer node and proxy restarted on the same port');
        return { started: true };
      },
      // Buyer download limits are read once at startup, so changes apply while stopped for the next start.
      'POST /buyer/config': ({ body }) => {
        const updated = buyerControl.updateConfig(body);
        log(`Buyer config updated: maxVideoDownloadBytes=${updated.maxVideoDownloadBytes ?? 'default'} maxVideoDownloads=${updated.maxVideoDownloads ?? 'default'} (control request)`);
        return updated;
      },
      'GET /faults/buyer/need-auth-loss': () => state.needAuthLoss,
      'POST /faults/buyer/need-auth-loss': ({ body }) => {
        if (cliMode) throw Object.assign(new Error('The NeedAuth-loss fault hooks an in-process buyer; this testbench runs the CLI buyer (--mode cli), use --mode sdk'), { statusCode: 409 });
        if (!state.buyer?.buyerPaymentManager) throw Object.assign(new Error('The buyer has no payment manager'), { statusCode: 409 });
        const count = Number(body.count);
        if (!Number.isInteger(count) || count < 0 || count > 10) throw Object.assign(new Error('count must be 0..10'), { statusCode: 400 });
        state.needAuthLoss = { remaining: count, lost: [] };
        log(`Fault: the buyer loses the next ${count} NeedAuth frame(s) (control request)`);
        return state.needAuthLoss;
      },
      'GET /failpoints/:who': ({ params }) => {
        const file = failpointTarget(params.who);
        return { spec: readFailpointSpec(file), journal: readFailpointJournal(params.who) };
      },
      'POST /failpoints/:who': async ({ params, body }) => {
        const file = failpointTarget(params.who);
        const spec = body.clear === true ? null : { ...normalizeFailpointSpec(body.spec), id: `${Date.now()}-${(failpointArmings += 1)}` };
        // Written whole, then moved into place: the node re-reads the file when it changes and must never see half of it.
        await saveJson(file, spec ?? { points: {} });
        log(spec ? `Fail points armed on ${params.who}: ${JSON.stringify(spec.points)} seed=${spec.seed} id=${spec.id}${spec.maxCrashes ? ` maxCrashes=${spec.maxCrashes}` : ''}${spec.graceMs !== undefined ? ` graceMs=${[spec.graceMs].flat().join('-')}` : ''}${spec.restartDelayMs ? ` restartDelayMs=${spec.restartDelayMs.join('-')}` : ''} (control request)` : `Fail points cleared on ${params.who} (control request)`);
        return { spec };
      },
      'POST /sellers/:id/mock': ({ params, body }) => {
        const mock = state.mocks.get(params.id);
        if (!mock) throw Object.assign(new Error(`No mock for seller ${params.id}`), { statusCode: 404 });
        const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
        let nextLatencyMs;
        if (body.latencyMs !== undefined) {
          const latencyMs = Number(body.latencyMs);
          if (!Number.isInteger(latencyMs) || latencyMs < 0 || latencyMs > 60_000) throw bad('latencyMs must be 0..60000');
          nextLatencyMs = latencyMs;
        }
        const faults = {};
        for (const key of ['fault500Rate', 'disconnectRate', 'slowRate']) {
          if (body[key] === undefined) continue;
          if (typeof body[key] !== 'number' || !(body[key] >= 0 && body[key] <= 1)) throw bad(`${key} must be 0..1`);
          faults[key] = body[key];
        }
        if (body.slowMs !== undefined) {
          if (!Number.isInteger(body.slowMs) || body.slowMs < 0 || body.slowMs > MAX_MOCK_LATENCY_MS) throw bad(`slowMs must be 0..${MAX_MOCK_LATENCY_MS}`);
          faults.slowMs = body.slowMs;
        }
        let videoPatch;
        if (body.video !== undefined) {
          try {
            videoPatch = normalizeMockVideo(body.video, `mock ${params.id} video`);
          } catch (error) {
            throw bad(error.message);
          }
        }
        if (nextLatencyMs !== undefined) mock.setLatency(nextLatencyMs);
        if (Object.keys(faults).length) log(`Mock ${params.id} faults ${JSON.stringify(mock.setFaults(faults))} (control request)`);
        if (videoPatch !== undefined) log(`Mock ${params.id} video ${JSON.stringify(mock.setVideo(videoPatch))} (control request)`);
        return { latencyMs: mock.state.latencyMs, faults: mock.state.faults, video: mock.state.video };
      },
      // The seller's Base-like RPC link keeps its next topUp() transaction back (`arm`) until `drop` answers it with an
      // error, unsent: a restart in between is a seller that stopped with a verified top-up not yet on-chain.
      'GET /sellers/:id/top-up-hold': ({ params }) => sellerRpcLink(params.id).topUpHoldState(),
      'POST /sellers/:id/top-up-hold': ({ params, body }) => {
        const link = sellerRpcLink(params.id);
        if (body.action === 'arm') {
          void link.holdTopUp().then(() => log(`Seller ${params.id}: topUp() transaction held at the RPC link`));
          log(`Seller ${params.id}: holding the next topUp() transaction (control request)`);
          return link.topUpHoldState();
        }
        if (body.action === 'drop') return { dropped: link.dropHeldTopUp() };
        throw Object.assign(new Error('action must be arm or drop'), { statusCode: 400 });
      },
      'GET /sellers/:id/deliveries': ({ params }) => {
        const mock = state.mocks.get(params.id);
        if (!mock) throw Object.assign(new Error(`No mock for seller ${params.id}`), { statusCode: 404 });
        return mock.deliveries();
      },
      'GET /health': () => ({ ...state.health, rpc: rpcStats() }),
      'GET /sellers/:id/mock': ({ params }) => {
        const mock = state.mocks.get(params.id);
        if (!mock) throw Object.assign(new Error(`No mock for seller ${params.id}`), { statusCode: 404 });
        return { requests: mock.state.requests };
      },
      'POST /shutdown': ({ body }) => {
        assertShutdownTarget(body, manifest.supervisor);
        setTimeout(() => void shutdown('control request'), 10);
        return { stopping: true };
      },
    },
  });
  // The last point an aborted start stops at: past it the testbench is up, and the watchdog below takes over.
  step('announcing READY');
  startupDone();
  await saveJson(paths.control, { url: state.control.url, token });
  await writeManifest({ controlUrl: state.control.url, running: true, starting: false, readyAt: new Date().toISOString() });
  validateManifest(manifest, { dir: paths.dir });
  log(`READY proxy=${proxyUrl} rpc=${state.anvil.rpcUrl} control=${state.control.url}`);
  startWatchdog();

  state.anvil.child.on('exit', (code) => {
    if (!shuttingDown) void shutdown(`anvil exited (${code})`);
  });
}

// During start-up a signal aborts the start (see `startup`); afterwards it is the normal settle-and-close shutdown.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (startup.active) abortStartup(`The start was stopped by ${signal} (it was ${startup.step})`);
    // The failed start's own shutdown follows its settle; starting one now would run it next to main().
    else if (startupFailing && !shuttingDown) log(`${signal} received while the failed start ends; its shutdown follows`);
    else void shutdown(signal);
  });
}
process.on('unhandledRejection', (error) => {
  log(`unhandled rejection: ${error?.stack ?? error}`);
  state.health.unhandledRejections.push({ message: String(error?.message ?? error).slice(0, 400), at: new Date().toISOString() });
});

let starting = null;
// Set once the start has failed: from then on the catch block below owns the shutdown.
let startupFailing = false;
try {
  watchStartup();
  starting = main();
  // After an abort main() ends at its next step(); what it throws then is not the reason the start failed.
  starting.catch(() => {});
  await Promise.race([starting, new Promise((_, reject) => { startup.abort.signal.addEventListener('abort', () => reject(startup.abort.signal.reason), { once: true }); })]);
} catch (error) {
  startupFailing = true;
  startupDone();
  log(`FAILED: ${error.stack ?? error.message}`);
  if (manifest) await writeManifest({ startError: error.message, ...startup.patch }).catch(() => {});
  if (startup.abort.signal.aborted) {
    // main() may be waiting for forge, which nothing will finish now; then let it end before anything is stopped, so the
    // shutdown sees everything it started. What it may still spawn after the settle is registered with the reaper.
    await stopTools().catch((stopError) => log(`forge did not stop: ${stopError.message}`));
    const settled = await Promise.race([starting.then(() => true, () => true), new Promise((resolveWait) => setTimeout(() => resolveWait(false), ABORTED_START_SETTLE_MS))]);
    if (!settled) log(`The aborted start did not end within ${ABORTED_START_SETTLE_MS / 1000} s (it was ${startup.step}); stopping what it has started so far`);
  }
  // A failed start must free its slot. Should the shutdown itself hang, exit anyway: the reaper stops the children,
  // and the next up or down cleans up the stale lock. Counted from here, so a long settle does not eat the shutdown's time.
  setTimeout(() => { log(`Shutdown after the failed start did not finish in ${FAILED_START_SHUTDOWN_MS / 1000} s; exiting`); process.exit(1); }, FAILED_START_SHUTDOWN_MS);
  await shutdown('startup failure');
  process.exitCode = 1;
}
