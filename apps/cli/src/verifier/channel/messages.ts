import { gunzipSync, gzipSync } from 'node:zlib'
import { getAddress } from 'ethers'
import { z } from 'zod'

/**
 * What an auditor tells the other auditors: its full current state, in every exchange (`channel.ts`).
 *
 * Values are the contracts' own (verdict and level numbers, check masks), and `uint256` ids are decimal strings, so a
 * signed audit read from JSON goes into its EIP-712 message and its transaction as it is.
 */

export const MAX_RESULTS_PER_AUDIT = 256
/** Most entries of each list in one post. `encodeState` drops the rest, a reader refuses them. */
export const STATE_LIMITS = { working: 64, audits: 32, requests: 256, answers: 256 } as const
/** The room for one compressed state, the same in every post so its size says nothing. */
export const STATE_BYTES = 32 * 1024
/** Most JSON a compressed state may unpack to. */
const MAX_STATE_JSON_BYTES = 512 * 1024

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => getAddress(value.toLowerCase()))
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase())
const uint256 = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const uint16 = z.number().int().min(0).max(0xffff)
/** A SAME, DIFF or UNDETERMINED, or a CLEAN, FAULT or UNDETERMINED. */
const verdict = z.number().int().min(1).max(3)
const teeLevel = z.number().int().min(0).max(2)

/** Where an auditor's encrypted evidence file is and how to open it (`evidence.ts`). */
export const EvidenceFileSchema = z.object({
  uri: z.string().max(256).regex(/^ipfs:\/\/[A-Za-z0-9]+(\/[A-Za-z0-9._-]+)*$/),
  key: bytes32,
  /** SHA-256 of the encrypted file. */
  hash: bytes32,
}).strict()

/** What every signed audit carries next to the signed fields. */
const unsigned = {
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  /** Unix seconds when the audit was finished and shared: a confirmer's hour and the audit's 24 hours count from here. */
  finishedAt: count,
  evidence: EvidenceFileSchema.optional(),
}

export const SignedAuditSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('kbf'),
    auditor: address,
    epoch: count,
    modelHash: bytes32,
    evidenceHash: bytes32,
    serviceResults: z.array(z.object({ agentId: uint256, serviceHash: bytes32, verdict, checks: uint16 }).strict())
      .min(1).max(MAX_RESULTS_PER_AUDIT),
    ...unsigned,
  }).strict(),
  z.object({
    kind: z.literal('billing'),
    auditor: address,
    epoch: count,
    modelHash: bytes32,
    evidenceHash: bytes32,
    serviceResults: z.array(z.object({ agentId: uint256, serviceHash: bytes32, verdict, faultFlags: uint16 }).strict())
      .min(1).max(MAX_RESULTS_PER_AUDIT),
    ...unsigned,
  }).strict(),
  z.object({
    kind: z.literal('tee'),
    auditor: address,
    epoch: count,
    round: count,
    agentId: uint256,
    owner: address,
    level: teeLevel,
    imageDigest: bytes32,
    evidenceHash: bytes32,
    ...unsigned,
  }).strict(),
])

const serviceSubject = { kind: z.enum(['kbf', 'billing']), modelHash: bytes32, agentId: uint256, serviceHash: bytes32 }
const teeSubject = { kind: z.literal('tee'), agentId: uint256, owner: address, round: count }

/** Asks the next auditor to check a seller the sender flagged. `checks` is the mask of the checks that flagged it. */
export const ConfirmRequestSchema = z.discriminatedUnion('kind', [
  z.object({ ...serviceSubject, checks: uint16, askedAt: count }).strict(),
  z.object({ ...teeSubject, askedAt: count }).strict(),
])

/** What the sender found on a seller that auditor `to` asked about. */
export const ConfirmAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ ...serviceSubject, to: address, verdict, checks: uint16, answeredAt: count }).strict(),
  z.object({ ...teeSubject, to: address, level: teeLevel, answeredAt: count }).strict(),
])

