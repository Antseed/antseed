import type { BuyerReasoningEffortConfig } from './config/types.js'

/** Request header: "off" adds no default effort to this one request. Any other value is ignored. */
export const DEFAULT_REASONING_EFFORT_HEADER = 'x-antseed-default-reasoning-effort'
/** The buyer's own word for "add nothing", in any letter case. Not a level. */
export const REASONING_EFFORT_OFF = 'off'

export function isReasoningEffortOff(value: string): boolean {
  return value.toLowerCase() === REASONING_EFFORT_OFF
}

/** Whether the setting can add an effort to any request: a level that is not "off", by default or for one model. */
export function addsReasoningEffort(config: BuyerReasoningEffortConfig): boolean {
  return [config.default, ...Object.values(config.models)].some((level) => !isReasoningEffortOff(level))
}
