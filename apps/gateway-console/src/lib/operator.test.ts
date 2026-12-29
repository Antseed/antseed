import { describe, expect, it } from 'vitest'
import { BaseError, ContractFunctionExecutionError, ContractFunctionRevertedError, createPublicClient, decodeFunctionData, encodeErrorResult, encodeFunctionData, encodeFunctionResult, getAddress, http, multicall3Abi } from 'viem'
import { base } from 'viem/chains'
import type { ChainInfo } from '../api/types'
import { seed } from '../mock/data'
import { mockOperatorState, OPERATOR_SCENARIOS, scenarioOperator, UNKNOWN_OPERATOR } from '../mock/operator'
import { ACCEPTED_CHANNELS_ABI, DEPOSITS_OPERATOR_ABI } from '../wallet/operator-abi'
import { contractAddress } from './chain'
import {
  authorizeBlocker, authorizeNeedsSignInWallet, checkAuthorization, acceptedChannels, eligibleWallets, OperatorPreflightError, operatorGate, operatorTxError, operatorView, relationFor, revertErrorName, selfOperatorNotConnected, selfWithdrawSweepNotice, SWEEP_RESTART_GRACE_MS,
  type OperatorState,
} from './operator'

const BUYER = `0x${'1a'.repeat(20)}`
const MINE = `0x${'0a'.repeat(20)}`
const NEW_WALLET = `0x${'0d'.repeat(20)}`
const OTHER = `0x${'0b'.repeat(20)}`
const NOW = 1_700_000_000_000
const HOUR = 3_600_000

function state(extra: Partial<OperatorState>): OperatorState {
  return { buyer: BUYER, operator: null, relation: 'none', memberLabel: null, canAuthorize: false, eligibleWallets: [], checkedAt: NOW, ...extra }
}

