import { randomBytes } from 'node:crypto';
import {
  validateChutesE2ePubkey,
  verifyChutesInstanceEvidence,
  type ApprovedProviderMeasurement,
  type GpuVerifyFn,
  type VerifyQuoteFn,
} from '@antseed/antseed-verifier';
import { isContentFreeLogging } from '@antseed/node';
import { asJsonObject, readJsonObject, serviceAliasKey } from '@antseed/provider-core';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Text that can go in a request header as it is. */
const HEADER_TEXT = /^[\x21-\x7e]{1,512}$/;

const MIB = 1024 * 1024;
const CHUTE_ID_TTL_MS = 5 * 60_000;
export const DEFAULT_VERIFY_TTL_MS = 10 * 60_000;
const MAX_VERIFIED_INSTANCES = 2048;
/** How long an instance that did not verify is left alone, so requests don't repeat its checks one after another. */
const FAILED_COOLDOWN_MS = 30_000;
/** The same for an instance whose check got no verdict (Chutes or NVIDIA did not answer), which may pass right after. */
const TRANSIENT_COOLDOWN_MS = 5_000;
/** Chutes answers evidence for a whole chute about once a minute. */
const CHUTE_EVIDENCE_INTERVAL_MS = 60_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const DEFAULT_NONCE_TTL_SECONDS = 55;
const MAX_NONCE_TTL_SECONDS = 300;
/** Nonces are dropped this long before Chutes expires them. */
const NONCE_SAFETY_SECONDS = 5;
/** New instances checked in one refill; the others get their turn in the next ones. */
const MAX_CHECKS_PER_REFILL = 16;
/** Instances asked for their own evidence at a time, so few calls are wasted when Chutes refuses the first. */
const MAX_INSTANCE_CALLS = 4;
/**
 * How many refills without a usable nonce a request waits through. Checking a chute's instances for the first time can
 * outlast their nonces, which then have to be listed again.
 */
const MAX_FAILED_REFILLS = 3;
/** Bounds for a request that keeps losing the refilled nonces to others. */
const MAX_REFILLS_PER_REQUEST = 256;
const MAX_ACQUIRE_MS = 2 * 60_000;

/** No instance of the chute passed attestation, so there is no key a prompt may be encrypted to. */
export class ChutesNoVerifiedInstanceError extends Error {
  override readonly name = 'ChutesNoVerifiedInstanceError';

  /** `retryAfterSeconds`: set when Chutes' rate limit is the only reason, to when the first instance may be asked again. */
  constructor(chuteId: string, reasons: Iterable<string> = [], readonly retryAfterSeconds?: number) {
    const detail = [...reasons].join('; ');
    super(`No verified instance of Chutes chute ${chuteId} is available${detail ? `: ${detail}` : ''}`);
  }
}

/** The configured model has no confidential chute. */
export class ChutesModelError extends Error {
  override readonly name = 'ChutesModelError';
}

/** Chutes' API answered with an HTTP error. */
export class ChutesApiError extends Error {
  override readonly name = 'ChutesApiError';

  constructor(what: string, readonly status: number, readonly retryAfter: string | null = null) {
    super(`Chutes ${what} answered HTTP ${status}`);
  }
}

export function isChuteId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * Why a check gave no verified instance:
 * - `auth_error`: Chutes refuses the seller's key, so no other call can work either;
 * - `rate_limited`: Chutes says when to ask again;
 * - `transient`: Chutes or NVIDIA could not be reached;
 * - `rejected`: the evidence did not pass.
 */
type FailureKind = 'auth_error' | 'rate_limited' | 'transient' | 'rejected';

function failureKind(err: unknown): FailureKind {
  if (!(err instanceof ChutesApiError)) return 'transient';
  if (err.status === 401 || err.status === 403) return 'auth_error';
  if (err.status === 429) return 'rate_limited';
  return err.status === 408 || err.status >= 500 ? 'transient' : 'rejected';
}

/** A failure as a fixed word, for content-free logs: messages can quote what Chutes sent. */
function failureCategory(err: unknown): string {
  if (failureKind(err) === 'auth_error') return 'auth_error';
  return err instanceof ChutesApiError ? `http_${err.status}` : 'network_error';
}

/** What tests replace. */
export interface ChutesSessionDeps {
  fetchFn?: typeof fetch;
  verifyQuote?: VerifyQuoteFn;
  verifyGpu?: GpuVerifyFn;
  approvedMeasurements?: readonly ApprovedProviderMeasurement[];
  now?: () => number;
  /** 32 fresh bytes for an evidence request. */
  randomNonce?: () => Uint8Array;
}

