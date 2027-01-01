import { makeError } from 'ethers'

const call = { action: 'call', reason: null, transaction: { to: null, data: '0x' }, invocation: null, revert: null } as const

/** What the identity registry's `ownerOf` answers for an agent that does not exist: a revert, with its data. */
export const UNKNOWN_AGENT = makeError('execution reverted (unknown custom error)', 'CALL_EXCEPTION', { ...call, data: '0x7e273289' + '0'.repeat(64) })

/** A node's own error on that call. ethers gives it the same code, but no revert data: it says nothing about the agent. */
export const NODE_ERROR = makeError('missing revert data', 'CALL_EXCEPTION', { ...call, data: null })
