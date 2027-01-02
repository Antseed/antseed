import { randomUUID } from 'node:crypto'
import { QueryClient } from '@tanstack/query-core'
import { TEE_BADGE_MAX_AGE_MS, TEE_MAX_AGE_MS, TEE_VERIFIER_ID, teeScope, type TeeEvidence, type TeeScope, type TeeSnapshot } from '@antseed/node/tee-status'
import { parseVerifierCapabilities } from '@antseed/node/verifier-capabilities'
import { selectVerifier, verifierSupportFingerprint, type VerifierPolicy, type VerifyOutcome } from '../plugins/verifier.js'
import { normalizePeerId } from '../routing-policy/policy.js'

type Peer = { peerId: string; capabilities?: string[] }
type Entry = { outcome?: Omit<VerifyOutcome, 'ok'>; checkedAt: number; seq: number; failures?: number; expiresAt?: number; rejection?: Entry; rechecked?: boolean }

/**
 * What is known of a seller: its last settled TEE verdict under any buyer identity. Verdicts are
 * ordered by when their check started (`seq`), as `checkedAt` is: a check proves nothing about the
 * time before it, so one that started earlier and only finished later does not count as newer.
 */
interface SellerRecord {
  fingerprint: string
  /** The newest verdict's order; it stays when that verdict is dropped, so an older one never takes its place. */
  seq: number
  /** Unset once the verdict was dropped: nothing is shown until a newer check settles. */
  verdict?: Entry | undefined
  /** The newest pass's order: a rejection from before it no longer blocks requests, even once that pass is dropped. */
  passSeq: number
}

/** The entry's last definitive verdict: its own, or the rejection a transient result could not replace. */
function settledEntry(entry: Entry | undefined): Entry | undefined {
  return entry?.outcome?.transient ? entry.rejection : entry
}

export interface TeeSnapshotOptions {
  /** Return evidence only for this peer, including its bounded `sellerConfig` and its `attestation` round when verified. */
  peerId?: string
  /** With `peerId`: the round to return instead of the seller's verdict now, one that a request was sent on (`keepUsedRound`). */
  nonce?: string
  /** With `peerId`: the session hash of the buyer's connection to a seller. A pass for another connection is not told as one. */
  connectionOf?: (peerId: string) => string | null
  /** Return all TEE peers while attaching `sellerConfig` only for this peer (used by `/_antseed/verification/check`). */
  includeSellerConfigForPeerId?: string
}

const usedRoundKey = (peerId: string, nonce: string): string => `${normalizePeerId(peerId)}:${nonce}`

/** What a seller's check found; `shows` names the parts that only some callers get. */
function evidenceOf(
  peer: Peer,
  fingerprint: string,
  outcome: Omit<VerifyOutcome, 'ok'> | undefined,
  state: Pick<TeeEvidence, 'checkedAt' | 'expiresAt' | 'sellerNodeVerified'>,
  shows: { sellerConfig: boolean; attestation: boolean },
): TeeEvidence {
  return {
    peerId: peer.peerId, verifierId: TEE_VERIFIER_ID, verifierVersion: outcome?.version, fingerprint,
    ...state, claims: outcome?.claims ?? [],
    ...(shows.sellerConfig && outcome?.sellerConfig ? { sellerConfig: outcome.sellerConfig } : {}),
    ...(shows.attestation && outcome?.attestation ? { attestation: outcome.attestation } : {}),
  }
}

const TEE_FAILURE_MAX_RETRY_DELAY_MS = 60 * 60 * 1_000
/** How long a round stays readable after the last request sent on it ended. */
const USED_ROUND_KEPT_MS = 30 * 60_000
/** How long it does at least, however many others there are: enough for the caller to read it. */
const USED_ROUND_MIN_KEPT_MS = 60_000
/** Above this many, those past their minimum go first. Each may hold a seller config of up to 256 KB. */
const MAX_USED_ROUNDS = 32

