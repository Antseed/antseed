import { request } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Contract, getAddress, type AbstractSigner } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { teeLevelFromVerify } from '@antseed/antseed-verifier/tee-level'
import type { PeerInfo } from '@antseed/node'
import { AUDITOR_ROLE, TEE_LEVEL, contractRevert, type TeeAuditMessage, type VerificationV2Suite } from '@antseed/node/payments'
import { TEE_VERIFIER_ID, teeControlFileName, type TeeClaim, type TeeEvidence, type TeeSnapshot } from '@antseed/node/tee-status'
import { parseVerifierCapabilities } from '@antseed/node/verifier-capabilities'
import { TEE_CHECK_LIMIT_MS } from '../../proxy/tee-control.js'
import { readJsonIfExists, writeJsonAtomic } from '../atomic-files.js'
import { loadBuyerProxySnapshot, type BuyerProxySnapshot } from '../model-run.js'
import { peerComparisonKey } from '../utils.js'
import { outcome, type PublishOutcome } from './outcome.js'
import { ownAgentRefusal, submitTeeAttestation, type TeeLevelVerdictLike } from './tee.js'

/**
 * `verifier tee attest`: TEE attestations from the running buyer's own check of one seller (`--peer`) or of every seller
 * that advertises a TEE (`--all`, which `verifier watch` runs). The buyer proxy
 * runs the trusted antseed-verifier against the seller (`POST /_antseed/verification/check`, authorized by the token
 * in `buyer-verification-<port>.json`); its claims go through `teeLevelFromVerify`, and the record, saved under the
 * evidence dir, is what the report's evidence hash names. The proxy always checks again for a report: a cached pass may
 * predate a revocation. A check that could not judge the seller is inconclusive and reports nothing.
 */

export const TEE_CHECK_RECORD_KIND = 'antseed-verifier-tee-check' as const

export interface TeeCheckRecordV1 extends TeeLevelVerdictLike {
  version: 1
  kind: typeof TEE_CHECK_RECORD_KIND
  peerId: string
  agentId: string
  owner: string
  epoch: string
  round: string
  inconclusive: boolean
  claims: TeeClaim[]
  /** The proxy's check the level rests on. */
  check: { verifierId: string; verifierVersion?: string; checkedAt: number; sellerNodeVerified: boolean; unavailable: boolean }
}

/** How often `--all` checks a seller again that this payout attested in the agent's round: its level or image may have changed. */
export const TEE_RECHECK_MS = 24 * 60 * 60_000

/** This auditor's NONEs that wait for the other auditors (`exchange-tee.ts`). */
export interface WaitingNones {
  /** Whether one on this agent and owner still waits: `--all` leaves the seller alone meanwhile. */
  waits(agentId: bigint, owner: string): Promise<boolean>
  /** Whether the NONE goes to the others first; false when it is to be sent now. */
  hold(none: TeeAuditMessage): Promise<boolean>
  /** The seller passed: whatever waits on it is not sent any more. */
  drop(agentId: bigint): Promise<void>
}

/** One local HTTP call to the running buyer: its status and parsed JSON body. */
export type ProxyPost = (url: string, token: string, body: unknown) => Promise<{ status: number; body: unknown }>

const CHECK_PATH = '/_antseed/verification/check'
/** A fresh check first waits out an older one still running, so the call allows for two, and some time to answer. */
const CHECK_TIMEOUT_MS = 2 * TEE_CHECK_LIMIT_MS + 13_000
const SELLER_POOLS_ABI = ['function agentIdForSeller(address seller) view returns (uint256)'] as const

/** POSTs JSON to the local buyer with no Origin header, which the verification routes refuse. */
export const postToProxy: ProxyPost = (url, token, body) => new Promise((resolve, reject) => {
  const payload = JSON.stringify(body)
  const req = request(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    timeout: CHECK_TIMEOUT_MS,
  }, (res) => {
    const chunks: Buffer[] = []
    res.on('data', (chunk: Buffer) => chunks.push(chunk))
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let parsed: unknown = text
      try { parsed = JSON.parse(text) } catch {}
      resolve({ status: res.statusCode ?? 0, body: parsed })
    })
    res.on('error', reject)
  })
  req.on('timeout', () => req.destroy(new Error(`the buyer proxy did not answer the check within ${CHECK_TIMEOUT_MS / 1000} s`)))
  req.on('error', reject)
  req.end(payload)
})

/** The running buyer's port, from the snapshot's base URL. */
function portOf(snapshot: Pick<BuyerProxySnapshot, 'baseUrl'>): number {
  const port = Number(new URL(snapshot.baseUrl).port)
  if (!Number.isInteger(port) || port < 1) throw new Error(`the buyer proxy state names no port (${snapshot.baseUrl})`)
  return port
}

