import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { down } from '../cli.mjs';
import { loadSourceConfig, resolveConfigSource } from '../lib/config.mjs';
import { assertShutdownTarget, controlClient, newToken, startControlServer } from '../lib/control.mjs';
import { ownProcessEntry } from '../lib/lock.mjs';
import { MANIFEST_VERSION, shutdownProblems } from '../lib/manifest.mjs';
import { testbenchName, testbenchPaths, worktreeRoot } from '../lib/paths.mjs';
import { applyCheckVerdict } from '../lib/report.mjs';
import { stressTopology } from '../lib/stress.mjs';
import { normalizeTopology } from '../lib/topology.mjs';
import { videoTopology } from '../lib/video.mjs';
import { fakeTree } from './fake-tree.mjs';

// A "running" testbench here is only a manifest and a lock held by this test process: the CLI sees it as running,
// and nothing is started. A refusal must come before the CLI ever talks to it.
const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const worktree = worktreeRoot();
const source = (await loadSourceConfig(resolveConfigSource({ worktree }))).cleaned;
const homes = [];
after(() => Promise.all(homes.map((home) => rm(home, { recursive: true, force: true }))));

async function fakeTestbench({ lock, ...manifest }) {
  const home = await mkdtemp(join(tmpdir(), 'tb-reuse-'));
  homes.push(home);
  const name = testbenchName(worktree);
  const paths = testbenchPaths(home, name);
  await mkdir(paths.config, { recursive: true });
  // `lock: null` leaves no lock file (a supervisor that stopped and released it).
  if (lock !== null) await writeFile(paths.lock, JSON.stringify(lock ?? ownProcessEntry()));
  await writeFile(paths.manifest, JSON.stringify({
    version: MANIFEST_VERSION, name, target: 'local', mode: 'sdk', running: true, starter: null, seed: 1, upstream: 'mock',
    dir: paths.dir, worktree, sellers: [], topology: normalizeTopology({}, source), ...manifest,
  }));
  return { home, paths };
}

function cliRun(home, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, ANTSEED_TESTBENCH_HOME: home }, timeout: 60_000 });
}

async function lastReport(paths) {
  const runs = (await readdir(paths.reports)).sort();
  return JSON.parse(await readFile(join(paths.reports, runs.at(-1), 'report.json'), 'utf8'));
}