export const AuditorStateSchema = z.object({
  /** Unix seconds of the auditor's last progress. */
  progressAt: count,
  /** Model hashes it is working on. */
  working: z.array(bytes32).max(STATE_LIMITS.working),
  /** Its finished audits that are not on-chain yet. */
  audits: z.array(SignedAuditSchema).max(STATE_LIMITS.audits),
  requests: z.array(ConfirmRequestSchema).max(STATE_LIMITS.requests),
  answers: z.array(ConfirmAnswerSchema).max(STATE_LIMITS.answers),
}).strict()

export type EvidenceFile = z.infer<typeof EvidenceFileSchema>
export type SignedAudit = z.infer<typeof SignedAuditSchema>
export type ConfirmRequest = z.infer<typeof ConfirmRequestSchema>
export type ConfirmAnswer = z.infer<typeof ConfirmAnswerSchema>
export type AuditorState = z.infer<typeof AuditorStateSchema>

/** Parses a state `sender` posted in `epoch`. Throws on anything unknown, too long, or signed by or for another. */
export function parseState(value: unknown, sender: string, epoch: number): AuditorState {
  const state = AuditorStateSchema.parse(value)
  if (state.audits.some((audit) => audit.auditor !== getAddress(sender) || audit.epoch !== epoch)) {
    throw new Error('the state holds an audit of another auditor or epoch')
  }
  return state
}

export interface EncodedState {
  /** Always `STATE_BYTES` long. */
  bytes: Buffer
  /** How many entries did not fit. */
  dropped: number
}

/**
 * The state as compressed JSON, padded to `STATE_BYTES`. What does not fit is dropped, never an error: first audits (by
 * far the largest, and their auditor can still send them itself), then requests, answers and working models, each list
 * from its newest entry on, so that what the others already saw stays.
 */
export function encodeState(state: AuditorState): EncodedState {
  const newestLast = <T>(entries: readonly T[], at: (entry: T) => number, limit: number) => (
    [...entries].sort((left, right) => at(left) - at(right)).slice(0, limit)
  )
  const kept: AuditorState = {
    progressAt: state.progressAt,
    working: state.working.slice(0, STATE_LIMITS.working),
    audits: newestLast(state.audits, (audit) => audit.finishedAt, STATE_LIMITS.audits),
    requests: newestLast(state.requests, (request) => request.askedAt, STATE_LIMITS.requests),
    answers: newestLast(state.answers, (answer) => answer.answeredAt, STATE_LIMITS.answers),
  }
  let packed = pack(kept)
  while (!packed) {
    const list = [kept.audits, kept.requests, kept.answers, kept.working].find((entries) => entries.length > 0)
    if (!list) throw new Error('an empty state does not fit')
    list.pop()
    packed = pack(kept)
  }
  const bytes = Buffer.alloc(STATE_BYTES)
  bytes.writeUInt32BE(packed.length)
  packed.copy(bytes, 4)
  return { bytes, dropped: entryCount(state) - entryCount(kept) }
}

export function decodeState(bytes: Buffer, sender: string, epoch: number): AuditorState {
  const length = bytes.readUInt32BE()
  if (length > bytes.length - 4) throw new Error('the state is longer than its post')
  const json = gunzipSync(bytes.subarray(4, 4 + length), { maxOutputLength: MAX_STATE_JSON_BYTES })
  return parseState(JSON.parse(json.toString('utf8')), sender, epoch)
}

function pack(state: AuditorState): Buffer | null {
  const json = Buffer.from(JSON.stringify(state))
  if (json.length > MAX_STATE_JSON_BYTES) return null
  const packed = gzipSync(json)
  return packed.length <= STATE_BYTES - 4 ? packed : null
}

function entryCount(state: AuditorState): number {
  return state.working.length + state.audits.length + state.requests.length + state.answers.length
}
