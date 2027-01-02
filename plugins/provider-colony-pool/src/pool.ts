import { randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { verifyMessage } from 'ethers';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  APPLE_MAC_PROOF,
  beginWorkerProof,
  isChargeablePrice,
  isWorkerProofClaim,
  MAX_WORKER_RECIPIENTS,
  platformChipId,
  sealRequest,
  SEALED_SPARK_PROOF,
  verifyWorkerKeyCertificate,
  type AttestedModel,
  type WorkerAttestation,
  type WorkerAssignment,
  type WorkerKeyCertificate,
  type WorkerProofChallenge,
  type WorkerProofClaim,
  type WorkerProofTrust,
  WORKER_CERTIFICATE_USABILITY_MARGIN_S,
} from '@antseed/node/worker-e2e';
import type { SerializedHttpRequest } from '@antseed/node';
import type { WorkerLedger } from './ledger.js';
import { MacDevice } from './mac-devices.js';
import type { DeviceAttestor } from './mdm.js';
import { splitModelPin } from './model-pins.js';
import { ProofRequests } from './proof-requests.js';
import { isNewRank, newRank, rankWorkers, recordOutcome, recordSpeed, type WorkerRank } from './ranking.js';
import {
  COLONY_POOL_PROTOCOL_VERSION,
  decodeBody,
  encodeBody,
  MAX_AGENT_BYTES,
  parseWorkerFrame,
  sendFrame,
  workerAuthMessage,
  type RequestFrame,
  type ServicePrice,
  type WorkerFrame,
} from './protocol.js';

/** Covers a worker asking its sealed service for its key and then its identity, each with 10 s of its own. */
const HELLO_TIMEOUT_MS = 25_000;
const MAX_CLOSE_REASON_BYTES = 123;
const CANARY_TIMEOUT_MS = 60_000;
const PING_INTERVAL_MS = 15_000;
/** A worker that misses this many pings in a row is disconnected (a sleeping Mac, a dropped path). */
const MAX_MISSED_PINGS = 2;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_WORKER_CONCURRENCY = 64;
/** A started response that sends nothing for this long is cancelled. */
const DEFAULT_RESPONSE_IDLE_TIMEOUT_MS = 60_000;
/** How long a worker has to pick a request up (its `accepted` frame). */
const DEFAULT_ACCEPT_TIMEOUT_MS = 20_000;
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 120_000;
/** Most a worker may send for one buyer response, and for one of the pool's own checks. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/**
 * Most the pool queues of one response while its buyer's connection is behind.
 * The worker's other requests keep flowing meanwhile; a buyer that falls this
 * far behind has its request cancelled.
 */
const MAX_QUEUED_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_CHECK_RESPONSE_BYTES = 1024 * 1024;
/** How often a join check looks for a free slot on a busy worker. */
const CHECK_SLOT_POLL_MS = 1_000;
/** A certificate must outlive the connection's first minute to be accepted. */
const MIN_CERTIFICATE_LIFETIME_S = 60;
/** Reconnect a worker this long before its certificate expires (buyers stop using one 5 minutes before). */
const CERTIFICATE_RENEW_MARGIN_S = 3600;
/**
 * Before a renewal reconnect the worker gets no new requests and finishes the
 * ones it has, for at most this long (a long streamed answer takes minutes)
 * and never past its certificate's expiry less RENEW_DRAIN_SAFETY_MS.
 */
const RENEW_DRAIN_MAX_MS = 10 * 60_000;
const RENEW_DRAIN_SAFETY_MS = 60_000;
/** After a renewal close, requests sealed for the worker wait this long for it to reconnect (it does so at once). */
const RENEW_RECONNECT_GRACE_MS = 30_000;
/** How long a request whose workers are all busy waits for a free slot, and how many may wait at once. */
const DEFAULT_BUSY_WAIT_MS = 15_000;
const DEFAULT_MAX_WAITING = 64;
/** Shorter answers say little about decode speed: a few tokens that arrive in one burst read as instant. */
const MIN_SPEED_TOKENS = 32;
const MIN_SPEED_STREAM_MS = 100;
/**
 * How long the pool waits for the seller's word that a completed answer's end
 * reached its buyer; without it by then, the worker is told it did not.
 */
const DELIVERY_DECISION_MS = 2 * 60_000;
/**
 * Why a worker can't take a request now: no free slot (`capacity`), finishing
 * its requests before it reconnects to renew its certificate (`renewing`), or
 * anything else. Routing reads `kind`; `message` is for diagnostics only.
 */
interface Unavailable {
  kind: 'capacity' | 'renewing' | 'unavailable';
  message: string;
}

const AT_CAPACITY: Unavailable = { kind: 'capacity', message: 'at capacity' };
/** Back in seconds, with the same key. */
const RENEWING: Unavailable = { kind: 'renewing', message: 'reconnecting to renew its key certificate' };

/** Assignments count toward a worker's load for this long, so new buyers spread out. */
const ASSIGNMENT_WEIGHT_MS = 10 * 60_000;
/** Workers prove their machine again this often; a proof lasts twice as long. */
const PROOF_INTERVAL_MS = 5 * 60_000;
/** How long a worker has to answer a challenge (a TPM quote and a program log of a few MB). */
const PROOF_REPLY_MS = 60_000;
/** Buyers' challenges one worker may have unanswered; more are told it is busy. */
const MAX_PENDING_PROOFS = 8;
/** Buyers' challenges that wait for one of those places, per worker. */
const MAX_QUEUED_PROOFS = 64;

/**
 * `sealedSparks` are every reference the pool trusts, published and the operator's: a Spark joins only once
 * it proved it is one of them. Buyers check each worker against references of their own.
 */
export interface ColonyPoolOptions extends WorkerProofTrust {
  poolId: string;
  /** Address buyers pay (the AntseedColonyPool contract, or the seller node's address). */
  seller: string;
  /** Services this pool sells. Workers' other services are ignored. */
  catalog: string[];
  /**
   * What buyers pay for each catalog service; workers are told, to check they
   * are paid at it. A worker serves buyers only services with a price.
   */
  prices?: Record<string, ServicePrice>;
  workerShareBps: number;
  ledger: WorkerLedger;
  port: number;
  host?: string;
  tls?: { cert: string; key: string };
  /** If set, only these worker addresses may join. */
  allowedWorkers?: Set<string>;
  /** Send each newly offered service a short completion before routing buyers to it. */
  verifyOnJoin?: boolean;
  /** How long a worker has to start answering a request (default 120 s). */
  firstByteTimeoutMs?: number;
  /** How long a worker has to pick a request up with an `accepted` frame (default 20 s). */
  acceptTimeoutMs?: number;
  /** How long a request whose workers are all busy waits for a free slot (default 15 s). */
  busyWaitMs?: number;
  /** How many requests may wait for a free slot at once (default 64). */
  maxWaiting?: number;
  /**
   * Most buyer requests the pool runs at once across all its workers
   * (ANTSEED_MAX_CONCURRENCY); past it, requests wait for a slot like they do
   * when their workers are busy. Unlimited when unset.
   */
  maxConcurrency?: number;
  /** Operator weights by worker address (COLONY_POOL_WORKER_PRIORITY); 1 by default, 0 never routes. */
  workerPriority?: Map<string, number>;
  /** How long a started response may go without a chunk before it is cancelled. */
  responseIdleTimeoutMs?: number;
  /** How often workers are pinged; one that misses two pings in a row is disconnected (default 15 s). */
  heartbeatIntervalMs?: number;
  /** The operator's MDM, for Apple's attestations of enrolled Macs. Without it no Mac can join. */
  deviceAttestor?: DeviceAttestor;
  /**
   * Enrolled Mac (UDID, upper case) → the worker address the operator bound it
   * to when enrolling it. Apple's attestation names the Mac, not the worker
   * process, so the pool asks about a Mac only for the worker it is bound to.
   */
  deviceBindings?: Map<string, string>;
  /** How often to ask again while Apple still returns an attestation past its 7-day reissue interval (default daily). */
  deviceAttestationIntervalMs?: number;
  /** How often workers prove their machine again (default 5 min). */
  proofIntervalMs?: number;
  /** How long a worker has to answer a challenge (default 60 s). */
  proofTimeoutMs?: number;
  /**
   * Service → the model workers must report for it (`repo@revision`); services not listed take any.
   * A pin with `#<sha256>` also routes the service only from workers whose latest attestation names that
   * checkpoint with that digest of its files (a Mac app's own report).
   */
  models?: Map<string, string>;
  log?: (line: string) => void;
}

/**
 * Says whether a buyer's completed answer reached the buyer: its end left the
 * seller on the buyer's connection (true), or that connection closed first
 * (false). Only then does the pool tell the worker the answer is owed
 * (`delivered`) or not (`cancel`). Later calls are ignored.
 */
export type DeliveryDecision = (delivered: boolean) => void;

export interface DispatchHandlers {
  onStart(status: number, headers: Record<string, string>): void;
  /**
   * A response chunk. A promise says the buyer's connection is behind: this
   * response's next chunks wait in the pool (bounded) until it settles, so the
   * pool never runs far ahead of the buyer, while the worker's other requests
   * keep flowing.
   */
  onChunk(data: Uint8Array): void | Promise<void>;
  /**
   * The worker ended the response and the buyer's connection took all of it.
   * A buyer dispatch's caller must then call `delivered` once it knows whether
   * the answer's end reached the buyer; unanswered after DELIVERY_DECISION_MS,
   * the worker is told it did not.
   */
  onEnd(delivered: DeliveryDecision): void;
  onError(error: Error): void;
  /** The request went to `worker` under the pool's `dispatchId` (once per failover attempt). */
  onAttempt?(worker: string, dispatchId: string): void;
}

export type DispatchRequest = SerializedHttpRequest;