/**
 * Asks the running buyer to check `peer`'s TEE now and returns its evidence for that peer. The proxy answers one check
 * a second; a busy answer is retried a few times. The proxy refreshes any cached verdict older than `minCheckedAtMs`
 * instead of reusing its 24h display cache.
 */
export async function checkTeeThroughProxy(input: {
  dataDir: string
  snapshot: Pick<BuyerProxySnapshot, 'baseUrl'>
  peer: Pick<PeerInfo, 'peerId'>
  minCheckedAtMs: number
  post?: ProxyPost
  sleep?: (ms: number) => Promise<void>
}): Promise<TeeEvidence> {
  const post = input.post ?? postToProxy
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const tokenPath = join(input.dataDir, teeControlFileName(portOf(input.snapshot)))
  let token: unknown
  try {
    token = (JSON.parse(await readFile(tokenPath, 'utf8')) as { token?: unknown }).token
  } catch (error) {
    throw new Error(`could not read the buyer's verification token at ${tokenPath}: ${(error as Error).message}`)
  }
  if (typeof token !== 'string' || token.length === 0) throw new Error(`${tokenPath} holds no verification token`)
  const url = new URL(CHECK_PATH, input.snapshot.baseUrl).toString()
  const body = { peerId: input.peer.peerId, minCheckedAtMs: input.minCheckedAtMs }
  for (let attempt = 0; ; attempt += 1) {
    const response = await post(url, token, body)
    if (response.status === 429 && attempt < 3) {
      await sleep(1_100)
      continue
    }
    if (response.status !== 200) {
      const error = (response.body as { error?: unknown } | null)?.error
      throw new Error(`the buyer proxy refused the TEE check (HTTP ${response.status})${typeof error === 'string' ? `: ${error}` : ''}`)
    }
    const evidence = (response.body as Partial<TeeSnapshot> | null)?.evidence
    const found = Array.isArray(evidence) ? evidence.find((entry) => peerComparisonKey(entry.peerId) === peerComparisonKey(input.peer.peerId)) : undefined
    if (!found) throw new Error(`the buyer proxy recorded no TEE check for ${input.peer.peerId}`)
    return found
  }
}

/**
 * The record a report rests on: the proxy's evidence through `teeLevelFromVerify`, with the agent, its owner, the epoch
 * and the agent's round it is observed for. Inconclusive when the check did not run, is still running, is another verifier's, or dates
 * from before `minCheckedAtMs` (a buyer from an older release answers with its cached verdict).
 */
export function teeCheckRecord(input: {
  peerId: string
  agentId: bigint
  owner: string
  epoch: bigint
  round: bigint
  minCheckedAtMs: number
  evidence: TeeEvidence
}): TeeCheckRecordV1 {
  const { evidence } = input
  const check = {
    verifierId: evidence.verifierId,
    ...(evidence.verifierVersion ? { verifierVersion: evidence.verifierVersion } : {}),
    checkedAt: evidence.checkedAt,
    sellerNodeVerified: evidence.sellerNodeVerified === true,
    unavailable: evidence.unavailable === true,
  }
  const claims = (evidence.claims ?? []).map((claim) => ({ claim: claim.claim, ok: claim.ok, ...(claim.detail !== undefined ? { detail: claim.detail } : {}) }))
  const base = {
    version: 1 as const, kind: TEE_CHECK_RECORD_KIND, peerId: input.peerId, agentId: input.agentId.toString(),
    owner: getAddress(input.owner), epoch: input.epoch.toString(), round: input.round.toString(), check,
  }
  const inconclusive = (reason: string): TeeCheckRecordV1 => ({ ...base, level: 0, imageDigest: null, reason, inconclusive: true, claims })
  if (evidence.verifierId !== TEE_VERIFIER_ID) return inconclusive(`the proxy's check ran ${evidence.verifierId}, not ${TEE_VERIFIER_ID}`)
  if (evidence.checking) return inconclusive('the proxy is still checking the seller')
  if (evidence.unavailable) return inconclusive(`the check did not run: ${evidence.reason ?? 'verification unavailable'}`)
  if (evidence.checkedAt < input.minCheckedAtMs) {
    return inconclusive(`the proxy's verdict dates from ${new Date(evidence.checkedAt).toISOString()}, before this check was asked for; update the running buyer`)
  }
  const verdict = teeLevelFromVerify({ ok: check.sellerNodeVerified, claims })
  return { ...base, level: verdict.level, imageDigest: verdict.imageDigest, reason: verdict.reason, inconclusive: verdict.inconclusive, ...(verdict.upstreamAbsent !== undefined ? { upstreamAbsent: verdict.upstreamAbsent } : {}), claims }
}

