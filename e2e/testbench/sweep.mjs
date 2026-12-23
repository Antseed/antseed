#!/usr/bin/env node
// pnpm testbench:sweep <scenario> --seeds 1-5 [run flags]: seed search. Runs the scenario once per seed, each on its
// own fresh testbench, one at a time, and prints every failure with its `rerun:` line.
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coverageSummary, parseSweepArgs, readRunOutput, sweepCoverage, sweepRunProblem, sweepRunResult, sweepSlotArgs, sweepSlotProblem, sweepSummary } from './lib/sweep.mjs';

const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.mjs');

/** Runs the testbench CLI, echoing its output unless `quiet`; resolves with the exit code and everything it printed. */
function testbench(args, { quiet = false } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; if (!quiet) process.stdout.write(chunk); });
    child.on('close', (code, signal) => resolveRun({ code: code ?? (signal ? 1 : 0), output }));
  });
}

async function main() {
  const { scenario, seeds, runArgs } = parseSweepArgs(process.argv.slice(2));
  const slot = sweepSlotArgs(runArgs);
  // Every seed needs a fresh testbench of its own: with --no-reuse a run only uses, and only stops, one it started. One
  // whose run died is stopped by its watchdog; the sweep ends on finding it.
  const occupied = sweepSlotProblem((await testbench(['status', '--json', ...slot], { quiet: true })).output);
  if (occupied) throw new Error(`Not starting: ${occupied}`);
  const runs = [];
  // What each run's report says its fail points covered; a run without a report or a plan adds nothing.
  const coverages = [];
  let taken = null;
  for (const seed of seeds) {
    console.log(`[sweep] ${scenario} seed ${seed} (${runs.length + 1}/${seeds.length})`);
    const { code, output } = await testbench(['run', scenario, '--seed', String(seed), '--no-reuse', ...runArgs]);
    const run = readRunOutput(seed, code, output);
    const report = run.report ? await readFile(run.report, 'utf8').then(JSON.parse).catch(() => null) : null;
    taken = sweepRunProblem(report, seed);
    if (taken) break;
    runs.push({ ...run, result: sweepRunResult(run, report) });
    coverages.push(report?.metrics?.failpointCoverage ?? null);
  }
  const coverage = sweepCoverage(coverages);
  const lines = [...sweepSummary(scenario, runs), ...coverageSummary(coverage)];
  for (const line of lines) console.log(`[sweep] ${line}`);
  const out = process.env.ANTSEED_TESTBENCH_SWEEP_OUT;
  if (out) await writeFile(out, `${JSON.stringify({ scenario, runArgs, runs, ...(coverage ? { failpointCoverage: coverage } : {}) }, null, 2)}\n`);
  if (runs.some((run) => run.result !== 'passed')) process.exitCode = 1;
  if (taken) throw new Error(`Stopped after ${runs.length} of ${seeds.length} seeds: ${taken}`);
}

main().catch((error) => {
  console.error(`[sweep] ${error.message}`);
  process.exitCode = 2;
});