export interface ChutesSessionConfig extends ChutesSessionDeps {
  apiBase: string;
  apiKey: string;
  /** Service or model name (lowercase) → chute id, for models that are not looked up by name. */
  chuteIdOverrides?: Record<string, string>;
}

/** One request's right to be encrypted to a verified instance. */
export interface ChutesSession {
  instanceId: string;
  e2ePubkey: string;
  nonce: string;
}

interface ListedInstance {
  instanceId: string;
  e2ePubkey: string;
  configId?: string;
  nonces: string[];
}

interface InstanceEvidence {
  /** The nonce the evidence was asked for with. */
  nonce: Uint8Array;
  rawEvidence: unknown;
}

interface NoncePool {
  instances: ListedInstance[];
  expiresAt: number;
}

interface FailedInstance {
  kind: FailureKind;
  reason: string;
  until: number;
}

interface VerifiedInstance {
  verifiedAt: number;
  expiresAt: number;
  configId?: string;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const objects = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(asJsonObject).filter((item) => item !== null) : [];

/**
 * Finds a model's chute and hands out single-use nonces of its verified instances. The invariant of this
 * plugin lives here: a key leaves `acquireSession` only after `verifyChutesInstanceEvidence` passed for
 * exactly that chute, instance and key in this process.
 */
export class ChutesSessionManager {
  private readonly _chuteIds = new Map<string, { chuteId: string; expiresAt: number }>();
  private readonly _lookups = new Map<string, Promise<string>>();
  /** By `_key`, oldest first. */
  private readonly _verified = new Map<string, VerifiedInstance>();
  private readonly _failed = new Map<string, FailedInstance>();
  private readonly _pools = new Map<string, NoncePool>();
  /** Whether each refill under way left a nonce to take. */
  private readonly _refills = new Map<string, Promise<boolean>>();
  private readonly _chuteEvidenceNextAllowedAt = new Map<string, number>();
  private readonly _now: () => number;
  private readonly _randomNonce: () => Uint8Array;

  constructor(private readonly _config: ChutesSessionConfig) {
    this._now = _config.now ?? Date.now;
    this._randomNonce = _config.randomNonce ?? (() => new Uint8Array(randomBytes(32)));
  }

  /**
   * The chute of a model: itself when it is a chute id, else the one the seller pinned for the model or the service it
   * is sold as, else the only public confidential chute of exactly this name.
   */
  async resolveChuteId(model: string, service = model): Promise<string> {
    if (isChuteId(model)) return model;
    const overrides = this._config.chuteIdOverrides;
    for (const key of [serviceAliasKey(model), serviceAliasKey(service)]) {
      if (overrides && Object.hasOwn(overrides, key)) return overrides[key]!;
    }
    const cached = this._chuteIds.get(model);
    if (cached && cached.expiresAt > this._now()) return cached.chuteId;
    // Requests that arrive together share one lookup.
    let lookup = this._lookups.get(model);
    if (!lookup) {
      lookup = this._lookUpChuteId(model).finally(() => this._lookups.delete(model));
      this._lookups.set(model, lookup);
    }
    return lookup;
  }

  private async _lookUpChuteId(model: string): Promise<string> {
    const body = await this._get(`/chutes/?include_public=true&name=${encodeURIComponent(model)}`, 'model lookup', 15_000, 4 * MIB);
    const named = objects(body['items']).filter((item) => item['name'] === model);
    const matches = named.filter((item) => item['tee'] === true).map((item) => item['chute_id']).filter(isChuteId);
    const [chuteId] = matches;
    if (chuteId === undefined) {
      throw new ChutesModelError(named.length > 0 ? `Chutes chute ${model} does not run in confidential hardware` : `Chutes has no chute named ${model}`);
    }
    // Anyone can publish a chute, under any name. Which one is meant is the seller's to say.
    if (matches.length > 1) {
      throw new ChutesModelError(`Chutes has ${matches.length} public confidential chutes named ${model}: pin the right one's UUID in CHUTES_E2EE_CHUTE_IDS_JSON`);
    }
    this._chuteIds.set(model, { chuteId, expiresAt: this._now() + CHUTE_ID_TTL_MS });
    return chuteId;
  }