export class TeeVerification {
  readonly sessionId = randomUUID()
  private readonly queries = new QueryClient({
    defaultOptions: { queries: { retry: false, networkMode: 'always', gcTime: Infinity, structuralSharing: false } },
  })
  private closed = false
  private activeChecks = 0
  private checksStarted = 0
  private readonly records = new Map<string, SellerRecord>()
  /** The evidence of the rounds named on answers, by seller and nonce, last used last. It never stands for a seller's state now. */
  private readonly usedRounds = new Map<string, { evidence: TeeEvidence; underway: number; endedAt: number }>()

  constructor(readonly policy: VerifierPolicy | undefined, private readonly now = Date.now, private readonly random = Math.random) {}

  /** `buyerIdentity` keeps a verdict to the connection of the identity that checked it. */
  async verify(peer: Peer, policy: VerifierPolicy, run: () => Promise<VerifyOutcome>, force = false, buyerIdentity?: string): Promise<VerifyOutcome> {
    return this.verifyCached(peer, policy, run, { maxAgeMs: TEE_MAX_AGE_MS, force, ...(buyerIdentity ? { buyerIdentity } : {}) })
  }

  async verifyForDisplay(peer: Peer, run: () => Promise<VerifyOutcome>, force = false, maxAgeMs = TEE_BADGE_MAX_AGE_MS): Promise<VerifyOutcome> {
    return this.verifyCached(peer,
      { require: true, prefer: [TEE_VERIFIER_ID] }, run, { maxAgeMs, requireSellerNode: true, force })
  }

  /**
   * Keeps the passing round a request is sent on, whose nonce its answer names: a newer one may replace it before the
   * caller reads it. Call what it returns once the request has ended.
   */
  keepUsedRound(peer: Peer, outcome: VerifyOutcome): () => void {
    const { attestation, checkedAt } = outcome
    if (!attestation || checkedAt === undefined) return () => {}
    const key = usedRoundKey(peer.peerId, attestation.nonce)
    const underway = (this.usedRounds.get(key)?.underway ?? 0) + 1
    this.usedRounds.delete(key)
    this.usedRounds.set(key, { underway, endedAt: this.now(), evidence: evidenceOf(peer, verifierSupportFingerprint(peer.capabilities), outcome,
      { checkedAt, expiresAt: checkedAt + TEE_MAX_AGE_MS, sellerNodeVerified: true }, { sellerConfig: true, attestation: true }) })
    this.dropOldRounds()
    let ended = false
    return () => {
      const round = this.usedRounds.get(key)
      if (ended || !round) return
      ended = true
      this.usedRounds.delete(key)
      this.usedRounds.set(key, { ...round, underway: round.underway - 1, endedAt: this.now() })
      this.dropOldRounds()
    }
  }

  private dropOldRounds(): void {
    for (const [key, { underway, endedAt }] of this.usedRounds) {
      const keptMs = this.usedRounds.size > MAX_USED_ROUNDS ? USED_ROUND_MIN_KEPT_MS : USED_ROUND_KEPT_MS
      if (underway === 0 && this.now() - endedAt >= keptMs) this.usedRounds.delete(key)
    }
  }

  private cacheExpiry(entry: Entry, maxAgeMs: number): number {
    const age = entry.outcome?.sellerNodeVerified && !entry.outcome.transient ? maxAgeMs : TEE_MAX_AGE_MS
    return entry.expiresAt ?? entry.checkedAt + age
  }

  private settle(peerId: string, fingerprint: string, verdict: Entry): void {
    const record = this.records.get(peerId) ?? { fingerprint, seq: 0, passSeq: 0 }
    if (verdict.seq > record.seq) Object.assign(record, { seq: verdict.seq, verdict })
    if (verdict.outcome?.sellerNodeVerified) record.passSeq = Math.max(record.passSeq, verdict.seq)
    this.records.set(peerId, record)
  }

  /** Stop showing a verdict that the query cache no longer holds. */
  private drop(peerId: string, verdict: Entry | undefined): void {
    const record = this.records.get(peerId)
    if (record && record.verdict === verdict) record.verdict = undefined
  }

