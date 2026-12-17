import { request } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Contract, getAddress, type AbstractSigner } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { teeLevelFromVerify } from '@antseed/antseed-verifier/tee-level'
import type { PeerInfo } from '@antseed/node'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { TEE_VERIFIER_ID, teeControlFileName, type TeeClaim, type TeeEvidence, type TeeSnapshot } from '@antseed/node/tee-status'
import { loadBuyerProxySnapshot, type BuyerProxySnapshot } from '../model-run.js'
import { peerComparisonKey } from '../utils.js'
import { outcome, type PublishOutcome } from './outcome.js'
import { submitTeeAttestation, type TeeLevelVerdictLike } from './tee.js'

/**
 * `verifier tee attest --peer`: a TEE attestation from the running buyer's own check of the seller. The buyer proxy
 * runs the trusted antseed-verifier against the seller (`POST /_antseed/verification/check`, authorized by the token
 * in `buyer-verification-<port>.json`); its claims go through `teeLevelFromVerify`, and the record, saved under the
 * evidence dir, is what the report's evidence hash names. A check that could not judge the seller, or a verdict the
 * proxy reached before the current epoch began, is inconclusive and reports nothing.
 */

export const TEE_CHECK_RECORD_KIND = 'antseed-verifier-tee-check' as const

export interface TeeCheckRecordV1 extends TeeLevelVerdictLike {
  version: 1
  kind: typeof TEE_CHECK_RECORD_KIND
  peerId: string
  agentId: string
  owner: string
  epoch: string
  inconclusive: boolean
  claims: TeeClaim[]
  /** The proxy's check the level rests on. */
  check: { verifierId: string; verifierVersion?: string; checkedAt: number; sellerNodeVerified: boolean; unavailable: boolean }
}

/** One local HTTP call to the running buyer: its status and parsed JSON body. */
export type ProxyPost = (url: string, token: string, body: unknown) => Promise<{ status: number; body: unknown }>

const CHECK_PATH = '/_antseed/verification/check'
/** The proxy's own limit is 31 s per check; the call allows for it. */
const CHECK_TIMEOUT_MS = 45_000
const SELLER_POOLS_ABI = ['function agentIdForSeller(address seller) view returns (uint256)'] as const
const SELLER_CONTRACT_ABI = ['function isOperator(address operator) view returns (bool)'] as const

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
 * a second; a busy answer is retried a few times. When `minCheckedAtMs` is set, the proxy refreshes any cached verdict
 * older than `minCheckedAtMs` instead of reusing its 24h display cache.
 */
