import { join } from 'node:path'
import { z } from 'zod'
import { readJsonIfExists, writeTextAtomic } from '../atomic-files.js'
import { ConfirmAnswerSchema, ConfirmTurnSchema, SignedAuditSchema, SignedTeeAuditSchema } from './messages.js'

/** One of this auditor's signed audits that is not on-chain yet, with what this machine needs to send and record it. */
const HeldAuditSchema = z.object({
  /** `finishedAt` is the time of the first post with it that another auditor took. */
  audit: SignedAuditSchema,
  /** Whether another auditor has a post with it. */
  shared: z.boolean(),
  model: z.string(),
  /** Its entry in the submit ledger of `runId`, and when each result's audit finished. */
  key: z.string(),
  runId: z.string(),
  evidencePath: z.string(),
  auditedAt: z.record(z.string(), z.number()).optional(),
  /** The packed evidence (`packEvidence`) on this machine; null when evidence is not published. */
  packagePath: z.string().nullable(),
})

/** One of this auditor's NONEs that is not on-chain yet; `audit.finishedAt` and `shared` as above. Its check stays on this machine. */
const HeldNoneSchema = z.object({ audit: SignedTeeAuditSchema, shared: z.boolean() })

const OwnStateSchema = z.object({
  version: z.literal(1),
  auditor: z.string(),
  epoch: z.number(),
  /** Unix seconds of this epoch's first exchange. */
  startedAt: z.number(),
  audits: z.array(HeldAuditSchema),
  nones: z.array(HeldNoneSchema).default([]),
  confirming: z.array(ConfirmTurnSchema),
  answers: z.array(ConfirmAnswerSchema),
  /** Links of other auditors' evidence that could not be fetched, to when. */
  unfetched: z.record(z.string(), z.number()).default({}),
})

export type HeldAudit = z.infer<typeof HeldAuditSchema>
export type HeldNone = z.infer<typeof HeldNoneSchema>
/** What this auditor holds for the channel. Only `verifier exchange` writes it; `run` and `submit` read it. */
export type OwnState = z.infer<typeof OwnStateSchema>

/** Where this auditor's own channel files are, next to what it read from the others (`channelStorePath`). */
export function ownStateDirectory(dataDir: string, chainId: number, registry: string): string {
  return join(dataDir, 'verifier', 'channel', `${chainId}-${registry.toLowerCase()}-own`)
}

/** The state of `epoch`, or null without one. An unreadable file counts as none: `submit` then sends its audits as if never shared. */
export async function loadOwnState(directory: string, epoch: number): Promise<OwnState | null> {
  const { data } = OwnStateSchema.safeParse(await readJsonIfExists(join(directory, 'state.json')).catch(() => null))
  return data?.epoch === epoch ? data : null
}

/** For this user only: it holds unpublished findings and evidence keys. */
export async function saveOwnState(directory: string, state: OwnState): Promise<void> {
  await writeTextAtomic(join(directory, 'state.json'), JSON.stringify(state, null, 2), 0o600)
}