/** Where a TEE check record is saved: one file per agent, epoch and check. */
export function teeCheckRecordPath(evidenceDir: string, record: Pick<TeeCheckRecordV1, 'agentId' | 'epoch' | 'check'>): string {
  return join(evidenceDir, 'tee', `agent-${record.agentId}-epoch-${record.epoch}-${record.check.checkedAt}.json`)
}

/** Where `--all` finds when `auditor` last judged the agent's TEE and had nothing left to send. */
const lastCheckPath = (evidenceDir: string, agentId: bigint, auditor: string): string => (
  join(evidenceDir, 'tee', `agent-${agentId}-last-check-${auditor.toLowerCase()}.json`)
)

/**
 * The checked peer's on-chain seller address: its own wallet. A peer behind a seller contract is refused until there is
 * a design for attestations per peer.
 */
function peerSeller(peer: Pick<PeerInfo, 'peerId' | 'metadata'>): { sellerAddress: string } | { refused: string } {
  if (peer.metadata?.sellerContract?.trim()) {
    return { refused: `${peer.peerId} sells through a seller contract; only sellers that use their own wallet can be attested for now` }
  }
  return { sellerAddress: getAddress(`0x${peerComparisonKey(peer.peerId)}`) }
}

/** The registered agent that `sellerAddress` owns on chain, or why it has none. Throws when the chain could not be read. */
async function resolveSellerAgent(
  suite: VerificationV2Suite,
  peer: Pick<PeerInfo, 'peerId'>,
  sellerAddress: string,
): Promise<{ agentId: bigint; owner: string } | { refused: string }> {
  // The registry follows the pools settlements use; KBF V2 has a setting of its own.
  const poolsAddress = await suite.registry.sellerPools()
  const resolved = BigInt(await new Contract(poolsAddress, SELLER_POOLS_ABI, suite.provider).getFunction('agentIdForSeller')(sellerAddress))
  if (resolved <= 0n) {
    return { refused: `${peer.peerId} (${sellerAddress}) has no registered on-chain agent` }
  }
  let owner: string
  try {
    owner = getAddress(await suite.agentOwner(resolved))
  } catch (error) {
    if (!contractRevert(error)) throw error
    return { refused: `could not verify owner of agent ${resolved} for ${peer.peerId}: ${(error as Error).message}` }
  }
  if (owner !== sellerAddress) {
    return { refused: `agent ${resolved} is owned by ${owner}, not ${sellerAddress}` }
  }
  return { agentId: resolved, owner }
}

/**
 * Whether `agentId` now has another owner while its unexpired attestation is still `sellerAddress`'s: that attestation
 * counts again once the agent is moved back, so the previous owner's node can still be checked to revoke it.
 */
async function holdsMovedAttestation(
  suite: VerificationV2Suite, tee: NonNullable<VerificationV2Suite['tee']>, agentId: bigint, sellerAddress: string, epoch: bigint,
): Promise<boolean> {
  const latest = await tee.latestAttestation(agentId)
  if (latest.level === TEE_LEVEL.NONE || epoch >= latest.validUntilEpoch || getAddress(latest.owner) !== sellerAddress) return false
  return getAddress(await suite.agentOwner(agentId)) !== sellerAddress
}

export type TeeAttestOutcome = PublishOutcome & { agentId?: bigint; record?: TeeCheckRecordV1; recordPath?: string }

/**
 * The whole `--peer` flow: the peer from the running buyer's state, its verified on-chain agent
 * (`--agent`, if passed, is strictly an assertion that must match), a fresh check,
 * the saved record, and `submitTeeAttestation`.
 *
 * One exception: `--agent` may name an agent the peer has moved to another wallet while its unexpired attestation is
 * still the peer's. The check then only revokes: a NONE is reported for the peer as that attestation's owner, and any
 * other level is skipped.
 */
