import { join } from 'node:path'
import { z } from 'zod'
import { DamagedFileError, readJsonIfExists, writeTextAtomic } from '../atomic-files.js'
import { ConfirmAnswerSchema, ConfirmTurnSchema, SignedAuditSchema, SignedTeeAuditSchema } from './messages.js'

/** One of this auditor's signed audits that is not on-chain yet, with what this machine needs to send and record it. */
const HeldAuditSchema = z.object({
  /** `finishedAt` is the time of the first post with it that another auditor took. */
  audit: SignedAuditSchema,
  /** Whether another auditor has a post with it. */
  shared: z.boolean(),
  model: z.string(),
  /** Its entry in the submit ledger of `runId` (empty after a rebuild: it then gets none), and when each result's audit finished. */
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
  /** Unix seconds when an exchange last rebuilt this file or the posts next to it from the other auditors (`exchange.ts`). */
  rebuiltAt: z.number().optional(),
})

export type HeldAudit = z.infer<typeof HeldAuditSchema>
export type HeldNone = z.infer<typeof HeldNoneSchema>
/** What this auditor holds for the channel. Only `verifier exchange` writes it; `run` and `submit` read it. */
export type OwnState = z.infer<typeof OwnStateSchema>

/** Where this auditor's own channel files are, next to what it read from the others (`channelStorePath`). */
export function ownStateDirectory(dataDir: string, chainId: number, registry: string): string {
  return join(dataDir, 'verifier', 'channel', `${chainId}-${registry.toLowerCase()}-own`)
}

function ownStatePath(directory: string): string {
  return join(directory, 'state.json')
}

/**
 * The state of `epoch`, or null without one. Throws a `DamagedFileError` for a damaged file: taken as none, `submit` would
 * send audits alone that the other auditors have.
 */
export async function loadOwnState(directory: string, epoch: number): Promise<OwnState | null> {
  const path = ownStatePath(directory)
  const saved = await readJsonIfExists<unknown>(path).catch((error: unknown) => {
    if (error instanceof SyntaxError) return undefined
    throw error
  })
  if (saved === null) return null
  const { data } = OwnStateSchema.safeParse(saved)
  if (!data) {
    throw new DamagedFileError(path, 'what this auditor holds for the auditor channel',
      '`antseed verifier exchange` rebuilds it from what the other auditors have; nothing is sent before that')
  }
  return data.epoch === epoch ? data : null
}

/** For this user only: it holds unpublished findings and evidence keys. */
export async function saveOwnState(directory: string, state: OwnState): Promise<void> {
  await writeTextAtomic(ownStatePath(directory), JSON.stringify(state, null, 2), 0o600)
}
