import { Wallet } from 'ethers';
import WebSocket from 'ws';
import {
  answerCostUsdc,
  attributedPayment,
  type ChannelsDomain,
  inspectRequest,
  type InspectedRequest,
  isChargeablePrice,
  isSealedRequest,
  requestDigest,
  SealedAnswerReader,
  SEALED_SPARK_PROOF,
  verifyUsageReceipt,
  WORKER_CHAT_ROUTE,
  WORKER_REQUEST_TTL_SECONDS,
  redeemableAttribution,
  type ReceiptCounts,
  workerKeyCertificateMessage,
  WorkerPaymentLedger,
  type WorkerLedgerStore,
  type WorkerProofChallenge,
} from '@antseed/node/worker-e2e';
import {
  decodeBody,
  encodeBody,
  MAX_BUFFERED_RESPONSE_BYTES,
  parsePoolFrame,
  sendFrame,
  workerAuthMessage,
  type PoolFrame,
  type RequestFrame,
  type ServicePrice,
  type WelcomeFrame,
  type WorkerFrame,
  type WorkerStats,
} from './protocol.js';
import { parseModelPins } from './model-pins.js';
import type { SealedService } from './sealed-service.js';

const MAX_BACKOFF_MS = 60_000;
const CERTIFICATE_LIFETIME_S = 24 * 60 * 60;
/** Pool checks served an hour, unless told otherwise. */
const DEFAULT_CHECKS_PER_HOUR = 240;
/** How long a request waits for its channel to show on-chain (a fresh reserve can lag the RPC), and how often it looks. */
const DEFAULT_CHANNEL_WAIT_MS = 5_000;
const CHANNEL_POLL_MS = 1_000;
/** Bounds the per-channel caches; past it they start over. */
const MAX_CACHED_CHANNELS = 10_000;
/** The pool pings every 15 s; a connection silent for three of them is dead (sleep, a dropped path). */
const DEFAULT_POOL_SILENCE_MS = 45_000;
/** AntseedChannels.ChannelStatus.Active. */
const CHANNEL_ACTIVE = 1;
/** Clock skew allowed on a buyer request's signed expiry. */
const EXPIRY_SKEW_S = 60;
/** Sealed bytes per response-chunk frame: base64 keeps it well under the pool's 16 MiB WebSocket frame limit. */
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
/** How long the sealed service has to start answering, and then each next chunk. */
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_UPSTREAM_IDLE_MS = 60_000;
/**
 * A channel whose buyer requested a timeout close is read again every
 * DEFAULT_CLOSE_RECHECK_MS for CLOSE_WATCH_MAX_MS, then every
 * CLOSE_RECONCILE_MS until it ends; one a buyer signed this worker payment on
 * that the pool has yet to credit, every CLOSE_RECONCILE_MS, so it is seen
 * ending without another request. Each pass reads at most MAX_CLOSE_READS,
 * those read least recently first.
 */
const DEFAULT_CLOSE_RECHECK_MS = 60_000;
const CLOSE_WATCH_MAX_MS = 24 * 60 * 60_000;
const CLOSE_RECONCILE_MS = 60 * 60_000;
const MAX_CLOSE_READS = 100;

/** Take one of `perHour` slots from `times` (when each was taken, ms), dropping those over an hour old; false when none is left. */
function takeHourlySlot(times: number[], perHour: number): boolean {
  const now = Date.now();
  while (times.length > 0 && now - times[0]! >= 3_600_000) times.shift();
  if (times.length >= perHour) return false;
  times.push(now);
  return true;
}

/** Send sealed answer bytes as response chunks no larger than a frame takes. */
function sendResponseChunks(id: string, bytes: Uint8Array, send: (out: WorkerFrame) => boolean): void {
  for (let at = 0; at < bytes.length; at += MAX_CHUNK_BYTES) {
    send({ t: 'response-chunk', id, data: encodeBody(bytes.subarray(at, at + MAX_CHUNK_BYTES)) });
  }
}

/**
 * The deadline of one upstream call: aborts its `signal` when the request is
 * cancelled, or when the time last armed runs out. `dispose` it when done.
 */
function createUpstreamDeadline(cancel: AbortSignal) {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  cancel.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    signal: controller.signal,
    abort,
    arm(ms: number): void {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; abort(); }, ms);
    },
    didTimeOut: (): boolean => timedOut,
    dispose(): void {
      clearTimeout(timer);
      cancel.removeEventListener('abort', abort);
    },
  };
}

/** Whether `hostname` (as URL parses it) is this machine: localhost, 127.0.0.0/8 or ::1. */
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * The pool's WebSocket URL, checked: `wss://`, or `ws://` only to a pool on
 * this machine. Sealing hides prompts and answers, not the control frames
 * (`delivered`, `cancel`, prices, earnings) the worker records what it is owed
 * by, so a pool on another machine must be reached over TLS.
 */
export function poolSocketUrl(poolUrl: string): string {
  const url = new URL(poolUrl);
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error(`The pool URL must be wss:// (or ws:// on this machine), not ${url.protocol}`);
  if (url.protocol === 'ws:' && !isLoopbackHost(url.hostname)) {
    throw new Error(`The pool URL must use wss:// unless the pool is on this machine (localhost, 127.0.0.1 or [::1]), not ${url.origin}`);
  }
  return url.toString();
}

/** A channel verified on-chain: its reserve, which bounds what the buyer's payments can redeem. */
export interface VerifiedChannel {
  deposit: bigint;
}

/**
 * Whether `channel` on-chain belongs to `buyer` and to the pool's `seller`:
 * its facts when it does (`true` when they are unknown, as in tests: then no
 * payment on it verifies, since nothing bounds it by the reserve), false
 * when it does not, `'closed'` when it did but pays for nothing more,
 * `'closing'` when its buyer requested a timeout close (it pays for nothing
 * more either, but its seller has yet to close it), `null` = not on-chain (yet).
 */
export type ChannelVerifier = (channel: string, buyer: string, seller: string) => Promise<VerifiedChannel | boolean | 'closed' | 'closing' | null>;

/**
 * What a pool contract settled on a channel (`settled`), credited a worker
 * there (`credited`) and holds for the channel settled but unattributed
 * (`held`, channel units; 0 when absent), read at one block; null when the
 * pool is no contract (a seller paying workers from its own address);
 * 'other-channels' when the pool's registry names another Channels contract
 * than the one the worker verifies payments for, so its figures are not this
 * channel's.
 */
export type PoolCreditReader = (pool: string, channel: string, worker: string) => Promise<{ settled: bigint; credited: bigint; held?: bigint; heldReleaseAt?: bigint } | null | 'other-channels'>;

/**
 * What a pool address holds on-chain: a genuine AntseedColonyPool (`verified`),
 * no contract (a seller paying workers from its own address), or a contract
 * that isn't one (`unverified`, with its runtime code hash).
 */
export type PoolCode = { kind: 'verified' } | { kind: 'no-contract' } | { kind: 'unverified'; hash: string };
export type PoolCodeReader = (pool: string) => Promise<PoolCode>;

/**
 * What to log once a channel this worker served ended and the pool credited
 * it `credited` of the `trusted` its buyer's payments attributed to it; null
 * when nothing is short. From what the channel still holds unattributed
 * (`held`) the pool's seller can still pay the worker (`attributeHeld`, which
 * only the pool's operators may submit) until someone releases it to the
 * pool's remainder recipient. `heldReleaseAt` (unix seconds; 0 while no
 * release was started) is when anyone may: it makes the rest releasable, and
 * moves nothing by itself.
 */
