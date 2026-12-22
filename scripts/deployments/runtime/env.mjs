import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { CONTRACTS_ROOT } from './paths.mjs';
import { fileExists } from './fsx.mjs';

/** Loads packages/contracts/.env without overriding values already in the environment. */
export async function loadDotEnv() {
  const file = path.join(CONTRACTS_ROOT, '.env');
  if (await fileExists(file)) process.loadEnvFile(file);
}

/**
 * Refuses when packages/contracts/.env gives one of `names` another value than `env`, or one `env` leaves out. Forge
 * loads that file itself and fills in every variable it was not given, so a setting the plan shows as its default would
 * be deployed with the file's value. Call it before every Forge start with the optional settings the script reads.
 */
export async function assertDotEnvMatches(names, env, directory = CONTRACTS_ROOT) {
  let text;
  try {
    text = await readFile(path.join(directory, '.env'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const comparable = (value) => value?.split(',').map((entry) => entry.trim().toLowerCase()).join(',');
  // Line by line: of two lines for one name Forge takes the first and Node the last. An empty value is no value to either.
  // Forge reads a name after a byte order mark, and after `export` with any space or tab; Node misses both.
  const lines = text.replace(/^\uFEFF/, '').split('\n').map((line) => line.replace(/^\s*export[ \t]+/, ''));
  const conflicts = new Set(lines.flatMap((line) => Object.entries(parseEnv(line)))
    .filter(([name, value]) => names.includes(name) && value !== '' && comparable(value) !== comparable(env[name]))
    .map(([name]) => name));
  if (conflicts.size) {
    throw new Error(`packages/contracts/.env gives another value than this run uses for ${[...conflicts].join(', ')}, and Forge reads that file itself; `
      + 'set the same value there or remove the line, then run again');
  }
}

export function requireEnvironment(names, env = process.env) {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new Error(`Missing required environment: ${missing.join(', ')}`);
}

export function rpcEnvName(network) {
  return `${network.replaceAll('-', '_').toUpperCase()}_RPC_URL`;
}