export async function attestTeeFromProxy(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  dataDir: string
  evidenceDir: string
  peerId: string
  agentId?: bigint
  /** Skips the check when this payout attested the agent in its current round and the last check is newer than `TEE_RECHECK_MS`. */
  unlessReportedBy?: string
  /** Default: every NONE is sent at once. */
  nones?: WaitingNones
  loadSnapshot?: (dataDir: string) => Promise<BuyerProxySnapshot>
  post?: ProxyPost
  sleep?: (ms: number) => Promise<void>
}): Promise<TeeAttestOutcome> {
  const { tee } = input.suite
  if (!tee) return outcome('skipped', 'no TEE attestation audits contract is configured')
  if (!/^(?:0x)?[0-9a-f]{40}$/i.test(input.peerId.trim())) return outcome('refused', `invalid peer id: ${input.peerId}`)
  const snapshot = await (input.loadSnapshot ?? loadBuyerProxySnapshot)(input.dataDir)
  const peer = snapshot.peers.find((candidate) => peerComparisonKey(candidate.peerId) === peerComparisonKey(input.peerId))
  if (!peer) return outcome('refused', `the running buyer has not discovered ${input.peerId}`)
  const seller = peerSeller(peer)
  if ('refused' in seller) return outcome('refused', seller.refused)
  const { sellerAddress } = seller
  const epoch = await tee.currentEpoch()
  const resolved = await resolveSellerAgent(input.suite, peer, sellerAddress)
  const revokeOnly = input.agentId !== undefined
    && ('refused' in resolved || resolved.agentId !== input.agentId)
    && await holdsMovedAttestation(input.suite, tee, input.agentId, sellerAddress, epoch)
  /** The contract refuses a report on the operator's own seller, so it is not checked either. */
  const ownRefusal = async (agentId: bigint, owners: readonly string[]) => {
    const self = getAddress(await input.signer.getAddress())
    return ownAgentRefusal(input.suite, epoch, agentId, owners, self, await input.suite.auditorRegistry.payoutOfAt(self, epoch))
  }
  if (revokeOnly) {
    const agentId = input.agentId!
    const own = await ownRefusal(agentId, [sellerAddress, await input.suite.agentOwner(agentId)])
    if (own) return { ...outcome('skipped', own), agentId }
    return checkAndReport({ ...input, tee, snapshot, peer, agentId, owner: sellerAddress, epoch, revokeOnly })
  }
  if ('refused' in resolved) return outcome('refused', resolved.refused)
  const known = typeof peer.onChainAgentId === 'number' && Number.isSafeInteger(peer.onChainAgentId) && peer.onChainAgentId > 0
    ? BigInt(peer.onChainAgentId)
    : undefined
  if (known !== undefined && known !== resolved.agentId) {
    return outcome('refused', `the running buyer reports ${peer.peerId} as agent ${known}, but on chain it is agent ${resolved.agentId}`)
  }
  if (input.agentId !== undefined && input.agentId !== resolved.agentId) {
    return outcome('refused', `${peer.peerId} is agent ${resolved.agentId}, not agent ${input.agentId}`)
  }
  const own = await ownRefusal(resolved.agentId, [resolved.owner])
  if (own) return { ...outcome('skipped', own), agentId: resolved.agentId }
  if (input.unlessReportedBy !== undefined && await input.nones?.waits(resolved.agentId, resolved.owner)) {
    return { ...outcome('already', `this auditor's NONE on agent ${resolved.agentId} waits for the other auditors`), agentId: resolved.agentId }
  }
  if (input.unlessReportedBy !== undefined && await tee.hasReported(resolved.agentId, false, input.unlessReportedBy)) {
    const last = await readJsonIfExists<{ checkedAt: number }>(lastCheckPath(input.evidenceDir, resolved.agentId, await input.signer.getAddress()))
    if (last && Date.now() - last.checkedAt < TEE_RECHECK_MS) {
      return { ...outcome('already', `this payout attested agent ${resolved.agentId} in this round; it is checked again once a day`), agentId: resolved.agentId }
    }
  }
  return checkAndReport({ ...input, tee, snapshot, peer, ...resolved, epoch, revokeOnly })
}

