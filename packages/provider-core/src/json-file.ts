import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* Small JSON files plugins keep in the seller's data directory (`ANTSEED_DATA_DIR`). */

/** The parsed contents of `name` in `dir`, or undefined when it is missing or unreadable. */
export function readJsonFile(dir: string, name: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Writes `data` as `name` in `dir`, readable by the owner only, through a temporary file so a crash never leaves half of it. Throws on failure. */
export function writeJsonFileAtomic(dir: string, name: string, data: unknown): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
