import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseWorkerPins, type WorkerPins } from '@antseed/node'
import { portInUse } from '@antseed/node/gateway-process'
import { watchAttachedBuyer } from '../gateway/buyer-process.js'

/**
 * Colony pool pins are loaded once, when a buyer starts. So anything that uses a
 * buyer on a port while pins are configured first checks what that buyer
 * recorded in buyer.state.json, and refuses it when that can't be confirmed.
 */

type Pins = Record<string, WorkerPins> | undefined

const PIN_CHECK_MS = 500

/** One spelling of `pins`, however they were written; undefined when none are set. */
export function pinsFingerprint(pins: Pins): string | undefined {
  if (pins === undefined) return undefined
  const sorted = (list: Set<string> | null): string[] | null => (list ? [...list].sort() : null)
  return JSON.stringify([...parseWorkerPins(pins)]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([peerId, pin]) => [peerId, sorted(pin.workers), sorted(pin.keys)]))
}

function isAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether the live buyer of `dataDir` serving `port` started with these pins. */
export async function buyerLoadedPins(dataDir: string, port: number, pins: Pins): Promise<boolean> {
  try {
    const state = JSON.parse(await readFile(join(dataDir, 'buyer.state.json'), 'utf8')) as
      { state?: unknown; port?: unknown; pid?: unknown; settings?: { colonyPoolPins?: unknown } }
    return state.state === 'connected' && state.port === port && isAlive(state.pid)
      && state.settings?.colonyPoolPins === pinsFingerprint(pins)
  } catch {
    return false
  }
}

export function unverifiedPinsMessage(port: number): string {
  return `buyer.colonyPoolPins is set, and the buyer on port ${port} can't be confirmed to have loaded these pins. `
    + 'Restart that buyer with this config and data directory, then try again.'
}

/** Throws unless the buyer on `port` confirms the pins within `waitMs`. Does nothing when none are set. */
export async function requireLoadedPins(dataDir: string, port: number, pins: Pins, waitMs = 0): Promise<void> {
  if (pins === undefined) return
  const deadline = Date.now() + waitMs
  while (!await buyerLoadedPins(dataDir, port, pins)) {
    if (Date.now() >= deadline) throw new Error(unverifiedPinsMessage(port))
    await new Promise((resolve) => setTimeout(resolve, PIN_CHECK_MS))
  }
}

/**
 * Calls `onUnverified` once something on `port` stops confirming the pins (another
 * buyer took the port over). A free port is left alone. Returns a stop function.
 */
export function watchLoadedPins(options: {
  dataDir: string
  port: number
  pins: Pins
  onUnverified: () => void
  checkMs?: number
}): () => void {
  return watchAttachedBuyer({
    isRunning: async () => !await portInUse(options.port) || await buyerLoadedPins(options.dataDir, options.port, options.pins),
    takeOver: options.onUnverified,
    ...(options.checkMs !== undefined ? { checkMs: options.checkMs } : {}),
  })
}