/** What a worker attests for a service, as one string: its log line changes only when this does. */
function attestedModelKey({ model, sha256, engine, witness }: AttestedModel): string {
  return [model, sha256, engine, witness?.path, witness?.engine, witness?.binary, witness?.text].join('#');
}

export class NoWorkerAvailableError extends Error {
  /** Workers serve the service but none has a free slot now: the pool is busy, not broken. */
  readonly busy: boolean;

  constructor(service: string, opts: { busy?: boolean } = {}) {
    super(opts.busy ? `Every worker for ${service} is busy` : `No worker is available for ${service}`);
    this.name = 'NoWorkerAvailableError';
    this.busy = opts.busy === true;
  }
}

/** The worker a sealed request names is gone, busy, or no longer serves the model. */
export class WorkerUnavailableError extends Error {
  constructor(worker: string, reason: string) {
    super(`Worker ${worker} is unavailable: ${reason}`);
    this.name = 'WorkerUnavailableError';
  }
}

/** The request's workers are busy and another is free: handed back unsent, for the buyer to encrypt for another. */
export class WorkerReassignError extends Error {
  constructor(workers: string) {
    super(`Worker ${workers} is busy and another worker is free; encrypt the request for another`);
    this.name = 'WorkerReassignError';
  }
}

/** The request would not fit in one pool-to-worker frame, so no worker could receive it. */
export class RequestTooLargeError extends Error {
  constructor(readonly bytes: number, readonly limit: number) {
    super(`Request is ${bytes} bytes once framed for the worker; a worker takes at most ${limit}`);
    this.name = 'RequestTooLargeError';
  }
}

/** The `request` frame that carries `req` to a worker under `id`, with its body already encoded; `check` marks one of the pool's own. */
function requestFrame(req: DispatchRequest, id: string, body: string, check = false): RequestFrame {
  return { t: 'request', id, method: req.method, path: req.path, headers: req.headers, body, ...(check ? { check: true as const } : {}) };
}

/** A dispatch ID's width (randomUUID), for sizing a request frame before it has one. */
const DISPATCH_ID_WIDTH = '00000000-0000-0000-0000-000000000000';

/** Bytes of the `request` frame that carries `req` (the body goes base64, so 4/3 of its size). */
export function requestFrameBytes(req: DispatchRequest, check = false): number {
  return Buffer.byteLength(JSON.stringify(requestFrame(req, DISPATCH_ID_WIDTH, '', check))) + Math.ceil(req.body.byteLength / 3) * 4;
}

export class WorkerBusyError extends Error {
  constructor(workers: string) {
    super(`Worker ${workers} is busy; retry shortly`);
    this.name = 'WorkerBusyError';
  }
}

export interface PlainResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

interface InFlight {
  handlers: DispatchHandlers;
  started: boolean;
  /** The worker said it took the request (`accepted`), or started answering. */
  accepted: boolean;
  /** A buyer dispatch: its outcome counts toward the worker's rank, and the worker hears whether its answer reached the buyer. */
  ranked: boolean;
  /** Re-arms `timer` with the first-byte deadline, once the worker accepted. */
  accept: () => void;
  /** First-byte deadline until the response starts, then the idle deadline, refreshed by every chunk. */
  timer: NodeJS.Timeout | null;
  /** Re-arms `timer` with the idle deadline. */
  touch: () => void;
  /** Re-arms `timer` with the buyer's deadline: while the buyer is behind, the response waits on it, not on the worker. */
  stall: () => void;
  /** Tells the worker to stop and fails the dispatch, counting it against the worker when `failure` says so. */
  cancel: (error: Error, failure?: { reason: string; bench: boolean }) => void;
  /** Set while the buyer's connection is behind: settles once it takes more. */
  behind: Promise<void> | null;
  /** Chunks that arrived while the buyer was behind, delivered in order once it catches up; bounded by MAX_QUEUED_RESPONSE_BYTES. */
  queued: Uint8Array[];
  queuedBytes: number;
  /** When the worker ended the response; while chunks are still queued for the buyer, it completes once they are delivered. */
  endedAt: number | null;
  /** Response bytes received, bounded by `maxBytes`. */
  bytes: number;
  maxBytes: number;
  /** Removes the caller's abort listener. */
  release: () => void;
  startedAt: number;
  firstByteAt: number | null;
  /** The answer is an SSE stream, so its delivery time is its generation time. */
  streamed: boolean;
  /** The HTTP status the worker answered with, once it started. */
  status: number | null;
}

export interface RequestTiming {
  startedAt: number;
  firstByteAt: number | null;
  endedAt: number;
  /**
   * Streamed answer. A buffered one arrives in one burst after the worker has
   * generated all of it, so first byte to end says nothing about decode speed.
   */
  streamed: boolean;
}

interface ConnectedWorker {
  address: string;
  agent: string;
  ws: WebSocket;
  certificate: WorkerKeyCertificate;
  /** What it claims it can prove; buyers get it to challenge the worker themselves. */
  proof: WorkerProofClaim;
  /** A sealed Spark's TPM chip, as references name it; empty for other workers. */
  chip: string;
  /** Until when the pool's last verified proof lasts (unix seconds). */
  provenUntil: number;
  proofTimer: NodeJS.Timeout | null;
  /** Challenges the worker has yet to answer. */
  proofs: ProofRequests;
  /** A Mac's latest verified attestation of itself; null for other workers. */
  attestation: WorkerAttestation | null;
  /** Apple's attestation of its Mac; unused by other workers. */
  device: MacDevice;
  /** Service → the model (`repo@revision`) the worker says it runs for it. */
  models: Record<string, string>;
  /** Whether it serves services the pool prices at zero (from its hello); if not, they are never routed to it. */
  serveFree: boolean;
  /** Whether it accepts paid, channel-bound requests (from its hello; true when absent, as an older worker always behaved); if not, a paid service is never routed to it. */
  servePaid: boolean;
  /**
   * Starts the renewal before the key certificate expires (the worker drains,
   * then reconnects and certifies again), then bounds how long it drains.
   */
  renewTimer: NodeJS.Timeout | null;
  /** Renewing: no new requests; the pool closes the connection once its requests finish. */
  renewing: boolean;
  /** The pool closed the connection to renew (not the worker leaving): what it still had is not its failure. */
  closedToRenew: boolean;
  connectionId: number;
  maxConcurrency: number;
  /** Services the worker offers that the pool sells. */
  offered: Set<string>;
  /** Offered services that passed the join check (all of them when verification is off). */
  verified: Set<string>;
  inflight: Map<string, InFlight>;
  /**
   * Buyer answers the worker ended and the buyer's connection took, waiting on
   * the seller's word that their end reached the buyer: dispatch ID → when the
   * pool gives up waiting. A renewal close waits for them too.
   */
  undecided: Map<string, NodeJS.Timeout>;
  /** Timing of recently finished requests, kept until the charge hook reads it. */
  finished: Map<string, RequestTiming>;
  /** Join checks run one at a time, each in a free slot, so they never exceed the worker's capacity. */
  checks: Promise<void>;
  /** When buyers were recently assigned to this worker. */
  assignedAt: number[];
  /** Pings sent since the last pong. */
  missedPings: number;
  /**
   * Every request on the connection waits on its buyer, so the pool reads
   * none of the worker's frames until one catches up or a new request is sent.
   */
  paused: boolean;
  /**
   * Frames that arrived while paused: pausing stops the socket, but frames it
   * had already read still arrive. Handled in order once it is read again.
   */
  backlog: WorkerFrame[];
  /** Shared with the pool's rank table, so it outlives this connection. */
  rank: WorkerRank;
}

/**
 * The buyer's own limits on which workers it encrypts for, sent with an
 * assignment request so the pool ranks only workers it would accept.
 */
export interface AssignPolicy {
  /** Worker addresses, lowercase. */
  workers?: ReadonlySet<string>;
  /** Proof types the buyer can verify by challenging the worker; unset, it is a buyer that cannot challenge. */
  proofs?: ReadonlySet<string>;
  /** TPM chips of the sealed Sparks the buyer has a reference for; a Spark with another chip is one it would refuse. */
  chips?: ReadonlySet<string>;
  /** From a buyer of an earlier release: only Macs whose app reports one of these teams. */
  teamIds?: ReadonlySet<string>;
  /** From a buyer of an earlier release: only Macs Apple attests (every Mac here is one). */
  appleVerifiedBoundMacs?: boolean;
}

/** The proof types a buyer that names none can check: a Mac's, by the evidence an assignment carries. */
const LEGACY_BUYER_PROOFS: ReadonlySet<string> = new Set([APPLE_MAC_PROOF]);

/**
 * A proof claim with only the fields its type reads. Buyers are sent it in every assignment, and a proof
 * bounds those fields but no others: anything else the worker added could outgrow a buyer's frame.
 */
function claimFields({ type, identity }: WorkerProofClaim): WorkerProofClaim {
  const names = type === SEALED_SPARK_PROOF ? ['ekCertificate', 'akPublic'] : ['attestationKey'];
  return { type, identity: Object.fromEntries(names.flatMap((name) => (name in identity ? [[name, identity[name]!]] : []))) };
}

/** The TPM chip a sealed Spark's claim names, as references list it; empty when it names none. */
function sparkChip(claim: WorkerProofClaim): string {
  try {
    return platformChipId(claim.identity['ekCertificate'] ?? '');
  } catch {
    return '';
  }
}

export interface WorkerSummary {
  address: string;
  /** The proof type it joined with. */
  proof: string;
  agent: string;
  services: string[];
  inflight: number;
  maxConcurrency: number;
  tokensPerSecond: number;
  /** Smoothed share of buyer dispatches that ended well, null until the first one. */
  reliability: number | null;
  /** Smoothed time to first byte, ms. */
  firstByteMs: number | null;
  /** Not routed before this time (ms), after failing to answer; null when not benched. */
  benchedUntil: number | null;
  /** Operator weight; 0 means the pool never routes to it. */
  priority: number;
}

