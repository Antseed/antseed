/** Alert subscription groups: balance (credits), limits (spend caps), gateway (spend tracking), verifier (verifier host health). */
export const ALERT_EVENT_GROUPS = ['balance', 'limits', 'gateway', 'verifier'] as const

export type AlertEventGroup = (typeof ALERT_EVENT_GROUPS)[number]
