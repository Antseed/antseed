import { stripVTControlCharacters } from 'node:util';
import type { StoredGatewayKey } from './settings.js';

type RotatableKey = { id: string | null };

type SavedKeyEntry = { id: string | null; label: string; secretEnc: string };

/** A key id as the gateway gives it, or null: an empty or padded one names no key. */
export function validKeyId(id: unknown): string | null {
  return typeof id === 'string' && /^\S+$/.test(id) ? id : null;
}

/**
 * A saved local key, or null when none is saved. One whose secret can't be
 * decrypted is an error, not a missing key: a new key in its place would lose
 * its limits and policy while the old one still works on the gateway.
 */
export function readStoredKey(entry: SavedKeyEntry | undefined, decrypt: (enc: string) => string | null): StoredGatewayKey | null {
  if (!entry) return null;
  const secret = decrypt(entry.secretEnc);
  if (!secret) {
    throw new Error(`The saved "${entry.label}" key can't be read on this computer, so the app can't tell which key on the gateway it is. Revoke it on the API keys page of the Gateway Console, then use Replace keys in Settings and confirm which key you revoked: the new key starts without its limits and policy.`);
  }
  return { id: validKeyId(entry.id), label: entry.label, secret };
}

/** The CLI's whole answer for a key id the gateway doesn't have, as `runCliCommand` reports it: after any warnings, and nothing else. */
const UNKNOWN_KEY = /^(?:Command failed \(code=\d+\): )?(?:(?:Warning: |\(node:\d+\) |\(Use `).*\n)*(?:Error: )?Unknown key "(\S+)"\.(?: Run `antseed gateway key list` to see key ids\.)?$/;

/** The gateway answered that it doesn't know this very key (its database was reset, say), so nothing can use it. */
export function isKeyGone(err: unknown, id: string): boolean {
  return UNKNOWN_KEY.exec(stripVTControlCharacters(err instanceof Error ? err.message : String(err)))?.[1] === id;
}

/** Whether the gateway's rejection says that this secret is dead for good. Any other one, an expired key's too, may be lifted. */
export function isDeadSecret(rejection: string | null): boolean {
  return rejection === 'key_revoked' || rejection === 'invalid_api_key';
}

export type KeyFailure = { scope: string; reason: string };

/** The keys that kept their old secret. The message gives the last one's reason, `failures` each one's. */
export class KeysNotChangedError extends Error {
  constructor(readonly failures: readonly KeyFailure[]) {
    super(`The ${failures.map(({ scope }) => scope).join(', ')} key could not be changed and may still work. Try again. (${failures.at(-1)?.reason})`);
  }
}

/**
 * Issues a new secret for each key: same key on the gateway, so its limits,
 * policy and usage stay, and the old secret stops working. A failure keeps the
 * saved key for another try and is reported rather than passed off as done,
 * because the old secret may be leaked and can still spend. One failure doesn't
 * stop the others. `rotate` answers null for a key that is revoked: that one is
 * forgotten, and a new key follows on demand. A key saved without its id, or with
 * one the gateway doesn't know, is found by its secret: `identify` answers null
 * once that is dead for good and fails while it may not be. `rotate` fails too,
 * before it changes anything, when the id is another key's than the scope's.
 */
export async function rotateKeys(
  scopes: readonly string[],
  ops: {
    get: (scope: string) => RotatableKey | null | undefined;
    identify: (scope: string) => Promise<string | null>;
    rotate: (id: string, scope: string) => Promise<string | null>;
    save: (scope: string, secret: string, id: string) => void;
    forget: (scope: string) => void;
  },
): Promise<void> {
  const failures: KeyFailure[] = [];
  for (const scope of scopes) {
    const existing = ops.get(scope);
    try {
      const savedId = validKeyId(existing?.id);
      let id = savedId;
      let secret: string | null = null;
      if (savedId) {
        try {
          secret = await ops.rotate(savedId, scope);
        } catch (err) {
          if (!isKeyGone(err, savedId)) throw err;
          id = null;
        }
      }
      // Saved without an id, or with one the gateway no longer knows: its secret says which key it is.
      if (existing && !id) {
        id = await ops.identify(scope);
        if (id !== null && !validKeyId(id)) throw new Error('The gateway gave an invalid key id');
        secret = id && await ops.rotate(id, scope);
      }
      if (id && secret) ops.save(scope, secret, id);
      else ops.forget(scope);
    } catch (err) {
      failures.push({ scope, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  if (failures.length > 0) throw new KeysNotChangedError(failures);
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

/** A gateway record of a key the app holds; `expiresAt` in ms. */
export type KeyRecord = { status: 'active' | 'revoked'; expiresAt: number | null };

/** What `key show --json` says of key `id` (an ISO date for its expiry). An answer that can't be read is an error: it doesn't say the key stopped working. */
export function parseKeyRecord(answer: unknown, id: string): KeyRecord {
  const { id: shown, status, expiresAt = null } = (answer ?? {}) as Record<string, unknown>;
  const expires = expiresAt === null ? null : typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
  // Only a date that reads back as written: `Date.parse` also takes "1" and turns February 31 into March.
  const validExpiry = expires === null || (!Number.isNaN(expires) && new Date(expires).toISOString() === expiresAt);
  if (shown !== id || (status !== 'active' && status !== 'revoked') || !validExpiry) {
    throw new Error(`The gateway's record of key "${id}" can't be read`);
  }
  return { status, expiresAt: expires };
}

/** What to do about an expired key: a new one in its place would have none of its limits and policy. */
export const EXPIRED_KEY_HELP = 'Give it a later expiry date on the API keys page of the Gateway Console, or revoke it there to do without its limits and policy.';

export function keyIsUsable({ status, expiresAt }: KeyRecord, now = Date.now()): boolean {
  return status === 'active' && (expiresAt === null || expiresAt > now);
}

/**
 * What to do when the gateway answers 401 for a saved key. Only a key it has
 * no record of may be recreated. A record means someone revoked, expired or
 * re-issued it on purpose, and a quiet replacement would undo that with a key
 * that has no limits or policy. A key saved without its id is looked up first;
 * one not found may still be there with a new secret, like one whose saved id
 * the gateway doesn't know, which may be a wrong one. So then no key may have the
 * secret either, and the `rejection` must say so: any other, `key_revoked` too,
 * speaks of a key the gateway has. A key given a new secret in the console looks
 * just like one lost with the database, so its database must be known to be lost too.
 */
export async function assertKeyMayBeRecreated(
  key: { id: string | null; label: string },
  readRecord: (id: string) => Promise<KeyRecord>,
  lookUp: () => Promise<string | null>,
  rejection: string | null,
  lostInReset: () => Promise<boolean>,
): Promise<void> {
  const id = key.id ?? await lookUp();
  const gone = id === null || await readRecord(id).then(() => false, (err: unknown) => { if (isKeyGone(err, id)) return true; throw err; });
  if (gone && await lookUp() === null && rejection === 'invalid_api_key' && await lostInReset()) return;
  if (rejection === 'key_expired') throw new Error(`The "${key.label}" key has expired. ${EXPIRED_KEY_HELP}`);
  throw new Error(`The "${key.label}" key was revoked, expired or replaced in the Gateway Console. Restore it there, or choose Replace keys in Settings.`);
}
