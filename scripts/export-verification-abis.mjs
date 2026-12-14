#!/usr/bin/env node
// Copies the ABIs of the V2 verification contracts from the Foundry build (packages/contracts/out) into
// packages/node/tests/fixtures/verification-abis/<Contract>.json, where the node's ABI parity test reads them.
// `--check` writes nothing and fails when a fixture is missing or differs from the build (run `forge build` first).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(repositoryRoot, 'packages/contracts/out');
const fixtureDir = path.join(repositoryRoot, 'packages/node/tests/fixtures/verification-abis');

export const VERIFICATION_V2_CONTRACTS = [
  'AntseedAuditorRoster',
  'AntseedAuditorRegistry',
  'AntseedVerificationRegistry',
  'AntseedVerificationRewards',
  'AntseedEpochBoundaries',
  'AntseedVerificationPointsPolicyV2',
  'AntseedKbfAuditsV2',
  'AntseedBillingAudits',
  'AntseedCaptiveBaseAudits',
  'AntseedTeeAttestationAudits',
];

function fixtureOf(contract) {
  const artifact = path.join(outDir, `${contract}.sol`, `${contract}.json`);
  if (!existsSync(artifact)) throw new Error(`${artifact} is missing: run forge build in packages/contracts first`);
  const { abi } = JSON.parse(readFileSync(artifact, 'utf8'));
  if (!Array.isArray(abi)) throw new Error(`${artifact} has no ABI`);
  return `${JSON.stringify({ contract, abi }, null, 2)}\n`;
}

function main() {
  const check = process.argv.includes('--check');
  const stale = [];
  if (!check) mkdirSync(fixtureDir, { recursive: true });
  for (const contract of VERIFICATION_V2_CONTRACTS) {
    const expected = fixtureOf(contract);
    const target = path.join(fixtureDir, `${contract}.json`);
    if (check) {
      if (!existsSync(target) || readFileSync(target, 'utf8') !== expected) stale.push(contract);
      continue;
    }
    writeFileSync(target, expected);
  }
  if (stale.length > 0) {
    console.error(`Stale verification ABI fixtures: ${stale.join(', ')}. Run node scripts/export-verification-abis.mjs and commit the result.`);
    process.exit(1);
  }
  console.log(check
    ? `Verification ABI fixtures match the build (${VERIFICATION_V2_CONTRACTS.length} contracts).`
    : `Wrote ${VERIFICATION_V2_CONTRACTS.length} verification ABI fixtures to ${path.relative(repositoryRoot, fixtureDir)}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