describe('reusing a running testbench', () => {
  it('a run without --live refuses a live-upstream testbench', async () => {
    const { home, paths } = await fakeTestbench({ upstream: 'live' });
    const run = cliRun(home, 'run', 'chat-basic', '--chain', 'local');
    assert.equal(run.status, 2, run.stdout + run.stderr);
    const report = await lastReport(paths);
    assert.equal(report.result, 'blocked');
    assert.match(report.error, /running with a live upstream, not mock \(this command has no --live\); run pnpm testbench down first or use --slot/);
  });

  it('up without --live refuses to reattach to a live-upstream testbench, and up --live to a mock one', async () => {
    const live = await fakeTestbench({ upstream: 'live' });
    const up = cliRun(live.home, 'up', '--chain', 'local');
    assert.equal(up.status, 1, up.stdout + up.stderr);
    assert.match(up.stderr, /running with a live upstream, not mock/);
    const mock = await fakeTestbench({ upstream: 'mock' });
    const upLive = cliRun(mock.home, 'up', '--chain', 'local', '--live');
    assert.equal(upLive.status, 1, upLive.stdout + upLive.stderr);
    assert.match(upLive.stderr, /running with a mock upstream, not live/);
  });

  it('a testbench running from other trees is refused by up and run without them', async () => {
    const trees = { seller: { path: '/other/main', head: 'a'.repeat(40) } };
    const { home, paths } = await fakeTestbench({ mode: 'cli', topology: normalizeTopology({}, source, { mode: 'cli', trees }), trees: { ...trees, buyer: { path: worktree, head: 'b'.repeat(40) } } });
    const up = cliRun(home, 'up', '--chain', 'local');
    assert.equal(up.status, 1, up.stdout + up.stderr);
    assert.match(up.stderr, /running from other trees \(Trees: seller \/other\/main @ a{12}; buyer .*run pnpm testbench down first or use --slot/);
    const run = cliRun(home, 'run', 'chat-basic', '--chain', 'local');
    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.match((await lastReport(paths)).error, /differs in trees; run pnpm testbench down first or use --slot/);
  });

  it('a named tree is refused by a testbench running from this worktree, and in sdk mode before anything else', async () => {
    const { dir } = await fakeTree();
    homes.push(dir);
    const cliMode = await fakeTestbench({ mode: 'cli', topology: normalizeTopology({}, source, { mode: 'cli' }) });
    const up = cliRun(cliMode.home, 'up', '--chain', 'local', '--buyer-tree', dir);
    assert.equal(up.status, 1, up.stdout + up.stderr);
    assert.match(up.stderr, /running from other trees \(this worktree\)/);
    const run = cliRun(cliMode.home, 'run', 'chat-basic', '--chain', 'local', '--buyer-tree', dir);
    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.match((await lastReport(cliMode.paths)).error, /differs in trees/);
    const sdk = await fakeTestbench({ mode: 'sdk' });
    const sdkUp = cliRun(sdk.home, 'up', '--chain', 'local', '--seller-tree', dir);
    assert.equal(sdkUp.status, 1, sdkUp.stdout + sdkUp.stderr);
    assert.match(sdkUp.stderr, /--seller-tree runs real CLI processes, but this testbench is in sdk mode/);
    const reattached = cliRun(cliMode.home, 'up', '--chain', 'local', '--buyer-tree', worktree);
    assert.doesNotMatch(reattached.stderr, /other trees/, 'this worktree by name is the default');
  });

  it('a run whose topology differs in payment settings refuses, naming them', async () => {
    const { home, paths } = await fakeTestbench({ mode: 'cli', topology: normalizeTopology(stressTopology(), source) });
    const run = cliRun(home, 'run', 'stress-smallreserve', '--chain', 'local');
    assert.equal(run.status, 2, run.stdout + run.stderr);
    const report = await lastReport(paths);
    assert.equal(report.result, 'blocked');
    assert.match(report.error, /does not match scenario stress-smallreserve .*differs in buyer\.maxPerRequestMicros, buyer\.maxReserveMicros; run pnpm testbench down first or use --slot/);
  });

  it('refuses to reuse a fresh slot whose buyer was restarted with different video download limits', async () => {
    const initialTopology = normalizeTopology(
      videoTopology({
        sellerEnv: { ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: String(4 * 1024 * 1024) },
        buyer: { maxVideoDownloadBytes: 1 * 1024 * 1024 },
      }),
      source,
    );
    // Raised from 1 MiB to 8 MiB on restart: a scenario requiring 1 MiB must refuse to attach.
    const raised = await fakeTestbench({
      mode: 'cli',
      topology: initialTopology,
      effectiveBuyerLimits: { maxVideoDownloadBytes: 8 * 1024 * 1024, maxVideoDownloads: null },
    });
    const runRaised = cliRun(raised.home, 'run', 'video-size-limits-413', '--chain', 'local');
    assert.equal(runRaised.status, 2, runRaised.stdout + runRaised.stderr);
    const reportRaised = await lastReport(raised.paths);
    assert.equal(reportRaised.result, 'blocked');
    assert.match(reportRaised.error, /does not match scenario video-size-limits-413 .*differs in buyer\.maxVideoDownloadBytes; run pnpm testbench down first or use --slot/);

    // Reset to default (null) on restart: must also refuse to attach to a scenario requiring 1 MiB.
    const reset = await fakeTestbench({
      mode: 'cli',
      topology: initialTopology,
      effectiveBuyerLimits: { maxVideoDownloadBytes: null, maxVideoDownloads: null },
    });
    const runReset = cliRun(reset.home, 'run', 'video-size-limits-413', '--chain', 'local');
    assert.equal(runReset.status, 2, runReset.stdout + runReset.stderr);
    const reportReset = await lastReport(reset.paths);
    assert.equal(reportReset.result, 'blocked');
    assert.match(reportReset.error, /does not match scenario video-size-limits-413 .*differs in buyer\.maxVideoDownloadBytes; run pnpm testbench down first or use --slot/);
  });
});

describe('down', () => {
  const deadLock = { pid: 2 ** 22 - 3, startedAt: 'long ago' };

  it('exits non-zero when the shutdown reported errors', async () => {
    const { home } = await fakeTestbench({ lock: deadLock, shutdownErrors: ['settle and close channels: RPC timeout'] });
    const down = cliRun(home, 'down');
    assert.equal(down.status, 1, down.stdout + down.stderr);
    assert.match(down.stderr, /stopped with problems: settle and close channels: RPC timeout/);
  });

  it('exits 0 after a clean stop', async () => {
    const { home } = await fakeTestbench({ lock: deadLock });
    const down = cliRun(home, 'down');
    assert.equal(down.status, 0, down.stdout + down.stderr);
    assert.match(down.stdout, /stopped$/m);
  });

  it('exits non-zero for a shutdown that already finished with errors (free lock, stopped manifest)', async () => {
    // The watchdog (or an earlier down) ran the shutdown, recorded its failure and released the lock.
    const { home } = await fakeTestbench({ lock: null, running: false, stoppedAt: '2026-11-07T00:00:00Z', shutdownErrors: ['settle and close channels: RPC timeout'] });
    const down = cliRun(home, 'down');
    assert.equal(down.status, 1, down.stdout + down.stderr);
    assert.match(down.stderr, /is not running, but its last shutdown had problems: settle and close channels: RPC timeout/);
  });

  it('exits non-zero for locked reserve recorded by a completed shutdown, even with a stale lock', async () => {
    const { home } = await fakeTestbench({
      lock: deadLock, running: false, stoppedAt: '2026-11-07T00:00:00Z', shutdownErrors: [],
      finalBalances: { availableMicroUsdc: '9000000', reservedMicroUsdc: '1000000' }, closeResults: { seller: 'seller-offline' },
    });
    const down = cliRun(home, 'down');
    assert.equal(down.status, 1, down.stdout + down.stderr);
    assert.match(down.stderr, /buyer reserve still locked after closing channels: 1000000 micro-USDC \(seller seller was offline at shutdown, so its channel was not closed; a scenario must restart stopped sellers or close their channels before it ends\)/);
  });

  it('a clean stop stays exit 0 when down is repeated', async () => {
    const { home } = await fakeTestbench({
      lock: null, running: false, stoppedAt: '2026-11-07T00:00:00Z', shutdownErrors: [],
      finalBalances: { availableMicroUsdc: '9999964', reservedMicroUsdc: '0' }, closeResults: { seller: 'closed' },
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const down = cliRun(home, 'down');
      assert.equal(down.status, 0, down.stdout + down.stderr);
      assert.match(down.stdout, /is not running$/m);
    }
  });

  it('judges locked reserve only from balances the shutdown recorded after closing, and says why', () => {
    assert.deepEqual(shutdownProblems(null), []);
    assert.deepEqual(shutdownProblems({ shutdownErrors: [], finalBalances: { reservedMicroUsdc: '0' } }), []);
    assert.deepEqual(shutdownProblems({ shutdownErrors: ['anvil: x'] }), ['anvil: x']);
    assert.deepEqual(shutdownProblems({ shutdownErrors: [] }), [], 'a stop that never closed channels (SIGKILL) has no balances to judge');
    const reserved = { shutdownErrors: ['settle and close channels: RPC timeout'], finalBalances: { availableMicroUsdc: '9000000', reservedMicroUsdc: '1000000' } };
    assert.deepEqual(shutdownProblems(reserved), ['settle and close channels: RPC timeout', 'buyer reserve still locked after closing channels: 1000000 micro-USDC']);
    const offline = { finalBalances: { reservedMicroUsdc: '5' }, closeResults: { a: 'closed', b: 'seller-offline', c: 'no-channel' } };
    assert.match(shutdownProblems(offline)[0], /5 micro-USDC \(seller b was offline at shutdown, so its channel was not closed; a scenario must restart/);
    assert.match(shutdownProblems({ finalBalances: { reservedMicroUsdc: '5' }, closeResults: { a: 'buyer-offline' } })[0], /the buyer was offline at shutdown/);
  });
});

describe('verdict', () => {
  it('a resolved run with a failed check is failed, and a failed known issue only under --strict', () => {
    const swallowed = applyCheckVerdict({ result: 'passed', checks: [{ name: 'a', ok: true }, { name: 'paid', ok: false }, { name: 'b', ok: false }], knownIssues: [] });
    assert.deepEqual([swallowed.result, swallowed.phase, swallowed.error], ['failed', 'scenario', 'check failed: paid']);
    const known = () => ({ result: 'passed', checks: [{ name: 'a', ok: true }], knownIssues: [{ name: 'json flag', ok: false }] });
    assert.equal(applyCheckVerdict(known()).result, 'passed');
    assert.deepEqual(applyCheckVerdict(known(), { strict: true }).error, 'known issue failed under --strict: json flag');
    assert.equal(applyCheckVerdict({ result: 'passed', checks: [{ name: 'a', ok: true }], knownIssues: [] }).result, 'passed');
    const errored = { result: 'error', error: 'boom', checks: [{ name: 'x', ok: false }] };
    assert.equal(applyCheckVerdict(errored).error, 'boom', 'an earlier verdict is kept');
  });
});

describe('a slot another session takes', () => {
  /** Runs a testbench script without blocking this process: it plays the other session's supervisor. */
  function runAsync(script, home, ...args) {
    return new Promise((resolveRun) => {
      const child = spawn(process.execPath, [join(dirname(cli), script), ...args], { env: { ...process.env, ANTSEED_TESTBENCH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
      child.on('close', (code) => resolveRun({ code, output }));
    });
  }

  /** Another session's testbench, held by this process, with a control API that notes every request. */
  async function otherSession(t, manifest = {}) {
    const requests = [];
    const server = createServer((request, response) => { requests.push(request.url); response.end('{"ok":true}'); }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const bench = await fakeTestbench({ supervisor: ownProcessEntry(), ...manifest });
    await writeFile(bench.paths.control, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: 't' }));
    return { ...bench, requests, lock: await readFile(bench.paths.lock, 'utf8') };
  }

  /**
   * The same, but the slot looks free at first: it holds what a dead testbench left, a process that hands the slot to
   * the other session when `up` cleans it up. So a run finds the slot free at its first look and taken at its second.
   */
  async function takenBetweenLooks(t) {
    const other = await otherSession(t);
    const { paths } = other;
    const winner = { lock: other.lock, manifest: await readFile(paths.manifest, 'utf8') };
    const leftover = spawn(process.execPath, ['-e', `
      const { writeFileSync } = require('node:fs');
      process.on('SIGTERM', () => { writeFileSync(process.env.LOCK, process.env.WINNER_LOCK); writeFileSync(process.env.MANIFEST, process.env.WINNER_MANIFEST); process.exit(0); });
      setInterval(() => {}, 1000);
      console.log('ready');`], { env: { ...process.env, LOCK: paths.lock, MANIFEST: paths.manifest, WINNER_LOCK: winner.lock, WINNER_MANIFEST: winner.manifest }, stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => leftover.kill('SIGKILL'));
    await once(leftover.stdout, 'data');
    const gone = { pid: 2 ** 22 + 1, startedAt: 'gone' };
    await writeFile(paths.lock, JSON.stringify(gone));
    await writeFile(paths.manifest, JSON.stringify({ ...JSON.parse(winner.manifest), supervisor: gone, anvil: ownProcessEntry(leftover.pid) }));
    return other;
  }

  const untouched = async ({ requests, paths, lock }) => {
    assert.deepEqual(requests, []);
    assert.equal(await readFile(paths.lock, 'utf8'), lock);
    assert.equal(JSON.parse(await readFile(paths.manifest, 'utf8')).running, true);
  };

  it('run --no-reuse is blocked by a running and by a starting testbench, and sends it nothing', async (t) => {
    for (const manifest of [{}, { running: false, starting: true, starter: ownProcessEntry() }]) {
      const other = await otherSession(t, manifest);
      const run = await runAsync('cli.mjs', other.home, 'run', 'chat-basic', '--chain', 'local', '--no-reuse');
      assert.equal(run.code, 2, run.output);
      const report = await lastReport(other.paths);
      assert.deepEqual([report.result, report.slotTaken], ['blocked', true]);
      assert.match(report.error, /--no-reuse only runs on a testbench this run starts; left it alone/);
      assert.deepEqual(other.requests, []);
      assert.equal(await readFile(other.paths.lock, 'utf8'), other.lock);
    }
  });

  it('run --no-reuse is blocked when the slot is taken between its two looks', async (t) => {
    const other = await takenBetweenLooks(t);
    const run = await runAsync('cli.mjs', other.home, 'run', 'chat-basic', '--chain', 'local', '--no-reuse');
    assert.equal(run.code, 2, run.output);
    const report = await lastReport(other.paths);
    assert.deepEqual([report.result, report.slotTaken], ['blocked', true]);
    await untouched(other);
  });

  it('run --no-reuse signals nobody when a supervisor that just started wrote the manifest after the lock was read', async (t) => {
    // What such a run reads: the slot's lock from before, and the manifest the winner has written since.
    const winner = spawn(process.execPath, ['-e', "setInterval(() => {}, 1000); console.log('ready')"], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => winner.kill('SIGKILL'));
    await once(winner.stdout, 'data');
    const { home, paths } = await fakeTestbench({ lock: { pid: 2 ** 22 + 1, startedAt: 'gone' }, running: false, starting: true, starter: ownProcessEntry(), supervisor: ownProcessEntry(winner.pid) });
    const manifest = await readFile(paths.manifest, 'utf8');
    const run = await runAsync('cli.mjs', home, 'run', 'chat-basic', '--chain', 'local', '--no-reuse');
    assert.equal(run.code, 2, run.output);
    assert.match((await lastReport(paths)).error, /--no-reuse only runs on a testbench this run starts; left it alone/);
    assert.deepEqual([winner.exitCode, winner.signalCode], [null, null]);
    assert.equal(await readFile(paths.manifest, 'utf8'), manifest);
  });

  it('a plain run reuses a testbench that took the slot between its two looks, and does not stop it', async (t) => {
    const other = await takenBetweenLooks(t);
    const run = await runAsync('cli.mjs', other.home, 'run', 'chat-basic', '--chain', 'local');
    const report = await lastReport(other.paths);
    assert.equal(report.reusedTestbench, true, run.output);
    assert.ok(!other.requests.includes('/shutdown'), other.requests.join(' '));
  });

  it('a scenario that needs a fresh testbench does not reuse a running one, without --no-reuse', async (t) => {
    const other = await otherSession(t, { mode: 'cli' });
    const run = await runAsync('cli.mjs', other.home, 'run', 'stress-failpoint-exit', '--chain', 'local');
    assert.equal(run.code, 2, run.output);
    assert.match((await lastReport(other.paths)).error, /scenario stress-failpoint-exit only runs on a testbench this run starts; left it alone/);
    await untouched(other);
  });

  it('the teardown of a run leaves a testbench alone that took the slot of its own', async (t) => {
    const mine = { pid: 2 ** 22 + 1, startedAt: 'gone' };
    const other = await otherSession(t);
    await assert.rejects(down({ supervisor: mine }, { name: 'slot', paths: other.paths }), /supervisor pid 4194305\) is gone and another one \(pid \d+\) took its slot; left that one alone/);
    await untouched(other);
  });

  it('a testbench that takes the slot after the teardown looked refuses the shutdown request', async (t) => {
    // The slot still reads as this run's own, but the control API is already the next supervisor's.
    const next = { pid: 2 ** 22 + 2, startedAt: 'next' };
    let stopped = 0;
    const token = newToken();
    const server = await startControlServer({ token, routes: { 'POST /shutdown': ({ body }) => { assertShutdownTarget(body, next); stopped += 1; return { stopping: true }; } } });
    t.after(() => server.stop());
    const { paths } = await fakeTestbench({ supervisor: ownProcessEntry() });
    await writeFile(paths.control, JSON.stringify({ url: server.url, token }));
    await assert.rejects(down({ supervisor: ownProcessEntry() }, { name: 'slot', paths }), /belongs to another supervisor \(pid 4194306\), not pid \d+; left it alone/);
    assert.equal(stopped, 0);
    // A plain `pnpm testbench down` names nobody: it stops whatever runs in the slot.
    await controlClient({ url: server.url, token }).shutdown();
    assert.equal(stopped, 1);
  });

  it('a sweep ends without a scenario or a stop when its run finds the slot taken', async (t) => {
    const other = await takenBetweenLooks(t);
    const sweep = await runAsync('sweep.mjs', other.home, 'chat-basic', '--seeds', '1-3', '--chain', 'local');
    assert.equal(sweep.code, 2, sweep.output);
    assert.match(sweep.output, /Stopped after 0 of 3 seeds: the run for seed 1 found the slot taken by another session/);
    assert.doesNotMatch(sweep.output, /Running scenario|seed 2/);
    await untouched(other);
  });
});
