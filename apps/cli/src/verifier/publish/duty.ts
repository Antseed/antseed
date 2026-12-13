import { getAddress } from 'ethers'
import { AUDITOR_ROLE, type VerificationV2Suite } from '@antseed/node/payments'

/**
 * Who sends the permissionless V2 transactions: epoch boundaries, captive-base audits and the rewards remainder.
 * Anyone may send them, so without a rule every auditor pays for the same transaction. The rule is deterministic from
 * public inputs, so every auditor computes the same order without talking:
 *
 * - The roster is every auditor holding ROLE_KBF or ROLE_BILLING at `epoch`: the union of
 *   `auditorRegistry.rosterAt(epoch, ROLE_KBF)` and `rosterAt(epoch, ROLE_BILLING)` (one call with both bits would
 *   need both roles), sorted by address. Primary #1 for epoch `e` is `roster[e mod A]`, the auditor that also gets
 *   model index 0 that epoch; the others follow in rotation order.
 * - A duty has a window, split into turns, and each turn belongs to exactly one auditor: the primary's first, then the
 *   next auditor's, then the third's to the end: by default [0, 50%), [50%, 75%) and from 75%; the epoch boundary uses
 *   minutes instead (0-13, 13-20, 20-27), since its block hash is provable for free for only 27 minutes. One holder
 *   at a time means two watchers never race at a handover. An auditor that can no longer act is out of the order at
 *   once, so its turn moves to the next one immediately.
 * - Before building anything, and again right before sending, the caller reads whether the work is already on chain.
 *
 * Not on duty means no transaction, a printed line saying who is, and success. `force` overrides.
 */

/** The paid roles: an auditor holding either shares the permissionless duties. */
export const DUTY_ROLES: readonly number[] = [AUDITOR_ROLE.KBF, AUDITOR_ROLE.BILLING]

/** How long the boundary of an epoch stays provable without a blockhash store: EIP-2935's 8,191 blocks at 0.2 s. */
export const BOUNDARY_WINDOW_SECONDS = 27 * 60
/** The boundary window's turns: the primary to 13 minutes, the next to 20, the third to 27. */
export const BOUNDARY_TURNS_SECONDS: readonly number[] = [0, 13 * 60, 20 * 60]

export interface DutyWindow {
  /** Unix seconds the duty opens. */
  start: number
  /** Unix seconds it closes. */
  end: number
  /**
   * When each position in the order may act, in seconds from `start`: position i uses `turns[min(i, last)]`.
   * Without it, the percentages: [0, 50%, 75%].
   */
  turns?: readonly number[]
}

export interface DutyTurn {
  onDuty: boolean
  /** This auditor's place in the order (0 = primary), or null when it is not in it. */
  position: number | null
  /** The order this epoch, primary first, of auditors that can act now. */
  order: string[]
  /** Who holds the turn now (the newest turn that has started); null outside the window. The only one on duty. */
  holder: string | null
  reason: string
}

/** The roster as the round robin sorts it: distinct checksummed addresses, ascending. */
export function sortRoster(roster: readonly string[]): string[] {
  const unique = [...new Set(roster.map((address) => getAddress(address)))]
  return unique.sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
}

/** The rotation for `epoch`, primary first: the sorted roster started at `epoch mod A`. */
export function dutyOrder(epoch: bigint, roster: readonly string[]): string[] {
  const sorted = sortRoster(roster)
  if (sorted.length === 0) return []
  const first = Number(epoch % BigInt(sorted.length))
  return [...sorted.slice(first), ...sorted.slice(0, first)]
}

/** The seconds from the window's start at which `position` may act. */
export function turnOffset(window: DutyWindow, position: number): number {
  const length = Math.max(0, window.end - window.start)
  const turns = window.turns ?? [0, Math.floor(length / 2), Math.floor((length * 3) / 4)]
  return turns[Math.min(position, turns.length - 1)]!
}

/**
 * Whether `self` holds the duty at `now`: only the holder of the current turn does, so exactly one auditor is on duty
 * at any moment of the window (`force` aside). `active` drops auditors that can no longer act from the order (their turn
 * moves at once); the roster's primary is computed before that drop, so a revocation shifts only the turns after it.
 */
