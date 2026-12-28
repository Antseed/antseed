import { getAddress } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { VerifierCLIConfig } from '../config-schema.js'
import { chainNow } from '../chain-clock.js'
import type { AuditorState } from './messages.js'
import { loadOwnState, ownStateDirectory, type OwnState } from './own-state.js'
import { isOnline, type ChannelReports, type SignedKbfAudit } from './reports.js'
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
  /** Every posting auditor to its last progress; empty unless `usable`. */
  progress: Map<string, number>
}

export function channelView(own: OwnState, store: ChannelStore, now: number): ChannelView {
  const usable = isOnline(store.posts[own.auditor]?.createdAt, now)
  const states: Array<readonly [string, Pick<AuditorState, 'audits' | 'answers' | 'progressAt'>]> = Object.entries(store.posts)
    .map(([auditor, post]) => [auditor, post.state])
  const others = states.filter(([auditor]) => auditor !== own.auditor)
  const mine = { audits: own.audits.map(({ audit }) => audit), answers: own.answers }
  const all = [...others, [own.auditor, mine] as const]
  return {
    usable,
    own,
    reports: {
      audits: usable ? all.flatMap(([, state]) => state.audits.filter((audit): audit is SignedKbfAudit => audit.kind === 'kbf')) : [],
      answers: usable ? all.flatMap(([auditor, state]) => state.answers.flatMap((answer) => (answer.kind === 'kbf' ? [{ ...answer, kind: answer.kind, auditor }] : []))) : [],
      sharedAt: store.sharedAt,
      lastPostAt: new Map(usable ? Object.entries(store.posts).map(([auditor, post]) => [auditor, post.createdAt]) : []),
    },
    progress: new Map(usable ? states.map(([auditor, state]) => [auditor, state.progressAt]) : []),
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