/** Checks `peer` through the proxy, saves the record and reports it for `agentId` and `owner`; with `revokeOnly`, only a NONE. */
async function checkAndReport(input: {
  suite: VerificationV2Suite
  tee: NonNullable<VerificationV2Suite['tee']>
  signer: AbstractSigner
  dataDir: string
  evidenceDir: string
  snapshot: BuyerProxySnapshot
  peer: PeerInfo
  agentId: bigint
  owner: string
  epoch: bigint
  revokeOnly: boolean
  nones?: WaitingNones
  post?: ProxyPost
  sleep?: (ms: number) => Promise<void>
}): Promise<TeeAttestOutcome> {
  const { snapshot, peer, agentId, owner, epoch } = input
  // The epoch and round are read before the check, so a clear or revocation during it leaves this evidence in the old round.
  const round = await input.tee.currentRound(agentId)
  const minCheckedAtMs = Date.now()
  const evidence = await checkTeeThroughProxy({
    dataDir: input.dataDir,
    snapshot,
    peer,
    minCheckedAtMs,
    ...(input.post ? { post: input.post } : {}),
    ...(input.sleep ? { sleep: input.sleep } : {}),
  })
  const record = teeCheckRecord({ peerId: peer.peerId, agentId, owner, epoch, round, minCheckedAtMs, evidence })
  const recordPath = teeCheckRecordPath(input.evidenceDir, record)
  await mkdir(join(input.evidenceDir, 'tee'), { recursive: true })
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`)
  if (!record.inconclusive && record.level !== TEE_LEVEL.NONE) await input.nones?.drop(agentId)
  if (input.revokeOnly && record.level !== TEE_LEVEL.NONE) {
    return {
      ...outcome('skipped', `${peer.peerId} no longer owns agent ${agentId}, so its check can only revoke the attestation it left there, and it passed: ${record.reason}`),
      agentId, record, recordPath,
    }
  }
  const result = await submitTeeAttestation({
    suite: input.suite, signer: input.signer, agentId, verdict: record, evidenceHash: canonicalHashBytes32(record),
    ...(input.nones ? { hold: input.nones.hold } : {}),
  })
  // Not after a report that failed, or a check that judged nothing: `--all` then tries again on its next run.
  if (result.status !== 'refused' && !record.inconclusive) {
    await writeJsonAtomic(lastCheckPath(input.evidenceDir, agentId, await input.signer.getAddress()), { checkedAt: record.check.checkedAt })
  }
  return { ...result, agentId, record, recordPath }
}

/** The buyer proxy checks only sellers that do. */
export function advertisesTee(peer: Pick<PeerInfo, 'capabilities'>): boolean {
  return parseVerifierCapabilities(peer.capabilities).supported.includes(TEE_VERIFIER_ID)
}

/**
 * The whole `--all` flow: every seller the running buyer knows that advertises a TEE, one at a time. Asks the buyer for
 * nothing unless this auditor holds the TEE role in the current epoch. A seller this payout already attested in the
 * agent's current round is checked again only once a day (`TEE_RECHECK_MS`), and reported if its level or image changed.
 * One whose NONE waits for the other auditors (`WaitingNones`) is not checked until that is over.
 * The auditor's own operator's sellers (`ownAgentRefusal`), those with no on-chain agent of their own and those behind a
 * seller contract are skipped; one whose chain reads, check or report fail is refused, and the sellers after it are still
 * checked.
 */
export async function attestTeeSellers(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  dataDir: string
  evidenceDir: string
  nones?: WaitingNones
  loadSnapshot?: (dataDir: string) => Promise<BuyerProxySnapshot>
  post?: ProxyPost
  sleep?: (ms: number) => Promise<void>
  onResult?: (peerId: string, result: TeeAttestOutcome) => void
}): Promise<{ standing: PublishOutcome; sellers: Array<TeeAttestOutcome & { peerId: string }> }> {
  const { suite, signer, dataDir, evidenceDir } = input
  const { tee } = suite
  if (!tee) return { standing: outcome('skipped', 'no TEE attestation audits contract is configured'), sellers: [] }
  const self = getAddress(await signer.getAddress())
  const epoch = await tee.currentEpoch()
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.TEE_ATTESTATION)) {
    return { standing: outcome('skipped', `${self} does not hold the TEE attestation role in epoch ${epoch}`), sellers: [] }
  }
  const payout = await suite.auditorRegistry.payoutOfAt(self, epoch)
  const snapshot = await (input.loadSnapshot ?? loadBuyerProxySnapshot)(dataDir)
  const peers = snapshot.peers.filter(advertisesTee)
  const sellers: Array<TeeAttestOutcome & { peerId: string }> = []
  for (const peer of peers) {
    let result: TeeAttestOutcome
    try {
      result = await attestTeeFromProxy({
        suite, signer, dataDir, evidenceDir, peerId: peer.peerId, unlessReportedBy: payout, loadSnapshot: async () => snapshot,
        ...(input.nones ? { nones: input.nones } : {}),
        ...(input.post ? { post: input.post } : {}), ...(input.sleep ? { sleep: input.sleep } : {}),
      })
      // Refused before any check: what the seller registered or advertises is wrong, not this auditor's work.
      if (result.status === 'refused' && !result.record) result = { ...result, status: 'skipped' }
    } catch (error) {
      result = outcome('refused', `failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    input.onResult?.(peer.peerId, result)
    sellers.push({ ...result, peerId: peer.peerId })
  }
  return { standing: outcome('skipped', `${sellers.length} seller(s) with a TEE to check in epoch ${epoch}`), sellers }
}