export function closedChannelNote(
  channel: string,
  trusted: bigint,
  credit: { credited: bigint; held?: bigint; heldReleaseAt?: bigint },
  nowMs: number = Date.now(),
): string | null {
  if (credit.credited >= trusted) return null;
  const unpaid = `channel ${channel.slice(0, 18)}… closed with ${trusted - credit.credited} of the ${trusted} USDC units the buyer signed to this worker unpaid`;
  if ((credit.held ?? 0n) === 0n) return `${unpaid}: the pool settled an older payment, and holds nothing more on the channel to pay it from`;
  const releaseAt = credit.heldReleaseAt ?? 0n;
  const release = releaseAt === 0n
    ? 'which a first release call allows after a 7-day wait'
    : Number(releaseAt) * 1000 <= nowMs
      ? 'which anyone may do now'
      : `which anyone may do from ${new Date(Number(releaseAt) * 1000).toISOString()}`;
  return `${unpaid}: the pool still holds unattributed proceeds on it, from which the pool's seller can still pay this worker until someone releases them to the pool's remainder recipient, ${release} (a worker cannot claim them itself)`;
}

/** A channel check's outcome: verified (with its reserve, when known), refused, or not on-chain within the wait. */
type ChannelVerdict = { deposit: bigint | null } | false | null;

/** channelVerdict's answer when the worker has no verifier: buyer requests are refused. */
const UNVERIFIABLE = Symbol('unverifiable');

/**
 * A ChannelVerifier over `readChannel`, which must read the channel from the
 * worker's trusted Channels contract (from its chain config), never from a
 * contract the pool names: a pool could otherwise answer with a contract of
 * its own that vouches for any channel.
 */
export function trustedChannelVerifier(
  readChannel: (channel: string) => Promise<{ buyer: string; seller: string; status: number; deposit: bigint; closeRequestedAt: bigint }>,
): ChannelVerifier {
  return async (channel, buyer, seller) => {
    const session = await readChannel(channel);
    if (/^0x0+$/.test(session.buyer)) return null; // not visible yet
    const belongs = session.buyer.toLowerCase() === buyer.toLowerCase() && session.seller.toLowerCase() === seller.toLowerCase();
    if (!belongs) return false;
    // A settled or timed-out channel keeps its buyer and seller but pays for nothing more. Nor
    // does one whose buyer requested a timeout close: it stays Active, yet the buyer can withdraw
    // its deposit once the grace period ends, and a close request is never withdrawn.
    if (session.status !== CHANNEL_ACTIVE) return 'closed';
    return BigInt(session.closeRequestedAt) === 0n ? { deposit: BigInt(session.deposit) } : 'closing';
  };
}

export interface PoolWorkerOptions {
  /** Pool WebSocket URL, e.g. wss://pool.example.com. */
  poolUrl: string;
  /**
   * The sealed inference service that holds the decryption key and serves the
   * requests: the worker certifies the service's key, passes on the proof that
   * its machine is locked, and relays ciphertext it cannot read. What an answer
   * is owed comes from the usage receipt the service signs.
   */
  sealedService: SealedService;
  /** Services to announce; the sealed service picks its own model. */
  services: string[];
  /**
   * Called before the worker decides whether it is paused, so a schedule can
   * pause it first: its own timer may lag a clock that was changed.
   */
  refreshSchedule?: () => void;
  /** Worker identity and payout address. */
  privateKey: string;
  /**
   * Service → the model it runs, `repo@revision` with a pinned revision, reported to the pool (a pool
   * that pins a service's model refuses it from a worker reporting another).
   */
  models?: Record<string, string>;
  /**
   * Checks on-chain that a request's channel is an active channel of its buyer
   * with this pool. Without it the worker refuses every paid buyer request
   * (free ones need none): a signature alone proves a key, not a payment.
   */
  channelVerifier?: ChannelVerifier;
  /** How long a request waits for its channel to be verified before it is refused (default 5 s). */
  channelWaitMs?: number;
  /**
   * The Channels deployment the channel verifier reads: buyers' SpendingAuths
   * are signed for it. Without it no payment verifies, so each channel gets
   * only the answers a buyer may run ahead of payment (MAX_UNPAID_ANSWERS).
   */
  channelsDomain?: ChannelsDomain;
  /** Keeps the payment ledger between runs, so a restart never lets earlier payments pay for new answers. */
  ledgerStore?: WorkerLedgerStore;
  /** The clock cut-off answers age out on (ms; tests). */
  now?: () => number;
  /**
   * Reads what the pool contract (`pool`, the channel's seller) settled on a
   * channel and credited this worker there. With it, a buyer whose settled
   * payments credit this worker less than it signed is refused.
   */
  poolCredit?: PoolCreditReader;
  /**
   * Reads what the pool's address holds, to say whether it is a genuine
   * AntseedColonyPool. The worker serves either way, but only a genuine one's
   * credit (`poolCredit`) counts: under any other contract, or before the check
   * completes, a payment the contract reports pays for none of its answers.
   */
  poolCode?: PoolCodeReader;
  /**
   * How often a channel whose buyer requested a timeout close is read again
   * (default 60 s); after a day, once an hour, until it ends. Channels with
   * signed payment the pool has yet to credit are read once an hour.
   */
  closeRecheckMs?: number;
  /** How long the pool may send nothing (not even a ping) before the worker reconnects (default 45 s). */
  poolSilenceMs?: number;
  /** How long the sealed service has to start answering (default 5 min), and then to send each next chunk (default 60 s). */
  upstreamTimeoutMs?: number;
  upstreamIdleMs?: number;
  maxConcurrency?: number;
  checksPerHour?: number;
  /**
   * Serve the free requests of a pool that prices a model at zero (default
   * true): in full, for nothing. The pool sets its prices, and announces the
   * same ones to buyers, so only a free pool sends them. The hello tells the
   * pool, which then never routes its free services to a worker that refuses them.
   */
  serveFree?: boolean;
  /**
   * Accepts paid, channel-bound buyer requests (default true). A worker
   * started without a channel verifier already refuses one of those on its
   * own; this additionally tells the pool so, which then never routes a
   * paid service to a worker that would only refuse it.
   */
  servePaid?: boolean;
  /** Most free requests served an hour (default: no cap). */
  freePerHour?: number;
  agent?: string;
  log?: (line: string) => void;
}

/** Parse `--models`: `service=repo@revision,…`, each for a service the worker serves. */
export function parseWorkerModels(raw: string | undefined, services: readonly string[]): Record<string, string> {
  return Object.fromEntries(parseModelPins(raw, services, '--models', '--services'));
}

/**
 * Ask a pool for a worker's earnings on a connection of its own, which never
 * joins the pool, so a worker serving under the same key keeps its connection.
 */
export function queryWorkerStats(poolUrl: string, privateKey: string, timeoutMs = 10_000): Promise<WorkerStats> {
  const wallet = new Wallet(privateKey);
  const ws = new WebSocket(poolSocketUrl(poolUrl));
  return new Promise<WorkerStats>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Pool did not answer the stats request')), timeoutMs);
    const done = (err: Error | null, stats?: WorkerStats): void => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(stats!);
    };
    ws.on('message', (data, isBinary) => {
      const frame = isBinary ? null : parsePoolFrame(data.toString());
      if (frame?.t === 'challenge') {
        wallet.signMessage(workerAuthMessage(frame.pool, frame.nonce)).then(
          (signature) => ws.send(JSON.stringify({ t: 'stats-hello', address: wallet.address, signature })),
          (err: unknown) => done(err as Error),
        );
      } else if (frame?.t === 'stats') {
        done(null, frame.stats);
      } else if (frame?.t === 'error') {
        done(new Error(frame.message));
      }
    });
    ws.on('error', (err) => done(err));
    ws.on('close', () => done(new Error('Pool closed the connection before sending stats')));
  }).finally(() => ws.close());
}

