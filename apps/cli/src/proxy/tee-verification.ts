import { randomUUID } from 'node:crypto'
import { QueryClient } from '@tanstack/query-core'
import { TEE_BADGE_MAX_AGE_MS, TEE_MAX_AGE_MS, TEE_VERIFIER_ID, teeScope, type TeeEvidence, type TeeScope, type TeeSnapshot } from '@antseed/node/tee-status'
import { parseVerifierCapabilities } from '@antseed/node/verifier-capabilities'
import { selectVerifier, verifierSupportFingerprint, type VerifierPolicy, type VerifyOutcome } from '../plugins/verifier.js'

type Peer = { peerId: string; capabilities?: string[] }
type Entry = { outcome?: Omit<VerifyOutcome, 'ok'>; checkedAt: number; seq: number; failures?: number; expiresAt?: number; standing?: Entry; rechecked?: boolean; pendings?: number }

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

/** The entry's last definitive verdict: its own, or the one a transient result could not replace. */
function settledEntry(entry: Entry | undefined): Entry | undefined {
  return entry?.outcome?.transient ? entry.standing : entry
}

export interface TeeSnapshotOptions {
  /** Return evidence only for this peer, including its bounded `sellerConfig` when verified. */
  peerId?: string
  /** Return all TEE peers while attaching `sellerConfig` only for this peer (used by `/_antseed/verification/check`). */
  includeSellerConfigForPeerId?: string
}

function normalizePeerId(id: string): string {
  return id.replace(/^0x/i, '').toLowerCase()
}

const TEE_FAILURE_MAX_RETRY_DELAY_MS = 60 * 60 * 1_000
/** The first wait for a seller that has no proof of its provider's code yet: it looks for at most 10 seconds. */
const CODE_PROOF_RETRY_DELAY_MS = 15_000

export class TeeVerification {
  readonly sessionId = randomUUID()
  private readonly queries = new QueryClient({
    defaultOptions: { queries: { retry: false, networkMode: 'always', gcTime: Infinity, structuralSharing: false } },
  })
  private closed = false
  private activeChecks = 0
  private checksStarted = 0
  private readonly records = new Map<string, SellerRecord>()

  constructor(readonly policy: VerifierPolicy | undefined, private readonly now = Date.now, private readonly random = Math.random) {}

  /** `buyerIdentity` keeps a verdict to the connection of the identity that checked it. */
  async verify(peer: Peer, policy: VerifierPolicy, run: () => Promise<VerifyOutcome>, force = false, buyerIdentity?: string): Promise<VerifyOutcome> {
    return this.verifyCached(peer, policy, run, { maxAgeMs: TEE_MAX_AGE_MS, force, ...(buyerIdentity ? { buyerIdentity } : {}) })
  }

  async verifyForDisplay(peer: Peer, run: () => Promise<VerifyOutcome>): Promise<VerifyOutcome> {
    return this.verifyCached(peer,
      { require: true, prefer: [TEE_VERIFIER_ID] }, run, { maxAgeMs: TEE_BADGE_MAX_AGE_MS, requireSellerNode: true })
  }

  private cacheExpiry(entry: Entry, maxAgeMs: number): number {
    const age = entry.outcome?.sellerNodeVerified && !entry.outcome.transient ? maxAgeMs : TEE_MAX_AGE_MS
    return entry.expiresAt ?? entry.checkedAt + age
  }

