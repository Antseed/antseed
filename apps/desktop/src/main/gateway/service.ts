/**
 * The desktop's gateway: starts the local one (`antseed gateway start`, which
 * supervises the buyer), hands out the base URL + API key the chat and the
 * connected apps use, and builds links into the gateway console where usage,
 * keys, limits and funding are managed.
 */
import { DEFAULT_BUYER_IDENTITY } from '@antseed/node';
import { PARENT_PID_ENV, STOP_ON_STDIN_CLOSE_ENV } from '@antseed/node/gateway-process';
import { parseGatewayKeyInfo, parseKeyRewards, parseKeySavings, parseRetiredUsage, parseWalletKeyUsage, sumSavings, withUsageOf, type KeyUsage } from './key-info.js';
import { BuyerHistory } from '../payments/buyer-history.js';
import { readConfig } from '../runtime/config-io.js';
import type { GatewayKeyInfo, GatewayPrivacy, GatewayRewardsSummary, GatewaySavings, GatewayStatus, UnreadableRevokedKey } from '../../shared/gateway-types.js';
import { applyPrivacyToKeys, keyPrivacy, keyIdForSecret, ownerPolicyFor, publishUnderCurrentPrivacy, savedKeyIds, type KeyPolicyView, type SavedKey } from './privacy-keys.js';
import type { TeeRequestLevel } from './request-headers.js';
import { PRIVACY_NAMES, privacyCovers } from '../../shared/privacy-mode.js';
import { publishKeyWithPolicy } from './key-with-policy.js';
import { assertKeyMayBeRecreated, EXPIRED_KEY_HELP, isDeadSecret, keyIsUsable, KeysNotChangedError, parseKeyRecord, rotateKeys, unusedAppKeyScopes, validKeyId, type KeyFailure, type KeyRecord } from './rotate-keys.js';
import { createForeignBuyerGuard, foreignBuyerMessage, portInUse, restartForNewIdentity } from './restart-for-identity.js';
import { createSerialQueue } from '../serial-queue.js';
import { privacyInTurn, type PrivacyRead } from './privacy-switch.js';
import { CLOSING_ERROR, START_CANCELLED_ERROR, StartGenerations, startUnlessCancelled } from './start-guard.js';
import { resolveConnectDataDir, DEFAULT_LOCAL_GATEWAY_PORT, type ProcessManager, type RuntimeMode } from '../runtime/process-manager.js';
import { ACTIVE_CONFIG_PATH } from '../runtime/active-config.js';
import { encryptedIdentityPath, ensureSecureIdentity, getSecureIdentity, isStoredIdentityUnreadable, secureIdentityEnv } from '../identity.js';
import { attachedGateway } from '../runtime/attach-only.js';
import { gatewayKeyScope } from './key-scope.js';
import { buyerSignerMismatchMessage, compareBuyerSigner, liveBuyerAddress } from './buyer-signer.js';
import { isDesktopDebugEnabled } from '../app-context.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DESKTOP_KEY_SCOPE,
  deleteLocalKey,
  listRetiredKeyIds,
  retireLocalKey,
  getGatewaySettings,
  getLocalKey,
  getLocalKeyEntry,
  getRemoteKey,
  listLocalKeys,
  localKeyLostBefore,
  markLocalKeysLost,
  setLocalKey,
  updateGatewaySettings,
  type GatewayPrivacyMode,
  type GatewayMode,
  type StoredGatewayKey,
} from './settings.js';

export type { GatewayPrivacy, GatewayStatus };

/** With a TEE level (a Sealed or Private run), every request made with the endpoint asks for it. */
export type GatewayEndpoint = TeeRequestLevel & {
  mode: GatewayMode;
  /** Origin without `/v1`. */
  origin: string;
  apiKey: string;
};

type Deps = {
  processManager: ProcessManager;
  appendLog: (mode: RuntimeMode, stream: 'stdout' | 'stderr' | 'system', line: string) => void;
};

let injected: Deps | null = null;
let lastError: string | null = null;
let startPromise: Promise<void> | null = null;
const localStarts = new StartGenerations();
/** Starts in flight (ensureLocalGateway calls, including their wait for the plugin install). */
let startsInFlight = 0;
/** Whether any start has finished, either way, since launch. */
let startSettled = false;
let closing = false;
/** Whether the running local buyer was confirmed to pay from the desktop's signer since the gateway last started. */
let signerVerified = false;
/** A buyer the app doesn't run, found on the port after a new signer was imported. */
const foreignBuyerGuard = () => createForeignBuyerGuard(path.join(resolveConnectDataDir(), 'signer-change-pending.json'));
const DEFAULT_BUYER_PORT = 8377;
const keyPromises = new Map<string, Promise<StoredGatewayKey>>();

export function initGatewayService(deps: Deps): void {
  injected = deps;
}

function deps(): Deps {
  if (!injected) throw new Error('gateway service used before initGatewayService()');
  return injected;
}

export function localGatewayOrigin(): string {
  return `http://127.0.0.1:${DEFAULT_LOCAL_GATEWAY_PORT}`;
}

function currentOrigin(): string | null {
  const settings = getGatewaySettings();
  return settings.mode === 'remote' ? settings.remoteUrl : localGatewayOrigin();
}

function isLocalRunning(): boolean {
  return deps().processManager.getState().some((state) => state.mode === 'gateway' && state.running);
}