  private async verifyCached(
    peer: Peer,
    policy: VerifierPolicy,
    run: () => Promise<VerifyOutcome>,
    { maxAgeMs, force = false, requireSellerNode = false, buyerIdentity }: {
      maxAgeMs: number
      force?: boolean
      /** Pass only on a seller-node TEE attestation (the display badge), not any verifier's verdict. */
      requireSellerNode?: boolean
      buyerIdentity?: string
    },
  ): Promise<VerifyOutcome> {
    if (this.closed) return { ok: false, verified: false, reason: 'Buyer stopped', transient: true }
    const chosen = selectVerifier(policy, parseVerifierCapabilities(peer.capabilities))
    const fingerprint = verifierSupportFingerprint(peer.capabilities)
    const queryKey = buyerIdentity ? [peer.peerId, chosen ?? '', fingerprint, buyerIdentity] : [peer.peerId, chosen ?? '', fingerprint]
    const cache = this.queries.getQueryCache()
    for (const query of cache.findAll({ queryKey: [peer.peerId] })) {
      if (query.queryKey[2] !== fingerprint) cache.remove(query)
    }
    if (this.records.get(peer.peerId)?.fingerprint !== fingerprint) this.records.delete(peer.peerId)
    let previous = cache.find<Entry>({ queryKey, exact: true })
    let pending = previous?.state.fetchStatus === 'fetching'
    const allow = (outcome: Omit<VerifyOutcome, 'ok'>, checkedAt: number): VerifyOutcome => ({
      ...outcome, checkedAt, ok: !policy.require || (requireSellerNode ? outcome.sellerNodeVerified === true : outcome.verified),
    })
    const entry = previous?.state.data
    const isPass = (verdict: Entry | undefined): boolean =>
      (chosen === TEE_VERIFIER_ID ? verdict?.outcome?.sellerNodeVerified : verdict?.outcome?.verified) === true
    const settled = settledEntry(entry)
    const rejection = isPass(settled) ? undefined : settled
    // A forced recheck (e.g. after a reconnect) retires a prior pass at once, so a timeout or
    // busy error cannot leave stale proof in the cache or on show. It also replaces a pending
    // check, unless that one was forced too. A prior rejection stands until a check settles.
    if (force && previous && entry !== undefined && (!rejection || (pending && previous.meta?.forced !== true))) {
      cache.remove(previous)
      if (!rejection) this.drop(peer.peerId, settled)
      if (rejection) this.queries.setQueryData<Entry>(queryKey, entry)
      previous = cache.find<Entry>({ queryKey, exact: true })
      pending = false
    }
    // A verdict that a newer opposite one (another identity's check) has overtaken is not
    // reused: this identity checks the seller again itself. If a rejection's early recheck
    // is rejected too, its backoff stands, so a seller that keeps failing is not checked on every request.
    const overtaken = settled !== undefined
      && cache.findAll({ queryKey: [peer.peerId, chosen ?? '', fingerprint] }).some((other) => {
        const verdict = settledEntry(other.state.data as Entry | undefined)
        return verdict !== undefined && isPass(verdict) !== isPass(settled) && verdict.seq > settled.seq
      })
    // A display check does not reuse a pass while the seller has no verdict to show: it is there to bring one.
    const nothingShown = requireSellerNode && !rejection && !this.records.get(peer.peerId)?.verdict
    const reusable = (!overtaken || rejection?.rechecked === true) && !nothingShown
    if (!pending && !force && reusable && entry?.outcome && !entry.outcome.transient && this.cacheExpiry(entry, maxAgeMs) > this.now()) return allow(entry.outcome, entry.checkedAt)
    if (!pending && this.activeChecks >= 8) {
      return { ok: !policy.require, verified: false, transient: true, code: 'busy', reason: 'Verification busy; retry shortly' }
    }
    if (!previous && cache.getAll().length >= 512) {
      const oldest = cache.getAll().find((query) => query.state.fetchStatus === 'idle')
      if (oldest) {
        cache.remove(oldest)
        this.drop(String(oldest.queryKey[0]), settledEntry(oldest.state.data as Entry | undefined))
      }
    }
    const checkedAt = pending ? Number(previous!.meta?.checkedAt) : this.now()
    const seq = ++this.checksStarted
    const options = {
      queryKey, staleTime: 0, meta: { checkedAt, forced: force },
      queryFn: async (): Promise<Entry> => {
        this.activeChecks += 1
        try {
          const { ok: _allowed, ...outcome } = await Promise.resolve().then(run)
          if (outcome.transient) return { checkedAt, seq, outcome, failures: entry?.failures, rejection }
          const rechecked = rejection !== undefined && overtaken
          if (chosen !== TEE_VERIFIER_ID || outcome.verified === true) return { checkedAt, seq, outcome, rechecked }
          const failures = (entry?.failures ?? 0) + 1
          const jitter = failures === 1 ? 1 : 1 + (this.random() - 0.5) * 0.4
          const delay = Math.round(Math.min(TEE_MAX_AGE_MS * 2 ** (failures - 1) * jitter, TEE_FAILURE_MAX_RETRY_DELAY_MS))
          return { checkedAt, seq, outcome, failures, expiresAt: checkedAt + delay, rechecked }
        } catch (error: unknown) {
          return { checkedAt, seq, failures: entry?.failures, rejection, outcome: {
            verified: false, transient: true, reason: error instanceof Error ? error.message : 'Verification unavailable',
          } }
        } finally {
          this.activeChecks -= 1
        }
      },
    }
    const resultPromise = this.queries.fetchQuery(options)
    const query = cache.find<Entry>({ queryKey, exact: true })
    try {
      const result = await resultPromise
      if (!this.closed && cache.find<Entry>({ queryKey, exact: true }) === query && result.outcome) {
        if (chosen === TEE_VERIFIER_ID && !result.outcome.transient) this.settle(peer.peerId, fingerprint, result)
        // A pass that a check without a verdict replaced; a rejection outlives such a check.
        else if (!rejection) this.drop(peer.peerId, settled)
        return allow(result.outcome, result.checkedAt)
      }
    } catch {
      return { ok: !policy.require && !this.closed, verified: false, transient: true, reason: 'Verification session or seller capabilities changed' }
    }
    return { ok: !policy.require && !this.closed, verified: false, transient: true, reason: 'Verification session or seller capabilities changed' }
  }