export function dutyTurn(input: {
  epoch: bigint
  roster: readonly string[]
  self: string
  window: DutyWindow
  now: number
  active?: (auditor: string) => boolean
  force?: boolean
}): DutyTurn {
  const self = getAddress(input.self)
  const order = dutyOrder(input.epoch, input.roster).filter((auditor) => input.active?.(auditor) ?? true)
  const index = order.indexOf(self)
  const position = index < 0 ? null : index
  const elapsed = input.now - input.window.start
  const started = (i: number) => elapsed >= turnOffset(input.window, i)
  const inWindow = input.now >= input.window.start && input.now < input.window.end
  // The holder is the newest turn that has started. Positions past the last turn never hold one: the last turn stays
  // with its first position to the end of the window.
  const turnCount = input.window.turns?.length ?? 3
  const opened = order.map((_, i) => i).filter(started)
  const holder = inWindow && opened.length > 0 ? order[Math.min(opened.at(-1)!, turnCount - 1)] ?? null : null
  if (input.force) return { onDuty: true, position, order, holder, reason: 'forced' }
  if (!inWindow) {
    return { onDuty: false, position, order, holder: null, reason: input.now < input.window.start ? 'the duty window has not opened yet' : 'the duty window is over' }
  }
  if (position === null) return { onDuty: false, position, order, holder, reason: `not in this epoch's duty roster; ${order[0] ?? 'nobody'} is primary` }
  if (holder !== self) {
    const holds = holder === order[0] ? `${order[0]} is primary` : `${order[0]} is primary, ${holder} holds the turn now`
    if (position < turnCount && !started(position)) {
      const opensAt = input.window.start + turnOffset(input.window, position)
      return { onDuty: false, position, order, holder, reason: `${holds}; this auditor's turn (#${position + 1}) opens at ${new Date(opensAt * 1000).toISOString()}` }
    }
    return { onDuty: false, position, order, holder, reason: position < turnCount ? `${holds}; this auditor's turn (#${position + 1}) has passed` : `${holds}; this auditor (#${position + 1}) has no turn: there are ${turnCount}` }
  }
  return { onDuty: true, position, order, holder, reason: position === 0 ? 'primary' : `stand-in #${position + 1} (the earlier turns have passed)` }
}

/**
 * The paid auditors of `epoch`, sorted: every auditor holding ROLE_KBF or ROLE_BILLING. `rosterAt` returns the
 * auditors holding every bit of its mask, so each role is read on its own and the two are joined.
 */
export async function readPaidRoster(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint): Promise<string[]> {
  const rosters = await Promise.all(DUTY_ROLES.map((role) => suite.auditorRegistry.rosterAt(epoch, role)))
  return sortRoster(rosters.flat())
}

/** The duty roster and who can act now, read from the auditor registry. */
export async function readDutyRoster(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint): Promise<{ roster: string[]; active: (auditor: string) => boolean }> {
  const roster = await readPaidRoster(suite, epoch)
  const canAct = await Promise.all(roster.map(async (auditor) => {
    const [kbf, billing] = await Promise.all([
      suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.KBF),
      suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.BILLING),
    ])
    return kbf || billing
  }))
  const able = new Set(roster.filter((_, index) => canAct[index]).map((auditor) => auditor.toLowerCase()))
  return { roster, active: (auditor) => able.has(auditor.toLowerCase()) }
}

/** The boundary duty of `epoch`: its first 27 minutes, in minute turns. */
export async function boundaryWindow(suite: VerificationV2Suite, epoch: bigint): Promise<DutyWindow> {
  const start = Number(await suite.registry.epochStartTime(epoch))
  return { start, end: start + BOUNDARY_WINDOW_SECONDS, turns: BOUNDARY_TURNS_SECONDS }
}

/**
 * The captive-base duty for finished `epoch`: from the start of the next epoch until the epoch's claims turn final
 * (`claimDelayEpochs` and `graceSeconds` of the registry), capped at the end of the next epoch. The caller still reads
 * `claimableAt(epoch)` before sending: the estimate only places the turns.
 */
export async function captiveWindow(suite: VerificationV2Suite, epoch: bigint): Promise<DutyWindow> {
  const [next, afterNext, delay, grace] = await Promise.all([
    suite.registry.epochStartTime(epoch + 1n),
    suite.registry.epochStartTime(epoch + 2n),
    suite.registry.claimDelayEpochs(),
    suite.registry.graceSeconds(),
  ])
  const final = (await suite.registry.epochStartTime(epoch + 1n + BigInt(delay))) + BigInt(grace)
  const end = final > next && final < afterNext ? final : afterNext
  return { start: Number(next), end: Number(end) }
}

/** The remainder duty for `epoch`: the epoch after it turns claimable, in percentage turns. */
export async function remainderWindow(suite: VerificationV2Suite, nowEpoch: bigint): Promise<DutyWindow> {
  const [start, end] = await Promise.all([suite.registry.epochStartTime(nowEpoch), suite.registry.epochStartTime(nowEpoch + 1n)])
  return { start: Number(start), end: Number(end) }
}
