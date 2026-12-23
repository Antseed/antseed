import { randomUUID } from 'node:crypto'
import { QueryClient } from '@tanstack/query-core'
import { TEE_BADGE_MAX_AGE_MS, TEE_MAX_AGE_MS, TEE_VERIFIER_ID, teeScope, type TeeEvidence, type TeeScope, type TeeSnapshot } from '@antseed/node/tee-status'
import { parseVerifierCapabilities } from '@antseed/node/verifier-capabilities'
import { selectVerifier, verifierSupportFingerprint, type VerifierPolicy, type VerifyOutcome } from '../plugins/verifier.js'

type Peer = { peerId: string; capabilities?: string[] }
type Entry = { outcome?: Omit<VerifyOutcome, 'ok'>; checkedAt: number; failures?: number; expiresAt?: number; rejection?: Entry; rechecked?: boolean }

/** The entry's last definitive verdict: its own, or the rejection a transient result could not replace. */
function settledEntry(entry: Entry | undefined): Entry | undefined {
  return entry?.outcome?.transient ? entry.rejection : entry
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

export class TeeVerification {
  readonly sessionId = randomUUID()
  private readonly queries = new QueryClient({
    defaultOptions: { queries: { retry: false, networkMode: 'always', gcTime: Infinity, structuralSharing: false } },
  })
  private closed = false
  private activeChecks = 0
  /** Per seller, when the newest pass a forced recheck retired was checked: no pass up to then is shown again. */
  private readonly retired = new Map<string, { fingerprint: string; checkedAt: number }>()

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

  private isRetired(peerId: string, fingerprint: string, entry: Entry | undefined): boolean {
    const retired = this.retired.get(peerId)
    return entry?.outcome?.sellerNodeVerified === true && retired?.fingerprint === fingerprint && entry.checkedAt <= retired.checkedAt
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
    // busy error cannot leave stale proof in teeProvenScope/snapshot. It also replaces a pending
    // check, unless that one was forced too. A prior rejection stands until a check settles.
    if (force && previous && entry !== undefined && (!rejection || (pending && previous.meta?.forced !== true))) {
      cache.remove(previous)
      if (chosen === TEE_VERIFIER_ID && settled && !rejection && !this.isRetired(peer.peerId, fingerprint, settled)) {
        this.retired.set(peer.peerId, { fingerprint, checkedAt: settled.checkedAt })
      }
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
        return verdict !== undefined && isPass(verdict) !== isPass(settled) && verdict.checkedAt > settled.checkedAt
      })
    // A display check does not reuse a pass that is no longer shown; a request may, for its own identity.
    const reusable = (!overtaken || rejection?.rechecked === true)
      && !(requireSellerNode && this.isRetired(peer.peerId, fingerprint, entry))
    if (!pending && !force && reusable && entry?.outcome && !entry.outcome.transient && this.cacheExpiry(entry, maxAgeMs) > this.now()) return allow(entry.outcome)
    if (!pending && this.activeChecks >= 8) {
      return { ok: !policy.require, verified: false, transient: true, code: 'busy', reason: 'Verification busy; retry shortly' }
    }
    if (!previous && cache.getAll().length >= 512) {
      const oldest = cache.getAll().find((query) => query.state.fetchStatus === 'idle')
      if (oldest) cache.remove(oldest)
    }
    const checkedAt = pending ? Number(previous!.meta?.checkedAt) : this.now()
    const options = {
      queryKey, staleTime: 0, meta: { checkedAt, forced: force },
      queryFn: async (): Promise<Entry> => {
        this.activeChecks += 1
        try {
          const { ok: _allowed, ...outcome } = await Promise.resolve().then(run)
          if (outcome.transient) return { checkedAt, outcome, failures: entry?.failures, rejection }
          const rechecked = rejection !== undefined && overtaken
          if (chosen !== TEE_VERIFIER_ID || outcome.verified === true) return { checkedAt, outcome, rechecked }
          const failures = (entry?.failures ?? 0) + 1
          const jitter = failures === 1 ? 1 : 1 + (this.random() - 0.5) * 0.4
          const delay = Math.round(Math.min(TEE_MAX_AGE_MS * 2 ** (failures - 1) * jitter, TEE_FAILURE_MAX_RETRY_DELAY_MS))
          return { checkedAt, outcome, failures, expiresAt: checkedAt + delay, rechecked }
        } catch (error: unknown) {
          return { checkedAt, failures: entry?.failures, rejection, outcome: {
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
      if (!this.closed && cache.find<Entry>({ queryKey, exact: true }) === query && result.outcome) return allow(result.outcome)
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
    const now = this.now()
    let latestPassAt = -Infinity
    let newestFailure: Entry | undefined
    for (const query of this.teeQueries(peer)) {
      if (query.state.fetchStatus === 'fetching') continue
      const entry = settledEntry(query.state.data as Entry | undefined)
      if (!entry?.outcome) continue
      if (entry.outcome.sellerNodeVerified) {
        latestPassAt = Math.max(latestPassAt, entry.checkedAt)
      } else if ((!newestFailure || entry.checkedAt > newestFailure.checkedAt) && this.cacheExpiry(entry, TEE_MAX_AGE_MS) > now) {
        newestFailure = entry
      }
    }
    if (!newestFailure || newestFailure.checkedAt <= latestPassAt) return null
    return newestFailure.outcome?.reason ?? 'TEE attestation did not pass'
  }

  /**
   * How far the seller's TEE reaches, from its newest settled attestation
   * still in date, when that one passed: `end-to-end` when its model provider
   * is attested too, `seller-node` when only the seller is. Null until a
   * check passes (or when none can run): advertising the TEE verifier is only
   * a claim. A newer failure ends it, even once that failure is past its
   * date: only a pass checked after it brings the scope back.
   */
  teeProvenScope(peer: Peer): TeeScope | null {
    // A check being re-run keeps its last verdict, so the badge doesn't flicker.
    const newest = this.newestSettledCheck(peer)
    if (newest?.outcome?.sellerNodeVerified !== true || this.cacheExpiry(newest, TEE_BADGE_MAX_AGE_MS) <= this.now()) return null
    return teeScope({ claims: newest.outcome.claims ?? [] }) === 'end-to-end' ? 'end-to-end' : 'seller-node'
  }

  /**
   * The newest settled verdict across buyer identities for the seller's current
   * capabilities. A newer failure supersedes an earlier pass even after expiry,
   * and so does a newer pass that a forced recheck retired.
   */
  private newestSettledCheck(peer: Peer): Entry | null {
    const fingerprint = verifierSupportFingerprint(peer.capabilities)
    let newest: Entry | null = null
    for (const query of this.teeQueries(peer)) {
      const entry = settledEntry(query.state.data as Entry | undefined)
      if (!entry?.outcome || this.isRetired(peer.peerId, fingerprint, entry)) continue
      if (!newest || entry.checkedAt > newest.checkedAt) newest = entry
    }
    return newest
  }

  /** The cached TEE checks for the seller's current capabilities. */
  private teeQueries(peer: Peer) {
    const fingerprint = verifierSupportFingerprint(peer.capabilities)
    return this.queries.getQueryCache().findAll({ queryKey: [peer.peerId, TEE_VERIFIER_ID, fingerprint] })
  }

  observePeers(peers: readonly Peer[]): void {
    const fingerprints = new Map(peers.map((peer) => [peer.peerId, verifierSupportFingerprint(peer.capabilities)]))
    for (const query of this.queries.getQueryCache().getAll()) {
      if (fingerprints.get(String(query.queryKey[0])) !== query.queryKey[2]) this.queries.getQueryCache().remove(query)
    }
    for (const [peerId, { fingerprint }] of this.retired) {
      if (fingerprints.get(peerId) !== fingerprint) this.retired.delete(peerId)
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
      const checking = query?.state.fetchStatus === 'fetching'
      const cached = this.isRetired(peer.peerId, fingerprint, query?.state.data) ? undefined : query?.state.data
      const entry: Entry | undefined = checking ? { checkedAt: Number(query?.meta?.checkedAt) } : cached
      // As in teeProvenScope, a newer verdict under any buyer identity supersedes this one.
      // An unfinished retry of a rejection counts from the rejection, not from the retry.
      const newest = checking ? null : this.newestSettledCheck(peer)
      const latest = newest && (!entry || newest.checkedAt > (settledEntry(entry) ?? entry).checkedAt) ? newest : entry
      if (!latest) continue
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
    this.retired.clear()
  }
}