  /** When a rejection or a badge is checked again: early when all it lacks is a proof that the seller may have soon. */
  private recheckAt(entry: Entry, maxAgeMs: number): number {
    const expiry = this.cacheExpiry(entry, maxAgeMs)
    if (!entry.pendings) return expiry
    return Math.min(expiry, entry.checkedAt + Math.min(CODE_PROOF_RETRY_DELAY_MS * 2 ** (entry.pendings - 1), TEE_FAILURE_MAX_RETRY_DELAY_MS))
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
    const allow = (outcome: Omit<VerifyOutcome, 'ok'>): VerifyOutcome => ({
      ...outcome, ok: !policy.require || (requireSellerNode ? outcome.sellerNodeVerified === true : outcome.verified),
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
    // A display check does not reuse a pass while the seller has no verdict to show, or one that is due again,
    // whichever identity's check it came from: it is there to bring a new one.
    const shown = this.records.get(peer.peerId)?.verdict
    const badgeDue = requireSellerNode && !rejection && (!shown || this.recheckAt(shown, maxAgeMs) <= this.now())
    const reusable = (!overtaken || rejection?.rechecked === true) && !badgeDue
    // A request reuses a pass for its full time, also while an early badge check runs or after one that could
    // not finish: the proof that check is for is not one this buyer requires.
    const joins = pending && (requireSellerNode || previous?.meta?.early !== true)
    if (!force && !joins && reusable && settled?.outcome && (!rejection || settled === entry)
      && (rejection ? this.recheckAt(settled, maxAgeMs) : this.cacheExpiry(settled, maxAgeMs)) > this.now()) return allow(settled.outcome)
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
    // A badge that is still in date is checked early, only because a proof was pending.
    const early = requireSellerNode && !rejection && shown?.pendings !== undefined && settled !== undefined && this.cacheExpiry(settled, maxAgeMs) > this.now()
    // What a check without a verdict leaves in place.
    const standing = early ? settled : rejection
    const checkedAt = pending ? Number(previous!.meta?.checkedAt) : this.now()
    const seq = ++this.checksStarted
    const options = {
      queryKey, staleTime: 0, meta: { checkedAt, forced: force, early },
      queryFn: async (): Promise<Entry> => {
        this.activeChecks += 1
        try {
          const { ok: _allowed, ...outcome } = await Promise.resolve().then(run)
          if (outcome.transient) return { checkedAt, seq, outcome, failures: entry?.failures, standing, pendings: entry?.pendings }
          const rechecked = rejection !== undefined && overtaken
          const pendings = outcome.codeProofPending ? (entry?.pendings ?? 0) + 1 : undefined
          if (chosen !== TEE_VERIFIER_ID || outcome.verified === true) return { checkedAt, seq, outcome, rechecked, pendings }
          if (pendings) return { checkedAt, seq, outcome, failures: entry?.failures, rechecked, pendings }
          const failures = (entry?.failures ?? 0) + 1
          const jitter = failures === 1 ? 1 : 1 + (this.random() - 0.5) * 0.4
          const delay = Math.round(Math.min(TEE_MAX_AGE_MS * 2 ** (failures - 1) * jitter, TEE_FAILURE_MAX_RETRY_DELAY_MS))
          return { checkedAt, seq, outcome, failures, expiresAt: checkedAt + delay, rechecked }
        } catch (error: unknown) {
          return { checkedAt, seq, failures: entry?.failures, standing, pendings: entry?.pendings, outcome: {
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
        // A pass that a check without a verdict replaced. The check decides, as this caller may only have joined it.
        else if (!result.standing) this.drop(peer.peerId, settled)
        return allow(result.outcome)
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
      if (this.recheckAt(entry, TEE_MAX_AGE_MS) > this.now()) newest = entry
    }
    return newest ? newest.outcome?.reason ?? 'TEE attestation did not pass' : null
  }

  /**
   * How far the seller's TEE reaches, from its last settled attestation
   * still in date, when that one passed: `end-to-end` when its model provider
   * is also proven to run its public code in a TEE, `seller-node` otherwise. Null until a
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
    const filterPeerId = options?.peerId ? normalizePeerId(options.peerId) : undefined
    const sellerConfigPeerId = filterPeerId
      ?? (options?.includeSellerConfigForPeerId ? normalizePeerId(options.includeSellerConfigForPeerId) : undefined)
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
      const latest = verdict && !(waiting && retrying) ? verdict : waiting
      if (!latest) continue
      const checking = !latest.outcome
      const { outcome } = latest
      evidence.push({
        peerId: peer.peerId, verifierId: TEE_VERIFIER_ID, verifierVersion: outcome?.version,
        fingerprint, checkedAt: latest.checkedAt, expiresAt: checking ? 0 : this.cacheExpiry(latest, TEE_BADGE_MAX_AGE_MS),
        sellerNodeVerified: outcome?.sellerNodeVerified === true,
        claims: outcome?.claims ?? [], reason: outcome?.reason,
        ...(normalizedPeerId === sellerConfigPeerId && outcome?.sellerNodeVerified === true && outcome.sellerConfig
          ? { sellerConfig: outcome.sellerConfig }
          : {}),
        checking,
        unavailable: outcome?.transient === true,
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
  }
}