export async function checkTeeThroughProxy(input: {
  dataDir: string
  snapshot: Pick<BuyerProxySnapshot, 'baseUrl'>
  peer: Pick<PeerInfo, 'peerId'>
  minCheckedAtMs?: number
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
  const body = input.minCheckedAtMs !== undefined
    ? { peerId: input.peer.peerId, minCheckedAtMs: input.minCheckedAtMs }
    : { peerId: input.peer.peerId }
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
 * The record a report rests on: the proxy's evidence through `teeLevelFromVerify`, with the agent, its owner and the
 * epoch it is observed for. Inconclusive when the check did not run, is still running, is another verifier's, or the
 * proxy reached its verdict before `epochStartSec` (it keeps a passing verdict for a day).
 */
export function teeCheckRecord(input: {
  peerId: string
  agentId: bigint
  owner: string
  epoch: bigint
  epochStartSec: bigint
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
    owner: getAddress(input.owner), epoch: input.epoch.toString(), check,
  }
  const inconclusive = (reason: string): TeeCheckRecordV1 => ({ ...base, level: 0, imageDigest: null, reason, inconclusive: true, claims })
  if (evidence.verifierId !== TEE_VERIFIER_ID) return inconclusive(`the proxy's check ran ${evidence.verifierId}, not ${TEE_VERIFIER_ID}`)
  if (evidence.checking) return inconclusive('the proxy is still checking the seller')
  if (evidence.unavailable) return inconclusive(`the check did not run: ${evidence.reason ?? 'verification unavailable'}`)
  if (evidence.checkedAt < Number(input.epochStartSec) * 1_000) {
    return inconclusive(`the proxy's verdict dates from ${new Date(evidence.checkedAt).toISOString()}, before epoch ${input.epoch} began; it checks a passing seller again once a day`)
  }
  const verdict = teeLevelFromVerify({ ok: check.sellerNodeVerified, claims })
  return { ...base, level: verdict.level, imageDigest: verdict.imageDigest, reason: verdict.reason, inconclusive: verdict.inconclusive, claims }
}

/** Where a TEE check record is saved: one file per agent, epoch and check. */
export function teeCheckRecordPath(evidenceDir: string, record: Pick<TeeCheckRecordV1, 'agentId' | 'epoch' | 'check'>): string {
  return join(evidenceDir, 'tee', `agent-${record.agentId}-epoch-${record.epoch}-${record.check.checkedAt}.json`)
}

/**
 * Resolves the checked peer's authoritative on-chain seller address and registered agent id on the
 * configured chain. For a proxy-contract seller (`peer.metadata.sellerContract`), verifies on chain
 * that the peer is an authorized operator before reading `agentIdForSeller`. Returns a refusal
 * message whenever the peer's on-chain agent cannot be verified.
 */
async function resolvePeerOnChainAgent(
  suite: VerificationV2Suite,
  peer: Pick<PeerInfo, 'peerId' | 'metadata'>,
): Promise<{ agentId: bigint; owner: string } | { refused: string }> {
  const peerAddress = getAddress(`0x${peerComparisonKey(peer.peerId)}`)
  let sellerAddress = peerAddress
  const rawContract = peer.metadata?.sellerContract?.trim()
  if (rawContract) {
    if (!/^(?:0x)?[0-9a-f]{40}$/i.test(rawContract)) {
      return { refused: `${peer.peerId} advertises a malformed seller contract (${rawContract})` }
    }
    const contractAddress = getAddress(`0x${peerComparisonKey(rawContract)}`)
    let authorized = false
    try {
      authorized = Boolean(await new Contract(contractAddress, SELLER_CONTRACT_ABI, suite.provider).getFunction('isOperator')(peerAddress))
    } catch (error) {
      return { refused: `could not verify ${peer.peerId} as an operator of seller contract ${contractAddress}: ${(error as Error).message}` }
    }
    if (!authorized) {
      return { refused: `${peer.peerId} is not an authorized operator of seller contract ${contractAddress}` }
    }
    sellerAddress = contractAddress
  }
  let resolved: bigint
  try {
    const poolsAddress = await suite.kbf.sellerPools()
    resolved = BigInt(await new Contract(poolsAddress, SELLER_POOLS_ABI, suite.provider).getFunction('agentIdForSeller')(sellerAddress))
  } catch (error) {
    return { refused: `could not resolve on-chain agent for ${peer.peerId} (${sellerAddress}): ${(error as Error).message}` }
  }
  if (resolved <= 0n) {
    return { refused: `${peer.peerId} (${sellerAddress}) has no registered on-chain agent` }
  }
  let owner: string
  try {
    owner = getAddress(await suite.agentOwner(resolved))
  } catch (error) {
    return { refused: `could not verify owner of agent ${resolved} for ${peer.peerId}: ${(error as Error).message}` }
  }
  if (owner !== sellerAddress) {
    return { refused: `agent ${resolved} is owned by ${owner}, not ${sellerAddress}` }
  }
  return { agentId: resolved, owner }
}

/**
 * The whole `--peer` flow: the peer from the running buyer's state, its verified on-chain agent
 * (`--agent`, if passed, is strictly an assertion that must match), the fresh-for-epoch check,
 * the saved record, and `submitTeeAttestation`.
 */
export async function attestTeeFromProxy(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  dataDir: string
  evidenceDir: string
  peerId: string
  agentId?: bigint
  loadSnapshot?: (dataDir: string) => Promise<BuyerProxySnapshot>
  post?: ProxyPost
  sleep?: (ms: number) => Promise<void>
}): Promise<PublishOutcome & { agentId?: bigint; record?: TeeCheckRecordV1; recordPath?: string }> {
  if (!/^(?:0x)?[0-9a-f]{40}$/i.test(input.peerId.trim())) return outcome('refused', `invalid peer id: ${input.peerId}`)
  const snapshot = await (input.loadSnapshot ?? loadBuyerProxySnapshot)(input.dataDir)
  const peer = snapshot.peers.find((candidate) => peerComparisonKey(candidate.peerId) === peerComparisonKey(input.peerId))
  if (!peer) return outcome('refused', `the running buyer has not discovered ${input.peerId}`)
  const resolved = await resolvePeerOnChainAgent(input.suite, peer)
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
  const { agentId, owner } = resolved
  const epoch = await input.suite.tee.currentEpoch()
  const epochStartSec = await input.suite.registry.epochStartTime(epoch)
  const evidence = await checkTeeThroughProxy({
    dataDir: input.dataDir,
    snapshot,
    peer,
    minCheckedAtMs: Number(epochStartSec) * 1_000,
    ...(input.post ? { post: input.post } : {}),
    ...(input.sleep ? { sleep: input.sleep } : {}),
  })
  const record = teeCheckRecord({ peerId: peer.peerId, agentId, owner, epoch, epochStartSec, evidence })
  const recordPath = teeCheckRecordPath(input.evidenceDir, record)
  await mkdir(join(input.evidenceDir, 'tee'), { recursive: true })
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`)
  const result = await submitTeeAttestation({ suite: input.suite, signer: input.signer, agentId, verdict: record, evidenceHash: canonicalHashBytes32(record) })
  return { ...result, agentId, record, recordPath }
}
