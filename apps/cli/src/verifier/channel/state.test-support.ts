import { randomBytes } from 'node:crypto'
import type { AuditorState, SignedAudit } from './messages.js'

export const EPOCH = 7

export function randomHash(): string {
  return `0x${randomBytes(32).toString('hex')}`
}

export function kbfAudit(auditor: string, finishedAt: number, rows = 1): SignedAudit {
  return {
    kind: 'kbf', auditor, epoch: EPOCH, modelHash: randomHash(), evidenceHash: randomHash(),
    serviceResults: Array.from({ length: rows }, (_, index) => ({ agentId: String(index + 1), serviceHash: randomHash(), verdict: 2, checks: 1 })),
    signature: `0x${randomBytes(65).toString('hex')}`, finishedAt,
  }
}

export function state(overrides: Partial<AuditorState> = {}): AuditorState {
  return { progressAt: 1, working: [], audits: [], confirming: [], answers: [], ...overrides }
}