/** Any HTTP answer counts: a remote gateway from before `/healthz` answers 404. */
async function probe(origin: string, timeoutMs = 2_000): Promise<boolean> {
  try {
    const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/** Throws unless this URL and key work together. Redirects are refused, so the key only goes to `origin`. */
export async function checkRemoteGateway({ origin, apiKey }: { origin: string; apiKey: string }): Promise<void> {
  const response = await fetch(`${origin}/v1/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  }).catch((err: unknown) => {
    throw new Error(`Could not reach ${origin}: ${err instanceof Error ? err.message : String(err)}`);
  });
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) throw new Error('The gateway rejected this API key');
  if (!response.ok) throw new Error(`${origin} doesn't look like a working gateway (HTTP ${response.status})`);
}

export async function getGatewayStatus(): Promise<GatewayStatus> {
  const settings = getGatewaySettings();
  const origin = currentOrigin();
  const running = settings.mode === 'remote' ? true : isLocalRunning();
  const reachable = origin ? await probe(origin) : false;
  const hasKey = settings.mode === 'remote' ? getRemoteKey() !== null : getLocalKeyEntry(DESKTOP_KEY_SCOPE) !== null;
  // Before the first start of this launch has settled, a silent gateway is one
  // that hasn't come up yet, not one that is down.
  const starting = settings.mode === 'local' && !reachable && (startsInFlight > 0 || !startSettled);
  return { mode: settings.mode, origin, keyMode: settings.keyMode, running, reachable, starting, hasKey, lastError };
}

/** Starts the local gateway (and through it the buyer) and waits until it answers. No-op in remote mode. */
/** Settles once the router plugin install is done. */
let startGate: Promise<void> = Promise.resolve();

/**
 * Holds every start of the local gateway until `gate` settles. Its buyer loads
 * the router plugin and installs it if missing, so starting during the desktop's
 * own install runs two npm installs in one folder, which can leave it corrupted.
 * The renderer's first reads start the gateway too, so this can't be left to the launch order.
 * A gate that fails (the install did) fails every start with its reason.
 */
export function holdLocalGatewayUntil(gate: Promise<void>): void {
  startGate = gate;
  // A failed gate is reported by each start that awaits it, not as an unhandled rejection.
  gate.catch(() => undefined);
}

export async function ensureLocalGateway(): Promise<void> {
  // A remote gateway needs neither the local start nor the plugin it waits for.
  if (getGatewaySettings().mode !== 'local') return;
  startsInFlight += 1;
  try {
    await startLocalGateway();
  } finally {
    startsInFlight -= 1;
    startSettled = true;
  }
}

async function startLocalGateway(): Promise<void> {
  await startGate;
  if (closing) throw new Error(CLOSING_ERROR);
  if (getGatewaySettings().mode !== 'local') return;
  const foreignBuyerPort = foreignBuyerGuard().get();
  if (foreignBuyerPort !== null) {
    // Attaching would keep paying from the wallet the user just replaced.
    if (await portInUse(foreignBuyerPort)) throw new Error(foreignBuyerMessage(foreignBuyerPort));
    foreignBuyerGuard().clear();
  }
  if (isLocalRunning() && await probe(localGatewayOrigin())) {
    await verifyBuyerSigner();
    return;
  }
  startPromise ??= (async () => {
    // A stop (a switch to a remote gateway) overtakes this start: it must not
    // launch the local gateway afterwards, even mid-preparation.
    const generation = localStarts.begin();
    const cancelled = (): string | null => {
      if (closing) return CLOSING_ERROR;
      if (localStarts.overtaken(generation) || getGatewaySettings().mode !== 'local') return START_CANCELLED_ERROR;
      return null;
    };
    try {
      if (!isLocalRunning()) {
        signerVerified = false;
        await ensureSecureIdentity();
        // Never start on another wallet: without the signer key the CLI
        // would use or create a different identity.
        if (isStoredIdentityUnreadable()) {
          throw new Error(`Your signer key (${encryptedIdentityPath()}) can't be read by this version of the app, so the gateway won't start with a different wallet. A backup was saved next to it. Reopen the app, or reinstall the previous version to read it.`);
        }
        await startUnlessCancelled(cancelled, () => deps().processManager.start({
          mode: 'gateway',
          configPath: ACTIVE_CONFIG_PATH,
          ...(isDesktopDebugEnabled() ? { verbose: true } : {}),
          env: {
            ...(isDesktopDebugEnabled() ? { ANTSEED_DEBUG: '1' } : {}),
            // How ProcessManager asks it to stop on Windows; also stops it if the app crashes.
            [STOP_ON_STDIN_CLOSE_ENV]: '1',
            // A hard kill can leave that pipe open on Windows; the gateway also watches this process.
            [PARENT_PID_ENV]: String(process.pid),
            ...secureIdentityEnv(),
          },
        }).catch((err: unknown) => {
          if (!(err instanceof Error && err.message.includes('already running'))) throw err;
        }), () => deps().processManager.stop('gateway'));
      }
      // The gateway waits for its buyer (up to a minute) before it serves.
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const why = cancelled();
        if (why) throw new Error(why);
        if (await probe(localGatewayOrigin(), 1_500)) {
          await verifyBuyerSigner();
          lastError = null;
          return;
        }
        if (!isLocalRunning()) throw new Error('The local gateway exited while starting; see the runtime log');
        await new Promise((resolve) => setTimeout(resolve, 750));
      }
      throw new Error('The local gateway did not start in time');
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      startPromise = null;
    }
  })();
  await startPromise;
}

async function localBuyerPort(): Promise<number> {
  const config = await readConfig(ACTIVE_CONFIG_PATH).catch(() => null);
  const port = (config as { buyer?: { proxyPort?: unknown } } | null)?.buyer?.proxyPort;
  return typeof port === 'number' ? port : DEFAULT_BUYER_PORT;
}

export async function stopLocalGateway(): Promise<void> {
  signerVerified = false;
  // Any start in flight is overtaken: it stops what it launched and fails.
  localStarts.end();
  await startPromise?.catch(() => undefined);
  await deps().processManager.stop('gateway');
}

/**
 * Throws when the local buyer pays from another wallet than the desktop's
 * signer: the gateway attaches to any buyer already on its port. A buyer that
 * can't be read yet is checked again on the next start or funding call.
 */
async function verifyBuyerSigner(): Promise<void> {
  if (signerVerified) return;
  await ensureSecureIdentity();
  const port = await localBuyerPort();
  const check = compareBuyerSigner(await liveBuyerAddress(port), getSecureIdentity()?.wallet.address ?? null);
  if (check === 'mismatch') {
    const message = buyerSignerMismatchMessage(port);
    lastError = message;
    throw new Error(message);
  }
  if (check === 'match') {
    signerVerified = true;
    if (lastError === buyerSignerMismatchMessage(port)) lastError = null;
  }
}

export const REMOTE_FUNDING_ERROR = 'This app uses a remote gateway, which pays from its own balance. Add funds in that gateway\'s console (Wallet).';

/**
 * Why the desktop's own wallet can't be funded now, or null when it can: a
 * remote gateway pays from its own balance, and a local buyer on another
 * wallet wouldn't see the deposit. Read fresh before each checkout or deposit address.
 */
export async function localFundingBlock(): Promise<string | null> {
  // An attach-only desktop (testbench) runs on a buyer that holds this app's wallet by construction.
  if (getGatewaySettings().mode !== 'local') return attachedGateway() ? null : REMOTE_FUNDING_ERROR;
  signerVerified = false;
  try {
    await verifyBuyerSigner();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** After importing a signer. Answers why the gateway can't use it yet, or null once it does. */
export async function restartLocalGatewayForNewIdentity(): Promise<string | null> {
  return restartForNewIdentity({
    local: getGatewaySettings().mode === 'local',
    stop: stopLocalGateway,
    start: ensureLocalGateway,
    buyerPort: localBuyerPort,
    portInUse,
    onForeignBuyer: (port) => { foreignBuyerGuard().set(port); },
  });
}

/** After a quit that didn't happen (an update that failed to install): the gateway may start again. */
export async function reopenLocalGateway(): Promise<void> {
  closing = false;
  await ensureLocalGateway();
}

/** For quitting: no gateway starts after this, and one that was starting is waited for and stopped. */
export async function closeLocalGateway(): Promise<void> {
  closing = true;
  // Waits for a start in flight, which stops what it launched.
  await stopLocalGateway();
}

async function runGatewayCli(args: string[]): Promise<string> {
  const result = await deps().processManager.runCliCommand(
    ['--config', ACTIVE_CONFIG_PATH, '--data-dir', resolveConnectDataDir(), 'gateway', ...args],
    'gateway',
    { logStdout: false },
  );
  return result.stdout;
}

async function runGatewayJson<T>(args: string[]): Promise<T> {
  return JSON.parse(await runGatewayCli([...args, '--json'])) as T;
}

/** `key create` / `key rotate`: the new secret, and the key's id when the CLI gives one. `storeWasEmpty`: see `createLocalKey`. */
async function runGatewayKeyCommand(args: string[]): Promise<{ id: string | null; secret: string; storeWasEmpty: unknown }> {
  const parsed = await runGatewayJson<{ id?: unknown; apiKey?: unknown; storeWasEmpty?: unknown }>(args);
  if (typeof parsed.apiKey !== 'string' || !parsed.apiKey) throw new Error('The gateway did not return an API key');
  return { id: validKeyId(parsed.id), secret: parsed.apiKey, storeWasEmpty: parsed.storeWasEmpty };
}

/** Keys are made, and looked for as lost, one at a time. Waits for no privacy switch in here, since a switch may wait for a key. */
const keysMade = createSerialQueue();

/**
 * Makes a key, for `recreateScope` in place of the saved one that was lost: then only in the store that lost it, which
 * has no key yet or has the first one made there since. The gateway checks that as it writes the key, so a backup put
 * back meanwhile gets none. The first key in a store shows that every key saved by then is lost. A CLI too old to say
 * whether it is the first doesn't know `--report-store-empty`, and so makes no key. With no key saved there is none to
 * lose, so that is not asked, and any CLI makes the key.
 */
function createLocalKey(label: string, recreateScope: string | null): Promise<StoredGatewayKey> {
  return keysMade.run(async () => {
    const saved = listLocalKeys();
    const first = recreateScope === null ? null : localKeyLostBefore(recreateScope);
    const onlyIf = recreateScope === null ? [] : first === null ? ['--if-empty'] : ['--if-empty-or-key', first];
    const mayBeLost = recreateScope !== null || saved.length > 0;
    const { id, secret, storeWasEmpty } = await runGatewayKeyCommand(['key', 'create', '--label', label, ...(mayBeLost ? ['--report-store-empty'] : []), ...onlyIf]);
    if (mayBeLost && typeof storeWasEmpty !== 'boolean') throw new Error('The gateway did not say whether it had other keys');
    if (id && saved.length > 0 && storeWasEmpty) markLocalKeysLost(saved, id);
    return { id, label, secret };
  });
}

/** For a new key that was never used: a failure is only logged. */
async function revokeLocalKey(id: string): Promise<void> {
  await runGatewayCli(['key', 'revoke', id]).catch((err: unknown) => {
    deps().appendLog('gateway', 'system', `Could not revoke key ${id}: ${err instanceof Error ? err.message : String(err)}`);
  });
}

async function readKeyRecord(id: string): Promise<KeyRecord> {
  return parseKeyRecord(await runGatewayJson(['key', 'show', id]), id);
}

/**
 * Whether the gateway lost the key saved for `scope` with its database: its store is new or was reset, with no key in
 * it, not even a revoked one, or was until the first key made there since, which it must still have.
 */
function wasLostInReset(scope: string): Promise<boolean> {
  return keysMade.run(async () => {
    const keys = await runGatewayJson<unknown>(['key', 'list', '--all']);
    if (!Array.isArray(keys)) return false;
    if (keys.length === 0) return true;
    const first = localKeyLostBefore(scope);
    return first !== null && keys.some((key: { id?: unknown } | null) => key?.id === first);
  });
}

type KeyAnswer = { id: string | null; rejection: string | null; answered: boolean };

/**
 * What the gateway says of the key with this secret: its id while it works, else the code it rejects it
 * with (`key_revoked`, `key_expired`, or `invalid_api_key` for a secret it doesn't know: replaced, or its
 * database was reset), `unexplained` when it gives none. Both null when it says neither. `answered` when
 * it took the key (an older gateway gives no id) or said why not, not when it couldn't be asked or failed.
 */
async function askAboutKey(origin: string, secret: string): Promise<KeyAnswer> {
  try {
    // Only who it is: reading the wallet and channels can take longer than this waits. An older gateway answers in full.
    const response = await fetch(`${origin}/v1/key?identityOnly=1`, {
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(3_000),
    });
    const body = await response.json().catch(() => null) as { data?: { id?: unknown } | null; error?: { code?: unknown } } | null;
    if (response.status !== 401) return { id: response.ok ? validKeyId(body?.data?.id) : null, rejection: null, answered: response.ok && body !== null };
    const code = typeof body?.error?.code === 'string' && body.error.code.trim() ? body.error.code : null;
    return { id: null, rejection: code ?? 'unexplained', answered: code !== null };
  } catch {
    return { id: null, rejection: null, answered: false };
  }
}

function scopeLabel(scope: string, appLabel?: string): string {
  return scope === DESKTOP_KEY_SCOPE ? 'Desktop' : `Desktop · ${appLabel ?? scope}`;
}

/** The local key for `scope`, created on first use and re-created only if the gateway has lost it. */
async function ensureLocalKey(scope: string, appLabel?: string): Promise<StoredGatewayKey> {
  const pending = keyPromises.get(scope);
  if (pending) return pending;
  const promise = (async () => {
    const existing = getLocalKey(scope);
    const answer = existing && await askAboutKey(localGatewayOrigin(), existing.secret);
    if (existing && !answer?.rejection) return existing;
    if (existing && answer) await assertKeyMayBeRecreated(existing, readKeyRecord, () => lookUpKeyId({ scope }, { answer }), answer.rejection, () => wasLostInReset(scope));
    if (existing) deps().appendLog('gateway', 'system', `The gateway no longer accepts the "${existing.label}" key; creating a new one`);
    // A new key (first run, an app's own, replaced, or the gateway forgot the
    // old one) starts with no policy. In Sealed or Private it can't be used until
    // it has one, or requests could reach any seller while the app says otherwise.
    const revoke = async (key: StoredGatewayKey) => { if (key.id) await revokeLocalKey(key.id); };
    const applyKeyPrivacy = async (key: StoredGatewayKey, mode: GatewayPrivacyMode): Promise<void> => {
      if (!key.id) throw new Error('The new key has no id on the gateway');
      await applyPrivacyToKey(key.id, mode);
    };
    const publish = () => publishUnderCurrentPrivacy(
      (mode) => publishKeyWithPolicy({
        create: () => createLocalKey(scopeLabel(scope, appLabel), existing ? scope : null),
        // A new key starts Anonymous: only a TEE level needs a policy written first.
        applyPolicy: mode === 'anonymous' ? null : (key) => applyKeyPrivacy(key, mode),
        revoke,
        save: (key) => setLocalKey(scope, key),
      }),
      () => getGatewaySettings().privacy,
      applyKeyPrivacy,
      async (key) => {
        deleteLocalKey(scope);
        await revoke(key);
      },
    );
    // An app's key is made in turn with privacy switches, so it is never saved
    // halfway through one: it starts under the mode the switch committed. The
    // desktop key is made outside that turn, since a switch needs it first.
    return scope === DESKTOP_KEY_SCOPE ? publish() : privacySwitches.run(publish);
  })().finally(() => keyPromises.delete(scope));
  keyPromises.set(scope, promise);
  return promise;
}

/**
 * Base URL + key for a consumer. `appName` is a connected app's profile name;
 * in per-app key mode it gets its own key, otherwise everything shares the
 * desktop key. The chat passes no app.
 */
export async function getGatewayEndpoint(app?: { name: string; label?: string }): Promise<GatewayEndpoint> {
  const settings = getGatewaySettings();
  if (settings.mode === 'remote') {
    const apiKey = getRemoteKey();
    if (!settings.remoteUrl) throw new Error('Set the gateway URL in Settings');
    if (!apiKey) throw new Error('Add the gateway API key in Settings');
    return { mode: 'remote', origin: settings.remoteUrl, apiKey };
  }
  await ensureLocalGateway();
  const scope = app && settings.keyMode === 'per-app' ? app.name : DESKTOP_KEY_SCOPE;
  const key = await ensureLocalKey(scope, app?.label);
  return { mode: 'local', origin: localGatewayOrigin(), apiKey: key.secret };
}

/**
 * The id of a key saved without one, or with one the gateway doesn't know, or null once its secret is
 * dead for good: no active key has it, and the gateway says it is revoked or unknown. An expired one can
 * be given more time. Until then it stays saved: an app may go on using it under its old policy, and only a saved key holds back a stricter
 * privacy mode. The label proves nothing, since the console can change it.
 */
async function identifyKey(scope: string): Promise<string | null> {
  const { label } = getLocalKeyEntry(scope)!;
  let key: StoredGatewayKey;
  try {
    key = getLocalKey(scope)!;
  } catch {
    throw new Error(`The saved "${label}" key has no id the gateway knows and can't be read on this computer, so the gateway can't say whether it still works`);
  }
  const answer = await askAboutKey(localGatewayOrigin(), key.secret);
  const id = await lookUpKeyId({ scope }, { answer });
  // A disabled owner's keys are rejected as revoked too, but those are still listed as active.
  if (id || isDeadSecret(answer.rejection)) return id;
  throw new Error(`The gateway can't tell which key "${label}" is. Revoke it on the API keys page of the Gateway Console first`);
}

/**
 * The gateway's record of a key about to be changed for `scope`. Fails when it isn't that of the secret
 * saved there: the id may be another app's. The right one, if a key has that secret, is saved for the
 * next try. A revoked record can't be harmed, so it doesn't hold back a secret that is dead too. Nothing
 * shows whose the id is when the secret can't be read here, so that fails too, whatever the record says:
 * only the user can let go of such a key (see `forgetUnreadableKey`).
 */
async function readOwnKeyRecord(id: string, scope: string): Promise<KeyRecord> {
  const record = await readKeyRecord(id);
  const key = getLocalKey(scope);
  if (!key) return record;
  const answer = await askAboutKey(localGatewayOrigin(), key.secret);
  if (!answer.answered) throw keyNotChecked(key.label);
  if (await lookUpKeyId({ scope }, { answer }).catch(() => null) === id) return record;
  if (record.status === 'revoked' && isDeadSecret(answer.rejection)) return record;
  throw new Error('The gateway has another secret under its saved id: it was replaced in the Gateway Console, or the id is another key\'s. If it was replaced, revoke it there first');
}

/** Issues new secrets for every local key in use. Callers re-patch apps afterwards. */
export async function rotateLocalKeys(): Promise<void> {
  if (getGatewaySettings().mode !== 'local') throw new Error('Keys of a remote gateway are managed in its console');
  await ensureLocalGateway();
  // Unused keys that failed to revoke earlier get another try rather than a new secret.
  const failures: KeyFailure[] = [];
  const keep = (err: unknown) => { if (!(err instanceof KeysNotChangedError)) throw err; failures.push(...err.failures); };
  await revokeUnusedAppKeys().catch(keep);
  const usedScopes = listLocalKeys().map((entry) => entry.scope)
    .filter((target) => getGatewaySettings().keyMode === 'per-app' || target === DESKTOP_KEY_SCOPE);
  await rotateKeys(usedScopes, {
    get: getLocalKeyEntry,
    identify: identifyKey,
    rotate: async (id, scope) => {
      const record = await readOwnKeyRecord(id, scope);
      // The user asked for a working key, so here a revoked one gives way to a new one. An expired one may be given more time.
      if (record.status === 'active' && !keyIsUsable(record)) throw new Error(`It has expired. ${EXPIRED_KEY_HELP}`);
      if (record.status === 'revoked') {
        await runGatewayCli(['key', 'revoke', id]);
        return null;
      }
      return (await runGatewayKeyCommand(['key', 'rotate', id])).secret;
    },
    save: (target, secret, id) => {
      const existing = getLocalKeyEntry(target);
      if (existing) setLocalKey(target, { ...existing, id, secret });
    },
    forget: retireLocalKey,
  }).catch(keep);
  if (failures.length > 0) throw new KeysNotChangedError(failures);
}

/** Whether a saved key's secret can't be read on this computer. */
function isUnreadable(scope: string): boolean {
  try {
    getLocalKey(scope);
    return false;
  } catch {
    return true;
  }
}

/**
 * The saved keys Replace keys leaves alone because their secret can't be read here, while the gateway has
 * the key under their saved id as revoked. That id may be another key's, so the user is shown which one it is.
 */
export async function listUnreadableRevokedKeys(): Promise<UnreadableRevokedKey[]> {
  const found: UnreadableRevokedKey[] = [];
  for (const { scope, id, label } of listLocalKeys()) {
    if (!id || !isUnreadable(scope)) continue;
    try {
      const shown = await runGatewayJson<{ label?: unknown; hint?: unknown }>(['key', 'show', id]);
      const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
      // One the gateway gives no name for is shown by its id.
      if (parseKeyRecord(shown, id).status === 'revoked') found.push({ scope, id, label, gatewayLabel: text(shown.label) || id, hint: text(shown.hint) });
    } catch {
      // Its record can't be read: nothing says that it was revoked.
    }
  }
  return found;
}

/**
 * Lets go of a key listed by `listUnreadableRevokedKeys` once the user has confirmed that `id` is the one
 * they revoked. A new key follows on demand, without the old one's limits and policy.
 */
export async function forgetUnreadableKey(scope: string, id: string): Promise<void> {
  if (getGatewaySettings().mode !== 'local') throw new Error('Keys of a remote gateway are managed in its console');
  await ensureLocalGateway();
  const { status } = await readKeyRecord(id);
  if (status !== 'revoked' || getLocalKeyEntry(scope)?.id !== id || !isUnreadable(scope)) throw new Error('This key has changed since. Choose Replace keys again.');
  retireLocalKey(scope);
}

/**
 * Revokes per-app keys that are no longer used (after switching back to one
 * shared key on the local gateway). One that can't be revoked stays saved for the next try, and the
 * failure is reported: it still works.
 */
export async function revokeUnusedAppKeys(): Promise<void> {
  const unused = unusedAppKeyScopes(getGatewaySettings(), listLocalKeys().map((entry) => entry.scope), DESKTOP_KEY_SCOPE);
  await rotateKeys(unused, {
    get: getLocalKeyEntry,
    identify: identifyKey,
    rotate: async (id, scope) => {
      await readOwnKeyRecord(id, scope);
      await runGatewayCli(['key', 'revoke', id]);
      return null;
    },
    save: () => undefined,
    forget: retireLocalKey,
  });
}

/**
 * A console URL for `path` (e.g. `/keys`, `/wallet?fund=1`). A local gateway
 * that has no owner yet gets its one-time setup link instead: the user adds a
 * passkey or wallet once, and signs in with it from then on.
 */
export async function gatewayConsoleUrl(pathname = ''): Promise<string> {
  const settings = getGatewaySettings();
  const suffix = pathname && !pathname.startsWith('/') ? `/${pathname}` : pathname;
  if (settings.mode === 'remote') {
    if (!settings.remoteUrl) throw new Error('Set the gateway URL in Settings');
    return `${settings.remoteUrl}/console${suffix}`;
  }
  await ensureLocalGateway();
  const parsed = await runGatewayJson<{ url?: unknown; setupRequired?: unknown; setupLink?: unknown }>(['console-link', '--port', String(DEFAULT_LOCAL_GATEWAY_PORT)]);
  if (parsed.setupRequired === true && typeof parsed.setupLink === 'string') return parsed.setupLink;
  const base = typeof parsed.url === 'string' ? parsed.url.replace(/\/$/, '') : `${localGatewayOrigin()}/console`;
  return `${base}${suffix}`;
}

/** A key's own gateway route (`/v1/key…`); `missing` when the gateway predates it. */
async function readKeyRoute(origin: string, apiKey: string, path: string): Promise<{ missing: true } | { missing: false; body: unknown }> {
  const response = await fetch(`${origin}${path}`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(path.startsWith('/v1/key/rewards') ? 15_000 : 5_000),
  });
  if (response.status === 404) return { missing: true };
  if (!response.ok) throw new Error(`The gateway answered ${response.status} for ${path}`);
  return { missing: false, body: await response.json() };
}

async function readKeyInfo(origin: string, apiKey: string, fresh = false): Promise<GatewayKeyInfo | null> {
  const read = await readKeyRoute(origin, apiKey, `/v1/key${fresh ? '?fresh=1' : ''}`);
  return read.missing ? null : parseGatewayKeyInfo(read.body);
}

/** Usage from before the local gateway, kept up to date and saved next to the desktop's gateway settings. */
const buyerHistory = new BuyerHistory(() => path.join(resolveConnectDataDir(), 'desktop-usage-history.json'));

/** What the gateway has sent through the default wallet's buyer: every key paying from it, revoked ones included, read as the owner. */
async function readWalletKeyUsage(): Promise<KeyUsage | null> {
  return parseWalletKeyUsage(await runGatewayJson(['key', 'list', '--all']).catch(() => null), DEFAULT_BUYER_IDENTITY);
}

/** Secrets of every key this desktop made on its local gateway, besides the desktop key. */
function otherLocalKeySecrets(): string[] {
  return listLocalKeys()
    .filter((entry) => entry.scope !== DESKTOP_KEY_SCOPE)
    .flatMap((entry) => {
      const secret = getLocalKey(entry.scope)?.secret;
      return secret ? [secret] : [];
    });
}

/**
 * Usage of local keys the desktop retired, read as the gateway's owner:
 * their secrets are revoked, so `/v1/key` can't answer for them. Null when
 * there are none or the read fails.
 */
async function readRetiredUsage(): Promise<ReturnType<typeof parseRetiredUsage>> {
  const ids = listRetiredKeyIds();
  if (ids.length === 0) return null;
  return parseRetiredUsage(await runGatewayJson(['key', 'usage', ...ids]).catch(() => null));
}

/**
 * The desktop key's info from its gateway, local or remote, without summing
 * other keys: the balance the app spends from. `fresh` asks the gateway to
 * re-read the chain (after a deposit or before a payment decision).
 */
export async function getGatewayBalanceInfo(options: { fresh?: boolean } = {}): Promise<{ scope: string; info: GatewayKeyInfo | null }> {
  const { mode, origin, apiKey } = await getGatewayEndpoint();
  return { scope: gatewayKeyScope(mode, origin, apiKey), info: await readKeyInfo(origin, apiKey, options.fresh === true).catch(() => null) };
}

/**
 * The gateway and key the next balance read is for, from saved settings and
 * keys alone (it starts nothing), so the balance read cache can never answer
 * one key's read with another key's balance.
 */
export function currentBalanceScope(): string {
  const settings = getGatewaySettings();
  return settings.mode === 'remote'
    ? gatewayKeyScope('remote', settings.remoteUrl ?? '', getRemoteKey() ?? '')
    : gatewayKeyScope('local', localGatewayOrigin(), getLocalKey(DESKTOP_KEY_SCOPE)?.secret ?? '');
}

/**
 * The paying wallet's rewards, as the gateway (local or remote) reads them on
 * its own chain. `unsupported` when the gateway predates `/v1/key/rewards`;
 * null when it couldn't read them.
 */
export async function getGatewayKeyRewards(): Promise<GatewayRewardsSummary | null | 'unsupported'> {
  const { origin, apiKey } = await getGatewayEndpoint();
  const read = await readKeyRoute(origin, apiKey, '/v1/key/rewards');
  return read.missing ? 'unsupported' : parseKeyRewards(read.body);
}

/**
 * Retail vs paid from the gateway. On the local gateway it covers every key
 * the desktop made (the chat and apps with keys of their own), like Home's
 * request and spend tiles; on a remote one, the desktop's key. Null when the
 * gateway has none or predates `/v1/key/savings`.
 */
export async function getGatewayKeySavings(): Promise<{ origin: string; savings: GatewaySavings | null }> {
  const { mode, origin, apiKey } = await getGatewayEndpoint();
  const secrets = mode === 'local' ? [apiKey, ...otherLocalKeySecrets()] : [apiKey];
  const [answers, retired] = await Promise.all([
    Promise.all(secrets.map((secret) => readKeyRoute(origin, secret, '/v1/key/savings')
      .then((read) => (read.missing ? null : parseKeySavings(read.body)), () => null))),
    mode === 'local' ? readRetiredUsage() : Promise.resolve(null),
  ]);
  return { origin, savings: sumSavings([...answers, retired?.savings ?? null]) };
}

/**
 * What the gateway reports for the desktop key (`GET /v1/key`): caps and
 * paying wallet, with requests and spend over every local key the desktop
 * made, so apps with a key of their own count too, plus what the buyer
 * served before the gateway.
 */
export async function getGatewayKeyInfo(): Promise<GatewayKeyInfo | null> {
  try {
    const { mode, origin, apiKey } = await getGatewayEndpoint();
    const desktop = await readKeyInfo(origin, apiKey);
    if (!desktop || mode !== 'local') return desktop;
    const [infos, retired] = await Promise.all([
      Promise.all(otherLocalKeySecrets().map((secret) => readKeyInfo(origin, secret).catch(() => null))),
      readRetiredUsage(),
    ]);
    // What the buyer served before the gateway, when the desktop used it
    // directly, counts too. While the buyer starts the gateway can't name the
    // paying wallet yet; the local buyer pays from the desktop's signer
    // (checked before the gateway starts), so saved history shows at once.
    const wallet = desktop.buyerAddress ?? getSecureIdentity()?.wallet.address ?? null;
    const history = wallet ? buyerHistory.read(await localBuyerPort(), wallet, readWalletKeyUsage) : null;
    // Apps that stopped using a key of their own keep their history in the totals.
    return withUsageOf(desktop, [...infos, retired?.usage ?? null, history].filter((usage): usage is KeyUsage => usage !== null));
  } catch {
    return null;
  }
}

async function readKeyPolicy(id: string): Promise<KeyPolicyView> {
  const parsed = await runGatewayJson<Partial<KeyPolicyView>>(['key', 'policy', 'show', id]);
  const owner = parsed.ownerRoutingPolicy;
  return {
    ownerRoutingPolicy: owner && typeof owner === 'object' ? owner : null,
    effective: parsed.effective && typeof parsed.effective === 'object' ? parsed.effective : {},
    sources: Array.isArray(parsed.sources) ? parsed.sources.filter((source) => Boolean(source) && typeof source === 'object') : [],
  };
}

/**
 * Sets or removes the TEE level (`requireTee` and `teeLevel`) on the key's
 * owner layer. The admin layer, where admins set policy, is never touched.
 */
async function applyPrivacyToKey(id: string, mode: GatewayPrivacyMode): Promise<void> {
  const view = await readKeyPolicy(id);
  const next = ownerPolicyFor(view.ownerRoutingPolicy, mode);
  if (!next) return;
  if (Object.keys(next).length === 0) {
    await runGatewayCli(['key', 'policy', 'clear', id, '--layer', 'owner']);
    return;
  }
  const { floor } = keyPrivacy(view);
  if (mode === 'anonymous' || privacyCovers(mode, floor)) {
    await setOwnerPolicy(id, next);
    return;
  }
  // The admins hold this key at a stricter level, which stays in effect. That is all the gateway may
  // narrow: written with their level first, the policy is still refused for any other field.
  await setOwnerPolicy(id, { ...next, teeLevel: floor });
  await setOwnerPolicy(id, next, '--accept-narrowed');
}

async function setOwnerPolicy(id: string, policy: Record<string, unknown>, ...flags: string[]): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'antseed-policy-'));
  try {
    const file = path.join(dir, 'policy.json');
    await writeFile(file, JSON.stringify(policy), { mode: 0o600 });
    // --confirm-empty: the mode stays on even when no seller that meets it is online right now.
    await runGatewayCli(['key', 'policy', 'set', id, '--layer', 'owner', '--file', file, '--confirm-empty', ...flags]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The mode a send goes out under right now, from the saved settings (no
 * gateway round trip). Null for a remote gateway: its console owns the policy.
 */
export function currentPrivacyMode(): GatewayPrivacyMode | null {
  const settings = getGatewaySettings();
  return settings.mode === 'remote' ? null : settings.privacy;
}

/**
 * The privacy mode, as the desktop key's routing policy has it. Read in
 * turn with switches, so a read never lands in the middle of one. `changed`
 * when this read found the mode changed in the console and moved every key to
 * it; judged in turn too, so a switch that ran just before doesn't count.
 */
export function getGatewayPrivacy(): Promise<PrivacyRead> {
  return privacyInTurn(privacySwitches, readGatewayPrivacy, () => getGatewaySettings().privacy);
}

async function readGatewayPrivacy(): Promise<GatewayPrivacy> {
  const settings = getGatewaySettings();
  if (settings.mode === 'remote') return { mode: 'anonymous', editable: false, requiredAbove: false };
  await ensureLocalGateway();
  await ensureLocalKey(DESKTOP_KEY_SCOPE);
  // Not the saved id as it is: another key's mode says nothing about this one.
  const id = await lookUpKeyId({ scope: DESKTOP_KEY_SCOPE }).catch(() => null);
  if (!id) throw new Error(DESKTOP_KEY_UNKNOWN);
  const { mode, owner, floor } = keyPrivacy(await readKeyPolicy(id));
  // The console may have changed it; the key's policy is what routing follows.
  // A mode covers every app, so their keys follow before it is saved or shown.
  // A level the admins set on the desktop key alone is theirs to lift, so that
  // key is left as it is, but the apps' keys still follow: the app shows the
  // mode, and the mode covers every app.
  if (mode !== settings.privacy) await applyPrivacyToAllKeys(mode, await findDesktopKey(), { desktopKey: owner === mode });
  return { mode, editable: true, requiredAbove: floor !== 'anonymous', ...(floor !== 'anonymous' ? { requiredMode: floor } : {}) };
}

const privacySwitches = createSerialQueue();

/** Settles once no privacy switch is being applied. Sends that the renderer can't hold wait on it. */
export function whenPrivacySettled(): Promise<void> {
  return privacySwitches.whenSettled();
}

/**
 * One at a time: run together, two quick choices could land in either order.
 * `changed` when the switch moved the saved mode, judged in turn like a read.
 */
export function setGatewayPrivacy(mode: GatewayPrivacyMode): Promise<PrivacyRead> {
  return privacyInTurn(privacySwitches, () => applyGatewayPrivacy(mode), () => getGatewaySettings().privacy);
}

async function applyGatewayPrivacy(mode: GatewayPrivacyMode): Promise<GatewayPrivacy> {
  if (getGatewaySettings().mode === 'remote') throw new Error('A remote gateway\'s routing policy is set in its console');
  await ensureLocalGateway();
  await ensureLocalKey(DESKTOP_KEY_SCOPE);
  const found = await findDesktopKey();
  // Refused before any key changes: the apps' keys would loosen while this one can't.
  const { floor } = found.id ? keyPrivacy(await readKeyPolicy(found.id)) : { floor: 'anonymous' as const };
  if (!privacyCovers(mode, floor)) throw new Error(`Your gateway requires at least ${PRIVACY_NAMES[floor]} for this key`);
  await applyPrivacyToAllKeys(mode, found);
  return readGatewayPrivacy();
}

const keyNotChecked = (label: string) => new Error(`The gateway couldn't say which key "${label}" is just now`);
const DESKTOP_KEY_UNKNOWN = 'The gateway can\'t identify the "Desktop" key. Use Replace keys in Settings, then switch again.';

/**
 * The gateway's id for a saved key, saved with it: as the gateway answers for its secret, or, while it
 * doesn't take that key or doesn't say, found by the secret's hint in `list`, every key there is. No key
 * has a secret the gateway doesn't know, so then one with its hint is another and leaves it open. So
 * does a gateway that couldn't be asked or gave no reason. `answer` is what it said already: asked again,
 * it may say less. One found by its hint counts only if the gateway then says the same again: the key may
 * have got a new secret before the list was read, which leaves just another one with its hint.
 */
async function lookUpKeyId({ scope }: Pick<SavedKey, 'scope'>, { list, answer: known }: { list?: unknown; answer?: KeyAnswer } = {}): Promise<string | null> {
  const key = getLocalKey(scope);
  if (!key) return null;
  const answer = known ?? await askAboutKey(localGatewayOrigin(), key.secret);
  if (!answer.answered) throw keyNotChecked(key.label);
  const id = answer.id ?? keyIdForSecret(list === undefined ? await runGatewayJson(['key', 'list', '--all']) : list, key.secret);
  if (id && answer.rejection === 'invalid_api_key') throw new Error(`The gateway doesn't know the saved "${key.label}" key: it was replaced in the Gateway Console. A key there that looks like it is another one`);
  if (id && !answer.id) {
    const now = await askAboutKey(localGatewayOrigin(), key.secret);
    if (!now.answered || now.rejection !== answer.rejection || (now.id !== null && now.id !== id)) throw keyNotChecked(key.label);
  }
  if (id && id !== key.id) setLocalKey(scope, { ...key, id });
  return id;
}

/** The gateway's keys, read once for a whole switch, and which of them is the desktop's; null when that is open. */
async function findDesktopKey(): Promise<{ id: string | null; list: unknown }> {
  // A list that can't be read names no key.
  const list = await runGatewayJson<unknown>(['key', 'list', '--all']).catch(() => null);
  return { id: await lookUpKeyId({ scope: DESKTOP_KEY_SCOPE }, { list }).catch(() => null), list };
}

/** The desktop key and every app's own key: a mode is promised for the whole gateway. Then saved. */
async function applyPrivacyToAllKeys(mode: GatewayPrivacyMode, { id: desktopKeyId, list }: { id: string | null; list: unknown }, { desktopKey = true }: { desktopKey?: boolean } = {}): Promise<void> {
  const ids = await savedKeyIds(listLocalKeys(), mode, (key) => lookUpKeyId(key, { list }));
  if (!desktopKeyId) throw new Error(DESKTOP_KEY_UNKNOWN);
  await applyPrivacyToKeys(
    { from: getGatewaySettings().privacy, to: mode },
    desktopKeyId,
    // Once the mode is saved, only a key saved since then is not among those listed before.
    (before) => (before ? savedKeyIds(listLocalKeys().filter(({ id }) => !id || !before.includes(id)), mode, lookUpKeyId) : ids),
    (id) => (id === desktopKeyId && !desktopKey ? Promise.resolve() : applyPrivacyToKey(id, mode)),
    () => updateGatewaySettings({ privacy: mode }),
  );
}
