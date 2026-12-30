import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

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
  return parseJsonRecord(text, name);
}

function parseJsonRecord(text: string, name: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${name} does not hold a JSON object`);
  return parsed as Record<string, unknown>;
}

/** Directories `writeJsonFileAtomic` created whose entry in their parent is not yet known to be on disk. */
const unsyncedDirectories = new Set<string>();

/**
 * The top-level object of `name` in `dir` as it is on disk, or undefined when there is no such file. A file a write made
 * visible may not be durable yet (that write's directory sync failed), so the directory is synced after the read: what
 * was read is then on disk. Throws when the file can't be read or parsed, holds no object, or the sync fails.
 */
export function readDurableJsonRecord(dir: string, name: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, name), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  syncDirectory(dir);
  return parseJsonRecord(text, name);
}

export interface WriteJsonFileOptions {
  /**
   * Don't fail once the new file is in place when its directory can't be synced after the rename: only whether the
   * rename survives a power loss is unknown then. For a file in a directory the process may write but not list, such as
   * another tool's login, where failing after the file changed would only hide that it did.
   */
  bestEffortDirectorySync?: boolean;
}

/**
 * Writes `data` as `name` in `dir`, readable by the owner only, through a temporary file so a crash never leaves half of
 * it, and on disk before it returns, so a record a caller acts on survives a power loss (also the directories it had to
 * create for it). Throws on failure, except a failed directory sync after the rename with `bestEffortDirectorySync`.
 */
export function writeJsonFileAtomic(dir: string, name: string, data: unknown, options: WriteJsonFileOptions = {}): void {
  const created = mkdirSync(dir, { recursive: true });
  if (created !== undefined) {
    const first = resolve(created);
    for (let entry = resolve(dir); ; entry = dirname(entry)) {
      unsyncedDirectories.add(entry);
      if (entry === first || dirname(entry) === entry) break;
    }
  }
  // Each new directory's entry goes on disk in its parent, or a power loss could take the path, and the record, with it.
  // One whose sync failed stays pending, so a later write into it syncs it before reporting success; a write elsewhere
  // doesn't depend on it.
  const target = resolve(dir);
  const pending = [...unsyncedDirectories].filter(entry => entry === target || target.startsWith(entry.endsWith(sep) ? entry : `${entry}${sep}`));
  for (const entry of pending.sort((a, b) => b.length - a.length)) {
    syncDirectory(dirname(entry));
    unsyncedDirectories.delete(entry);
  }
  const file = join(dir, name);
  // This write's own temporary file, created new: another writer of the same record can't truncate or reuse it. Its name
  // doesn't grow with the record's, so a record whose name the file system takes never fails on a name too long.
  const temp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(data));
      // The contents first, so the rename never puts an empty or partial file in its place.
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
  try {
    syncDirectory(dir);
  } catch (err) {
    if (!options.bestEffortDirectorySync) throw err;
  }
}

/** Puts a rename in `dir` on disk. Windows can't open a directory to sync it, and its file system journals the rename. */
function syncDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