describe('operatorView', () => {
  it('none: the owner can authorize, everyone else reads only', () => {
    const owner = operatorView(state({ canAuthorize: true }), null)
    expect(owner).toMatchObject({ tone: 'warning', canAuthorize: true, canManage: false })
    expect(owner.body).toMatch(/authorize one of your wallets/)
    const member = operatorView(state({}), MINE)
    expect(member.canAuthorize).toBe(false)
    expect(member.body).toMatch(/Only the organization owner/)
  })

  it('yours: manage only with that wallet connected', () => {
    const yours = state({ operator: MINE, relation: 'yours' })
    expect(operatorView(yours, null)).toMatchObject({ tone: 'success', canManage: false })
    expect(operatorView(yours, null).manageHint).toMatch(/connect 0x0a0a/)
    expect(operatorView(yours, MINE.toUpperCase().replace('0X', '0x'))).toMatchObject({ canManage: true, manageHint: null })
  })

  it('member: names the member when the gateway says whose it is', () => {
    expect(operatorView(state({ operator: OTHER, relation: 'member', memberLabel: 'Ali' }), MINE).title).toMatch(/^Ali's wallet/)
    expect(operatorView(state({ operator: OTHER, relation: 'member' }), MINE).title).toMatch(/^Another member's wallet/)
  })

  it('unknown: calm summary with a link action; the full warning stays in the details', () => {
    const view = operatorView(state({ operator: OTHER, relation: 'unknown' }), MINE)
    expect(view.tone).toBe('info')
    expect(view.title).toMatch(/^Authorized wallet 0x0b0b/)
    expect(view.badge).toBe('Not linked to a console member')
    expect(view.canLink).toBe(true)
    expect(view.summary).toMatch(/link it to your account/)
    expect(view.body).toMatch(/only it can transfer or remove the role: not the gateway, not the organization owner/)
    expect(view.body).toMatch(/cannot be withdrawn/)
    // Whoever does control it can still manage it here.
    expect(operatorView(state({ operator: OTHER, relation: 'unknown' }), OTHER).canManage).toBe(true)
  })

  it('self: points at the CLI; only the workspace wallet itself, connected, may transfer or remove', () => {
    const view = operatorView(state({ operator: BUYER, relation: 'self' }), OTHER)
    expect(view).toMatchObject({ canAuthorize: false, canManage: false })
    expect(view.body).toMatch(/antseed gateway workspace operator transfer/)
    expect(view.manageHint).toMatch(/connect 0x1a1a.* if you hold its key/)
    expect(operatorView(state({ operator: BUYER, relation: 'self' }), BUYER.toUpperCase().replace('0X', '0x'))).toMatchObject({ canManage: true, manageHint: null })
  })
})

describe('operatorGate (withdraw, claim, channel actions)', () => {
  it('explains each blocked state and passes only the connected operator', () => {
    expect(operatorGate(undefined, MINE, 'withdraw').ok).toBe(false)
    expect(operatorGate(state({ canAuthorize: true }), MINE, 'withdraw').reason).toMatch(/none is set\. Authorize one of your wallets/)
    expect(operatorGate(state({}), MINE, 'claim').reason).toMatch(/can claim rewards, and none is set\. Ask the organization owner/)
    expect(operatorGate(state({ operator: MINE, relation: 'yours' }), null, 'withdraw').reason).toMatch(/^Connect the authorized wallet 0x0a0a/)
    expect(operatorGate(state({ operator: MINE, relation: 'yours' }), OTHER, 'claim').reason).toMatch(/is not the authorized wallet/)
    for (const action of ['withdraw', 'claim', 'request-close', 'withdraw-reserve'] as const) {
      expect(operatorGate(state({ operator: MINE, relation: 'yours' }), MINE, action)).toEqual({ ok: true, reason: null, operator: MINE })
    }
  })

  it('self: every operator action needs the workspace wallet connected, and then passes like any operator', () => {
    const self = state({ operator: BUYER, relation: 'self' })
    expect(operatorGate(self, null, 'withdraw').reason).toMatch(/is the gateway-held wallet 0x[0-9a-f]+…[0-9a-f]+ itself\. Connect it/)
    for (const action of ['withdraw', 'claim', 'request-close', 'withdraw-reserve'] as const) {
      expect(operatorGate(self, OTHER, action).ok).toBe(false)
      expect(operatorGate(self, BUYER, action)).toEqual({ ok: true, reason: null, operator: BUYER })
    }
    expect(operatorGate(self, BUYER.toUpperCase().replace('0X', '0x'), 'withdraw').ok).toBe(true)
    expect(selfOperatorNotConnected(self, BUYER)).toBe(false)
    expect(selfOperatorNotConnected(self, null)).toBe(true)
    expect(selfOperatorNotConnected(self, OTHER)).toBe(true)
    expect(selfOperatorNotConnected(state({ operator: MINE, relation: 'yours' }), OTHER)).toBe(false)
  })
})

describe('selfWithdrawSweepNotice', () => {
  const self = state({ operator: BUYER, relation: 'self' })
  const notice = (extra: Partial<Parameters<typeof selfWithdrawSweepNotice>[0]>) =>
    selfWithdrawSweepNotice({ state: self, autoSweep: true, isOrgAdmin: true, restart: null, now: NOW, ...extra })

  it('warns a self-authorized withdrawal about auto-sweep: admins can turn it off, others ask one', () => {
    expect(notice({})).toBe('turn-off')
    expect(notice({ autoSweep: false })).toBeNull()
    expect(notice({ autoSweep: undefined })).toBeNull()
    expect(notice({ autoSweep: undefined, isOrgAdmin: false })).toBe('ask-admin')
    expect(notice({ state: state({ operator: MINE, relation: 'yours' }) })).toBeNull()
    expect(notice({ state: undefined })).toBeNull()
  })

  it('keeps warning after turning it off until the buyer has restarted', () => {
    // A PATCH answered with restartRequired: the setting is saved off, the running watcher still sweeps.
    expect(notice({ autoSweep: false, restart: { kind: 'manual', at: NOW - HOUR } })).toBe('restart-needed')
    expect(notice({ autoSweep: false, isOrgAdmin: false, restart: { kind: 'manual', at: NOW } })).toBe('restart-needed')
    expect(notice({ autoSweep: false, restart: { kind: 'auto', at: NOW - 1_000 } })).toBe('restarting')
    expect(notice({ autoSweep: false, restart: { kind: 'auto', at: NOW - SWEEP_RESTART_GRACE_MS } })).toBeNull()
  })
})

describe('authorization rules in the browser', () => {
  const owner = state({ canAuthorize: true, eligibleWallets: [{ address: MINE, eligibleAt: NOW - HOUR }, { address: NEW_WALLET, eligibleAt: NOW + 5 * HOUR }] })

  it('the connected wallet must be one of the owner\'s sign-in wallets, 24 h old', () => {
    expect(authorizeBlocker(owner, MINE, NOW)).toBeNull()
    expect(authorizeBlocker(owner, NEW_WALLET, NOW)).toMatch(/can be authorized from/)
    expect(authorizeBlocker(owner, OTHER, NOW)).toMatch(/not one of your sign-in methods/)
    expect(authorizeBlocker(owner, null, NOW)).toMatch(/Connect the wallet/)
    expect(authorizeBlocker(state({}), MINE, NOW)).toMatch(/Only the organization owner/)
    expect(eligibleWallets(owner, NOW).map((wallet) => wallet.ready)).toEqual([true, false])
  })

  it('authorizeNeedsSignInWallet: only the "add this wallet" case', () => {
    // A wallet that is already a sign-in method (even one still in its 24 h wait) does not need adding.
    expect(authorizeNeedsSignInWallet(owner, MINE)).toBe(false)
    expect(authorizeNeedsSignInWallet(owner, NEW_WALLET)).toBe(false)
    // An unknown connected wallet is the one case where adding it is the fix.
    expect(authorizeNeedsSignInWallet(owner, OTHER)).toBe(true)
    // No connected wallet, or no authorize rights: not this case.
    expect(authorizeNeedsSignInWallet(owner, null)).toBe(false)
    expect(authorizeNeedsSignInWallet(state({}), OTHER)).toBe(false)
  })

  it('checkAuthorization: operator set meanwhile, nonce moved, wrong chain or contract', () => {
    const auth = { buyer: BUYER, nonce: '3', signature: '0xsig', operator: MINE, depositsContract: OTHER, chainId: 8453 }
    const expected = { depositsContract: OTHER, chainId: 8453, operator: MINE }
    expect(() => checkAuthorization(auth, { operator: null, nonce: 3n }, expected)).not.toThrow()
    const set = (() => { try { checkAuthorization(auth, { operator: OTHER, nonce: 4n }, expected) } catch (error) { return error } })()
    expect(set).toBeInstanceOf(OperatorPreflightError)
    expect(set).toMatchObject({ refresh: true, retryAuth: false })
    const moved = (() => { try { checkAuthorization(auth, { operator: null, nonce: 4n }, expected) } catch (error) { return error } })()
    expect(moved).toMatchObject({ refresh: true, retryAuth: true })
    expect(() => checkAuthorization(auth, { operator: null, nonce: 3n }, { ...expected, chainId: 84532 })).toThrow(/chain 8453/)
    expect(() => checkAuthorization(auth, { operator: null, nonce: 3n }, { ...expected, depositsContract: MINE })).toThrow(/different deposits contract/)
    expect(() => checkAuthorization(auth, { operator: null, nonce: 3n }, { ...expected, operator: OTHER })).toThrow(/is for/)
  })
})

describe('revert decoding', () => {
  const reverted = (errorName: 'OperatorAlreadySet' | 'InvalidNonce' | 'NotAuthorized') => new ContractFunctionExecutionError(
    new ContractFunctionRevertedError({ abi: DEPOSITS_OPERATOR_ABI, data: encodeErrorResult({ abi: DEPOSITS_OPERATOR_ABI, errorName }), functionName: 'setOperator' }),
    { abi: DEPOSITS_OPERATOR_ABI, functionName: 'setOperator', args: [] },
  )

  it('names custom errors from a viem error chain and asks for a refresh', () => {
    expect(revertErrorName(reverted('OperatorAlreadySet'))).toBe('OperatorAlreadySet')
    expect(operatorTxError(reverted('OperatorAlreadySet'))).toMatchObject({ refresh: true, message: expect.stringMatching(/Another wallet was authorized/) })
    expect(operatorTxError(reverted('InvalidNonce'))?.message).toMatch(/nonce changed/)
    expect(operatorTxError(reverted('NotAuthorized'))?.message).toMatch(/not \(or no longer\) the authorized wallet/)
    expect(revertErrorName(new BaseError('reverted with NotRewardRecipient()'))).toBe('NotRewardRecipient')
    expect(operatorTxError(new Error('User rejected the request.'))).toBeNull()
  })
})

describe('mock operator states', () => {
  const db = seed()
  const owner = db.members.find((member) => member.id === 'mem_owner')!
  const sam = db.members.find((member) => member.id === 'mem_sam')!
  const workspace = db.workspaces[0]!

  it('every scenario yields its relation for the owner', () => {
    for (const scenario of OPERATOR_SCENARIOS) {
      const operator = scenarioOperator(scenario, workspace, owner, db.members)
      const result = mockOperatorState({ operator, workspace, viewer: owner, members: db.members, checkedAt: NOW })
      expect(result.relation).toBe(scenario)
      expect(result.canAuthorize).toBe(scenario === 'none')
      expect(result.eligibleWallets.length).toBe(2)
    }
    expect(scenarioOperator('unknown', workspace, owner, db.members)).toBe(UNKNOWN_OPERATOR)
  })

  it('plain members see read-only state without whose wallet it is', () => {
    const operator = scenarioOperator('member', workspace, owner, db.members)
    const result = mockOperatorState({ operator, workspace, viewer: sam, members: db.members, checkedAt: NOW })
    expect(result).toMatchObject({ relation: 'member', memberLabel: null, canAuthorize: false, eligibleWallets: [] })
  })

  it('relationFor mirrors the gateway', () => {
    const wallets = [{ memberId: 'm1', label: 'One', address: MINE }]
    expect(relationFor(null, BUYER, 'm1', wallets).relation).toBe('none')
    expect(relationFor(BUYER, BUYER, 'm1', wallets).relation).toBe('self')
    expect(relationFor(MINE, BUYER, 'm1', wallets).relation).toBe('yours')
    expect(relationFor(MINE, BUYER, 'm2', wallets)).toEqual({ relation: 'member', memberLabel: 'One' })
    expect(relationFor(OTHER, BUYER, 'm1', wallets).relation).toBe('unknown')
  })
})

describe('acceptedChannels', () => {
  const [A, B, DEPOSITS, REGISTRY] = ['a1', 'b1', 'd1', 'e1'].map((byte) => `0x${byte.repeat(20)}` as const) as [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`]
  const ZERO = `0x${'00'.repeat(20)}` as const
  /** A chain with these answers; anything else reverts. */
  const chain = (answers: Record<string, `0x${string}`>) => async (address: string, getter: string) => {
    const answer = answers[`${address} ${getter}`]
    if (!answer) throw new Error('execution reverted')
    return answer
  }
  const registered = (channels: `0x${string}`) => chain({ [`${DEPOSITS} registry`]: REGISTRY, [`${REGISTRY} channels`]: channels })

  it('names the contract an exit goes to, or stops it', async () => {
    // What the deposits contract accepts now, also after the registry has switched.
    expect(await acceptedChannels(DEPOSITS, registered(A))).toBe(A)
    expect(await acceptedChannels(DEPOSITS, registered(B))).toBe(B)
    // The first deployments have no registry.
    expect(await acceptedChannels(DEPOSITS, chain({ [`${DEPOSITS} channelsContract`]: A }))).toBe(A)
    for (const [deposits, read] of [[DEPOSITS, chain({ [`${DEPOSITS} registry`]: REGISTRY })], [DEPOSITS, registered(ZERO)], [DEPOSITS, chain({})], [null, registered(A)]] as const) {
      await expect(acceptedChannels(deposits, read)).rejects.toBeInstanceOf(OperatorPreflightError)
    }
  })

  it('asks the deposits contract itself only when it answered that it has no registry', async () => {
    const answers: Array<[object, `0x${string}` | null]> = [
      // No such getter: no data, or a revert without a reason, as different nodes report it.
      [{ result: '0x' }, A],
      [{ error: { code: -32000, message: 'execution reverted' } }, A],
      [{ error: { code: 3, message: 'execution reverted', data: '0x' } }, A],
      [{ error: { code: 3, message: 'execution reverted', data: '0x990a094b' } }, null],
      [{ error: { code: -32000, message: 'execution reverted: out of gas' } }, null],
      [{ error: { code: -32603, message: 'internal error' } }, null],
      [{ result: '0x1234' }, null],
    ]
    for (const [answer, expected] of answers) {
      const client = createPublicClient({ transport: http('http://rpc.example.test', { retryCount: 0, fetchFn: async (_url, init) => {
        const { id, params } = JSON.parse(String(init!.body)) as { id: number; params: [{ data: string }] }
        const own = params[0].data === encodeFunctionData({ abi: ACCEPTED_CHANNELS_ABI, functionName: 'channelsContract' })
        return Response.json({ jsonrpc: '2.0', id, ...(own ? { result: `0x${A.slice(2).padStart(64, '0')}` } : answer) })
      } }) })
      const read = (address: `0x${string}`, functionName: 'registry' | 'channels' | 'channelsContract') => client.readContract({ address, abi: ACCEPTED_CHANNELS_ABI, functionName })
      expect(await acceptedChannels(DEPOSITS, read).catch(() => null), JSON.stringify(answer)).toBe(expected && getAddress(expected))
    }
  })

  it('recognizes a deposits contract without a registry in a batched read too', async () => {
    // As the console reads the chain: calls made together go out as one, which answers for each whether it failed.
    const answers: Array<[object, `0x${string}` | null]> = [
      [{ success: false, returnData: '0x' }, A],
      [{ success: true, returnData: '0x' }, A],
      [{ success: false, returnData: '0x990a094b' }, null],
      [{ success: true, returnData: '0x1234' }, null],
      // The whole batch fails: that says nothing about the contract.
      [{ error: { code: -32603, message: 'internal error' } }, null],
      [{ error: { code: -32603, message: 'internal error', data: '0x' } }, null],
      [{ error: { code: -32005, message: 'rate limited' } }, null],
      [{ status: 502 }, null],
    ]
    for (const [answer, expected] of answers) {
      const client = createPublicClient({ chain: base, batch: { multicall: { wait: 16 } }, transport: http('http://rpc.example.test', { retryCount: 0, fetchFn: async (_url, init) => {
        const { id, params } = JSON.parse(String(init!.body)) as { id: number; params: [{ data: `0x${string}` }] }
        const calls = decodeFunctionData({ abi: multicall3Abi, data: params[0].data }).args![0] as ReadonlyArray<{ callData: string }>
        const own = calls.every(({ callData }) => callData === encodeFunctionData({ abi: ACCEPTED_CHANNELS_ABI, functionName: 'channelsContract' }))
        if (!own && 'status' in answer) return new Response('bad gateway', { status: 502 })
        if (!own && 'error' in answer) return Response.json({ jsonrpc: '2.0', id, ...answer })
        const reply = (own ? { success: true, returnData: `0x${A.slice(2).padStart(64, '0')}` } : answer) as { success: boolean; returnData: `0x${string}` }
        return Response.json({ jsonrpc: '2.0', id, result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map(() => reply) }) })
      } }) })
      const read = (address: `0x${string}`, functionName: 'registry' | 'channels' | 'channelsContract') => client.readContract({ address, abi: ACCEPTED_CHANNELS_ABI, functionName })
      expect(await acceptedChannels(DEPOSITS, read).catch(() => null), JSON.stringify(answer)).toBe(expected && getAddress(expected))
    }
  })

  it('ignores a stale configured channels address, re-reads per call, and fails closed when unset or reverting', async () => {
    const STALE = `0x${'f1'.repeat(20)}` as const
    const chainInfo: ChainInfo = {
      chainId: 8453,
      name: 'base-mainnet',
      rpcUrl: null,
      explorerUrl: null,
      contracts: { deposits: DEPOSITS, channels: STALE },
    }
    let current: `0x${string}` = A
    const calls: string[] = []
    const liveRead = async (address: `0x${string}`, getter: 'registry' | 'channels' | 'channelsContract'): Promise<`0x${string}`> => {
      calls.push(`${address}:${getter}`)
      if (address === DEPOSITS && getter === 'registry') return REGISTRY
      if (address === REGISTRY && getter === 'channels') return current
      throw new Error('execution reverted')
    }

    const deposits = contractAddress(chainInfo, 'deposits')
    expect(await acceptedChannels(deposits, liveRead)).toBe(A)
    current = B
    expect(await acceptedChannels(deposits, liveRead)).toBe(B)
    expect(calls).toEqual([`${DEPOSITS}:registry`, `${REGISTRY}:channels`, `${DEPOSITS}:registry`, `${REGISTRY}:channels`])

    // Fails closed with refresh=false when registry or channels is unset or reverts, even if legacy channelsContract exists.
    const failureCases = [
      chain({ [`${DEPOSITS} registry`]: ZERO }),
      chain({ [`${DEPOSITS} registry`]: REGISTRY, [`${REGISTRY} channels`]: ZERO }),
      chain({ [`${DEPOSITS} registry`]: REGISTRY, [`${DEPOSITS} channelsContract`]: STALE }),
      chain({ [`${DEPOSITS} channelsContract`]: ZERO }),
      chain({}),
    ]
    for (const read of failureCases) {
      await expect(acceptedChannels(deposits, read)).rejects.toMatchObject({ name: 'OperatorPreflightError', refresh: false })
    }
    await expect(acceptedChannels(ZERO, liveRead)).rejects.toMatchObject({ name: 'OperatorPreflightError', refresh: false })
  })
})