/** Why `drainActiveWork` aborted a request. */
const SCHEDULED_DRAIN = 'scheduled drain';

/**
 * Reference worker: keeps a connection to a pool open and relays its encrypted
 * requests to a sealed inference service. Neither the pool nor this worker sees
 * prompts or answers.
 */
export class PoolWorker {
  private readonly wallet: Wallet;
  private ws: WebSocket | null = null;
  /** The sealed service's key as certified on the current connection (hex), and its receipt-signing key. */
  private sealedKey = '';
  private signingKey = '';
  private readonly active = new Map<string, AbortController>();
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1_000;
  /** The next rejoin for a pool check the sealed service never answered, and how long it waits. */
  private stalledCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private stalledCheckMs = 1_000;
  /** Services whose pool check the sealed service has answered, while offered on the current connection. */
  private readonly sealedPassed = new Set<string>();
  private paused = false;
  /** Whether the current connection's hello went out paused, so offering nothing. */
  private helloPaused = false;
  private welcome: WelcomeFrame | null = null;
  private seller: string | null = null;
  private readonly checkTimes: number[] = [];
  private readonly freeTimes: number[] = [];
  /** Verified: `seller|channel` → the buyer the chain says owns it (a channel's buyer never changes). */
  private readonly channelOwners = new Map<string, string>();
  /** Refused: `channel|buyer` pairs the chain shows are not that buyer's channel with this pool. */
  private readonly refusedChannels = new Set<string>();
  /** Pending: one lookup per `channel|buyer`, shared by the requests waiting on it. */
  private readonly verifying = new Map<string, Promise<ChannelVerdict>>();
  /** What each channel's buyer owes this worker for its answers, and has paid. */
  private readonly payments: WorkerPaymentLedger;
  /** Served buyer requests: binding hash → its signed expiry, kept until then so a replay is refused. */
  private readonly served = new Map<string, number>();
  /** The pool address whose code was checked (or is being checked), what it holds, and the check (null when it failed). */
  private codeCheckedPool: string | null = null;
  private poolCodeState: PoolCode | null = null;
  private codeCheck: Promise<PoolCode | null> | null = null;
  /**
   * Answers sent whole and waiting on the pool's word that the buyer took them
   * (`delivered`) or not (`cancel`, or the connection closing): dispatch ID →
   * the connection it came in on and how to settle it.
   */
  private readonly undelivered = new Map<string, { ws: WebSocket | null; settle: (delivered: boolean) => void }>();
  /**
   * Reads closing channels (WorkerPaymentLedger.closingChannels) until they end, and open ones with
   * uncredited payment (openChannels) for their end; null while there are none.
   */
  private closeTimer: ReturnType<typeof setInterval> | null = null;
  /** Channels being read or checked now. */
  private readonly closeReads = new Set<string>();
  /** Closing channels saved under another Channels contract than this worker's, already reported. */
  private readonly otherChannelsCloses = new Set<string>();
  /** When each watched channel was last read (ms). */
  private readonly lastCloseRead = new Map<string, number>();
  private readonly poolUrl: string;

  constructor(private readonly opts: PoolWorkerOptions) {
    if (!opts.sealedService) throw new Error('A worker serves only through a sealed service: a pool admits none that cannot prove its machine is locked');
    this.poolUrl = poolSocketUrl(opts.poolUrl);
    this.wallet = new Wallet(opts.privateKey);
    this.payments = new WorkerPaymentLedger(opts.ledgerStore, opts.now);
  }

  get address(): string {
    return this.wallet.address;
  }

  /** The services the pool accepted from the hello: those offered later get no acknowledgment. */
  get acceptedServices(): string[] {
    return this.welcome?.accepted ?? [];
  }

  /** What the pool's address holds on-chain; null until it was read. */
  get poolCode(): PoolCode | null {
    return this.poolCodeState;
  }

  start(): void {
    this.stopped = false;
    // Channels whose close was pending when it last stopped are still read until they end.
    this.watchClosing();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.cancelStalledCheckRejoin();
    this.cancelActiveWork();
    if (this.closeTimer) clearInterval(this.closeTimer);
    this.closeTimer = null;
    this.ws?.close(1000, 'worker stopping');
  }

  /** Stop taking new requests (owner is using the machine) without leaving the pool. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    this.sendServices();
  }

  private isPaused(): boolean {
    this.opts.refreshSchedule?.();
    return this.paused;
  }

  private sendServices(): void {
    const services = this.offeredServices();
    // The pool checks a withdrawn service again when it is offered again.
    for (const service of this.sealedPassed) if (!services.includes(service)) this.sealedPassed.delete(service);
    this.send({ t: 'services', services, ...this.modelsField() });
  }

  /**
   * Services to announce right now: every configured one, unless paused (none) or ram-only.
   * A ram-only worker (`servePaid === false`) never relies on the pool to keep paid work off
   * it: an older pool that does not yet understand `servePaid` ignores the hello field
   * entirely and would route paid work anyway, which this worker would then only refuse. It
   * offers nothing until its own welcome tells it which of its services the pool prices at
   * zero (`isFree`, false for every service without one), then offers only those; an unexpected reconnect clears `welcome` (see the
   * `close` handler below), so it goes back to offering nothing until the new one arrives,
   * rather than briefly reusing stale pricing from before.
   */
  private offeredServices(): string[] {
    return this.paused ? [] : this.eligibleServices();
  }

  /** The configured services this worker offers when not paused: all of them, or if ram-only those priced free. */
  private eligibleServices(): string[] {
    const all = this.opts.services;
    return this.opts.servePaid !== false ? all : all.filter((service) => this.isFree(service));
  }

  /**
   * Abort every request in flight because the schedule says so, not the buyer:
   * a paid answer cut off this way is neither owed nor counted against its
   * channel (MAX_INTERRUPTED_ANSWERS).
   */
  drainActiveWork(): void {
    for (const controller of this.active.values()) controller.abort(SCHEDULED_DRAIN);
  }

  /**
   * Abort every request in flight right now, the same way the pool's own
   * per-request `cancel` already does. Shared by every place that needs this
   * on its own, with no other side effect: `stop()` (which leaves the pool and
   * refuses new work too, separately) and a dropped pool
   * connection (whose in-flight requests can never reach it either way).
   */
  cancelActiveWork(): void {
    for (const controller of this.active.values()) controller.abort();
  }

