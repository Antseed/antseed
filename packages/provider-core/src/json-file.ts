import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* Small JSON files plugins keep in the seller's data directory (`ANTSEED_DATA_DIR`). */

/** The top-level object of `name` in `dir`, or an empty one when it is missing, unreadable or not an object. */
export function readJsonRecord(dir: string, name: string): Record<string, unknown> {
  try {
    return readJsonRecordStrict(dir, name);
  } catch {
    return {};
  }
}

/**
 * The top-level object of `name` in `dir`, or an empty one when the file does not exist yet. A file that can't be read
 * or parsed, or holds no object, throws: for a record whose loss matters, an unreadable file is not an empty one.
 */
export function readJsonRecordStrict(dir: string, name: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(join(dir, name), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${name} does not hold a JSON object`);
  return parsed as Record<string, unknown>;
}

/** Writes `data` as `name` in `dir`, readable by the owner only, through a temporary file so a crash never leaves half of it. Throws on failure. */
export function writeJsonFileAtomic(dir: string, name: string, data: unknown): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