  /**
   * The reason from the newest in-date failure after the latest seller-node pass.
   * A seller that advertises the TEE verifier but fails it (an unapproved
   * build) is not one Private can send to.
   */
  teeFailure(peer: Peer): string | null {
    const fingerprint = verifierSupportFingerprint(peer.capabilities)
    const passSeq = this.record(peer)?.passSeq ?? 0
    let newest: Entry | undefined
    for (const query of this.queries.getQueryCache().findAll({ queryKey: [peer.peerId, TEE_VERIFIER_ID, fingerprint] })) {
      if (query.state.fetchStatus === 'fetching') continue
      const entry = settledEntry(query.state.data as Entry | undefined)
      if (!entry?.outcome || entry.outcome.sellerNodeVerified || entry.seq <= Math.max(passSeq, newest?.seq ?? 0)) continue
      if (this.cacheExpiry(entry, TEE_MAX_AGE_MS) > this.now()) newest = entry
    }
    return newest ? newest.outcome?.reason ?? 'TEE attestation did not pass' : null
  }

  /**
   * How far the seller's TEE reaches, from its last settled attestation
   * still in date, when that one passed: `end-to-end` when its model provider
   * is attested too, `seller-node` when only the seller is. Null until a
   * check passes (or when none can run): advertising the TEE verifier is only
   * a claim. A newer failure ends it, even once that failure is past its
   * date: only a pass checked after it brings the scope back.
   */
  teeProvenScope(peer: Peer): TeeScope | null {
    // A check being re-run keeps its last verdict, so the badge doesn't flicker.
    const verdict = this.record(peer)?.verdict
    if (verdict?.outcome?.sellerNodeVerified !== true || this.cacheExpiry(verdict, TEE_BADGE_MAX_AGE_MS) <= this.now()) return null
    return teeScope({ claims: verdict.outcome.claims ?? [] }) === 'end-to-end' ? 'end-to-end' : 'seller-node'
  }

  /** The seller's record, while it is for the seller's current capabilities. */
  private record(peer: Peer): SellerRecord | undefined {
    const record = this.records.get(peer.peerId)
    return record?.fingerprint === verifierSupportFingerprint(peer.capabilities) ? record : undefined
  }

