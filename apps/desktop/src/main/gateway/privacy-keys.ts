import { apiKeyHint } from '@antseed/node/gateway-process';
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';
import { PRIVACY_NAMES, privacyCovers, privacyFromPolicy, strictestPrivacy } from '../../shared/privacy-mode.js';
import { validKeyId } from './rotate-keys.js';

/**
 * The key's owner layer with its TEE level set to `mode`, the rest as the user
 * left it in the console; null when it already says so.
 */
export function ownerPolicyFor(owner: Record<string, unknown> | null, mode: GatewayPrivacyMode): Record<string, unknown> | null {
  const { requireTee, teeLevel, ...rest } = owner ?? {};
  if (mode === 'anonymous') return requireTee === true || teeLevel !== undefined ? rest : null;
  return requireTee === true && teeLevel === mode ? null : { ...rest, requireTee: true, teeLevel: mode };
}

/** A key's policy as `key policy show` reports it: its owner layer, what applies, and each layer that contributed. */
export type KeyPolicyView = {
  ownerRoutingPolicy: Record<string, unknown> | null;
  effective: Record<string, unknown>;
  sources: Array<{ level?: unknown; policy?: unknown }>;
};

function policyRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The mode in effect, the owner layer's own, and the least private one the layers above it allow. */
export function keyPrivacy(view: KeyPolicyView): { mode: GatewayPrivacyMode; owner: GatewayPrivacyMode; floor: GatewayPrivacyMode } {
  const owner = privacyFromPolicy(view.ownerRoutingPolicy);
  const above = strictestPrivacy(...view.sources
    .filter((source) => source.level !== 'key-owner')
    .map((source) => privacyFromPolicy(policyRecord(source.policy))));
  const effective = privacyFromPolicy(view.effective);
  // What the owner layer doesn't account for comes from above it, named among the sources or not.
  const floor = privacyCovers(owner, effective) ? above : strictestPrivacy(above, effective);
  return { mode: strictestPrivacy(effective, floor), owner, floor };
}

export type SavedKey = { scope: string; id: string | null; label: string };

type ListedKey = { id: string; hint: string; status: 'active' | 'revoked' };

function isListedKey(row: unknown): row is ListedKey {
  const key = policyRecord(row);
  return Boolean(validKeyId(key?.['id'])) && typeof key?.['hint'] === 'string' && /^\S+$/.test(key['hint'])
    && (key['status'] === 'active' || key['status'] === 'revoked');
}

/**
 * The keys in `key list --json`. A list with a row that can't be read, or with an id twice, is an error
 * as a whole: it says neither which key is which nor that one is missing.
 */
export function readKeyList(listing: unknown): ListedKey[] {
  const keys: unknown[] | null = Array.isArray(listing) ? listing : null;
  if (!keys?.every(isListedKey) || new Set(keys.map((key) => key.id)).size < keys.length) throw new Error('The gateway\'s list of keys can\'t be read');
  return keys;
}

/**
 * The id of the one key in `key list --all --json` whose hint this secret has, or null when none has
 * it. A list that leaves that open is an error, and so is a secret too short for its hint to say much.
 * The id saved with the secret settles nothing between two: it may be the other key's.
 */
export function keyIdForSecret(listing: unknown, secret: string): string | null {
  if (secret.length <= 16) throw new Error('The key is too short to be told from others');
  const hint = apiKeyHint(secret);
  const matches = readKeyList(listing).filter((key) => key.hint === hint);
  if (matches.length > 1) throw new Error('More than one key on the gateway could be this one');
  return matches[0]?.id ?? null;
}

/**
 * The ids of every saved key a switch to `mode` must reach. `lookUp` names each by its secret, since a
 * saved id may be another key's, which would get the policy in its place. One the gateway can't name
 * can't be given a TEE level, so Sealed or Private is refused before any key changes, rather than shown
 * while that app may still reach any seller. So is Anonymous while the gateway can't say which key it is:
 * the app would stay at its old level with nothing left to change it. A key the gateway says it doesn't
 * have is nothing to loosen.
 */
export async function savedKeyIds(
  keys: readonly SavedKey[],
  mode: GatewayPrivacyMode,
  lookUp: (key: SavedKey) => Promise<string | null>,
): Promise<string[]> {
  const ids: string[] = [];
  const unknown: string[] = [];
  for (const key of keys) {
    const found = await lookUp(key).catch(() => undefined);
    const id = validKeyId(found);
    if (id) ids.push(id);
    else if (mode !== 'anonymous' || found === undefined) unknown.push(key.label);
  }
  if (unknown.length > 0) {
    throw new Error(`${PRIVACY_NAMES[mode]} can't cover every connected app: the gateway can't identify the ${unknown.map((label) => `"${label}"`).join(', ')} key${unknown.length === 1 ? '' : 's'}. `
      + 'Use Replace keys in Settings, then switch again.');
  }
  return ids;
}

/**
 * A mode covers the whole gateway: the desktop's key and every app's own key.
 * The desktop key's policy is what the app shows as the mode, so it changes in
 * the order that never claims more privacy than the apps have: into a stricter
 * mode it goes last, after every app key; into a looser one it goes first. A failed write
 * stops there and is reported, so a half-applied switch is never shown as done.
 * `commit` saves the mode; a key saved while the switch ran gets it after that
 * (see `publishUnderCurrentPrivacy` for one saved after). `listKeyIds` is asked once more for that one,
 * with the ids it gave `before`.
 */
export async function applyPrivacyToKeys(
  { from, to }: { from: GatewayPrivacyMode; to: GatewayPrivacyMode },
  desktopKeyId: string,
  listKeyIds: (before?: readonly string[]) => string[] | Promise<string[]>,
  apply: (id: string) => Promise<void>,
  commit: () => void,
): Promise<void> {
  const listed = await listKeyIds();
  const apps = listed.filter((id) => id !== desktopKeyId);
  const order = privacyCovers(from, to) ? [desktopKeyId, ...apps] : [...apps, desktopKeyId];
  for (const id of order) await apply(id);
  commit();
  for (const id of await listKeyIds(listed)) {
    if (id !== desktopKeyId && !apps.includes(id)) await apply(id);
  }
}

/**
 * Creates and saves a key carrying the mode as it stood when it started. A
 * switch that saved a different mode meanwhile may have missed it (it wasn't
 * saved yet when the switch listed keys), so the key is brought to the mode
 * saved now; if that fails it is discarded rather than left unrestricted.
 */
export async function publishUnderCurrentPrivacy<K>(
  publish: (mode: GatewayPrivacyMode) => Promise<K>,
  currentMode: () => GatewayPrivacyMode,
  apply: (key: K, mode: GatewayPrivacyMode) => Promise<void>,
  discard: (key: K) => Promise<void>,
): Promise<K> {
  const assumed = currentMode();
  const key = await publish(assumed);
  const now = currentMode();
  if (now === assumed) return key;
  try {
    await apply(key, now);
  } catch (err) {
    await discard(key).catch(() => undefined);
    throw err;
  }
  return key;
}