  private connect(): void {
    this.reconnectTimer = null;
    if (this.stopped) return;
    const ws = new WebSocket(this.poolUrl, { maxPayload: 16 * 1024 * 1024 });
    this.ws = ws;
    // A pool that vanished without closing would otherwise hold this worker forever.
    const silenceMs = this.opts.poolSilenceMs ?? DEFAULT_POOL_SILENCE_MS;
    let heardAt = Date.now();
    const heard = (): void => { heardAt = Date.now(); };
    const watchdog = setInterval(() => {
      if (Date.now() - heardAt < silenceMs) return;
      this.log(`the pool sent nothing for ${Math.round(silenceMs / 1000)}s; reconnecting`);
      ws.terminate();
    }, Math.max(100, Math.floor(silenceMs / 3)));
    watchdog.unref();
    ws.on('ping', heard);
    ws.on('open', heard);
    ws.on('message', (data, isBinary) => {
      heard();
      if (isBinary || this.stopped) return;
      const frame = parsePoolFrame(data.toString());
      if (frame) this.handle(frame).catch((err: unknown) => this.log(`could not handle ${frame.t}: ${err instanceof Error ? err.message : String(err)}`));
    });
    ws.on('open', () => this.log(`connected to ${this.opts.poolUrl}`));
    ws.on('close', (code, reason) => {
      clearInterval(watchdog);
      this.welcome = null;
      this.sealedPassed.clear();
      // Requests release their slots as they unwind; their answers can't reach the next connection.
      this.cancelStalledCheckRejoin();
      this.cancelActiveWork();
      // Nor can the pool say any more whether the buyer took an answer it holds: cut off, not owed.
      for (const [id, pending] of this.undelivered) if (pending.ws === ws) this.settleDelivery(id, false);
      if (this.stopped) return;
      this.log(`disconnected (${code}${reason.length ? ` ${reason.toString()}` : ''}); retrying in ${Math.round(this.backoffMs / 1000)}s`);
      this.reconnectTimer = setTimeout(() => this.connect(), this.backoffMs);
      this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    });
    ws.on('error', (err) => this.log(`connection error: ${err.message}`));
  }

  private async handle(frame: PoolFrame): Promise<void> {
    const service = this.opts.sealedService;
    switch (frame.t) {
      case 'challenge': {
        this.seller = frame.seller;
        void this.checkPoolCode(frame.seller);
        const ws = this.ws;
        let key: string;
        let signingKey: string;
        let identity: Record<string, string>;
        try {
          // Read anew for each connection: a rebooted service has other keys.
          const answer = await service.key();
          if (!answer.serving) throw new Error('it is not serving yet');
          ({ key, signingKey } = answer);
          identity = await service.identity();
        } catch (err) {
          // Retried by the reconnect, with its backoff.
          this.log(`could not get the sealed service's key and identity: ${err instanceof Error ? err.message : String(err)}`);
          ws?.terminate();
          return;
        }
        if (ws !== this.ws) return;
        this.sealedKey = key;
        this.signingKey = signingKey;
        const expires = Math.floor(Date.now() / 1000) + CERTIFICATE_LIFETIME_S;
        const [signature, certificate] = await Promise.all([
          this.wallet.signMessage(workerAuthMessage(frame.pool, frame.nonce)),
          this.wallet.signMessage(workerKeyCertificateMessage(frame.seller, key, expires)),
        ]);
        this.helloPaused = this.paused;
        this.send({
          t: 'hello',
          address: this.wallet.address,
          signature,
          services: this.offeredServices(),
          maxConcurrency: this.opts.maxConcurrency ?? 1,
          serveFree: this.opts.serveFree !== false,
          servePaid: this.opts.servePaid !== false,
          encryption: { key, expires, certificate },
          proof: { type: SEALED_SPARK_PROOF, identity },
          agent: this.opts.agent ?? 'antseed-pool-worker/0.1.0',
          ...this.modelsField(),
        });
        return;
      }
      case 'prove':
        await this.prove(frame.id, frame.challenge, this.ws);
        return;
      case 'welcome':
        this.welcome = frame;
        this.backoffMs = 1_000;
        // A ram-only worker's hello offered nothing (pricing was still unknown): now that this
        // welcome says which configured services the pool actually prices at zero, offer those,
        // rather than trust an older pool (one that ignores `servePaid` and already answered
        // `accepted` for all of them regardless) to have kept paid work off it.
        if (this.opts.servePaid === false) this.sendServices();
        this.log(`joined pool as ${frame.workerId}: ${this.joinSummary(frame)}${frame.rejected.length ? ` (not routed: ${frame.rejected.join(', ')})` : ''}, ${frame.workerShareBps / 100}% share`);
        return;
      case 'request':
        await this.serve(frame, this.ws);
        return;
      case 'cancel':
        this.active.get(frame.id)?.abort();
        this.settleDelivery(frame.id, false);
        return;
      case 'delivered':
        this.settleDelivery(frame.id, true);
        return;
      case 'error':
        this.log(`pool error: ${frame.message}`);
        return;
    }
  }

  /**
   * What to log about services on joining. A hello that offered none (paused or
   * ram-only) has nothing accepted, and the pool does not acknowledge the offer
   * that follows, so say what will be offered rather than "serving nothing".
   */
  private joinSummary(welcome: WelcomeFrame): string {
    if (welcome.accepted.length > 0) return `serving ${welcome.accepted.join(', ')}`;
    const ramOnly = this.opts.servePaid === false;
    const later = this.eligibleServices();
    if (welcome.rejected.length > 0 || later.length === 0 || !(ramOnly || this.helloPaused)) return 'serving nothing';
    return `offering ${ramOnly ? 'free ' : ''}${later.join(', ')}${this.paused ? ' once unpaused' : ''}`;
  }

  /** Pass a challenge (the pool's, or a buyer's it relays) to the sealed service and its evidence back, unread. */
  private async prove(id: string, challenge: WorkerProofChallenge, ws: WebSocket | null): Promise<void> {
    let evidence: Record<string, unknown> | undefined;
    try {
      evidence = await this.opts.sealedService.attest({ nonce: challenge['nonce'] ?? '', credential: challenge['credential'] ?? '' });
    } catch (err) {
      this.log(`the sealed service gave no evidence: ${err instanceof Error ? err.message : String(err)}`);
    }
    sendFrame(ws, { t: 'proof', id, ...(evidence ? { evidence } : {}) });
  }

  private modelsField(): { models?: Record<string, string> } {
    return this.opts.models && Object.keys(this.opts.models).length > 0 ? { models: this.opts.models } : {};
  }

  /** How long the sealed service has to start answering, then between chunks. */
  private get upstreamDeadlineMs(): { start: number; idle: number } {
    return { start: this.opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS, idle: this.opts.upstreamIdleMs ?? DEFAULT_UPSTREAM_IDLE_MS };
  }

  /** Room for one more pool check this hour. */
  private allowCheck(): boolean {
    return takeHourlySlot(this.checkTimes, this.opts.checksPerHour ?? DEFAULT_CHECKS_PER_HOUR);
  }

  /**
   * Whether the pool's price for `model` is free: declared, and zero for
   * input, output and cached input. A model it declared no price for is not.
   */
  private isFree(model: string): boolean {
    const price = this.welcome?.prices?.[model];
    return price !== undefined && !isChargeablePrice(price);
  }

  /**
   * Whether `channel` is `buyer`'s channel with this pool: true (verified),
   * false (refused) or null (not on-chain within the wait). Only a verified
   * channel gets full requests, so a pool cannot buy real work by signing
   * bindings to channels that do not exist. Lookups are shared by concurrent
   * requests. Every request reads the channel again, so one closed since its
   * last request gets no more work; to keep that to one RPC read a request,
   * requests that arrive while a lookup runs share it, a refusal is cached (a
   * closed channel never reopens), and a channel proven to be another buyer's
   * refuses that buyer without a read. An unknown channel is looked up again
   * by the next request.
   */
  private channelVerdict(channel: string, buyer: string): Promise<ChannelVerdict> | ChannelVerdict | typeof UNVERIFIABLE {
    const verifier = this.opts.channelVerifier;
    if (!verifier) return UNVERIFIABLE;
    if (!this.seller) return null;
    buyer = buyer.toLowerCase();
    const seller = this.seller.toLowerCase();
    const key = `${seller}|${channel}|${buyer}`;
    if (this.refusedChannels.has(key)) return false;
    // A channel's buyer never changes: one proven to be another buyer's never serves this one.
    const owner = this.channelOwners.get(`${seller}|${channel}`);
    if (owner !== undefined && owner !== buyer) return false;
    let pending = this.verifying.get(key);
    if (!pending) {
      pending = this.lookUpChannel(verifier, channel, buyer, seller).finally(() => this.verifying.delete(key));
      this.verifying.set(key, pending);
    }
    return pending;
  }