/** How long stop() waits for connections to finish their close handshake. */
const STOP_GRACE_MS = 1_000;

/**
 * Accepts worker connections, verifies them, and routes requests to the
 * best-ranked worker that serves the requested service (ranking.ts).
 */
export class ColonyPool {
  private opts: ColonyPoolOptions;
  private readonly catalog: Set<string>;
  private readonly workers = new Map<string, ConnectedWorker>();
  private readonly changeListeners: Array<() => void> = [];
  private server: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  /** Requests waiting for a worker's slot, in the order they came. */
  private readonly waiting = new Set<{ retry: () => void; stop: () => void }>();
  /** Buyer dispatches in flight on every worker, against `maxConcurrency`. */
  private buyerInflight = 0;
  /** Workers the pool closed to renew their certificate → until when (ms) requests wait for them to reconnect. */
  private readonly reconnecting = new Map<string, number>();
  private joins = 0;
  /** Per worker that is connected or joining: the order of the newest join begun and admitted, and how many are proving. */
  private readonly joinOrders = new Map<string, { latest: number; admitted: number; pending: number }>();
  private waking = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastServices = '';
  /** The share workers are told when they join, when it changes on-chain (see share.ts). */
  setWorkerShareBps(bps: number): void {
    this.opts = { ...this.opts, workerShareBps: bps };
  }

  constructor(opts: ColonyPoolOptions) {
    this.opts = opts;
    this.catalog = new Set(opts.catalog);
  }

