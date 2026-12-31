import type { AntseedConfig } from './types.js'

/**
 * Colony pool pins are enforced by the process that sends the request. So a
 * command that would send through a buyer running on a port refuses to run
 * while pins are set: it can't check what that buyer loaded.
 */
export function assertNoColonyPoolPins(config: AntseedConfig, command: string): void {
  if (config.buyer.colonyPoolPins === undefined) return
  throw new Error(`\`${command}\` can't run while buyer.colonyPoolPins is set: it would use a buyer on a port, whose pins it can't check. `
    + 'Only `antseed buyer start` runs with pins; point your tools at its proxy yourself.')
}