  private async lookUpChannel(verifier: ChannelVerifier, channel: string, buyer: string, seller: string): Promise<ChannelVerdict> {
    const deadline = Date.now() + (this.opts.channelWaitMs ?? DEFAULT_CHANNEL_WAIT_MS);
    for (;;) {
      const remaining = deadline - Date.now();
      const result = await withTimeout(verifier(channel, buyer, seller), Math.max(remaining, 1)).catch(() => null);
      if (result === true || (typeof result === 'object' && result !== null)) {
        if (this.channelOwners.size >= MAX_CACHED_CHANNELS) this.channelOwners.clear();
        this.channelOwners.set(`${seller}|${channel}`, buyer);
        return { deposit: result === true ? null : result.deposit };
      }
      if (result === 'closed' || result === 'closing') this.watchClose(channel, buyer, seller, result === 'closed');
      if (result === false || result === 'closed' || result === 'closing') {
        if (this.refusedChannels.size >= MAX_CACHED_CHANNELS) this.refusedChannels.clear();
        this.refusedChannels.add(`${seller}|${channel}|${buyer}`);
        this.log(`channel ${channel.slice(0, 18)}… is not an active channel of buyer ${buyer} with this pool; refusing it`);
        return false;
      }
      if (Date.now() + CHANNEL_POLL_MS >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, CHANNEL_POLL_MS));
    }
  }

  /**
   * Read once per pool address (a contract's code doesn't change) whether it
   * is a genuine AntseedColonyPool, and say so when it isn't. A failed read
   * is tried again by the next request that needs it, or the next connection.
   */
  private checkPoolCode(pool: string): Promise<PoolCode | null> {
    const read = this.opts.poolCode;
    if (!read) return Promise.resolve(null);
    const key = pool.toLowerCase();
    if (this.codeCheckedPool === key && this.codeCheck) return this.codeCheck;
    this.codeCheckedPool = key;
    this.poolCodeState = null;
    this.codeCheck = this.readPoolCode(pool, read);
    return this.codeCheck;
  }

  private async readPoolCode(pool: string, read: PoolCodeReader): Promise<PoolCode | null> {
    const key = pool.toLowerCase();
    try {
      const code = await read(pool);
      if (this.codeCheckedPool !== key) return code;
      if (code.kind === 'unverified') {
        this.log(`unverified pool: the contract at ${pool} (code hash ${code.hash}) isn't a known Antseed Colony pool, so what it reports this worker earned may not be paid, and no payment it reports pays for this worker's answers`);
      } else if (code.kind === 'no-contract') {
        this.log(`pool ${pool} has no pool contract: the seller pays from its own address, backed only by the buyers' signed payments`);
      }
      this.poolCodeState = code;
      return code;
    } catch (err) {
      if (this.codeCheckedPool === key) this.codeCheck = null;
      this.log(`could not read the pool contract at ${pool}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** Settle answer `id` once the pool says whether its buyer took it; nothing when none waits. */
  private settleDelivery(id: string, delivered: boolean): void {
    const pending = this.undelivered.get(id);
    if (!pending) return;
    this.undelivered.delete(id);
    try {
      pending.settle(delivered);
    } catch (err) {
      // Kept in memory and saved with the next change; paid requests are refused until the ledger saves (admission saves first).
      this.log(`could not save the payment ledger: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * `channel`'s buyer requested a timeout close, or it ended (`ended`): it
   * serves nothing more, but its account, with the most the buyer signed to
   * this worker there, stays (saved with the ledger) until the channel has
   * ended and the pool's final credit there was checked against it. A channel
   * this worker has no account on has nothing to check.
   */
  private watchClose(channel: string, buyer: string, seller: string, ended: boolean): void {
    if (!this.payments.closing(channel, { buyer, seller, channels: this.channelsAddress() })) return;
    if (ended) void this.finishClose(channel, seller);
    this.watchClosing();
  }

  /** The Channels contract this worker verifies channels and reads credit on (lowercase), null without one. */
  private channelsAddress(): string | null {
    return this.opts.channelsDomain?.channelsAddress.toLowerCase() ?? null;
  }

  /** Read the ledger's closing and open paid channels every `closeRecheckMs` while there are any (none without a verifier). */
  private watchClosing(): void {
    if (this.closeTimer || this.stopped || !this.opts.channelVerifier) return;
    if (this.payments.closingChannels().length === 0 && this.payments.openChannels().length === 0) return;
    this.closeTimer = setInterval(() => this.readClosing(), this.opts.closeRecheckMs ?? DEFAULT_CLOSE_RECHECK_MS);
    this.closeTimer.unref();
  }

  /**
   * One pass over the watched channels. A closing one is due every pass for
   * CLOSE_WATCH_MAX_MS after its close was seen, then every CLOSE_RECONCILE_MS,
   * however long it takes to end; a channel is never forgotten before that.
   * An open one whose buyer signed this worker payment the pool has yet to
   * credit is due every CLOSE_RECONCILE_MS: the pool can close it after its
   * last request, with an older payment, and no request would show that.
   * Past MAX_CLOSE_READS due, those read least recently go first.
   * One saved under another Channels contract than this worker's (a restart
   * with another --channels-address) is kept unread: its end and final credit
   * can only be read on its own contract.
   */
  private readClosing(): void {
    const closing = this.payments.closingChannels();
    const open = this.payments.openChannels();
    if (closing.length === 0 && open.length === 0 && this.closeTimer) {
      clearInterval(this.closeTimer);
      this.closeTimer = null;
      return;
    }
    const now = this.clock();
    const channels = this.channelsAddress();
    const due: Array<{ channel: string; buyer: string; seller: string }> = [];
    for (const close of closing) {
      if (close.channels !== null && close.channels !== channels) {
        if (!this.otherChannelsCloses.has(close.channel)) {
          this.otherChannelsCloses.add(close.channel);
          this.log(`channel ${close.channel.slice(0, 18)}… closed under Channels contract ${close.channels}, not ${channels ?? 'none'} that this worker reads; its account is kept until the worker runs with that contract again`);
        }
        continue;
      }
      if (this.closeReads.has(close.channel)) continue;
      const last = this.lastCloseRead.get(close.channel);
      if (last !== undefined && now - close.since >= CLOSE_WATCH_MAX_MS && now - last < CLOSE_RECONCILE_MS) continue;
      due.push(close);
    }
    for (const account of open) {
      if (account.channels !== null && account.channels !== channels) continue;
      if (this.closeReads.has(account.channel)) continue;
      const last = this.lastCloseRead.get(account.channel);
      if (last !== undefined && now - last < CLOSE_RECONCILE_MS) continue;
      due.push(account);
    }
    // Forget when channels the ledger no longer watches (forgotten, credited, or evicted) were read.
    const watched = new Set([...closing, ...open].map(({ channel }) => channel));
    for (const channel of this.lastCloseRead.keys()) if (!watched.has(channel)) this.lastCloseRead.delete(channel);
    // Least recently read first (never read first of all, closing before open, oldest close first), so
    // channels past the per-pass limit take their turn instead of the same ones being read every pass.
    due.sort((a, b) => (this.lastCloseRead.get(a.channel) ?? -Infinity) - (this.lastCloseRead.get(b.channel) ?? -Infinity));
    for (const close of due.slice(0, MAX_CLOSE_READS)) {
      this.lastCloseRead.set(close.channel, now);
      void this.readClose(close.channel, close.buyer, close.seller);
    }
  }

  private async readClose(channel: string, buyer: string, seller: string): Promise<void> {
    this.closeReads.add(channel);
    let result: Awaited<ReturnType<ChannelVerifier>> = null;
    try {
      result = await withTimeout(this.opts.channelVerifier!(channel, buyer, seller), this.opts.channelWaitMs ?? DEFAULT_CHANNEL_WAIT_MS);
    } catch {
      // Read again by a later pass.
    } finally {
      this.closeReads.delete(channel);
    }
    // An open channel seen closing is kept from now on as one (and one that ended is checked now).
    if (result === 'closed' || result === 'closing') this.watchClose(channel, buyer, seller, result === 'closed');
  }

  /**
   * A closing channel ended: check what the pool finally credited this worker
   * there, then forget its account (no old payment can be replayed on it). When
   * the credit can't be read the account stays, read again by the next pass.
   */
  private async finishClose(channel: string, seller: string): Promise<void> {
    if (this.closeReads.has(channel)) return;
    this.closeReads.add(channel);
    try {
      const trusted = this.payments.trusted(channel);
      if (trusted > 0n && !(await this.checkClosedChannel(channel, trusted, seller))) return;
      this.payments.forget(channel);
      this.lastCloseRead.delete(channel);
    } finally {
      this.closeReads.delete(channel);
    }
  }

  private clock(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * A channel this worker served on closed: compare what the pool credited it
   * there with the most the buyer's payments attributed to it (`trusted`). An
   * honest pool settles an auth that pays at least that, so a shortfall means
   * it settled an older payment and closed without the newer one. The pool's
   * seller can still pay it from what the channel holds until that is
   * released (closedChannelNote); this worker sends no transaction.
   * Returns whether the check ran (false when the credit could not be read).
   */
  private async checkClosedChannel(channel: string, trusted: bigint, pool: string): Promise<boolean> {
    const read = this.opts.poolCredit;
    if (!read) return true;
    try {
      const credit = await withTimeout(read(pool, channel, this.wallet.address), this.opts.channelWaitMs ?? DEFAULT_CHANNEL_WAIT_MS);
      const note = credit && credit !== 'other-channels' ? closedChannelNote(channel, trusted, credit, this.clock()) : null;
      if (note) this.log(note);
      return true;
    } catch (err) {
      this.log(`could not read what the pool credited this worker on closed channel ${channel.slice(0, 18)}…: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Admit a buyer's signed request once, before its expiry; the pool can't replay it under another dispatch ID. */
  private claimOnce(binding: string, expires: number): void {
    const now = Math.floor(Date.now() / 1000);
    if (expires < now) throw new Error('Request has expired');
    if (expires > now + WORKER_REQUEST_TTL_SECONDS + EXPIRY_SKEW_S) throw new Error('Request expiry is too far ahead');
    if (this.served.has(binding)) throw new Error('Request was already served');
    for (const [key, until] of this.served) if (until < now) this.served.delete(key);
    this.served.set(binding, expires);
  }

  /**
   * Serve one request on the connection it arrived on. Its slot is taken
   * before any waiting (channel check, model), so the pool can never run
   * more than `maxConcurrency` at once, and it is cancellable throughout.
   */
  private async serve(frame: RequestFrame, ws: WebSocket | null): Promise<void> {
    const send = (out: WorkerFrame): boolean => sendFrame(ws, out);
    const fail = (message: string): void => { send({ t: 'response-error', id: frame.id, message }); };
    // Reserved until its answer's delivery is decided too: a reused ID would take over that decision.
    if (this.active.has(frame.id) || this.undelivered.has(frame.id)) {
      fail('Duplicate request id');
      return;
    }
    if (this.active.size >= (this.opts.maxConcurrency ?? 1)) {
      fail('Worker is at capacity');
      return;
    }
    const controller = new AbortController();
    this.active.set(frame.id, controller);
    try {
      await this.run(frame, controller.signal, send, ws);
    } catch (err) {
      fail(controller.signal.aborted ? 'cancelled' : err instanceof Error ? err.message : String(err));
    } finally {
      if (this.active.get(frame.id) === controller) this.active.delete(frame.id);
    }
  }

  private async run(frame: RequestFrame, signal: AbortSignal, send: (out: WorkerFrame) => boolean, ws: WebSocket | null): Promise<void> {
    // The worker serves one route, and the request AAD binds it: nothing else is even decrypted.
    if (frame.method !== WORKER_CHAT_ROUTE.method || frame.path !== WORKER_CHAT_ROUTE.path) throw new Error('Unsupported route');
    const sealedBody = decodeBody(frame.body);
    if (!isSealedRequest(sealedBody)) throw new Error('Refusing an unencrypted request');
    let inspected: InspectedRequest;
    try {
      inspected = inspectRequest(sealedBody, this.wallet.address);
    } catch {
      throw new Error('Request could not be decrypted for this worker');
    }
    // A buyer's request is admitted on its clear binding before it is decrypted, so a refused one is never read.
    // Only the pool's own frames are checks: a buyer's request without a binding to a channel is refused, so
    // buyer traffic can't use up the allowance the pool's health probes and join checks run on.
    const zeroChannel = inspected.binding !== null && /^0x0+$/.test(inspected.binding.channel);
    const bound = inspected.binding && !zeroChannel ? inspected.binding : null;
    if (frame.check && inspected.binding) throw new Error('A pool check carries no buyer binding');
    // Free: signed by its buyer, bound to the zero channel, for a model the pool prices at zero. Served in
    // full and owed nothing, so it stays out of the payment ledger: every free request shares the zero channel.
    const free = !frame.check && zeroChannel && this.isFree(inspected.model) ? inspected.binding : null;
    if (!frame.check && !bound && !free) {
      throw new Error(zeroChannel
        ? `The pool prices ${inspected.model} above zero: buyer requests must be bound to a payment channel`
        : 'Buyer requests must be signed by the buyer and bound to a payment channel');
    }
    // Buyer's request or pool's check: a paused worker (or one outside its compute window) starts nothing.
    if (!this.opts.services.includes(inspected.model) || this.isPaused()) throw new Error(`Not serving ${inspected.model}`);
    if (free) {
      if (this.opts.serveFree === false) throw new Error('This worker does not serve free requests');
    }
    // The channel and price this request's answer is owed on, once admitted.
    let owed: { channel: string; price: ServicePrice } | null = null;
    if (bound) {
      if (this.opts.servePaid === false) throw new Error('This worker does not serve paid requests');
      const verdict = await abortable(this.channelVerdict(bound.channel.toLowerCase(), bound.buyer), signal);
      if (verdict === UNVERIFIABLE) throw new Error('This worker has no channel verifier, so it refuses buyer requests; start it with an RPC endpoint');
      if (verdict === false) throw new Error('Request channel does not belong to a buyer of this pool');
      if (verdict === null) throw new Error('Request channel is not on-chain yet; retry shortly');
      const price = this.welcome?.prices?.[inspected.model];
      if (!isChargeablePrice(price)) throw new Error(`The pool declared no price for ${inspected.model}, so this worker can't check it is paid`);
      const channel = bound.channel.toLowerCase();
      // Paid before served: the buyer's signed payments must cover this worker's earlier answers on the channel.
      const paid = await abortable(this.redeemable(channel, this.attributed(inspected, verdict.deposit)), signal);
      // The parties let the channel be read for its end even when no further request comes (watchClosing).
      this.payments.admit(channel, paid.attributed, paid.cumulative, paid.credited, { buyer: bound.buyer, seller: this.seller!, channels: this.channelsAddress() });
      this.watchClosing();
      owed = { channel, price };
    }
    let answered: ReceiptCounts | null = null;
    const progress: ServeProgress = { output: false, whole: false, unmetered: false, discarded: false };
    try {
      const buyer = bound ?? free;
      if (buyer) this.claimOnce(buyer.hash, buyer.expires);
      // Counted once it is known to be new, so a replay can't use up the hour.
      if (free && this.opts.freePerHour !== undefined && !takeHourlySlot(this.freeTimes, this.opts.freePerHour)) {
        throw new Error('Free request limit for this hour reached');
      }
      if (!buyer && !this.allowCheck()) throw new Error('Check rate limit exceeded');
      answered = await this.relaySealed(frame.id, sealedBody, inspected, signal, send, progress);
    } finally {
      if (owed) {
        const { channel } = owed;
        if (answered && !signal.aborted) {
          // The pool took it whole, but the buyer may not have yet: owed once the pool
          // says the buyer took its end, cut off when it cancels it first.
          const cost = answerCostUsdc(answered, owed.price);
          this.undelivered.set(frame.id, {
            ws,
            settle: (delivered) => { if (delivered) this.payments.served(channel, cost); else this.payments.interrupted(channel); },
          });
        }
        // Cut off by this worker's own schedule: nothing the buyer did.
        else if (signal.reason === SCHEDULED_DRAIN || progress.discarded) this.payments.released(channel);
        // Output sent and then cut off (cancelled, failed, or the pool connection
        // dropped): the buyer can't verify, so never pays for, an answer without
        // its end, yet may hold most of it. Not owed, but counted, so cancelling
        // each answer before it completes gets only a few (MAX_INTERRUPTED_ANSWERS).
        else if (answered || (progress.output && !progress.whole) || progress.unmetered) this.payments.interrupted(channel);
        // Nothing reached the pool: nothing to pay for.
        else this.payments.released(channel);
      }
    }
  }

  /**
   * What the request's payment attributes to this worker: 0 when it carries
   * none, or one that does not verify (unsigned by the buyer, for another
   * Channels contract, beyond the channel's reserve, or on a channel whose
   * reserve is unknown).
   */
  private attributed(inspected: InspectedRequest, deposit: bigint | null): { attributed: bigint; cumulative: bigint } {
    const { payment, binding } = inspected;
    const domain = this.opts.channelsDomain;
    const none = { attributed: 0n, cumulative: 0n };
    if (!payment || !binding || !domain) return none;
    // Only the on-chain reserve bounds what a payment can redeem: the buyer's own signed amount can't.
    if (deposit === null) {
      this.log(`ignoring the payment on channel ${binding.channel.slice(0, 18)}…: its on-chain reserve is unknown`);
      return none;
    }
    try {
      const attributed = attributedPayment(payment, {
        channel: binding.channel, buyer: binding.buyer, worker: this.wallet.address,
        deposit, domain,
      });
      return { attributed, cumulative: BigInt(payment.cumulativeAmount) };
    } catch (err) {
      this.log(`ignoring the payment on channel ${binding.channel.slice(0, 18)}…: ${err instanceof Error ? err.message : String(err)}`);
      return none;
    }
  }

  /**
   * What of `paid` the pool can still pay this worker (redeemableAttribution),
   * and what the pool contract has credited it on the channel (`credited`,
   * 0 when nothing on-chain counts): that is paid whatever payment the
   * request carries.
   * The pool contract pays a worker from what a later settlement adds to the
   * channel, then from what earlier settlements left unattributed, so
   * attribution beyond what it already paid this worker plus those two is
   * credit nothing funds. Read with the settlement (one block): once a payment
   * the buyer showed this worker can no longer be paid in full (the channel
   * settled past it crediting less, or another worker drew the held value it
   * counted on), the answers it covered are owed again
   * (WorkerPaymentLedger.reconcile). When the read fails the request is refused (retryable):
   * attribution the pool may never pay must not clear this worker's unpaid
   * answers. Without a reader, or when the pool is no contract (a seller paying
   * workers from its own address), there is nothing on-chain to check and the
   * signed attribution stands. A contract's figures count only once its code
   * is a genuine AntseedColonyPool's (poolCode), so the code is classified
   * before any figure is read: any other contract may report credit it never
   * pays (or have no such getters at all), so under one the payment pays for
   * nothing and the request gets only the unpaid allowance, and until the
   * check completes the request is refused (retryable).
   */
  private async redeemable(
    channel: string,
    paid: { attributed: bigint; cumulative: bigint },
  ): Promise<{ attributed: bigint; cumulative: bigint; credited: bigint }> {
    const read = this.opts.poolCredit;
    const pool = this.seller;
    const signed = { ...paid, credited: 0n };
    const none = { attributed: 0n, cumulative: paid.cumulative, credited: 0n };
    if (!read || !pool) return signed;
    // Without a code reader nothing tells a contract from a genuine pool.
    if (this.opts.poolCode) {
      const code = await withTimeout(this.checkPoolCode(pool), this.opts.channelWaitMs ?? DEFAULT_CHANNEL_WAIT_MS).catch(() => null);
      if (!code) {
        // Read again by the next request.
        if (this.codeCheckedPool === pool.toLowerCase()) this.codeCheck = null;
        throw new Error("Could not check the pool's contract; retry shortly");
      }
      if (code.kind === 'no-contract') return signed;
      if (code.kind === 'unverified') return none;
    }
    let credit: { settled: bigint; credited: bigint; held?: bigint } | null | 'other-channels';
    try {
      credit = await withTimeout(read(pool, channel, this.wallet.address), this.opts.channelWaitMs ?? DEFAULT_CHANNEL_WAIT_MS);
    } catch (err) {
      this.log(`could not read the pool's credit on channel ${channel.slice(0, 18)}…: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Could not read the pool's settlement for this channel; retry shortly");
    }
    if (!credit) return signed;
    if (credit === 'other-channels') {
      // The pool settles under another Channels contract than the one this payment is signed for: nothing it reports counts.
      this.log(`ignoring the payment on channel ${channel.slice(0, 18)}…: the pool's registry names another Channels contract than this worker verifies`);
      return none;
    }
    if (!this.opts.poolCode) return none;
    if (this.payments.reconcile(channel, credit.settled, credit.credited, credit.held ?? 0n)) {
      this.log(`the pool can pay this worker less on channel ${channel.slice(0, 18)}… than the buyer signed; those answers are owed again`);
    }
    return { attributed: redeemableAttribution(paid.attributed, paid.cumulative, credit), cumulative: paid.cumulative, credited: credit.credited };
  }

  /**
   * After a request the sealed service failed: leave the pool unless it still
   * serves with the key certified, so buyers are not sent to one that is down,
   * not ready or rebooted. The reconnect joins again once it serves.
   */
  private async leaveUnlessSealedServes(service: SealedService): Promise<void> {
    const ws = this.ws;
    const certified = this.sealedKey;
    const problem = await service.key().then(
      ({ key, serving }) => (key !== certified ? 'has a new key' : serving ? null : 'is not serving'),
      () => 'is unreachable',
    );
    if (problem === null || ws !== this.ws || ws?.readyState !== WebSocket.OPEN) return;
    this.log(`the sealed service ${problem}; rejoining the pool once it serves`);
    ws.close(1000, 'sealed service unavailable');
  }

  /**
   * The pool checks a service once, on joining, and routes nothing to one
   * whose check it cancelled: rejoin to be checked again, backing off for as
   * long as checks stall. Waits for requests being answered to finish.
   */
  private rejoinAfterStalledCheck(): void {
    const ws = this.ws;
    if (this.stalledCheckTimer || this.stopped || ws?.readyState !== WebSocket.OPEN) return;
    const wait = this.stalledCheckMs;
    const rejoin = (): void => {
      if (this.active.size > 0) {
        this.stalledCheckTimer = setTimeout(rejoin, wait);
        return;
      }
      this.stalledCheckTimer = null;
      ws.close(1000, 'sealed service did not answer a check');
    };
    this.log(`the sealed service did not answer a pool check; rejoining the pool in ${Math.round(wait / 1000)}s`);
    this.stalledCheckTimer = setTimeout(rejoin, wait);
    this.stalledCheckMs = Math.min(MAX_BACKOFF_MS, wait * 2);
  }

  private cancelStalledCheckRejoin(): void {
    if (this.stalledCheckTimer) clearTimeout(this.stalledCheckTimer);
    this.stalledCheckTimer = null;
  }

  /**
   * Hand an admitted request to the sealed service and send on its sealed
   * answer, which this worker can't read. Returns what the answer used, from
   * the receipt the service signed for exactly this request and answer, once
   * it was sent whole; null when it owes nothing. `progress` records how far
   * the answer got, for one cut off or without a receipt that holds.
   */
  private async relaySealed(
    id: string,
    sealedBody: Uint8Array,
    inspected: InspectedRequest,
    signal: AbortSignal,
    send: (out: WorkerFrame) => boolean,
    progress: ServeProgress,
  ): Promise<ReceiptCounts | null> {
    const service = this.opts.sealedService;
    const { binding: bound } = inspected;
    const signingKey = this.signingKey;
    // The service gets one deadline to start answering, then one per chunk.
    const deadline = createUpstreamDeadline(signal);
    if (signal.aborted) deadline.abort();
    /** Set by the answer's start: its status, and the reader of the sealed bytes that follow. */
    let started: { status: number; streamed: boolean; reader: SealedAnswerReader | null } | null = null;
    let bytes = 0;
    // Only an answer the pool took whole, on the connection the request came in on, can reach the buyer and be paid.
    let delivered = true;
    const { start, idle: idleMs } = this.upstreamDeadlineMs;
    try {
      deadline.arm(start);
      this.log(bound ? `relaying ${inspected.model} for buyer ${bound.buyer} to the sealed service` : `relaying a pool check for ${inspected.model} to the sealed service`);
      const request = { worker: inspected.worker, key: this.sealedKey, check: !bound, body: sealedBody };
      for await (const event of service.serve(request, deadline.signal)) {
        if (event.type === 'accepted') {
          send({ t: 'accepted', id });
        } else if (event.type === 'start') {
          // One of the two types an answer has, never the service's own text.
          const streamed = event.contentType.includes('text/event-stream');
          // Read for its receipt only where one is owed on.
          started = { status: event.status, streamed, reader: bound && event.status < 400 ? new SealedAnswerReader(streamed) : null };
          delivered = send({ t: 'response-start', id, status: event.status, headers: { 'content-type': streamed ? 'text/event-stream' : 'application/json' } }) && delivered;
          deadline.arm(idleMs);
        } else {
          if (!started) throw new Error('The sealed service answered without a status');
          deadline.arm(idleMs);
          started.reader?.push(event.data);
          bytes += event.data.length;
          // The pool discards a buffered answer past its limit whole, and may cancel it at once: its buyer
          // receives none of it, so it is not counted as one cut off.
          if (!started.streamed && bytes > MAX_BUFFERED_RESPONSE_BYTES) progress.discarded = true;
          sendResponseChunks(id, event.data, (out) => {
            const sent = send(out);
            delivered = sent && delivered;
            if (sent) progress.output = true;
            return sent;
          });
        }
      }
      if (bytes === 0 || !started) throw new Error('The sealed service sent no answer');
      delivered = send({ t: 'response-end', id }) && delivered;
      if (!bound && started.status === 200) {
        this.sealedPassed.add(inspected.model);
        this.stalledCheckMs = 1_000;
      }
    } catch {
      // Only the pool cancels its checks, when one takes too long (a lost connection closes the socket first).
      // Once a service's has passed, a later one is a health probe: not worth dropping what already works.
      if (!bound && !this.sealedPassed.has(inspected.model) && (signal.aborted || deadline.didTimeOut())) this.rejoinAfterStalledCheck();
      // A cancelled request too: a service that hangs is often cancelled before it fails.
      else void this.leaveUnlessSealedServes(service);
      // A fixed message: whatever the service said could quote the prompt, and this goes to the pool unsealed.
      throw new Error(deadline.didTimeOut() ? 'The sealed service timed out' : 'The sealed service failed the request');
    } finally {
      deadline.dispose();
    }
    if (!delivered) {
      this.log(progress.output
        ? 'the answer was cut off on its way to the pool; it counts as cut off, not owed'
        : 'the answer could not be sent to the pool; it is not owed');
      return null;
    }
    progress.whole = true;
    const { status, reader } = answeredWith(started);
    if (progress.discarded) {
      this.log(`the answer is larger than the ${MAX_BUFFERED_RESPONSE_BYTES} bytes the pool passes on buffered; it is not owed`);
      return null;
    }
    // An error answer owes nothing, and neither does a free answer or a check.
    if (status >= 400 || !bound || !reader) return null;
    const answer = reader.read();
    const counts = answer && verifyUsageReceipt(answer.receipt, {
      worker: inspected.worker,
      channel: bound.channel,
      request: requestDigest(inspected.ciphertext),
      answer: answer.digest,
      status,
    }, signingKey);
    if (counts && (counts.inputTokens > 0n || counts.outputTokens > 0n)) return counts;
    // Without a receipt that holds and reports some use, there is nothing to price: it counts against the
    // channel like a cut-off answer, so a service that reports none gives away only a few.
    this.log('the sealed service signed for no usage on this answer; it counts as unmetered, not owed');
    progress.unmetered = true;
    return null;
  }

  private send(frame: WorkerFrame): boolean {
    return sendFrame(this.ws, frame);
  }

  private log(line: string): void {
    this.opts.log?.(`[worker] ${line}`);
  }
}

/** What a relayed answer started with; throws when none did. */
function answeredWith<T>(started: T | null): T {
  if (!started) throw new Error('The sealed service sent no answer');
  return started;
}

/** How far a request's answer got, for one cut off before it was sent whole. */
interface ServeProgress {
  /** Some of the answer reached the pool, so the buyer may hold it. */
  output: boolean;
  /** The pool took the whole answer. */
  whole: boolean;
  /** The whole answer was sent, successful, but with no usage to price it by. */
  unmetered: boolean;
  /** A buffered answer past what the pool passes on. */
  discarded: boolean;
}

/** `value`, or a rejection once `signal` aborts. */
function abortable<T>(value: Promise<T> | T, signal: AbortSignal): Promise<T> {
  if (!(value instanceof Promise)) return signal.aborted ? Promise.reject(new Error('cancelled')) : Promise.resolve(value);
  if (signal.aborted) return Promise.reject(new Error('cancelled'));
  let onAbort: (() => void) | undefined;
  return Promise.race([
    value,
    new Promise<T>((_, reject) => {
      onAbort = () => reject(new Error('cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => signal.removeEventListener('abort', onAbort!));
}

/** `promise`, or a rejection after `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); }),
  ]).finally(() => clearTimeout(timer));
}