  async start(): Promise<number> {
    const server = this.opts.tls ? createHttpsServer(this.opts.tls) : createHttpServer();
    server.on('request', (_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' }).end('Antseed colony pool: connect with a WebSocket.\n');
    });
    const wss = new WebSocketServer({ server, maxPayload: MAX_FRAME_BYTES });
    wss.on('connection', (ws) => this.accept(ws));
    // The server's errors (a taken port) reach the listen below; without this
    // handler their re-emit on `wss` would throw before it can reject.
    wss.on('error', () => {});
    this.server = server;
    this.wss = wss;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port, this.opts.host ?? '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.pingTimer = setInterval(() => {
      // Open connections end here, not at the next start, if the seller dies before closing them.
      if (this.workers.size > 0) this.opts.ledger.heartbeat();
      for (const worker of [...this.workers.values()]) {
        // Paused for slow buyers, it can't read the worker's pongs: not the worker's silence. Still pinged,
        // so the worker keeps hearing from the pool while the buyer catches up (up to the buyer-stall deadline).
        if (worker.paused) {
          worker.ws.ping();
          continue;
        }
        if (worker.missedPings >= MAX_MISSED_PINGS) {
          this.log(`worker ${worker.address} stopped answering pings; disconnecting it`);
          worker.ws.terminate(); // its close event drops it and fails what it was serving
          continue;
        }
        worker.missedPings += 1;
        worker.ws.ping();
      }
    }, this.opts.heartbeatIntervalMs ?? PING_INTERVAL_MS);
    this.pingTimer.unref();
    const address = server.address();
    return typeof address === 'object' && address ? address.port : this.opts.port;
  }

  async stop(): Promise<void> {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const waiter of [...this.waiting]) waiter.stop();
    await this.opts.deviceAttestor?.stop?.();
    const wss = this.wss;
    // Every connection, including ones that never finished joining: the
    // server only reports closed once they are all gone.
    for (const client of wss?.clients ?? []) client.close(1001, 'pool stopping');
    const closed = new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
    const grace = setTimeout(() => { for (const client of wss?.clients ?? []) client.terminate(); }, STOP_GRACE_MS);
    await closed;
    clearTimeout(grace);
    const server = this.server;
    this.server = null;
    this.wss = null;
    // Upgraded worker sockets would otherwise hold the port until their close handshake ends.
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }

  onChange(listener: () => void): void {
    this.changeListeners.push(listener);
  }

  /** Services at least one connected worker can serve right now. */
  availableServices(): string[] {
    const services = new Set<string>();
    for (const worker of this.workers.values()) {
      if (!this.routable(worker) || this.priority(worker.address) === 0) continue;
      for (const service of worker.verified) if (!this.unattestedModel(worker, service)) services.add(service);
    }
    return this.opts.catalog.filter((service) => services.has(service));
  }

  capacity(): { current: number; max: number } {
    let current = 0;
    let max = 0;
    for (const worker of this.workers.values()) {
      current += worker.inflight.size;
      max += worker.maxConcurrency;
    }
    return { current, max };
  }

  workerSummaries(): WorkerSummary[] {
    const now = Date.now();
    return [...this.workers.values()].map((worker) => ({
      address: worker.address,
      proof: worker.proof.type,
      agent: worker.agent,
      services: [...worker.verified],
      inflight: worker.inflight.size,
      maxConcurrency: worker.maxConcurrency,
      tokensPerSecond: worker.rank.tokensPerSecond,
      reliability: worker.rank.reliability,
      firstByteMs: worker.rank.firstByteMs,
      benchedUntil: worker.rank.benchedUntil > now ? worker.rank.benchedUntil : null,
      priority: this.priority(worker.address),
    }));
  }

  /**
   * Returns up to `count` ranked worker certificates (1 to
   * MAX_WORKER_RECIPIENTS), with what each claims it can prove, for the buyer to hold.
   * Workers outside the buyer's `policy` are left out before the list is cut
   * to `count`, so an eligible worker ranked lower is still sent. The buyer
   * still checks every certificate and proof itself, and chooses which
   * of those workers to encrypt each request for; dispatch only tries
   * recipients named in that request. Throws NoWorkerAvailableError.
   */
  assign(service: string, count = 1, policy: AssignPolicy = {}): WorkerAssignment[] {
    const eligible = (worker: ConnectedWorker): boolean => this.meetsPolicy(worker, policy);
    const workers = this.assignable(service, eligible).slice(0, Math.max(1, Math.min(MAX_WORKER_RECIPIENTS, Math.floor(count))));
    if (workers.length === 0) throw new NoWorkerAvailableError(service);
    // The pool sends each of the buyer's requests to whichever of them has a free slot,
    // so each may take the buyer's load: the next buyer is assigned other workers first.
    const now = Date.now();
    for (const worker of workers) worker.assignedAt.push(now);
    return workers.map((worker) => ({
      ...worker.certificate,
      proof: worker.proof,
      // A buyer of an earlier release cannot challenge a worker: it checks a Mac by these, which the
      // pool verified at its last proof. A buyer that can challenge ignores them.
      ...(worker.attestation ? { attestation: worker.attestation } : {}),
      ...(worker.attestation && worker.device.current ? { deviceAttestation: worker.device.current } : {}),
    }));
  }

  /**
   * Relays a buyer's challenge to `address`, a worker serving `service`, and
   * returns its evidence. The pool's part is carrying it: the buyer made the
   * challenge and verifies the answer. Throws WorkerUnavailableError.
   */
  async relayProof(address: string, service: string, challenge: WorkerProofChallenge, signal?: AbortSignal): Promise<unknown> {
    const worker = this.workers.get(address.toLowerCase());
    if (!worker || !worker.verified.has(service) || !this.routable(worker)) throw new WorkerUnavailableError(address, `not serving ${service}`);
    // A Mac signs the nonce into its attestation: only one of the shape a gate makes is passed on.
    if (worker.proof.type === APPLE_MAC_PROOF && !/^[0-9a-f]{64}$/.test(challenge['nonce'] ?? '')) {
      throw new WorkerUnavailableError(address, 'malformed challenge');
    }
    try {
      const answer = await worker.proofs.askInTurn(
        { type: worker.proof.type, challenge }, this.opts.proofTimeoutMs ?? PROOF_REPLY_MS, MAX_PENDING_PROOFS, MAX_QUEUED_PROOFS, () => worker.paused, signal);
      // A Mac's evidence is its own attestation beside Apple's, which the pool holds from its MDM.
      return worker.proof.type === APPLE_MAC_PROOF ? { attestation: answer, device: worker.device.current } : answer;
    } catch (err) {
      throw new WorkerUnavailableError(address, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Send a buyer's sealed request to one of the workers it is encrypted for:
   * the best-ranked that has a free slot now, whichever its place in the set
   * (rank counts load). A worker that fails before the response starts (it
   * never picks the request up, refuses it, disconnects, or is benched) is
   * replaced by the next recipient: never a worker outside the set, and never
   * two at once. The response arrives through `handlers`; `onAttempt` names
   * each worker tried and its dispatch ID (unique even when buyers reuse
   * request IDs). Throws WorkerUnavailableError when no recipient can take
   * it, or reports it through `onError` once every one has failed, so the
   * buyer reassigns. While recipients are only busy (or reconnecting to renew
   * their certificate), the request waits for a slot, first come first served,
   * up to `busyWaitMs` (then WorkerBusyError). With `reassign` (the buyer can
   * encrypt it for another worker), a request no worker has received yet is
   * handed back instead of waiting whenever another worker has a free slot
   * (WorkerReassignError): it is never sent to a second worker, so a request
   * readable by one Mac stays read by one. Throws RequestTooLargeError,
   * before any worker sees it, for a request over the worker's frame limit.
   */
  dispatch(recipients: readonly string[], service: string, req: DispatchRequest, handlers: DispatchHandlers, signal?: AbortSignal, options: { reassign?: boolean } = {}): void {
    const bytes = requestFrameBytes(req);
    if (bytes > MAX_FRAME_BYTES) throw new RequestTooLargeError(bytes, MAX_FRAME_BYTES);
    const set = [...new Set(recipients.map((address) => address.toLowerCase()))].slice(0, MAX_WORKER_RECIPIENTS);
    const tried = new Set<string>();
    const failures: string[] = [];
    let first = true;
    let waitUntil = 0;
    const next = (): void => {
      const worker = this.nextRecipient(set, service, tried, failures);
      if (!worker && this.anyBusy(set, service, tried)) {
        if (options.reassign && tried.size === 0 && this.freeElsewhere(set, service)) {
          const error = new WorkerReassignError(set.join(', '));
          if (first) throw error;
          handlers.onError(error);
          return;
        }
        first = false;
        waitUntil ||= Date.now() + (this.opts.busyWaitMs ?? DEFAULT_BUSY_WAIT_MS);
        this.waitForSlot(waitUntil, next, () => handlers.onError(new WorkerBusyError(set.join(', '))), () => handlers.onError(new Error('Request aborted')), signal);
        return;
      }
      if (!worker) {
        const error = new WorkerUnavailableError(set.join(', '), failures.join('; ') || 'no recipient can take it');
        if (first) throw error;
        handlers.onError(error);
        return;
      }
      first = false;
      tried.add(worker.address);
      let started = false;
      const dispatchId = this.send(worker, req, {
        onStart: (status, headers) => {
          started = true;
          handlers.onStart(status, headers);
        },
        onChunk: (data) => handlers.onChunk(data),
        onEnd: (delivered) => handlers.onEnd(delivered),
        onError: (error) => {
          // Nothing reached the buyer yet: the next recipient can still answer.
          if (started || signal?.aborted) {
            handlers.onError(error);
            return;
          }
          failures.push(error.message);
          next();
        },
      }, signal, { ranked: true });
      if (dispatchId) handlers.onAttempt?.(worker.address, dispatchId);
    };
    next();
  }

  /** Whether a worker outside `set` could take a request for `service` now. */
  private freeElsewhere(set: readonly string[], service: string): boolean {
    const now = Date.now();
    for (const [address, worker] of this.workers) {
      if (!set.includes(address) && this.unavailable(worker, service, now) === null) return true;
    }
    return false;
  }

  /** Whether a recipient not tried yet is only busy: it serves `service`, with no free slot now (or is renewing). */
  private anyBusy(set: readonly string[], service: string, tried: ReadonlySet<string>): boolean {
    const now = Date.now();
    return set.some((address) => !tried.has(address) && onlyBusy(this.unavailable(this.workers.get(address), service, now, address)));
  }

  /** Call `retry` when a slot frees (or a worker changes), `busy` at `until` or when too many wait, `aborted` when the buyer leaves. */
  private waitForSlot(until: number, retry: () => void, busy: () => void, aborted: () => void, signal?: AbortSignal): void {
    if (signal?.aborted) return aborted();
    if (Date.now() >= until || this.waiting.size >= (this.opts.maxWaiting ?? DEFAULT_MAX_WAITING)) return busy();
    const waiter = { retry: () => end(retry), stop: () => end(busy) };
    const end = (then: () => void): void => {
      if (!this.waiting.delete(waiter)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      then();
    };
    const onAbort = (): void => end(aborted);
    const timer = setTimeout(() => end(busy), until - Date.now());
    signal?.addEventListener('abort', onAbort, { once: true });
    this.waiting.add(waiter);
  }

  /** Let the requests waiting for a slot try again, in the order they came; those still without one keep their place. */
  private wakeWaiting(): void {
    if (this.waiting.size === 0 || this.waking) return;
    this.waking = true;
    queueMicrotask(() => {
      this.waking = false;
      for (const waiter of [...this.waiting]) waiter.retry();
    });
  }

  /** The best-ranked recipient not tried yet that can take a request now; why each other one can't is added to `failures`. */
  private nextRecipient(set: readonly string[], service: string, tried: ReadonlySet<string>, failures: string[]): ConnectedWorker | null {
    const now = Date.now();
    const candidates: ConnectedWorker[] = [];
    for (const address of set) {
      if (tried.has(address)) continue;
      const worker = this.workers.get(address);
      const reason = this.unavailable(worker, service, now, address);
      if (reason) {
        if (!onlyBusy(reason) && !failures.some((f) => f.startsWith(`Worker ${address} `))) failures.push(`Worker ${address} ${reason.message}`);
        continue;
      }
      candidates.push(worker!);
    }
    return this.byScore(candidates, false)[0] ?? null;
  }

  /** Why `worker` can't take a request for `service` now, in order of precedence; null when it can. */
  private unavailable(worker: ConnectedWorker | undefined, service: string, now: number, address = worker?.address): Unavailable | null {
    const refused = (message: string): Unavailable => ({ kind: 'unavailable', message });
    if (!worker) {
      const until = address ? this.reconnecting.get(address) : undefined;
      if (until !== undefined && now < until) return RENEWING;
      return refused('not connected');
    }
    if (!worker.verified.has(service) || !this.routable(worker)) return refused(`not serving ${service}`);
    const unattested = this.unattestedModel(worker, service);
    if (unattested) return refused(unattested);
    if (this.priority(worker.address) === 0) return refused('the operator routes nothing to it');
    if (now < worker.rank.benchedUntil) return refused('benched after failing to answer');
    if (worker.renewing) return RENEWING;
    if (worker.inflight.size >= worker.maxConcurrency || this.buyerInflight >= (this.opts.maxConcurrency ?? Infinity)) return AT_CAPACITY;
    return null;
  }

  /**
   * Run a request of the pool's own (a health probe or join check) on a
   * worker for `service`: the pool seals it like a buyer would, without a
   * buyer binding, and marks its frame as a check, so workers cap it as one.
   * Only this path marks a check: a buyer's request never takes it.
   */
  async probe(service: string, body: Uint8Array, requestId: string, path = '/v1/chat/completions', worker = this.pickWorker(service)): Promise<PlainResponse> {
    if (!worker) throw new NoWorkerAvailableError(service, { busy: this.busyFor(service) });
    return this.sealedRoundTrip(worker, body, requestId, path, this.opts.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  }

  private async sealedRoundTrip(worker: ConnectedWorker, body: Uint8Array, requestId: string, path: string, timeoutMs: number): Promise<PlainResponse> {
    const sealed = await sealRequest({ body, worker: worker.address, workerKey: worker.certificate.key, route: { method: 'POST', path } });
    const req: DispatchRequest = { requestId, method: 'POST', path, headers: { 'content-type': 'application/json' }, body: sealed.body };
    const bytes = requestFrameBytes(req, true);
    if (bytes > MAX_FRAME_BYTES) throw new RequestTooLargeError(bytes, MAX_FRAME_BYTES);
    return new Promise((resolve, reject) => {
      let status = 0;
      let headers: Record<string, string> = {};
      const chunks: Uint8Array[] = [];
      this.send(worker, req, {
        onStart: (code, responseHeaders) => { status = code; headers = responseHeaders; },
        onChunk: (data) => { chunks.push(data); },
        onEnd: () => {
          try {
            const raw = Buffer.concat(chunks);
            const streamed = (headers['content-type'] ?? '').includes('text/event-stream');
            const plain = streamed ? sealed.opener.pushStream(raw, status) : sealed.opener.openBody(raw, status);
            resolve({ status, headers, body: plain });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        },
        onError: reject,
      }, undefined, { firstByteTimeoutMs: timeoutMs, maxBytes: MAX_CHECK_RESPONSE_BYTES, check: true });
    });
  }

  /** Whether a worker serves `service` but can't take a request now only for a while (no free slot, or renewing). */
  private busyFor(service: string): boolean {
    const now = Date.now();
    return [...this.workers.values()].some((worker) => onlyBusy(this.unavailable(worker, service, now)));
  }

  /** Fold one finished request's decode speed into the worker's average. */
  recordThroughput(address: string, outputTokens: number, streamMs: number): void {
    const worker = this.workers.get(address.toLowerCase());
    if (!worker || outputTokens < MIN_SPEED_TOKENS || streamMs < MIN_SPEED_STREAM_MS) return;
    // Kept in the rank (and the ledger), so it survives reconnects and the dashboard ranks by it too.
    recordSpeed(worker.rank, outputTokens / (streamMs / 1000));
    this.opts.ledger.saveRank(worker.address, worker.rank, this.priority(worker.address));
  }

  /** Timing of a finished dispatch, read once by the provider when the request is charged. */
  takeTiming(address: string, dispatchId: string): RequestTiming | null {
    const worker = this.workers.get(address.toLowerCase());
    const timing = worker?.finished.get(dispatchId) ?? null;
    worker?.finished.delete(dispatchId);
    return timing;
  }

  private priority(address: string): number {
    return this.opts.workerPriority?.get(address) ?? 1;
  }

  /**
   * The best-ranked worker for `service` that is free, not benched, and not
   * excluded by the operator (ranking.ts); for assignments, recent
   * assignments count as load too, so new buyers spread out.
   */
  private pickWorker(service: string, forAssignment = false): ConnectedWorker | null {
    return this.rankedWorkers(service, forAssignment)[0] ?? null;
  }

  /** The workers a buyer may be assigned: those with a free slot, or, when all are busy, the busy ones (requests wait for a slot). */
  private assignable(service: string, eligible: (worker: ConnectedWorker) => boolean): ConnectedWorker[] {
    const free = this.rankedWorkers(service, true).filter(eligible);
    return free.length > 0 ? free : this.rankedWorkers(service, true, true).filter(eligible);
  }

  /** The `models` field of a frame: the model each pinned service runs, when any is pinned. */
  private pinnedModels(): { models: Record<string, string> } {
    return { models: Object.fromEntries(this.opts.models ?? []) };
  }

  /** Whether `worker` is one the buyer's assignment policy accepts (what the pool can see of it). */
  private meetsPolicy(worker: ConnectedWorker, policy: AssignPolicy): boolean {
    if (policy.workers && !policy.workers.has(worker.address)) return false;
    // A buyer that names no proof type is one from before buyers could challenge a worker: it checks a Mac by
    // the evidence sent with the assignment and would encrypt to any other machine unchecked, so it gets Macs only.
    if (!(policy.proofs ?? LEGACY_BUYER_PROOFS).has(worker.proof.type)) return false;
    if (policy.chips && worker.proof.type === SEALED_SPARK_PROOF && !policy.chips.has(worker.chip)) return false;
    const mac = worker.proof.type === APPLE_MAC_PROOF;
    if (policy.appleVerifiedBoundMacs && !mac) return false;
    if (policy.teamIds && !(mac && worker.attestation?.teamId && policy.teamIds.has(worker.attestation.teamId))) return false;
    return true;
  }

  /** Every worker that could take a request for `service` now (or, with `busyToo`, once it has a slot), best-ranked first. */
  private rankedWorkers(service: string, forAssignment: boolean, busyToo = false): ConnectedWorker[] {
    const now = Date.now();
    const candidates: ConnectedWorker[] = [];
    for (const worker of this.workers.values()) {
      const reason = this.unavailable(worker, service, now);
      if (reason !== null && !(busyToo && reason.kind === 'capacity')) continue;
      worker.assignedAt = worker.assignedAt.filter((at) => now - at < ASSIGNMENT_WEIGHT_MS);
      candidates.push(worker);
    }
    return this.byScore(candidates, forAssignment);
  }

  /** `workers` ordered by rank score (ranking.ts), highest first; ties keep their order. */
  private byScore(workers: ConnectedWorker[], forAssignment: boolean): ConnectedWorker[] {
    return rankWorkers(workers, (worker) => ({
      reliability: worker.rank.reliability,
      tokensPerSecond: worker.rank.tokensPerSecond,
      priority: this.priority(worker.address),
      load: (worker.inflight.size + (forAssignment ? worker.assignedAt.length : 0)) / worker.maxConcurrency,
    }));
  }

  /** Fold a buyer dispatch's outcome into the worker's rank, and record it for the dashboard. */
  private recordDispatch(worker: ConnectedWorker, entry: InFlight, ok: boolean, failure?: { reason: string; bench: boolean }): void {
    if (!entry.ranked) return;
    const at = Date.now();
    const firstByteMs = entry.firstByteAt !== null ? entry.firstByteAt - entry.startedAt : undefined;
    const wasBenched = at < worker.rank.benchedUntil;
    recordOutcome(worker.rank, { ok, at, ...(failure?.bench ? { bench: true } : {}), ...(firstByteMs !== undefined ? { firstByteMs } : {}) });
    this.opts.ledger.recordDispatch({ worker: worker.address, ok, at, ...(failure ? { reason: failure.reason } : {}), ...(firstByteMs !== undefined ? { firstByteMs } : {}) });
    this.opts.ledger.saveRank(worker.address, worker.rank, this.priority(worker.address), at);
    if (!wasBenched && at < worker.rank.benchedUntil) {
      this.log(`worker ${worker.address} failed a request (${failure?.reason}); benched for ${Math.round((worker.rank.benchedUntil - at) / 1000)}s`);
    }
  }

  /**
   * Rank a completed answer by its status. A server error or a 429 is the
   * worker's failure (benched like any other; its headers already reached the
   * buyer, so it is not failed over). Any other 4xx is the buyer's request at
   * fault and never counts against the worker.
   */
  private recordAnswer(worker: ConnectedWorker, entry: InFlight): void {
    const status = entry.status ?? 200;
    if (status < 400) this.recordDispatch(worker, entry, true);
    else if (status >= 500 || status === 429) this.recordDispatch(worker, entry, false, { reason: `http-${status}`, bench: true });
  }

  /** Returns the dispatch ID (empty when `signal` had already aborted). */
  private send(
    worker: ConnectedWorker,
    req: DispatchRequest,
    handlers: DispatchHandlers,
    signal?: AbortSignal,
    opts: { firstByteTimeoutMs?: number; maxBytes?: number; ranked?: boolean; check?: boolean } = {},
  ): string {
    if (signal?.aborted) {
      handlers.onError(new Error('Request aborted'));
      return '';
    }
    const table = worker.inflight;
    const firstByteTimeoutMs = opts.firstByteTimeoutMs ?? this.opts.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
    const acceptTimeoutMs = Math.min(firstByteTimeoutMs, this.opts.acceptTimeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS);
    const idleTimeoutMs = this.opts.responseIdleTimeoutMs ?? DEFAULT_RESPONSE_IDLE_TIMEOUT_MS;
    // Each buyer connection names its own request IDs, so two can collide on one worker.
    const dispatchId = randomUUID();
    const cancel = (error: Error, failure?: { reason: string; bench: boolean }): void => {
      if (table.get(dispatchId) !== entry) return;
      sendFrame(worker.ws, { t: 'cancel', id: dispatchId });
      this.failDispatch(worker, dispatchId, entry, error, failure);
    };
    const onAbort = (): void => cancel(new Error('Request aborted'));
    const arm = (ms: number, message: string, failure?: { reason: string; bench: boolean }): void => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => cancel(new Error(message), failure), ms);
    };
    const noAnswer = { reason: 'timeout', bench: true };
    const entry: InFlight = {
      handlers,
      started: false,
      accepted: false,
      ranked: opts.ranked ?? false,
      timer: null,
      accept: () => {
        entry.accepted = true;
        arm(firstByteTimeoutMs, `Worker ${worker.address} did not answer within ${firstByteTimeoutMs}ms`, noAnswer);
      },
      touch: () => arm(idleTimeoutMs, `Worker ${worker.address} sent nothing for ${idleTimeoutMs}ms`, { reason: 'idle', bench: false }),
      // The buyer, not the worker, is behind: never counted against the worker.
      stall: () => arm(idleTimeoutMs, `The buyer's connection took nothing for ${idleTimeoutMs}ms`),
      cancel,
      behind: null,
      queued: [],
      queuedBytes: 0,
      endedAt: null,
      bytes: 0,
      maxBytes: opts.maxBytes ?? MAX_RESPONSE_BYTES,
      release: () => signal?.removeEventListener('abort', onAbort),
      startedAt: Date.now(),
      firstByteAt: null,
      streamed: false,
      status: null,
    };
    // The worker must pick the request up quickly, then start answering in time.
    arm(acceptTimeoutMs, `Worker ${worker.address} did not take the request within ${acceptTimeoutMs}ms`, noAnswer);
    table.set(dispatchId, entry);
    if (entry.ranked) this.buyerInflight += 1;
    // A new request waits on no buyer: a connection paused for slow buyers is read again.
    this.updatePaused(worker);
    signal?.addEventListener('abort', onAbort, { once: true });
    sendFrame(worker.ws, requestFrame(req, dispatchId, encodeBody(req.body), opts.check));
    return dispatchId;
  }

  /** End a failed dispatch: clear it, count it against the worker when `failure` says so, and tell the caller. */
  private failDispatch(worker: ConnectedWorker, dispatchId: string, entry: InFlight, error: Error, failure?: { reason: string; bench: boolean }): void {
    this.finish(worker, dispatchId);
    if (failure) this.recordDispatch(worker, entry, false, failure);
    entry.handlers.onError(error);
  }

  /**
   * Hand the buyer a chunk. When its connection is behind, the chunks that
   * follow queue on this dispatch alone (up to MAX_QUEUED_RESPONSE_BYTES) until
   * it catches up, so one slow buyer never holds up the other requests on the
   * worker's connection; that connection is paused only while all of them wait
   * on their buyers.
   */
  private deliver(worker: ConnectedWorker, dispatchId: string, entry: InFlight, data: Uint8Array): void {
    const writable = entry.handlers.onChunk(data);
    if (!writable) return;
    entry.behind = writable;
    entry.stall();
    this.updatePaused(worker);
    const caughtUp = (): void => {
      if (entry.behind !== writable) return;
      entry.behind = null;
      const current = (): boolean => worker.inflight.get(dispatchId) === entry;
      while (current() && !entry.behind && entry.queued.length > 0) {
        const next = entry.queued.shift()!;
        entry.queuedBytes -= next.length;
        this.deliver(worker, dispatchId, entry, next);
      }
      if (!current() || entry.behind) return;
      if (entry.endedAt !== null) this.complete(worker, dispatchId, entry);
      else entry.touch();
      this.updatePaused(worker);
    };
    // A failed write releases it too: the buyer's abort cancels the request.
    writable.then(caughtUp, caughtUp);
  }

  /** Queue a chunk for a buyer that is behind; one that falls too far behind has its request cancelled. */
  private enqueue(entry: InFlight, data: Uint8Array): void {
    entry.queued.push(data);
    entry.queuedBytes += data.length;
    if (entry.queuedBytes > MAX_QUEUED_RESPONSE_BYTES) {
      entry.cancel(new Error(`The buyer's connection fell more than ${MAX_QUEUED_RESPONSE_BYTES} bytes behind the worker's answer`));
    }
  }

  /**
   * Read `worker`'s connection only while some request on it does not wait on
   * its buyer: nothing it sends for those could be delivered yet, and the rest
   * must keep flowing.
   */
  private updatePaused(worker: ConnectedWorker): void {
    let paused = worker.inflight.size > 0;
    for (const entry of worker.inflight.values()) {
      if (!entry.behind) {
        paused = false;
        break;
      }
    }
    if (paused === worker.paused) return;
    worker.paused = paused;
    if (paused) {
      worker.ws.pause();
      return;
    }
    worker.missedPings = 0;
    // Outside the caller's frame: the backlog first, in order, then the socket (a frame can pause it again).
    queueMicrotask(() => {
      while (!worker.paused && worker.backlog.length > 0 && this.workers.get(worker.address) === worker) {
        this.handleFrame(worker, worker.backlog.shift()!);
      }
      if (!worker.paused) worker.ws.resume();
    });
  }

  /**
   * A response the worker ended and the buyer's connection took whole: rank it,
   * keep its timing, and tell the caller. A buyer's answer is owed only once
   * its end reaches the buyer, so the worker hears `delivered` or `cancel` when
   * the caller says which (awaitDelivery).
   */
  private complete(worker: ConnectedWorker, dispatchId: string, entry: InFlight): void {
    // Before finish(): a renewing worker's connection stays open for the decision.
    const delivered = entry.ranked ? this.awaitDelivery(worker, dispatchId) : () => {};
    this.finish(worker, dispatchId);
    this.recordAnswer(worker, entry);
    // Paid requests are charged right after they end; free ones never read this.
    const timing = { startedAt: entry.startedAt, firstByteAt: entry.firstByteAt, endedAt: entry.endedAt ?? Date.now(), streamed: entry.streamed };
    worker.finished.set(dispatchId, timing);
    setTimeout(() => { if (worker.finished.get(dispatchId) === timing) worker.finished.delete(dispatchId); }, 60_000).unref();
    entry.handlers.onEnd(delivered);
  }

  /**
   * Hold the worker's word on `dispatchId` until the caller says whether its
   * end reached the buyer, then send it (`delivered` or `cancel`); without
   * that word in DELIVERY_DECISION_MS, `cancel`.
   */
  private awaitDelivery(worker: ConnectedWorker, dispatchId: string): DeliveryDecision {
    const decide = (delivered: boolean): void => {
      const timer = worker.undecided.get(dispatchId);
      if (!timer) return;
      clearTimeout(timer);
      worker.undecided.delete(dispatchId);
      sendFrame(worker.ws, delivered ? { t: 'delivered', id: dispatchId } : { t: 'cancel', id: dispatchId });
      // Sent before a renewal close, which waits for it.
      this.closeIfDrained(worker);
    };
    const timer = setTimeout(() => decide(false), DELIVERY_DECISION_MS);
    timer.unref();
    worker.undecided.set(dispatchId, timer);
    return decide;
  }

  private finish(worker: ConnectedWorker, dispatchId: string): void {
    const entry = worker.inflight.get(dispatchId);
    if (entry?.timer) clearTimeout(entry.timer);
    entry?.release();
    if (entry?.ranked) this.buyerInflight -= 1;
    worker.inflight.delete(dispatchId);
    this.updatePaused(worker);
    this.closeIfDrained(worker);
    this.wakeWaiting();
  }

  /** Close a renewing worker's connection once nothing is in flight on it and no delivery word is still to be sent. */
  private closeIfDrained(worker: ConnectedWorker): void {
    // Still connected (drop() fails what a gone worker had, and must not take that for a renewal).
    if (worker.renewing && worker.inflight.size === 0 && worker.undecided.size === 0 && this.workers.get(worker.address) === worker) {
      this.closeToRenew(worker);
    }
  }

  private accept(ws: WebSocket): void {
    const nonce = randomBytes(32).toString('hex');
    const helloTimer = setTimeout(() => {
      this.log('a connection sent no valid hello in time; closing it');
      ws.close(4001, 'no hello');
    }, HELLO_TIMEOUT_MS);
    // The pinned models go out before the join too: a Mac whose model failed to load is refused, and needs
    // the list to pick another.
    const models = this.pinnedModels();
    sendFrame(ws, { t: 'challenge', version: COLONY_POOL_PROTOCOL_VERSION, pool: this.opts.poolId, nonce, seller: this.opts.seller, ...models });
    let worker: ConnectedWorker | null = null;
    /** Its hello, while it proves its machine; services it offers meanwhile replace the hello's. */
    let joining: Extract<WorkerFrame, { t: 'hello' }> | null = null;
    const proofs = new ProofRequests(ws);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const frame = parseWorkerFrame(data.toString());
      if (!frame) {
        this.log(`ignored a malformed frame from ${worker?.address ?? 'an unauthenticated connection'}`);
        return;
      }
      if (frame.t === 'proof') {
        proofs.settle(frame.id, frame.evidence);
        return;
      }
      if (frame.t === 'attestation') {
        proofs.settle(frame.attestation.nonce, frame.attestation);
        return;
      }
      if (!worker) {
        if (joining) {
          if (frame.t === 'services') {
            joining.services = frame.services;
            if (frame.models) joining.models = frame.models;
          }
          return;
        }
        if (frame.t === 'stats-hello') {
          clearTimeout(helloTimer);
          const address = this.signer(ws, nonce, frame);
          if (!address) return;
          sendFrame(ws, { t: 'stats', id: 'stats', stats: this.opts.ledger.stats(address) });
          ws.close(1000, 'stats sent');
          return;
        }
        if (frame.t !== 'hello') return;
        clearTimeout(helloTimer);
        joining = frame;
        // Pinged while it proves itself, so a slow proof is not taken for a vanished pool.
        const keepalive = setInterval(() => ws.ping(), this.opts.heartbeatIntervalMs ?? PING_INTERVAL_MS);
        ws.once('close', () => clearInterval(keepalive));
        this.join(ws, nonce, joining, proofs, (joined) => {
          clearInterval(keepalive); // from here the pool's own pings cover it
          worker = joined;
        }).catch((err: unknown) => {
          this.log(`could not admit a worker: ${err instanceof Error ? err.message : String(err)}`);
          ws.close(1011, 'join failed');
        });
        return;
      }
      if (worker.paused || worker.backlog.length > 0) {
        worker.backlog.push(frame);
        return;
      }
      this.handleFrame(worker, frame);
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      proofs.close();
      if (worker) this.drop(worker);
    });
    ws.on('error', () => ws.terminate());
  }

  /** The allowed worker address that signed the challenge, or null once the connection is rejected. */
  private signer(ws: WebSocket, nonce: string, hello: { address: string; signature: string }): string | null {
    let address: string;
    try {
      address = verifyMessage(workerAuthMessage(this.opts.poolId, nonce), hello.signature).toLowerCase();
    } catch {
      address = '';
    }
    if (!address || address !== hello.address.toLowerCase()) {
      this.reject(ws, 'signature does not match address');
      return null;
    }
    if (this.opts.allowedWorkers && !this.opts.allowedWorkers.has(address)) {
      this.reject(ws, 'worker is not on this pool\'s allow-list');
      return null;
    }
    return address;
  }

  /**
   * Admits a worker once it signed the challenge, certified its key and proved
   * that key is held by a locked machine. `admitted` gets it before its welcome
   * is sent, so no frame that follows the welcome finds it missing.
   */
  private async join(
    ws: WebSocket,
    nonce: string,
    hello: Extract<WorkerFrame, { t: 'hello' }>,
    proofs: ProofRequests,
    admitted: (worker: ConnectedWorker) => void,
  ): Promise<void> {
    // Kept with the connection's row in the ledger, so it is bounded before anything is written.
    if (hello.agent !== undefined && Buffer.byteLength(hello.agent, 'utf8') > MAX_AGENT_BYTES) {
      this.reject(ws, `agent name is longer than ${MAX_AGENT_BYTES} bytes`);
      return;
    }
    const address = this.signer(ws, nonce, hello);
    if (!address) return;
    const certificate: WorkerKeyCertificate = {
      worker: address,
      key: hello.encryption.key.toLowerCase(),
      expires: hello.encryption.expires,
      certificate: hello.encryption.certificate,
      pool: this.opts.seller,
      ...(hello.encryption.attestationKey ? { attestationKey: hello.encryption.attestationKey.toLowerCase() } : {}),
    };
    if (!verifyWorkerKeyCertificate(certificate, this.opts.seller, Math.floor(Date.now() / 1000) + MIN_CERTIFICATE_LIFETIME_S)) {
      this.reject(ws, 'encryption key certificate is invalid, expired, or for another seller');
      return;
    }
    const attestationKey = certificate.attestationKey;
    const claim = hello.proof ?? (attestationKey ? { type: APPLE_MAC_PROOF, identity: { attestationKey } } : undefined);
    const device = new MacDevice({
      log: (line) => this.log(line),
      ...(this.opts.deviceAttestor ? { attestor: this.opts.deviceAttestor } : {}),
      ...(this.opts.deviceBindings ? { bindings: this.opts.deviceBindings } : {}),
      ...(this.opts.deviceAttestationRoots ? { roots: this.opts.deviceAttestationRoots } : {}),
      ...(this.opts.deviceAttestationIntervalMs ? { retryMs: this.opts.deviceAttestationIntervalMs } : {}),
    });
    if (!isWorkerProofClaim(claim)) {
      this.reject(ws, 'the worker claims no proof of a locked machine');
      return;
    }
    // Back to renew its certificate, and now proving itself, which can take longer than the grace it was
    // given to reconnect: requests sealed for it keep waiting (each to its own deadline) until that ends.
    // Proofs take as long as they take, so a newer connection of this worker can finish first.
    const order = ++this.joins;
    const orders = this.joinOrders.get(address) ?? { latest: 0, admitted: 0, pending: 0 };
    orders.latest = order;
    orders.pending += 1;
    this.joinOrders.set(address, orders);
    /** No newer connection of this worker has started joining. */
    const latest = (): boolean => orders.latest === order;
    const renewing = this.reconnecting.has(address);
    if (renewing) this.reconnecting.set(address, Infinity);
    let proven: { until: number; attestation: WorkerAttestation | null };
    try {
      proven = await this.prove(proofs, device, claim, certificate);
    } catch (err) {
      orders.pending -= 1;
      if (renewing && latest()) this.reconnecting.delete(address);
      this.forgetJoins(address);
      // A Mac app from before the proof gate picks its model only once it has joined, so with none loaded
      // it can never pass: its owner is told what to do, in the one message such an app shows.
      const hint = claim.type === APPLE_MAC_PROOF && Object.keys(hello.models ?? {}).length === 0 ? '. If this Mac has no model loaded yet, update the Antseed app: this pool admits a Mac only once its model runs' : '';
      this.reject(ws, `no proof of a locked machine: ${err instanceof Error ? err.message : String(err)}${hint}`);
      return;
    }
    orders.pending -= 1;
    // Gone while it proved itself.
    if (ws.readyState !== ws.OPEN) {
      if (renewing && latest()) this.reconnecting.delete(address);
      this.forgetJoins(address);
      return;
    }
    // A connection that began joining after this one is already in: this one is the stale socket.
    if (orders.admitted > order) {
      this.forgetJoins(address);
      ws.close(4002, 'replaced by a new connection');
      return;
    }
    orders.admitted = order;
    this.reconnecting.delete(address);
    // One connection per worker: a reconnect replaces the stale socket, and shares its rank (which the
    // requests still on it go on updating).
    const replaced = this.workers.get(address);
    replaced?.ws.close(4002, 'replaced by a new connection');
    // Its rank survives reconnects and pool restarts through the ledger, which saves every change, so a flaky Mac can't reset it.
    const loaded = replaced ? null : this.opts.ledger.loadRank(address);
    const rank = replaced?.rank ?? loaded ?? newRank();
    // Saved with the current priority, but not an unknown wallet's untouched rank at the default weight: joining
    // alone writes no row for it (its rank is saved once it changes).
    if (loaded || !isNewRank(rank) || this.priority(address) !== 1) this.opts.ledger.saveRank(address, rank, this.priority(address));

    const worker: ConnectedWorker = {
      address,
      agent: hello.agent ?? 'unknown',
      ws,
      certificate,
      proof: claimFields(claim),
      chip: claim.type === SEALED_SPARK_PROOF ? sparkChip(claim) : '',
      provenUntil: proven.until,
      proofTimer: null,
      proofs,
      attestation: proven.attestation,
      device,
      models: hello.models ?? {},
      serveFree: hello.serveFree,
      servePaid: hello.servePaid !== false,
      renewTimer: null,
      renewing: false,
      closedToRenew: false,
      connectionId: this.opts.ledger.recordConnect(address, hello.agent),
      maxConcurrency: Math.max(1, Math.min(MAX_WORKER_CONCURRENCY, Math.floor(hello.maxConcurrency))),
      offered: new Set(),
      verified: new Set(),
      inflight: new Map(),
      undecided: new Map(),
      finished: new Map(),
      checks: Promise.resolve(),
      assignedAt: [],
      missedPings: 0,
      paused: false,
      backlog: [],
      rank,
    };
    ws.on('pong', () => { worker.missedPings = 0; });
    this.workers.set(address, worker);
    admitted(worker);
    const { accepted, rejected } = this.setOffered(worker, hello.services);
    // Requests waiting for this worker (its previous connection was renewing) can go to it now.
    this.wakeWaiting();
    // Every catalog price, not only the services offered now: a worker that joined paused offers none, and resumes on this welcome.
    // And the model each pinned service runs, so a worker without one can let its owner pick.
    const models = this.pinnedModels();
    sendFrame(ws, { t: 'welcome', workerId: address, accepted, rejected, workerShareBps: this.opts.workerShareBps, prices: this.opts.prices ?? {}, ...models });
    this.log(`worker ${address} joined (${worker.agent}) offering ${accepted.join(', ') || 'nothing'}`);
    this.noteAttestedModels(worker, null);
    this.scheduleProof(worker);
    const renewInMs = (certificate.expires - CERTIFICATE_RENEW_MARGIN_S) * 1000 - Date.now();
    worker.renewTimer = setTimeout(() => this.renew(worker), Math.max(MIN_CERTIFICATE_LIFETIME_S * 500, renewInMs));
    worker.renewTimer.unref();
  }

  /**
   * Challenges the worker and verifies its answer: returns until when its proof
   * lasts, and a Mac's attestation of itself. Throws when it has no proof.
   */
  private async prove(
    proofs: ProofRequests,
    device: MacDevice,
    claim: unknown,
    certificate: WorkerKeyCertificate,
    stalled?: () => boolean,
  ): Promise<{ until: number; attestation: WorkerAttestation | null }> {
    const timeout = this.opts.proofTimeoutMs ?? PROOF_REPLY_MS;
    let pending = beginWorkerProof(claim, certificate, this.opts);
    let evidence = await proofs.ask(pending, timeout, stalled);
    let attestation: WorkerAttestation | null = null;
    if (pending.type === APPLE_MAC_PROOF) {
      // Apple is asked about the Mac the app names, which can take the MDM a while: the app is then
      // challenged again, so what is verified is fresh. Apple is asked once a round: a second lookup
      // for the same Mac could outlast the second challenge, and the verification below binds the
      // first answer to the Mac the second report names.
      const first = evidence as WorkerAttestation;
      const apple = await device.attest(certificate, first);
      pending = beginWorkerProof(claim, certificate, this.opts);
      attestation = await proofs.ask(pending, timeout, stalled) as WorkerAttestation;
      const sameMac = attestation?.udid === first.udid && attestation?.serial === first.serial;
      evidence = { attestation, device: sameMac ? apple : await device.attest(certificate, attestation) };
    }
    return { until: pending.verify(evidence).validUntil, attestation };
  }

  /** Challenge the worker again later; one that no longer proves its machine is disconnected. */
  private scheduleProof(worker: ConnectedWorker): void {
    worker.proofTimer = setTimeout(() => {
      const current = (): boolean => this.workers.get(worker.address) === worker;
      this.prove(worker.proofs, worker.device, worker.proof, worker.certificate, () => worker.paused).then(
        ({ until, attestation }) => {
          if (!current()) return;
          worker.provenUntil = until;
          const previous = worker.attestation;
          worker.attestation = attestation;
          this.noteAttestedModels(worker, previous);
          this.scheduleProof(worker);
          this.emitChangeIfNeeded();
        },
        (err: unknown) => {
          if (!current()) return;
          this.log(`worker ${worker.address} no longer proves its machine (${err instanceof Error ? err.message : String(err)}); disconnecting it`);
          worker.provenUntil = 0;
          worker.ws.close(4004, 'proof of a locked machine failed');
          this.emitChangeIfNeeded();
        },
      );
    }, this.opts.proofIntervalMs ?? PROOF_INTERVAL_MS);
    worker.proofTimer.unref();
  }

  /** Why a service pinned with a files digest can't route to `worker`: its latest attestation doesn't name that checkpoint. */
  private unattestedModel(worker: ConnectedWorker, service: string): string | null {
    const pin = this.opts.models?.get(service);
    const expected = pin === undefined ? undefined : splitModelPin(pin);
    if (!expected?.sha256) return null;
    const attested = worker.attestation?.models?.[service];
    if (attested?.model === expected.model && attested.sha256 === expected.sha256) return null;
    return `does not attest ${expected.model} with the pinned files for ${service}`;
  }

  /** Log the checkpoints a worker attests when they change, so an operator can pin their digests. */
  private noteAttestedModels(worker: ConnectedWorker, previous: WorkerAttestation | null): void {
    for (const [service, attested] of Object.entries(worker.attestation?.models ?? {})) {
      const before = previous?.models?.[service];
      if (before && attestedModelKey(before) === attestedModelKey(attested)) continue;
      const { witness } = attested;
      const engine = witness ? `${witness.path}, engine ${witness.engine}, binary ${witness.binary}, text ${witness.text}` : 'none';
      this.log(`worker ${worker.address} attests ${attested.model} for ${service}, files sha256 ${attested.sha256}, engine binary ${attested.engine}, engine witness ${engine}`);
    }
  }

  /**
   * Renew a worker's key certificate without cutting its requests: it takes
   * no new ones (they go to the buyer's other recipients, or wait for it to
   * come back), and once those it has finish, or after RENEW_DRAIN_MAX_MS,
   * the pool closes the connection with 4006 and the worker reconnects at
   * once with a fresh certificate for the same key. The close is the pool's
   * doing, so it never counts against the worker (see drop()).
   */
  private renew(worker: ConnectedWorker): void {
    if (this.workers.get(worker.address) !== worker || worker.renewing) return;
    worker.renewing = true;
    worker.renewTimer = null;
    // Requests in flight, and answers whose delivery word the worker has yet to hear.
    const pending = (): number => worker.inflight.size + worker.undecided.size;
    if (pending() === 0) {
      this.log(`worker ${worker.address}'s key certificate expires soon; reconnecting it to renew`);
      this.closeToRenew(worker);
      return;
    }
    const drainMs = Math.max(0, Math.min(RENEW_DRAIN_MAX_MS, worker.certificate.expires * 1000 - Date.now() - RENEW_DRAIN_SAFETY_MS));
    this.log(`worker ${worker.address}'s key certificate expires soon; reconnecting it to renew once its ${pending()} request(s) finish (at most ${Math.round(drainMs / 1000)}s)`);
    worker.renewTimer = setTimeout(() => {
      this.log(`worker ${worker.address} still has ${pending()} request(s) after ${Math.round(drainMs / 1000)}s; reconnecting it to renew anyway`);
      this.closeToRenew(worker);
    }, drainMs);
    worker.renewTimer.unref();
  }

  private closeToRenew(worker: ConnectedWorker): void {
    if (worker.renewTimer) clearTimeout(worker.renewTimer);
    worker.renewTimer = null;
    worker.closedToRenew = true;
    worker.ws.close(4006, 'renew key certificate');
  }

  /** Only a worker whose certificate and proof both still stand gets buyers. */
  private routable(worker: ConnectedWorker): boolean {
    const now = Math.floor(Date.now() / 1000);
    return worker.certificate.expires > now + WORKER_CERTIFICATE_USABILITY_MARGIN_S && worker.provenUntil > now;
  }

  private reject(ws: WebSocket, message: string): void {
    this.log(`rejected a worker: ${message}`);
    sendFrame(ws, { t: 'error', message });
    // A close reason holds 123 bytes at most; the error frame carries the whole message.
    ws.close(4003, Buffer.byteLength(message) <= MAX_CLOSE_REASON_BYTES ? message : 'rejected');
  }

  /**
   * Why `worker` must not be offered `service` over its price direction alone (free or paid),
   * ready to log; null when its direction is one the worker actually serves. Shared by both
   * directions, which are otherwise the same check and the same consequence (the worker would
   * refuse every buyer request for it) mirrored across `serveFree`/`servePaid`.
   */
  private priceDirectionRefusal(worker: ConnectedWorker, service: string): string | null {
    const free = this.isFree(service);
    if (free && !worker.serveFree) return `worker ${worker.address} does not serve free requests; not routing ${service}`;
    // A ram-only worker has no channel verifier, so it would refuse every paid request the same way.
    if (!free && !worker.servePaid) return `worker ${worker.address} does not serve paid requests; not routing ${service}`;
    return null;
  }

  private setOffered(worker: ConnectedWorker, services: string[]): { accepted: string[]; rejected: string[] } {
    const accepted: string[] = [];
    const rejected: string[] = [];
    for (const service of new Set(services)) {
      const pin = this.opts.models?.get(service);
      const expected = pin === undefined ? undefined : splitModelPin(pin).model;
      const priceRefusal = this.priceDirectionRefusal(worker, service);
      if (!this.catalog.has(service)) {
        rejected.push(service);
      } else if (priceRefusal !== null) {
        this.log(priceRefusal);
        rejected.push(service);
      } else if (expected !== undefined && worker.models[service] !== expected) {
        this.log(`worker ${worker.address} runs ${worker.models[service] ?? 'an unnamed model'} for ${service}, not ${expected}; not routing it`);
        rejected.push(service);
      } else {
        accepted.push(service);
      }
    }
    worker.offered = new Set(accepted);
    for (const service of [...worker.verified]) {
      if (!worker.offered.has(service)) worker.verified.delete(service);
    }
    for (const service of accepted) {
      if (worker.verified.has(service)) continue;
      if (this.opts.verifyOnJoin) worker.checks = worker.checks.then(() => this.verify(worker, service));
      else worker.verified.add(service);
    }
    this.emitChangeIfNeeded();
    return { accepted, rejected };
  }

  /** Whether the pool prices `service` at zero, as workers read it from the welcome. */
  private isFree(service: string): boolean {
    const price = this.opts.prices?.[service];
    return price !== undefined && !isChargeablePrice(price);
  }

  /** A short completion the worker must answer correctly before buyers reach it. */
  private async verify(worker: ConnectedWorker, service: string): Promise<void> {
    // Wait for a free slot, so the check never pushes the worker past its capacity. For as long as it
    // takes: a service offered again while an earlier answer still streams would otherwise stay unrouted.
    while (worker.inflight.size >= worker.maxConcurrency) {
      if (this.workers.get(worker.address) !== worker || !worker.offered.has(service)) return;
      await new Promise((resolve) => setTimeout(resolve, CHECK_SLOT_POLL_MS));
    }
    // A renewing worker is checked again when it reconnects.
    if (this.workers.get(worker.address) !== worker || !worker.offered.has(service) || worker.verified.has(service) || worker.renewing) return;
    const body = new TextEncoder().encode(JSON.stringify({
      model: service,
      messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
      max_tokens: 16,
      stream: false,
    }));
    const passed = await this.sealedRoundTrip(worker, body, `canary-${randomUUID()}`, '/v1/chat/completions', CANARY_TIMEOUT_MS)
      .then((response) => response.status === 200 && saysReady(Buffer.from(response.body)))
      .catch(() => false);
    if (this.workers.get(worker.address) !== worker || !worker.offered.has(service)) return;
    if (passed) {
      worker.verified.add(service);
      this.emitChangeIfNeeded();
      this.wakeWaiting();
    } else {
      this.log(`worker ${worker.address} failed the check for ${service}; not routing it`);
    }
  }

  private handleFrame(worker: ConnectedWorker, frame: WorkerFrame): void {
    switch (frame.t) {
      case 'services':
        if (frame.models) worker.models = frame.models;
        this.setOffered(worker, frame.services);
        return;
      case 'stats-request':
        sendFrame(worker.ws, { t: 'stats', id: frame.id, stats: this.opts.ledger.stats(worker.address) });
        return;
      case 'accepted': {
        const entry = worker.inflight.get(frame.id);
        if (entry && !entry.accepted && !entry.started) entry.accept();
        return;
      }
      case 'response-start': {
        const entry = worker.inflight.get(frame.id);
        if (!entry || entry.started) return;
        entry.started = true;
        entry.accepted = true;
        entry.firstByteAt = Date.now();
        entry.status = frame.status;
        entry.streamed = Object.entries(frame.headers ?? {})
          .some(([name, value]) => name.toLowerCase() === 'content-type' && String(value).includes('text/event-stream'));
        entry.touch();
        entry.handlers.onStart(frame.status, frame.headers);
        return;
      }
      case 'response-chunk': {
        const entry = worker.inflight.get(frame.id);
        if (!entry?.started || entry.endedAt !== null) return;
        const data = decodeBody(frame.data);
        entry.bytes += data.length;
        if (entry.bytes > entry.maxBytes) {
          entry.cancel(new Error(`Worker ${worker.address} sent more than ${entry.maxBytes} bytes`), { reason: 'oversize', bench: false });
          return;
        }
        if (entry.behind) {
          this.enqueue(entry, data);
          return;
        }
        entry.touch();
        this.deliver(worker, frame.id, entry, data);
        return;
      }
      case 'response-end': {
        const entry = worker.inflight.get(frame.id);
        if (!entry?.started || entry.endedAt !== null) return;
        entry.endedAt = Date.now();
        // Still behind: it completes once the buyer has taken what is queued.
        if (!entry.behind) this.complete(worker, frame.id, entry);
        return;
      }
      case 'response-error': {
        const entry = worker.inflight.get(frame.id);
        if (!entry) return;
        // Workers refuse a request (its channel, its binding, their capacity) before
        // `accepted`, and fail one they took (the model threw or timed out) after it.
        // Only the second is the worker's fault: a refusal the buyer caused never
        // counts against it, or anyone could sink a Mac's rank with bad requests.
        const failure = entry.accepted ? { reason: 'worker-error', bench: !entry.started } : undefined;
        this.failDispatch(worker, frame.id, entry, new Error(`Worker ${worker.address}: ${frame.message}`), failure);
        return;
      }
      case 'proof':
      case 'attestation':
      case 'hello':
        return;
    }
  }

  private forgetJoins(address: string): void {
    if (!this.workers.has(address) && this.joinOrders.get(address)?.pending === 0) this.joinOrders.delete(address);
  }

  private drop(worker: ConnectedWorker): void {
    // The worker counts an answer it heard nothing more about as cut off when its connection closes.
    for (const timer of worker.undecided.values()) clearTimeout(timer);
    worker.undecided.clear();
    if (worker.proofTimer) clearTimeout(worker.proofTimer);
    worker.proofs.close();
    if (worker.renewTimer) clearTimeout(worker.renewTimer);
    if (this.workers.get(worker.address) === worker) {
      this.workers.delete(worker.address);
      this.forgetJoins(worker.address);
      if (worker.closedToRenew) {
        this.reconnecting.set(worker.address, Date.now() + RENEW_RECONNECT_GRACE_MS);
        // Requests waiting for it give up at their own deadline; this only bounds the map.
        setTimeout(() => {
          if ((this.reconnecting.get(worker.address) ?? Infinity) <= Date.now()) this.reconnecting.delete(worker.address);
        }, RENEW_RECONNECT_GRACE_MS).unref();
      }
    }
    this.opts.ledger.recordDisconnect(worker.connectionId);
    for (const [dispatchId, entry] of [...worker.inflight]) {
      // Its whole answer is here, waiting on a slow buyer: it still reaches the buyer.
      if (entry.endedAt !== null) continue;
      if (worker.closedToRenew) {
        // The pool closed it to renew its certificate: not the worker's failure. One not started yet goes to the next recipient.
        this.failDispatch(worker, dispatchId, entry, new Error(`Worker ${worker.address} reconnected to renew its key certificate`));
        continue;
      }
      // Dropping a request before answering it benches the worker; mid-response it only counts against it.
      this.failDispatch(worker, dispatchId, entry, new Error(`Worker ${worker.address} disconnected`), { reason: 'disconnect', bench: !entry.started });
    }
    this.log(`worker ${worker.address} left`);
    this.emitChangeIfNeeded();
    this.wakeWaiting();
  }

  private emitChangeIfNeeded(): void {
    const services = this.availableServices().join('\n');
    if (services === this.lastServices) return;
    this.lastServices = services;
    for (const listener of this.changeListeners) listener();
  }

  private log(line: string): void {
    this.opts.log?.(`[colony-pool] ${line}`);
  }
}

/** A recipient that can't take a request now only for a while (no free slot, or renewing): requests wait for it. */
function onlyBusy(reason: Unavailable | null): boolean {
  return reason?.kind === 'capacity' || reason?.kind === 'renewing';
}

/** Whether a join check's completion answers "ready", give or take case, quotes, punctuation and a reasoning block. */
export function saysReady(body: Buffer): boolean {
  try {
    const parsed = JSON.parse(body.toString()) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = parsed.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return false;
    const reply = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    return /^[\s"'`*_.!:]*ready[\s"'`*_.!:]*$/i.test(reply);
  } catch {
    return false;
  }
}
