import { getAddress } from 'ethers'
import { AUDITOR_ROLE, type VerificationV2Suite } from '@antseed/node/payments'

/**
 * Who settles a rewards remainder. Anyone may, so without a rule every auditor pays for the same transaction. The rule is
 * deterministic from public inputs, so every auditor computes the same order without talking:
 *
 * - The roster is every auditor holding ROLE_KBF, sorted by address. The primary for epoch `e` is `roster[e mod A]`; the
 *   others follow in rotation order.
 * - A duty has a window, split into turns, and each turn belongs to exactly one auditor: the primary's is the first half
 *   of the window, the next auditor's the third quarter, the third's the last. One holder at a time means two watchers
 *   never race at a handover. An auditor that can no longer act is out of the order at once.
 * - Before building anything, and again right before sending, the caller reads whether the work is already on chain.
 *
 * Not on duty means no transaction, a printed line saying who is, and success. `force` overrides.
 */

/** How many auditors get a turn in a window. */
const TURN_COUNT = 3

export interface DutyWindow {
  /** Unix seconds the duty opens. */
  start: number
  /** Unix seconds it closes. */
  end: number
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

/** The seconds from the window's start at which `position` may act: 0, half of it, three quarters of it. */
export function turnOffset(window: DutyWindow, position: number): number {
  const length = Math.max(0, window.end - window.start)
  const turns = [0, Math.floor(length / 2), Math.floor((length * 3) / 4)]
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
  const opened = order.map((_, i) => i).filter(started)
  const holder = inWindow && opened.length > 0 ? order[Math.min(opened.at(-1)!, TURN_COUNT - 1)] ?? null : null
  if (input.force) return { onDuty: true, position, order, holder, reason: 'forced' }
  if (!inWindow) {
    return { onDuty: false, position, order, holder: null, reason: input.now < input.window.start ? 'the duty window has not opened yet' : 'the duty window is over' }
  }
  if (position === null) return { onDuty: false, position, order, holder, reason: `not in this epoch's duty roster; ${order[0] ?? 'nobody'} is primary` }
  if (holder !== self) {
    const holds = holder === order[0] ? `${order[0]} is primary` : `${order[0]} is primary, ${holder} holds the turn now`
    if (position < TURN_COUNT && !started(position)) {
      const opensAt = input.window.start + turnOffset(input.window, position)
      return { onDuty: false, position, order, holder, reason: `${holds}; this auditor's turn (#${position + 1}) opens at ${new Date(opensAt * 1000).toISOString()}` }
    }
    return { onDuty: false, position, order, holder, reason: position < TURN_COUNT ? `${holds}; this auditor's turn (#${position + 1}) has passed` : `${holds}; this auditor (#${position + 1}) has no turn: there are ${TURN_COUNT}` }
  }
  return { onDuty: true, position, order, holder, reason: position === 0 ? 'primary' : `stand-in #${position + 1} (the earlier turns have passed)` }
}

/** The auditors that hold ROLE_KBF, sorted: the model rotation's roster and the duties'. */
export async function readPaidRoster(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint): Promise<string[]> {
  return sortRoster(await suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.KBF))
}

/** The duty roster and who can act now, read from the auditor registry. */
export async function readDutyRoster(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint): Promise<{ roster: string[]; active: (auditor: string) => boolean }> {
  const roster = await readPaidRoster(suite, epoch)
  const canAct = await Promise.all(roster.map((auditor) => suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.KBF)))
  const able = new Set(roster.filter((_, index) => canAct[index]).map((auditor) => auditor.toLowerCase()))
  return { roster, active: (auditor) => able.has(auditor.toLowerCase()) }
}

/** The remainder duty's window: the whole current epoch. */
export async function remainderWindow(suite: Pick<VerificationV2Suite, 'registry'>, nowEpoch: bigint): Promise<DutyWindow> {
  const [start, end] = await Promise.all([suite.registry.epochStartTime(nowEpoch), suite.registry.epochStartTime(nowEpoch + 1n)])
  return { start: Number(start), end: Number(end) }
}
