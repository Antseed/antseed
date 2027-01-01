import { getAddress } from 'ethers'
import { TEE_LEVEL, type VerificationV2Suite } from '@antseed/node/payments'
import type { VerifierCLIConfig } from '../config-schema.js'
import { SILENT_AFTER_SECONDS } from '../audit-handover.js'
import { chainNow } from '../chain-clock.js'
import type { AuditorState, ConfirmAnswer, ConfirmTurn, SignedTeeAudit } from './messages.js'
import { loadOwnState, ownStateDirectory, type OwnState } from './own-state.js'
import { isOnline, type ChannelReports } from './reports.js'
import { channelEnabled } from './settings.js'
import { channelStorePath, loadChannelStore, type ChannelStore } from './store.js'

/** What this machine knows from the auditor channel, for `verifier run`, `submit` and `assignment`. */
export interface ChannelView {
  /**
   * Whether the channel works now: another auditor has this auditor's own post of the last hour. Without that nobody can be
   * told anything, others' silence means nothing, and every audit is sent as if there were no channel.
   */
  usable: boolean
  own: OwnState
  reports: ChannelReports
  /** Every auditor's NONEs, and what the others found on those sellers, each with the auditor that answered. */
  tee: { nones: readonly SignedTeeAudit[]; answers: ReadonlyArray<Extract<ConfirmAnswer, { kind: 'tee' }> & { auditor: string }> }
  /** Every posting auditor to its last progress; empty unless `usable`. */
  progress: Map<string, number>
  /** Hashes of the models that another auditor works on by its last post, also out of reach, until it makes no progress for `SILENT_AFTER_SECONDS`. */
  workedOn: Set<string>
  /** The confirmations this auditor took on that another auditor knows of: who comes back then leaves them to it. */
  announcedTurns: readonly ConfirmTurn[]
}

export function channelView(own: OwnState, store: ChannelStore, now: number): ChannelView {
  const usable = isOnline(store.posts[own.auditor]?.createdAt, now)
  const posts = usable ? Object.entries(store.posts) : []
  const others = posts.filter(([auditor]) => auditor !== own.auditor)
  type Reported = Pick<AuditorState, 'audits' | 'answers' | 'confirming'>
  const mine: Reported = { audits: [...own.audits, ...own.nones].map(({ audit }) => audit), answers: own.answers, confirming: own.confirming }
  const all: Array<[string, Reported]> = usable ? [...others.map(([auditor, { state }]): [string, Reported] => [auditor, state]), [own.auditor, mine]] : []
  /** Everyone's entries on sellers' services, each with its auditor. */
  const onServices = <T extends { kind: string }>(entriesOf: (state: Reported) => readonly T[]) => all.flatMap(([auditor, state]) => (
    entriesOf(state).filter((entry): entry is Exclude<T, { kind: 'tee' }> => entry.kind !== 'tee').map((entry) => ({ ...entry, auditor }))
  ))
  return {
    usable,
    own,
    reports: {
      now,
      audits: all.flatMap(([, state]) => state.audits.filter((audit) => audit.kind !== 'tee')),
      answers: onServices((state) => state.answers),
      turns: onServices((state) => state.confirming),
      sharedAt: store.sharedAt,
      lastPostAt: new Map(posts.map(([auditor, { createdAt }]) => [auditor, createdAt])),
    },
    tee: {
      nones: all.flatMap(([, state]) => state.audits.filter((audit): audit is SignedTeeAudit => audit.kind === 'tee' && audit.level === TEE_LEVEL.NONE)),
      answers: all.flatMap(([auditor, state]) => state.answers.filter((answer) => answer.kind === 'tee').map((answer) => ({ ...answer, auditor }))),
    },
    progress: new Map(posts.map(([auditor, { state }]) => [auditor, state.progressAt])),
    workedOn: new Set(others.flatMap(([, { state }]) => (now - state.progressAt < SILENT_AFTER_SECONDS ? state.working : []))),
    // The store has this auditor's post as another one holds it.
    announcedTurns: usable ? store.posts[own.auditor]!.state.confirming : [],
  }
}

/** The view from this machine's files; null with the channel off, before the epoch's first exchange, or for another auditor than theirs. */
export async function loadChannelView(input: {
  suite: Pick<VerificationV2Suite, 'provider' | 'auditorRegistry'>
  config: Pick<VerifierCLIConfig, 'channel'> | undefined
  dataDir: string | null | undefined
  epoch: bigint
  /** Default: the auditor that exchanged here. */
  auditor?: string
}): Promise<ChannelView | null> {
  const registry = input.suite.auditorRegistry.contractAddress
  if (!input.dataDir || !registry || !channelEnabled(input.config)) return null
  const chainId = Number((await input.suite.provider.getNetwork()).chainId)
  const own = await loadOwnState(ownStateDirectory(input.dataDir, chainId, registry), Number(input.epoch))
  if (!own || (input.auditor && getAddress(input.auditor) !== own.auditor)) return null
  const store = await loadChannelStore(channelStorePath(input.dataDir, chainId, registry), own.epoch)
  return channelView(own, store, await chainNow(input.suite.provider))
}