  /** A verified instance and an unused nonce of it. Throws `ChutesNoVerifiedInstanceError` when there is none. */
  async acquireSession(chuteId: string): Promise<ChutesSession> {
    if (!isChuteId(chuteId)) throw new ChutesModelError('A chute id must be a UUID');
    const giveUpAt = this._now() + MAX_ACQUIRE_MS;
    let failed = 0;
    let lastError: unknown;
    for (let refills = 0; ; refills += 1) {
      const session = this._take(chuteId);
      if (session) return session;
      if (failed >= MAX_FAILED_REFILLS || refills >= MAX_REFILLS_PER_REQUEST || this._now() > giveUpAt) break;
      try {
        // Others waiting on the same refill can take all its nonces. That is no failure: this request waits for the next.
        if (!await this._refillOnce(chuteId)) failed += 1;
      } catch (err) {
        // Asking again at once helps only when Chutes did not answer.
        if (err instanceof ChutesNoVerifiedInstanceError || failureKind(err) !== 'transient') throw err;
        lastError = err;
        failed += 1;
      }
    }
    throw lastError ?? new ChutesNoVerifiedInstanceError(chuteId, ['its nonces were used up or expired']);
  }

  /** Drop the chute's nonces, after Chutes refused one. */
  invalidateNonces(chuteId: string): void {
    this._pools.delete(chuteId);
  }

  private _key(chuteId: string, { instanceId, e2ePubkey }: ListedInstance): string {
    return `${chuteId}\0${instanceId}\0${e2ePubkey}`;
  }

  private _isVerified(chuteId: string, instance: ListedInstance): boolean {
    const entry = this._verified.get(this._key(chuteId, instance));
    return entry !== undefined && entry.expiresAt > this._now() && entry.configId === instance.configId;
  }

  private _take(chuteId: string): ChutesSession | undefined {
    const pool = this._pools.get(chuteId);
    if (!pool) return undefined;
    while (pool.expiresAt > this._now()) {
      const instance = pool.instances.shift();
      if (!instance) break;
      const nonce = this._isVerified(chuteId, instance) ? instance.nonces.shift() : undefined;
      if (nonce === undefined) continue;
      // Behind the others, so requests spread over the instances.
      pool.instances.push(instance);
      return { instanceId: instance.instanceId, e2ePubkey: instance.e2ePubkey, nonce };
    }
    this._pools.delete(chuteId);
    return undefined;
  }

  /** Requests that find the pool empty together share one refill. */
  private _refillOnce(chuteId: string): Promise<boolean> {
    let refill = this._refills.get(chuteId);
    if (!refill) {
      refill = this._refill(chuteId).finally(() => this._refills.delete(chuteId));
      this._refills.set(chuteId, refill);
    }
    return refill;
  }

  /** Lists the chute's instances and checks the new ones. Says whether that left a nonce to take. */
  private async _refill(chuteId: string): Promise<boolean> {
    // The nonces' life is counted from before the request, never from after the checks below.
    const listedAt = this._now();
    const listing = await this._get(`/e2e/instances/${encodeURIComponent(chuteId)}`, 'instance list', 30_000, 16 * MIB);
    const listed = objects(listing['instances']).map(listedInstance).filter((instance) => instance !== undefined);
    const due = listed.filter((instance) => !this._isVerified(chuteId, instance) && !this._coolingDown(chuteId, instance));
    const refusal = due.length > 0 ? await this._verify(chuteId, due.slice(0, MAX_CHECKS_PER_REFILL)) : undefined;

    const instances = listed.filter((instance) => this._isVerified(chuteId, instance));
    if (instances.length === 0) throw refusal ?? this._noVerifiedInstance(chuteId, listed);
    const usableSeconds = nonceTtlSeconds(listing['nonce_expires_in']) - NONCE_SAFETY_SECONDS;
    const expiresAt = listedAt + usableSeconds * 1000;
    if (usableSeconds <= 0 || expiresAt <= this._now()) return false;
    this._pools.set(chuteId, { instances, expiresAt });
    return true;
  }

  /** The failed check that keeps an instance from being checked again yet. */
  private _coolingDown(chuteId: string, instance: ListedInstance): FailedInstance | undefined {
    const failed = this._failed.get(this._key(chuteId, instance));
    return failed && failed.until > this._now() ? failed : undefined;
  }

  private _noVerifiedInstance(chuteId: string, listed: ListedInstance[]): ChutesNoVerifiedInstanceError {
    if (listed.length === 0) return new ChutesNoVerifiedInstanceError(chuteId, ['Chutes lists no instance with a key and nonces']);
    const failures = listed.map((instance) => this._coolingDown(chuteId, instance));
    const reasons = new Set(failures.flatMap((failed) => (failed ? [failed.reason] : [])));
    // An instance that was refused or not checked yet is not waiting for the rate limit.
    const limited = failures.filter((failed) => failed?.kind === 'rate_limited').map((failed) => failed!.until);
    if (limited.length < failures.length) return new ChutesNoVerifiedInstanceError(chuteId, reasons);
    return new ChutesNoVerifiedInstanceError(chuteId, reasons, Math.max(1, Math.ceil((Math.min(...limited) - this._now()) / 1000)));
  }

