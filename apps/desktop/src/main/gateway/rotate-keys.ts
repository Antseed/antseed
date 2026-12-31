import type { StoredGatewayKey } from './settings.js';

type RotatableKey = { id: string | null };

type SavedKeyEntry = { id: string | null; label: string; secretEnc: string };

/**
 * A saved local key, or null when none is saved. One whose secret can't be
 * decrypted is an error, not a missing key: a new key in its place would lose
 * its limits and policy while the old one still works on the gateway.
 */
export function readStoredKey(entry: SavedKeyEntry | undefined, decrypt: (enc: string) => string | null): StoredGatewayKey | null {
  if (!entry) return null;
  const secret = decrypt(entry.secretEnc);
  if (!secret) {
    throw new Error(`The saved "${entry.label}" key can't be read on this computer. Use Replace keys in Settings: it gets a new secret and keeps its limits and policy.`);
  }
  return { id: entry.id, label: entry.label, secret };
}

/** The gateway no longer knows the key (its database was reset, say), so nothing can use it. */
export function isKeyGone(err: unknown): boolean {
  return /unknown key/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * Issues a new secret for each key: same key on the gateway, so its limits,
 * policy and usage stay, and the old secret stops working. A failure keeps the
 * saved key for another try and is reported rather than passed off as done,
 * because the old secret may be leaked and can still spend. One failure doesn't
 * stop the others. `rotate` answers null for a key that can't come back
 * (revoked or expired): that one is forgotten, and a new key follows on demand.
 * A key saved without its id is found by `identify` first, which answers null
 * once the gateway takes the key no more and fails while it still might.
 */
export async function rotateKeys(
  scopes: readonly string[],
  ops: {
    get: (scope: string) => RotatableKey | null | undefined;
    identify: (scope: string) => Promise<string | null>;
    rotate: (id: string) => Promise<string | null>;
    save: (scope: string, secret: string, id: string) => void;
    forget: (scope: string) => void;
  },
): Promise<void> {
  const failed: string[] = [];
  let reason = '';
  for (const scope of scopes) {
    const existing = ops.get(scope);
    try {
      const id = existing ? existing.id ?? await ops.identify(scope) : null;
      // Only an operation on this very id can say that the gateway knows it no more.
      const secret = id ? await ops.rotate(id).catch((err: unknown) => { if (isKeyGone(err)) return null; throw err; }) : null;
      if (id && secret) ops.save(scope, secret, id);
      else ops.forget(scope);
    } catch (err) {
      failed.push(scope);
      reason = err instanceof Error ? err.message : String(err);
    }
  }
  if (failed.length > 0) {
    throw new Error(`The ${failed.join(', ')} key could not be changed and still works. Try again. (${reason})`);
  }
}

/**
 * The per-app keys to revoke after switching back to one shared key. Only a
 * local gateway holds them: after a switch to a remote gateway they stay until
 * the app is local again, because the local gateway they belong to is stopped.
 */
export function unusedAppKeyScopes(
  settings: { mode: string; keyMode: string },
  scopes: readonly string[],
  sharedScope: string,
): string[] {
  if (settings.mode !== 'local' || settings.keyMode === 'per-app') return [];
  return scopes.filter((scope) => scope !== sharedScope);
}

/** A gateway record of a key the app holds. */
export type KeyRecord = { status?: unknown; expiresAt?: unknown };

export function keyIsUsable(record: KeyRecord, now = Date.now()): boolean {
  if (record.status !== 'active') return false;
  // `key show --json` gives an ISO date. One that can't be read counts as expired.
  if (record.expiresAt === null || record.expiresAt === undefined) return true;
  const expiresAt = typeof record.expiresAt === 'string' ? Date.parse(record.expiresAt) : Number(record.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > now;
}

/**
 * What to do when the gateway answers 401 for a saved key. Only a key it has
 * no record of may be recreated. A record means someone revoked, expired or
 * re-issued it on purpose, and a quiet replacement would undo that with a key
 * that has no limits or policy.
 */
export async function assertKeyMayBeRecreated(
  key: { id: string | null; label: string },
  readRecord: (id: string) => Promise<KeyRecord>,
): Promise<void> {
  if (!key.id) return;
  try {
    await readRecord(key.id);
  } catch (err) {
    if (isKeyGone(err)) return;
    throw err;
  }
  throw new Error(`The "${key.label}" key was revoked, expired or replaced in the Gateway Console. Restore it there, or choose Replace keys in Settings.`);
}