  observePeers(peers: readonly Peer[]): void {
    const fingerprints = new Map(peers.map((peer) => [peer.peerId, verifierSupportFingerprint(peer.capabilities)]))
    for (const query of this.queries.getQueryCache().getAll()) {
      if (fingerprints.get(String(query.queryKey[0])) !== query.queryKey[2]) this.queries.getQueryCache().remove(query)
    }
    for (const [peerId, { fingerprint }] of this.records) {
      if (fingerprints.get(peerId) !== fingerprint) this.records.delete(peerId)
    }
  }

  snapshot(peers: readonly Peer[], options?: TeeSnapshotOptions): TeeSnapshot {
    const evidence: TeeEvidence[] = []
    this.observePeers(peers)
    this.dropOldRounds()
    if (options?.peerId && options.nonce) {
      const used = this.usedRounds.get(usedRoundKey(options.peerId, options.nonce))
      return { sessionId: this.sessionId, verificationEnabled: Boolean(this.policy), evidence: used ? [used.evidence] : [] }
    }
    const filterPeerId = options?.peerId ? normalizePeerId(options.peerId) : undefined
    const sellerConfigPeerId = filterPeerId
      ?? (options?.includeSellerConfigForPeerId ? normalizePeerId(options.includeSellerConfigForPeerId) : undefined)
    // A read of one seller is for a request about to be sent: a pass counts only as long as it does for routing.
    const maxAgeMs = filterPeerId === undefined ? TEE_BADGE_MAX_AGE_MS : TEE_MAX_AGE_MS
    for (const peer of peers) {
      const normalizedPeerId = normalizePeerId(peer.peerId)
      if (filterPeerId !== undefined && normalizedPeerId !== filterPeerId) continue
      if (!parseVerifierCapabilities(peer.capabilities).supported.includes(TEE_VERIFIER_ID)) continue
      const fingerprint = verifierSupportFingerprint(peer.capabilities)
      const query = this.queries.getQueryCache().find<Entry>({ queryKey: [peer.peerId, TEE_VERIFIER_ID, fingerprint], exact: true })
      const verdict = this.record(peer)?.verdict
      // The default identity's own check shows only while there is no verdict, or when it is retrying the rejection shown.
      const own = query?.state.data
      const waiting: Entry | undefined = query?.state.fetchStatus === 'fetching'
        ? { checkedAt: Number(query.meta?.checkedAt), seq: 0 }
        : own?.outcome?.transient ? own : undefined
      const retrying = verdict?.outcome?.sellerNodeVerified !== true && verdict === settledEntry(own)
      let latest = verdict && !(waiting && retrying) ? verdict : waiting
      if (!latest) continue
      const live = filterPeerId !== undefined && latest.outcome?.sellerNodeVerified ? options?.connectionOf?.(peer.peerId) : undefined
      // The newest pass may be another identity's, for a connection of its own.
      if (live !== undefined && own?.outcome?.sellerNodeVerified && own.outcome.channelBinding === live) latest = own
      const moved = live !== undefined && latest.outcome?.channelBinding !== live
      const checking = !latest.outcome
      const { outcome } = latest
      evidence.push({
        ...evidenceOf(peer, fingerprint, outcome, {
          checkedAt: latest.checkedAt, expiresAt: checking ? 0 : this.cacheExpiry(latest, maxAgeMs),
          sellerNodeVerified: outcome?.sellerNodeVerified === true && !moved,
        }, {
          sellerConfig: normalizedPeerId === sellerConfigPeerId && outcome?.sellerNodeVerified === true,
          attestation: filterPeerId !== undefined && (live === undefined || outcome?.attestation?.channelBinding === live),
        }),
        reason: moved ? 'its attestation is not for the current connection' : outcome?.reason,
        checking,
        unavailable: moved || outcome?.transient === true,
      })
    }
    return {
      sessionId: this.sessionId,
      verificationEnabled: Boolean(this.policy),
      evidence,
    }
  }

  close(): void {
    this.closed = true
    this.queries.clear()
    this.records.clear()
    this.usedRounds.clear()
  }
}