  /**
   * Check each instance's hardware evidence, recording the ones that pass and why the others don't. Returns Chutes'
   * refusal of the seller's key, if it came to that: it ends the checks, and says nothing about any instance.
   */
  private async _verify(chuteId: string, candidates: ListedInstance[]): Promise<ChutesApiError | undefined> {
    const chuteWide = await this._chuteEvidence(chuteId);
    if (chuteWide instanceof ChutesApiError) return chuteWide;
    const refused = new AbortController();
    // An instance started since, or a rate-limited chute: ask the instance itself, with a nonce of its own.
    const queue = candidates.filter(({ instanceId }) => !chuteWide.has(instanceId));
    const askNext = async (): Promise<void> => {
      for (let instance = queue.shift(); instance && !refused.signal.aborted; instance = queue.shift()) {
        const { instanceId } = instance;
        await this._check(chuteId, instance, () => this._instanceEvidence(instanceId, refused.signal), refused);
      }
    };
    await Promise.all([
      ...candidates.filter(({ instanceId }) => chuteWide.has(instanceId))
        .map((instance) => this._check(chuteId, instance, async () => chuteWide.get(instance.instanceId)!, refused)),
      ...Array.from({ length: MAX_INSTANCE_CALLS }, askNext),
    ]);
    return refused.signal.aborted ? refused.signal.reason as ChutesApiError : undefined;
  }

  private async _check(chuteId: string, instance: ListedInstance, getEvidence: () => Promise<InstanceEvidence>, refused: AbortController): Promise<void> {
    const { instanceId, e2ePubkey, configId } = instance;
    const key = this._key(chuteId, instance);
    let failure: FailedInstance;
    let category: string;
    try {
      const { nonce, rawEvidence } = await getEvidence();
      const result = await verifyChutesInstanceEvidence({
        chuteId,
        instanceId,
        e2ePubkey,
        ...(configId !== undefined ? { listedConfigId: configId } : {}),
        nonce,
        rawEvidence,
        ...(this._config.approvedMeasurements ? { approvedMeasurements: this._config.approvedMeasurements } : {}),
        ...(this._config.verifyQuote ? { verifyQuote: this._config.verifyQuote } : {}),
        ...(this._config.verifyGpu ? { verifyGpu: this._config.verifyGpu } : {}),
        nowSecs: Math.floor(this._now() / 1000),
      });
      if (result.ok) {
        this._failed.delete(key);
        this._remember(key, configId);
        return;
      }
      failure = {
        kind: result.transient ? 'transient' : 'rejected',
        reason: result.error,
        until: this._now() + (result.transient ? TRANSIENT_COOLDOWN_MS : FAILED_COOLDOWN_MS),
      };
      category = result.transient ? 'network_error' : 'verification_failed';
    } catch (err) {
      // Another instance's answer already ended the check.
      if (refused.signal.aborted) return;
      const kind = failureKind(err);
      if (kind === 'auth_error') {
        refused.abort(err);
        return;
      }
      const cooldown = kind === 'rate_limited'
        ? this._retryAfterMs((err as ChutesApiError).retryAfter, FAILED_COOLDOWN_MS)
        : kind === 'transient' ? TRANSIENT_COOLDOWN_MS : FAILED_COOLDOWN_MS;
      failure = { kind, reason: message(err), until: this._now() + cooldown };
      category = failureCategory(err);
    }
    this._fail(key, failure);
    // The id is Chutes' text too.
    console.warn(isContentFreeLogging()
      ? `[chutes-e2ee] an instance is not used: ${category}`
      : `[chutes-e2ee] instance ${instanceId} is not used: ${failure.reason}`);
  }

  private _remember(key: string, configId: string | undefined): void {
    const verifiedAt = this._now();
    // Set again at the end, so the oldest check is the first one dropped.
    this._verified.delete(key);
    this._verified.set(key, { verifiedAt, expiresAt: verifiedAt + DEFAULT_VERIFY_TTL_MS, ...(configId !== undefined ? { configId } : {}) });
    if (this._verified.size > MAX_VERIFIED_INSTANCES) this._verified.delete(this._verified.keys().next().value!);
  }

  private _fail(key: string, failure: FailedInstance): void {
    this._failed.delete(key);
    this._failed.set(key, failure);
    if (this._failed.size > MAX_VERIFIED_INSTANCES) this._failed.delete(this._failed.keys().next().value!);
  }

  /**
   * The evidence of all the chute's instances, by instance; empty when Chutes would not or did not give it. The error
   * itself when Chutes refuses the seller's key.
   */
  private async _chuteEvidence(chuteId: string): Promise<Map<string, InstanceEvidence> | ChutesApiError> {
    const evidence = new Map<string, InstanceEvidence>();
    if ((this._chuteEvidenceNextAllowedAt.get(chuteId) ?? 0) > this._now()) return evidence;
    this._chuteEvidenceNextAllowedAt.set(chuteId, this._now() + CHUTE_EVIDENCE_INTERVAL_MS);
    const nonce = this._randomNonce();
    try {
      const body = await this._get(`/chutes/${encodeURIComponent(chuteId)}/${evidenceQuery(nonce)}`, 'chute evidence', 30_000, 16 * MIB);
      for (const rawEvidence of objects(body['evidence'])) {
        const { instance_id: id, quote } = rawEvidence;
        if (isText(id) && isText(quote)) evidence.set(id, { nonce, rawEvidence });
      }
    } catch (err) {
      if (err instanceof ChutesApiError && failureKind(err) === 'auth_error') {
        // Nothing was used up, and the next request should again stop at this one call.
        this._chuteEvidenceNextAllowedAt.delete(chuteId);
        return err;
      }
      if (err instanceof ChutesApiError && err.status === 429) {
        this._chuteEvidenceNextAllowedAt.set(chuteId, this._now() + this._retryAfterMs(err.retryAfter, CHUTE_EVIDENCE_INTERVAL_MS));
      }
      console.warn(`[chutes-e2ee] asking instances for their evidence one by one: ${isContentFreeLogging() ? failureCategory(err) : message(err)}`);
    }
    return evidence;
  }

  private async _instanceEvidence(instanceId: string, signal: AbortSignal): Promise<InstanceEvidence> {
    const nonce = this._randomNonce();
    const rawEvidence = await this._get(`/instances/${encodeURIComponent(instanceId)}/${evidenceQuery(nonce)}`, 'instance evidence', 20_000, 8 * MIB, signal);
    return { nonce, rawEvidence };
  }

  /** A `Retry-After` header in milliseconds, or `fallbackMs` when there is none to read. */
  private _retryAfterMs(retryAfter: string | null, fallbackMs: number): number {
    const value = retryAfter?.trim();
    const ms = !value ? NaN : /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - this._now();
    return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, ms)) : fallbackMs;
  }

  private async _get(path: string, what: string, timeoutMs: number, maxBytes: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await (this._config.fetchFn ?? fetch)(`${this._config.apiBase}${path}`, {
      headers: { authorization: `Bearer ${this._config.apiKey}`, accept: 'application/json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ChutesApiError(what, response.status, response.headers.get('retry-after'));
    }
    const body = await readJsonObject(response, maxBytes);
    if (!body) throw new Error(`Chutes ${what} is not a JSON object of at most ${maxBytes} bytes`);
    return body;
  }
}

/** How long Chutes says its nonces last: capped, the usual time when it doesn't say, and none when it says nonsense. */
function nonceTtlSeconds(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_NONCE_TTL_SECONDS;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(MAX_NONCE_TTL_SECONDS, value) : 0;
}

function evidenceQuery(nonce: Uint8Array): string {
  return `evidence?nonce=${Buffer.from(nonce).toString('hex')}&include_amd=false`;
}

/** An entry of `/e2e/instances` a request could be sent to: with an ML-KEM-768 key and at least one nonce. */
function listedInstance(raw: Record<string, unknown>): ListedInstance | undefined {
  const { instance_id: instanceId, e2e_pubkey: e2ePubkey, config_id: configId, nonces } = raw;
  if (!isText(instanceId) || !HEADER_TEXT.test(instanceId) || !isText(e2ePubkey) || !Array.isArray(nonces)) return undefined;
  const usable = [...new Set(nonces.filter((nonce): nonce is string => isText(nonce) && HEADER_TEXT.test(nonce)))];
  if (usable.length === 0) return undefined;
  try {
    validateChutesE2ePubkey(e2ePubkey);
  } catch {
    return undefined;
  }
  return { instanceId, e2ePubkey, nonces: usable, ...(isText(configId) ? { configId } : {}) };
}
