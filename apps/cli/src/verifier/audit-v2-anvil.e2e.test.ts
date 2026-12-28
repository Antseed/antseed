import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import {
  Contract, ContractFactory, Interface, JsonRpcProvider, TypedDataEncoder, Wallet, getAddress, id, keccak256, toUtf8Bytes,
  type InterfaceAbi, type Log, type TransactionResponse,
} from 'ethers'
import { toPeerId } from '@antseed/node'
import { DEFAULT_DHT_CONFIG, DHTNode } from '@antseed/node/discovery'
import {
  AUDITOR_ROLE, KBF_V2_CHECK, MODEL_AUDIT_TYPES, VERIFIER_VERDICT, VerificationV2Suite, modelHash, serviceHash,
  signModelAudit, type SignedModelAuditSubmission,
} from '@antseed/node/payments'
import { FIXTURE_CONFIG, referenceFixture, writeSignedAuditRun, type FixtureAudit } from './model-audit-fixtures.test-support.js'
import type { AuditCheckId } from './audit-checks.js'
import { auditorRotationForModel } from './audit-assignment.js'
import { readPosts, type AuditorChannel } from './channel/channel.js'
import { ChannelNetwork } from './channel/network.js'
import { loadOwnState, ownStateDirectory } from './channel/own-state.js'
import { channelStorePath, loadChannelStore } from './channel/store.js'
import { configuredVerifierModels } from './model-config.js'
import { readModuleReports } from './module-reports.js'
import { v2ReportSource } from './run-chain.js'

/**
 * The four V2 verification contracts (auditor registry, verification registry, rewards and KBF V2) end to end on a local
 * Anvil: deployed from the Foundry artifacts over a mock emissions gate, seller pools and identity registry, with the
 * guardrails the migration gives them. Auditors run the real CLI (`antseed verifier ...`) on fixture runs; every scenario
 * starts from the same snapshot. Opt-in: ANTSEED_RUN_VERIFIER_ANVIL_E2E=1, with anvil on the PATH and the contracts built
 * (`forge build` in packages/contracts).
 */

const RUN_ANVIL_E2E = process.env['ANTSEED_RUN_VERIFIER_ANVIL_E2E'] === '1'
const compiledTestDirectory = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(compiledTestDirectory, '../../../..')
const artifactsDirectory = join(repoRoot, 'packages', 'contracts', 'out')
const cliEntry = join(repoRoot, 'apps', 'cli', 'dist', 'cli', 'index.js')

/** A built-in audited model: only those have confirmers. */
const MODEL = 'kimi-k3'
/** Anvil's first funded account, on every local chain. */
const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
/** The contracts are deployed in the epoch before this one, so the claim settings count from it on. */
const EPOCH = 10n
const EPOCH_DURATION = 7 * 86_400
const GENESIS = Date.parse('2026-10-07T00:00:00.000Z') / 1_000 - Number(EPOCH) * EPOCH_DURATION
const BUDGET = 10_000n * 10n ** 18n
/** A confirmation is audited at least an hour after the report it answers. */
const CONFIRMATION_SECONDS = 3_660
const CLI_TIMEOUT_MS = 120_000
const LOCALHOST = '127.0.0.1'
/** A lookup waits this long for the nodes of ended exchanges. */
const LOCAL_DHT = { allowPrivateIPs: true, bindHost: LOCALHOST, operationTimeoutMs: 1_000 }

let keySeed = 0
/** Deterministic test keys: every run makes the same actors in the same order. */
const testWallet = (): Wallet => new Wallet(keccak256(toUtf8Bytes(`antseed-verifier-v2-e2e:key:${++keySeed}`)))

const MODEL_AUDITED = 'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)'

interface CommandResult {
  status: number
  output: string
}

interface Auditor {
  name: string
  wallet: Wallet
  dataDir: string
  configPath: string
  evidenceDir: string
  banksDir: string
}

/** Everything the scenarios share: the chain, its contracts and the actors. */
interface World {
  directory: string
  rpcUrl: string
  provider: JsonRpcProvider
  contracts: Record<'gate' | 'pools' | 'identity' | 'pointsPolicyRegistry' | 'usageAccounting' | 'auditorRegistry' | 'registry' | 'rewards' | 'kbf', Contract>
  suite: VerificationV2Suite
  /** The emissions reserve: gets what is above an auditor's share cap. */
  reserve: string
  sellers: Array<{ wallet: Wallet; agentId: bigint }>
  /** This scenario's three auditors, each its own payout address. */
  auditors: Auditor[]
  auditorWallets: Wallet[]
  /** An auditor of another module, the only one the others can call: `connectAuditors`. */
  listener: Wallet
  /** Has the listener swap posts on the chain's time now. Nothing outside the channel scenarios. */
  listen: () => Promise<unknown>
  crypto: Record<string, unknown>
  cliHome: string
  ipfs: { importPath: string; env: Record<string, string> }
  deployBlock: number
  tag: string
}

test('V2 verification end to end: KBF V2 verdicts and multipliers, one vote per payout address, and rewards', {
  skip: !RUN_ANVIL_E2E,
  timeout: 1_800_000,
}, async (t) => {
  requireCommand('anvil')
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-v2-e2e-'))
  const port = await availablePort()
  const rpcUrl = `http://127.0.0.1:${port}`
  const anvilHome = join(directory, 'anvil-home')
  await mkdir(anvilHome, { recursive: true })
  const anvil = spawn('anvil', [
    '--host', '127.0.0.1', '--port', String(port), '--silent', '--chain-id', '31337', '--timestamp', String(epochStart(EPOCH - 1n) + 3_600),
  ], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: anvilHome } })
  const provider = new JsonRpcProvider(rpcUrl, 31337, { cacheTimeout: -1, batchMaxCount: 1, staticNetwork: true })
  provider.pollingInterval = 50
  try {
    await waitForRpcReady(rpcUrl, anvil)
    const world = await setUpWorld({ directory, rpcUrl, provider })
    let base = await snapshot(provider)
    let count = 0
    const scenario = async (name: string, body: (world: World) => Promise<void>) => {
      count += 1
      const tag = `scenario-${count}`
      await t.test(name, async (_inner: TestContext) => {
        await revert(provider, base)
        base = await snapshot(provider)
        // Each scenario's auditors start with no runs and no ledgers.
        world.tag = tag
        world.auditors = await Promise.all(world.auditorWallets.map((wallet, index) => makeAuditor(world, `auditor-${index + 1}`, wallet)))
        await body(world)
      })
    }
    await scenario('a SAME counts at once and a DIFF from the second auditor on, and both move the seller\'s multipliers', verdictsScenario)
    await scenario('v2-status shows the settings and a dry run sends nothing', readOnlyScenario)
    await scenario('two keys with one payout address are one vote, and their credits go to that address', sharedPayoutScenario)
    await scenario('two signed DIFFs that a third auditor sends in one transaction are recorded at once, for their signers', signedAuditsScenario)
    const channelScenario = (name: string, body: (world: World, disconnect: () => Promise<void>) => Promise<void>) => scenario(`auditor channel: ${name}`, async (current) => {
      const disconnect = await connectAuditors(current)
      try {
        await body(current, disconnect)
      } finally {
        await disconnect()
      }
    })
    await channelScenario('a second auditor that agrees sends both audits at once, and nothing shows before', agreeScenario)
    await channelScenario('a second auditor that disagrees sends both audits, and the SAME stands', disagreeScenario)
    await channelScenario('a second auditor that stays undecided answers in the channel, and the third one is asked', undecidedScenario)
    await channelScenario('a second auditor that goes offline is passed over, and the third one confirms', secondOfflineScenario)
    await channelScenario('without an answer the first audit goes out alone after a day and is confirmed on-chain', nobodyAnswersScenario)
    await channelScenario('an audit whose auditor went offline is sent by another one', senderOfflineScenario)
    await channelScenario('with nobody in reach every audit is sent as without a channel', channelDownScenario)
    await channelScenario('another auditor reaches a running watch on its port, and the watch stops cleanly', watchScenario)
    await scenario('rewards are claimed to the payout address once the claim delay is over', rewardsScenario)
  } finally {
    provider.destroy()
    await stopProcess(anvil)
    if (process.env['ANTSEED_KEEP_E2E_DIR'] !== '1') await rm(directory, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════
//                        SET-UP
// ═══════════════════════════════════════════════════════════════════

async function setUpWorld(input: { directory: string; rpcUrl: string; provider: JsonRpcProvider }): Promise<World> {
  const { directory, rpcUrl, provider } = input
  const signer = new Wallet(DEPLOYER_KEY, provider)
  const owner = signer.address
  const deployBlock = await provider.getBlockNumber()
  const deployFrom = async (file: string, name: string, ...args: unknown[]): Promise<Contract> => {
    const { abi, bytecode } = await artifact(name, file)
    const contract = await new ContractFactory(abi, bytecode, signer).deploy(...args)
    await contract.waitForDeployment()
    return new Contract(await contract.getAddress(), abi, signer)
  }
  const deploy = (name: string, ...args: unknown[]): Promise<Contract> => deployFrom(name, name, ...args)
  const gate = await deploy('MockVerificationEmissionsGate')
  const pools = await deploy('MockVerificationSellerPools')
  const identity = await deploy('MockERC8004Registry')
  const pointsPolicyRegistry = await deploy('AntseedPointsPolicyRegistry', owner)
  const usageAccounting = await deployFrom('MockVerificationAccounting', 'VerificationPointsAccounting', pools.target)
  const call = (contract: Contract, name: string, ...args: unknown[]) => send(contract.getFunction(name)(...args), provider)
  await call(usageAccounting, 'setPointsPolicy', pointsPolicyRegistry.target)
  await call(gate, 'setSchedule', GENESIS, EPOCH_DURATION)
  await call(gate, 'setCurrentEpoch', EPOCH - 1n)

  const auditorRegistry = await deploy('AntseedAuditorRegistry', gate.target, owner)
  const registry = await deploy('AntseedVerificationRegistry', gate.target, usageAccounting.target, owner)
  const rewards = await deploy('AntseedVerificationRewards', gate.target, keccak256(toUtf8Bytes('antseed.emissions.verification.v2')), owner)
  const kbf = await deploy('AntseedKbfAuditsV2', auditorRegistry.target, rewards.target, pools.target, identity.target, owner)
  const contracts = { gate, pools, identity, pointsPolicyRegistry, usageAccounting, auditorRegistry, registry, rewards, kbf }

  // The migration's guardrails (up to +20% per side, no floor), but with `canRevokeBonuses` on, which the
  // migration leaves off, so a DIFF cancels every bonus and shows as a fault.
  await call(registry, 'setModule', 0, kbf.target, await guardrails())
  await call(pointsPolicyRegistry, 'registerPolicy', registry.target)
  await call(registry, 'setPolicyActive', true)
  await call(rewards, 'setAudit', kbf.target, true)
  await call(rewards, 'setRewardsStartEpoch', EPOCH)
  const reserve = testWallet().address
  await call(gate, 'setEmissionsReserve', reserve)
  for (const epoch of [EPOCH, EPOCH + 1n]) await call(gate, 'setBudget', rewards.target, epoch, BUDGET)

  const sellers: World['sellers'] = []
  for (let agentId = 1n; agentId <= 3n; agentId += 1n) {
    const wallet = testWallet()
    await call(identity, 'register()')
    await call(identity, 'setOwner', agentId, wallet.address)
    await call(pools, 'setSeller', wallet.address, agentId)
    for (const epoch of [EPOCH, EPOCH + 1n]) await call(pools, 'setPower', agentId, epoch, 10n ** 18n)
    sellers.push({ wallet, agentId })
  }
  const auditorWallets = [testWallet(), testWallet(), testWallet()].map((wallet) => wallet.connect(provider))
  for (const wallet of auditorWallets) {
    await fund(provider, wallet.address)
    await call(auditorRegistry, 'setAuditorRoles', wallet.address, AUDITOR_ROLE.KBF)
  }

  const addresses = {
    auditorRegistry: String(auditorRegistry.target), verificationRegistry: String(registry.target),
    verificationRewards: String(rewards.target), kbfAuditsV2: String(kbf.target),
  }
  const suite = new VerificationV2Suite({ rpcUrl, evmChainId: 31337, addresses, deploymentBlock: deployBlock })
  await suite.assertWiring()

  const cliHome = join(directory, 'cli-home')
  await mkdir(cliHome, { recursive: true })
  const importPath = join(directory, 'mock-ipfs.mjs')
  await writeMockPinataPreload(importPath, join(directory, 'pinata-uploads.jsonl'), join(directory, 'ipfs-store'))
  const world: World = {
    directory, rpcUrl, provider, contracts, suite, reserve, sellers, auditors: [], auditorWallets, listener: testWallet(), listen: async () => {}, cliHome, deployBlock, tag: '',
    crypto: {
      chainId: 'base-local', rpcUrl,
      usageAccountingAddress: String(usageAccounting.target),
      pointsPolicyRegistryAddress: String(pointsPolicyRegistry.target),
      ...Object.fromEntries(Object.entries(addresses).map(([key, address]) => [`${key}Address`, address])),
      verificationV2DeployBlock: deployBlock,
    },
    ipfs: { importPath, env: { PINATA_JWT: 'test-pinata-jwt' } },
  }
  await enterEpoch(world, EPOCH, 3_600)
  return world
}

/** A contract's Foundry artifact. A contract with an unlinked library can't be deployed from one, and none here has. */
async function artifact(name: string, file = name): Promise<{ abi: InterfaceAbi; bytecode: string }> {
  const path = join(artifactsDirectory, `${file}.sol`, `${name}.json`)
  const text = await readFile(path, 'utf8').catch(() => { throw new Error(`${path} is missing: run \`forge build\` in packages/contracts first`) })
  const { abi, bytecode } = JSON.parse(text) as { abi: InterfaceAbi; bytecode: { object: string; linkReferences: Record<string, unknown> } }
  assert.deepEqual(bytecode.linkReferences, {}, `${name} has unlinked libraries`)
  return { abi, bytecode: bytecode.object }
}

/** `ModuleGuardrails` for KBF V2, by field name, so a reordered struct cannot change what is set. */
async function guardrails(): Promise<Record<string, unknown>> {
  const { abi } = await artifact('AntseedVerificationRegistry')
  const fields = new Interface(abi).getFunction('setModule')!.inputs[2]!.components!
  const set: Record<string, unknown> = { enabled: true, maxSellerBonusBps: 2_000, maxBuyerBonusBps: 2_000, canRevokeBonuses: true }
  return Object.fromEntries(fields.map((field) => [field.name, set[field.name] ?? (field.type === 'bool' ? false : 0)]))
}

const epochStart = (epoch: bigint): number => GENESIS + Number(epoch) * EPOCH_DURATION

/** The owner's call on one of the contracts. */
const owned = (world: World, contract: keyof World['contracts'], name: string, ...args: unknown[]) => (
  send(world.contracts[contract].getFunction(name)(...args), world.provider)
)

/** Moves the chain to `elapsed` seconds into `epoch`; the mock gate's epoch is set by hand, so it moves with the clock. */
async function enterEpoch(world: World, epoch: bigint, elapsed: number): Promise<void> {
  await owned(world, 'gate', 'setCurrentEpoch', epoch)
  await warpTo(world.provider, epochStart(epoch) + elapsed)
}

async function fund(provider: JsonRpcProvider, address: string): Promise<void> {
  await provider.send('anvil_setBalance', [address, '0x56BC75E2D63100000'])
}

/** One auditor's data dir in this scenario: identity, config, and empty evidence and banks. */
async function makeAuditor(world: World, name: string, wallet: Wallet): Promise<Auditor> {
  const dataDir = join(world.directory, world.tag, name)
  const evidenceDir = join(dataDir, 'verifier', 'evidence')
  const banksDir = join(dataDir, 'verifier', 'banks')
  const configPath = join(dataDir, 'config.json')
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'identity.key'), `${wallet.privateKey.slice(2)}\n`, { mode: 0o600 })
  await writeFile(configPath, JSON.stringify({
    payments: { preferredMethod: 'crypto', crypto: world.crypto },
    verifier: { evidenceDir, banksDir, auditor: wallet.address, ...FIXTURE_CONFIG, channel: { enabled: false } },
  }))
  return { name, wallet, dataDir, configPath, evidenceDir, banksDir }
}

// ═══════════════════════════════════════════════════════════════════
//                        SCENARIOS
// ═══════════════════════════════════════════════════════════════════

/** The first auditor's SAME is recorded at once, its DIFF waits. The second auditor's own run an hour later makes it a DIFF. */
async function verdictsScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [first] = auditors as [Auditor]
  const [honest, swapped] = sellers as [World['sellers'][number], World['sellers'][number]]
  assert.equal(await suite.registry.policyActive(), true)
  assert.deepEqual(await multipliersOf(world, honest.agentId), [10_000, 10_000, false], 'no verdict yet')

  const reportedAt = await writeRun(world, first, 'first', { SAME: [honest], DIFF: [swapped] })
  const reported = submit(world, first)
  assert.match(reported.output, /kimi-k3: 1 recorded, 1 waiting for another auditor/)
  assert.match(reported.output, new RegExp(`agent ${swapped.agentId}: DIFF 1/2`))
  const audit = (await eventsOf(world, MODEL_AUDITED)).at(-1)!
  assert.deepEqual([audit.args['modelHash'], audit.args['auditor'], audit.args['epoch'], audit.args['resultCount']], [modelHash(MODEL), first.wallet.address, EPOCH, 2n])
  assert.match(String(audit.args['evidenceUri']), /^ipfs:\/\//)
  assert.equal(await verdictOf(world, honest), VERIFIER_VERDICT.SAME)
  assert.notEqual(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF, 'one DIFF report is below the quorum')
  assert.deepEqual(await multipliersOf(world, honest.agentId), [10_200, 10_200, false], 'a live SAME is +2%')
  assert.deepEqual(await multipliersOf(world, swapped.agentId), [10_000, 10_000, false], 'a waiting DIFF is no penalty')

  // A re-run sends nothing: the audit is on the chain already.
  submit(world, first)
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 1)

  await warpTo(provider, reportedAt + CONFIRMATION_SECONDS + 60)
  const second = await confirmerOf(world, auditors, swapped)
  assert.notEqual(second, first)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  const confirmed = submit(world, second)
  assert.match(confirmed.output, /kimi-k3: 1 recorded, 0 waiting for another auditor/)
  const status = await suite.kbf.serviceStatus(swapped.agentId, serviceHash(MODEL))
  assert.deepEqual([Number(status.verdict), Number(status.diffChecks)], [VERIFIER_VERDICT.DIFF, 1 << KBF_V2_CHECK.QUESTIONS], 'the DIFF names the questions')
  assert.deepEqual(await multipliersOf(world, swapped.agentId), [9_600, 9_600, true], 'one DIFF is -4% and a fault')
  const points = async () => {
    const { sellerPoints, buyerPoints } = await suite.registry.points(swapped.wallet.address, 1_000_000n, 1_000_000n)
    return [sellerPoints, buyerPoints]
  }
  assert.deepEqual(await points(), [960_000n, 960_000n], 'settlements carry it')
  // With the policy off the verdicts stay, and settlements are not touched.
  await owned(world, 'registry', 'setPolicyActive', false)
  assert.deepEqual(await points(), [1_000_000n, 1_000_000n])
  assert.deepEqual(await multipliersOf(world, swapped.agentId), [9_600, 9_600, true])
}

async function readOnlyScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [auditor] = auditors as [Auditor]
  const status = runCli(world, auditor, ['v2-status'])
  assert.equal(status.status, 0, status.output)
  assert.match(status.output, new RegExp(`Auditor: ${auditor.wallet.address} \\(holds the KBF role; payout ${auditor.wallet.address}\\)`))
  assert.match(status.output, /3 auditor\(s\), 3 with the KBF role/)
  assert.match(status.output, new RegExp(`epoch ${EPOCH}; multipliers active`))
  assert.match(status.output, /KBF slot 0: enabled; .*highest bonus seller 20%, buyer 20%; can revoke bonuses/)
  assert.match(status.output, new RegExp(`claimable 0 epoch\\(s\\) after an epoch ends; first epoch ${EPOCH}; paid from epoch ${EPOCH}; KBF credits the pool`))
  assert.match(status.output, /reports needed SAME 1, DIFF 2 per check/)
  for (const address of Object.values(suite.addresses)) assert.ok(status.output.includes(getAddress(address)), `${address} is shown`)
  const stranger = runCli(world, auditor, ['v2-status', '--auditor', testWallet().address])
  assert.match(stranger.output, /does not hold the KBF role/)

  await writeRun(world, auditor, 'dry', { SAME: [sellers[0]!], DIFF: [sellers[1]!] })
  const block = await provider.getBlockNumber()
  const dry = runCli(world, auditor, ['submit', '--dry-run', '--skip-version-check'])
  assert.equal(dry.status, 0, dry.output)
  assert.match(dry.output, /2 result\(s\), 1 SAME, 1 DIFF: /)
  assert.match(dry.output, /Dry run complete; nothing was published or sent/)
  assert.equal(await provider.getBlockNumber(), block, 'no transaction')
}

/**
 * One operator runs two keys on one cold payout address: the owner set it for the first while it held a role (so
 * it counts from the next epoch) and for the second before its first role (so at once). Both flag a seller: that is
 * one vote. Another operator's DIFF is the second.
 */
async function sharedPayoutScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider, contracts } = world
  const [first] = auditors as [Auditor]
  const swapped = sellers[1]!
  const cold = testWallet().address
  await owned(world, 'auditorRegistry', 'setAuditorPayout', first.wallet.address, cold)
  assert.equal(await suite.auditorRegistry.payoutOfAt(first.wallet.address, EPOCH), first.wallet.address, 'a new payout counts from the next epoch')
  const epoch = EPOCH + 1n
  // A sibling key next in the model's rotation: only the shared payout address keeps it from being asked to confirm.
  let siblingWallet: Wallet
  do siblingWallet = testWallet().connect(provider)
  while (auditorRotationForModel(MODEL, {
    auditors: [...auditors.map((auditor) => auditor.wallet.address), siblingWallet.address], epoch, availableModels: configuredVerifierModels(undefined),
  }).find((address) => address !== first.wallet.address) !== siblingWallet.address)
  await fund(provider, siblingWallet.address)
  await owned(world, 'auditorRegistry', 'setAuditorPayout', siblingWallet.address, cold)
  await owned(world, 'auditorRegistry', 'setAuditorRoles', siblingWallet.address, AUDITOR_ROLE.KBF)
  const sibling = await makeAuditor(world, 'sibling', siblingWallet)
  await enterEpoch(world, epoch, 3_600)
  for (const auditor of [first, sibling]) assert.equal(await suite.auditorRegistry.payoutOfAt(auditor.wallet.address, epoch), cold)

  const reportedAt = await writeRun(world, first, 'first', { DIFF: [swapped] }, epoch)
  submit(world, first)
  assert.deepEqual(await waitingReports(world, swapped), [[first.wallet.address, 1, 2]])

  // The sibling's own DIFF, an hour later: the CLI finds the operator's report on the chain and sends none.
  await warpTo(provider, reportedAt + CONFIRMATION_SECONDS + 60)
  await writeRun(world, sibling, 'sibling', { DIFF: [swapped] }, epoch)
  const again = submit(world, sibling)
  assert.match(again.output, new RegExp(`agent ${swapped.agentId}: DIFF 1/2`), 'the shared vote still waits for another auditor')
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 1, again.output)
  // Sent past the CLI, the contract counts the sibling's report as the same voter.
  const branch = await snapshot(provider)
  await send((contracts.kbf.connect(siblingWallet) as Contract).getFunction('submitModelAudit')(
    epoch, modelHash(MODEL), keccak256(toUtf8Bytes('sibling evidence')), 'ipfs://bafysiblingevidence',
    [[swapped.agentId, serviceHash(MODEL), VERIFIER_VERDICT.DIFF, 1 << KBF_V2_CHECK.QUESTIONS]]), provider)
  assert.ok((await waitingReports(world, swapped)).every(([, reports]) => reports === 1), 'still one vote')
  assert.notEqual(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
  assert.deepEqual(await multipliersOf(world, swapped.agentId), [10_000, 10_000, false])
  await revert(provider, branch)

  const other = await confirmerOf(world, [...auditors, sibling], swapped, epoch)
  assert.ok(other !== first && other !== sibling, 'the confirmer is another operator')
  await writeRun(world, other, 'other', { DIFF: [swapped] }, epoch)
  submit(world, other)
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF, 'another operator confirms it')

  assert.deepEqual(await Promise.all([cold, first.wallet.address, sibling.wallet.address, other.wallet.address]
    .map((recipient) => suite.rewards.recipientCredits(epoch, recipient))), [1n, 0n, 0n, 1n], 'one credit per payout address')

  // A seller whose owner is paid at the same address is the operator's own: the CLI sends no result on it, and one
  // sent past the CLI is left out by the contract. Another operator audits it.
  const own = sellers[0]!
  await owned(world, 'auditorRegistry', 'setAuditorPayout', own.wallet.address, cold)
  const sent = (await eventsOf(world, MODEL_AUDITED)).length
  await writeRun(world, sibling, 'own', { SAME: [own] }, epoch)
  const skipped = submit(world, sibling)
  assert.match(skipped.output, /owned by this auditor, its payout address or another key with that payout address/)
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, sent, skipped.output)
  await send((contracts.kbf.connect(siblingWallet) as Contract).getFunction('submitModelAudit')(
    epoch, modelHash(MODEL), keccak256(toUtf8Bytes('own seller')), 'ipfs://bafyownseller',
    [[own.agentId, serviceHash(MODEL), VERIFIER_VERDICT.SAME, 0]]), provider)
  assert.equal(await verdictOf(world, own), VERIFIER_VERDICT.NONE, 'the contract records nothing')
  await writeRun(world, other, 'independent', { SAME: [own] }, epoch)
  submit(world, other)
  assert.equal(await verdictOf(world, own), VERIFIER_VERDICT.SAME, 'another operator audits it')
}

/** Two auditors sign a DIFF on one seller; a third sends both. The contract must accept what `signModelAudit` signs. */
async function signedAuditsScenario(world: World): Promise<void> {
  const { suite: { kbf, rewards }, sellers, auditorWallets, provider } = world
  const [first, second, sender] = auditorWallets as [Wallet, Wallet, Wallet]
  const [honest, swapped] = sellers as [World['sellers'][number], World['sellers'][number]]
  const domain = await kbf.signingDomain()
  const typeHash = await world.contracts.kbf.getFunction('MODEL_AUDIT_TYPEHASH')() as string
  assert.equal(id(TypedDataEncoder.from(MODEL_AUDIT_TYPES).encodeType('ModelAudit')), typeHash)

  const signedBy = async (auditor: Wallet): Promise<SignedModelAuditSubmission> => {
    const signed = await signModelAudit(auditor, domain, {
      expectedEpoch: EPOCH,
      modelHash: modelHash(MODEL),
      evidenceHash: id(`evidence of ${auditor.address}`),
      results: [
        { agentId: swapped.agentId, serviceHash: serviceHash(MODEL), verdict: VERIFIER_VERDICT.DIFF, checks: 1 << KBF_V2_CHECK.QUESTIONS },
        { agentId: honest.agentId, serviceHash: serviceHash(MODEL), verdict: VERIFIER_VERDICT.SAME, checks: 0 },
      ],
    })
    return { ...signed, evidenceUri: `ipfs://bafy${auditor === first ? 'first' : 'second'}` }
  }
  const audits = [await signedBy(first), await signedBy(second)]

  const refusal = async (from: string, batch: readonly SignedModelAuditSubmission[]): Promise<string | null> => (
    kbf.simulateSubmitSigned(from, batch).then(() => null, (error: unknown) => kbf.errorName(error))
  )
  assert.equal(await refusal(testWallet().address, audits), 'NotAuditor')
  assert.equal(await refusal(sender.address, [audits[0]!, { ...audits[1]!, evidenceHash: id('other evidence') }]), 'InvalidSignature')
  assert.equal(await refusal(sender.address, audits), null)

  const sent = await kbf.submitSignedModelAudits(sender, audits)
  assert.equal((await provider.getTransaction(sent.hash))!.from, sender.address)
  assert.deepEqual((await kbf.queryModelAudits({}, world.deployBlock)).map((event) => [event.auditor, event.evidenceUri, event.transactionHash]), [
    [first.address, 'ipfs://bafyfirst', sent.hash], [second.address, 'ipfs://bafysecond', sent.hash],
  ])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
  assert.equal(await verdictOf(world, honest), VERIFIER_VERDICT.SAME)
  assert.deepEqual(await Promise.all([first, second, sender].map((auditor) => rewards.recipientCredits(EPOCH, auditor.address))), [1n, 1n, 0n])
}

/** The first auditor shares a DIFF; the others know each other's keys from an exchange before it. */
async function shareDiff(world: World): Promise<{ first: Auditor; second: Auditor; third: Auditor; honest: Seller; swapped: Seller; sharedAt: number }> {
  const [honest, swapped] = world.sellers as [Seller, Seller]
  const rotation = auditorRotationForModel(MODEL, {
    auditors: world.auditors.map((auditor) => auditor.wallet.address), epoch: EPOCH, availableModels: configuredVerifierModels(undefined),
  })
  const [first, second, third] = rotation.map((address) => world.auditors.find((auditor) => auditor.wallet.address === address)!) as [Auditor, Auditor, Auditor]
  for (const auditor of [first, second, third, first, second]) await exchange(world, auditor)

  await writeRun(world, first, 'first', { SAME: [honest], DIFF: [swapped] })
  await exchange(world, first)
  const waiting = submit(world, first)
  assert.match(waiting.output, /goes to the other auditors first/)
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [], 'nothing on-chain')
  const uploads = await uploadsOf(world)
  assert.deepEqual(uploads.map(({ files }) => files.sort()), [['README.md', 'evidence.bin']], 'only the encrypted evidence')
  const encrypted = (await readFile(join(world.directory, 'ipfs-store', uploads[0]!.cid, 'evidence.bin'))).toString('latin1')
  for (const name of [MODEL, swapped.wallet.address.slice(2), 'publication.json']) assert.ok(!encrypted.includes(name), name)
  assert.equal(uploads[0]!.model, '')
  const chainId = Number((await world.provider.getNetwork()).chainId)
  const own = await loadOwnState(ownStateDirectory(first.dataDir, chainId, world.suite.addresses.auditorRegistry), Number(EPOCH))
  return { first, second, third, honest, swapped, sharedAt: (own!.audits[0]!.audit).finishedAt }
}

async function agreeScenario(world: World): Promise<void> {
  const { first, second, honest, swapped, sharedAt } = await shareDiff(world)
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  await exchange(world, first)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await exchange(world, second)
  const audits = await assertSentTogether(world, [first, second])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
  assert.equal(await verdictOf(world, honest), VERIFIER_VERDICT.SAME)
  assert.deepEqual(await Promise.all([first, second].map((auditor) => world.suite.rewards.recipientCredits(EPOCH, auditor.wallet.address))), [1n, 1n])
  // The confirming evidence names the first audit by its hash; there was no link to it yet.
  const confirmation = await publishedConfirmation(world, audits[1]!.evidenceUri)
  assert.deepEqual([confirmation['auditor'], confirmation['evidenceHash'], confirmation['evidenceUri'], confirmation['reportedAt'], confirmation['sameCheck']],
    [first.wallet.address, audits[0]!.evidenceHash, undefined, sharedAt, 'kbf'])

  // Both know it is done: neither sends anything again.
  for (const auditor of [first, second]) {
    await exchange(world, auditor)
    submit(world, auditor)
  }
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 2)
}

async function disagreeScenario(world: World): Promise<void> {
  const { first, second, swapped } = await shareDiff(world)
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { SAME: [swapped] })
  await exchange(world, second)
  await assertSentTogether(world, [first, second])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.SAME)
}

async function undecidedScenario(world: World): Promise<void> {
  const { first, second, third, swapped, sharedAt } = await shareDiff(world)
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  // An undecided confirmation is audited again before it counts as an answer.
  for (const attempt of [1, 2, 3]) {
    await writeRun(world, second, `second-${attempt}`, { UNDETERMINED: [swapped] }, EPOCH, { checks: ['kbf'], reportedAt: sharedAt })
    await warpBy(world, 2 * 3_600)
  }
  await exchange(world, second)
  submit(world, second)
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [], 'the answer stays in the channel')

  await exchange(world, third)
  await writeRun(world, third, 'third', { DIFF: [swapped] })
  await exchange(world, third)
  await assertSentTogether(world, [first, third])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
}

async function secondOfflineScenario(world: World): Promise<void> {
  const { first, third, swapped } = await shareDiff(world)
  await exchange(world, third)
  await writeRun(world, third, 'early', { DIFF: [swapped] })
  await exchange(world, third)
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 0, 'not an hour later, and not its turn')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, third, 'third', { DIFF: [swapped] })
  await exchange(world, third)
  await assertSentTogether(world, [first, third])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
}

async function nobodyAnswersScenario(world: World): Promise<void> {
  const { first, second, swapped, sharedAt } = await shareDiff(world)
  await exchange(world, second)
  await warpTo(world.provider, sharedAt + 23 * 3_600)
  await exchange(world, first)
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 0, 'still waiting for an answer')
  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  await exchange(world, first)
  const [alone] = await assertSentTogether(world, [first])
  assert.deepEqual(await waitingReports(world, swapped), [[first.wallet.address, 1, 2]])

  // From here on it is confirmed on-chain, as without a channel, and the hour's wait counts from the sharing.
  await exchange(world, second)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await exchange(world, second)
  submit(world, second)
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
  const answer = (await world.suite.kbf.queryModelAudits({ auditor: second.wallet.address }, world.deployBlock))[0]!
  const confirmation = await publishedConfirmation(world, answer.evidenceUri)
  assert.equal(confirmation['evidenceUri'], alone!.evidenceUri)
  assert.equal(confirmation['reportedAt'], sharedAt, 'the sharing time stays the report time')
}

async function senderOfflineScenario(world: World): Promise<void> {
  const { first, second, sharedAt, swapped } = await shareDiff(world)
  await exchange(world, second)
  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  await exchange(world, second)
  const [sent] = await assertSentTogether(world, [first])
  assert.equal((await world.provider.getTransaction(sent!.transactionHash))!.from, second.wallet.address)
  assert.match(sent!.evidenceUri, /^ipfs:\/\/[a-z0-9]+$/, 'its evidence is published in the clear now')
  assert.deepEqual(await waitingReports(world, swapped), [[first.wallet.address, 1, 2]])
}

async function channelDownScenario(world: World, disconnect: () => Promise<void>): Promise<void> {
  const [auditor] = world.auditors as [Auditor]
  const [honest, swapped] = world.sellers as [Seller, Seller]
  await disconnect()
  await writeRun(world, auditor, 'alone', { SAME: [honest], DIFF: [swapped] })
  const { output } = await exchange(world, auditor)
  assert.match(output, /no other auditor heard from this one/)
  submit(world, auditor)
  assert.deepEqual(await waitingReports(world, swapped), [[auditor.wallet.address, 1, 2]])
}

async function watchScenario(world: World): Promise<void> {
  const [watching, other] = world.auditors as [Auditor, Auditor]
  const port = await availablePort()
  const config = JSON.parse(await readFile(watching.configPath, 'utf8')) as { buyer?: unknown; verifier: Record<string, unknown> }
  config.verifier['channel'] = { port }
  // Nothing answers there, so the tick's `run` fails; the exchanges and the submit do not need it.
  config.buyer = { proxyPort: await availablePort() }
  await writeFile(watching.configPath, JSON.stringify(config))

  await world.listen()
  const child = spawn(process.execPath, cliArgs(world, watching, ['watch', '--interval', '60', '--skip-version-check']), cliOptions(world))
  const closed = once(child, 'close') as Promise<[number | null]>
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => { output += text })
  const timer = setTimeout(() => child.kill('SIGKILL'), CLI_TIMEOUT_MS)
  try {
    while (!output.includes('Next tick in')) {
      assert.equal(child.exitCode ?? child.signalCode, null, output)
      await sleep(50)
    }
    assert.match(output, new RegExp(`reach this one on TCP port ${port}`))
    await exchange(world, other)
    const store = (auditor: Auditor) => loadChannelStore(
      channelStorePath(auditor.dataDir, 31337, world.suite.auditorRegistry.contractAddress), Number(EPOCH),
    )
    assert.deepEqual((await store(other)).addresses[watching.wallet.address], { host: LOCALHOST, port })
    assert.ok((await store(other)).posts[watching.wallet.address], 'the caller has the post of the watch')
    assert.ok((await store(watching)).posts[other.wallet.address], 'and the watch the caller\'s, between its own exchanges')
    child.kill('SIGTERM')
    assert.deepEqual(await closed, [0, null], output)
  } finally {
    clearTimeout(timer)
    child.kill('SIGKILL')
  }
}

async function rewardsScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, contracts } = world
  const [auditor, second] = auditors as [Auditor, Auditor]
  const cold = testWallet().address
  await owned(world, 'auditorRegistry', 'setAuditorPayout', auditor.wallet.address, cold)
  const epoch = EPOCH + 1n
  await enterEpoch(world, epoch, 3_600)
  for (const [index, entry] of [auditor, second].entries()) {
    await writeRun(world, entry, entry.name, { SAME: [sellers[index]!] }, epoch)
    submit(world, entry)
  }
  const claim = (entry: Auditor = auditor) => {
    const result = runCli(world, entry, ['rewards', '--epochs', String(epoch), '--claim', '--yes'])
    assert.equal(result.status, 0, result.output)
    return result.output
  }
  const minted = async (address: string) => await contracts.gate.getFunction('minted')(address) as bigint

  // Not claimable while the epoch runs; with the default delay of 0, claimable the second the next one starts.
  assert.equal(await suite.rewards.claimDelayEpochs(), 0)
  assert.equal(await suite.rewards.isClaimable(epoch), false)
  assert.match(claim(), /nothing claimable/)
  await enterEpoch(world, epoch + 1n, 60)
  assert.equal(await suite.rewards.isClaimable(epoch), true)
  const credits = await suite.rewards.recipientCredits(epoch, cold)
  assert.ok(credits > 0n)
  const { reward } = await suite.rewards.pendingAuditorReward(cold, epoch)
  assert.equal(reward, BUDGET / 5n, 'an auditor\'s share is capped at 20% of the epoch')
  // A cold payout wallet: the hot auditor key claims for it, and it is paid.
  assert.match(claim(), new RegExp(`claimed epoch ${epoch} for ${cold}`))
  assert.equal(await minted(cold), reward, 'paid to the payout address')
  assert.equal(await minted(auditor.wallet.address), 0n, 'never to the signing key')
  assert.match(claim(), /nothing claimable/)
  assert.equal(await minted(cold), reward, 'once')
  // Without a payout address the auditor is paid itself, through `claimAuditorReward`.
  assert.match(claim(second), new RegExp(`claimed epoch ${epoch} for ${second.wallet.address}`))
  assert.equal(await minted(second.wallet.address), reward)
}

// ═══════════════════════════════════════════════════════════════════
//                        HELPERS
// ═══════════════════════════════════════════════════════════════════

type Seller = World['sellers'][number]

/** One exchange of the auditor over the channel. Not `runCli`: the listener is in this process (`connectAuditors`). */
async function exchange(world: World, auditor: Auditor): Promise<CommandResult> {
  await world.listen()
  const child = spawn(process.execPath, cliArgs(world, auditor, ['exchange', '--skip-version-check']), cliOptions(world))
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => { output += text })
  const timer = setTimeout(() => child.kill('SIGKILL'), CLI_TIMEOUT_MS)
  const [status] = await once(child, 'close') as [number | null]
  clearTimeout(timer)
  assert.equal(status, 0, output)
  return { status: 0, output }
}

/**
 * Lets the auditors reach each other: a DHT of their own on this machine and, in this process, the listener. The others
 * only call it, like auditors without an open port. The result ends both.
 */
async function connectAuditors(world: World): Promise<() => Promise<void>> {
  const dht = new DHTNode({ ...DEFAULT_DHT_CONFIG, ...LOCAL_DHT, peerId: toPeerId('1'.repeat(40)), port: 0, bootstrapNodes: [] })
  await dht.start()
  await owned(world, 'auditorRegistry', 'setAuditorRoles', world.listener.address, AUDITOR_ROLE.TEE_ATTESTATION)
  for (const { configPath } of world.auditors) {
    const config = JSON.parse(await readFile(configPath, 'utf8')) as { network?: unknown; verifier: Record<string, unknown> }
    config.verifier['channel'] = {}
    config.network = {
      bootstrapNodes: [`${LOCALHOST}:${dht.getPort()}`], noOfficialBootstrap: true, natTraversal: false,
      allowPrivateIPs: true, bindHost: LOCALHOST, dhtOperationTimeoutMs: LOCAL_DHT.operationTimeoutMs,
    }
    await writeFile(configPath, JSON.stringify(config))
  }
  const network = await ChannelNetwork.open({
    port: 0, natTraversal: false, bindHost: LOCALHOST, dht: { ...LOCAL_DHT, bootstrapNodes: [{ host: LOCALHOST, port: dht.getPort() }] },
  })
  const channel: AuditorChannel = {
    key: world.listener.signingKey, chainId: 31337, registry: world.suite.auditorRegistry.contractAddress, epoch: Number(EPOCH), network,
    auditors: [...world.auditors.map(({ wallet }) => wallet.address), world.listener.address], dataDir: join(world.directory, world.tag, 'listener'),
  }
  world.listen = async () => readPosts(channel, await chainTime(world.provider))
  return async () => {
    world.listen = async () => {}
    await Promise.all([network.close(), dht.stop()])
  }
}

async function warpBy(world: World, seconds: number): Promise<void> {
  await warpTo(world.provider, await chainTime(world.provider) + seconds)
}

/** The model audits on-chain are exactly one of each auditor, in this order and in one transaction. */
async function assertSentTogether(world: World, auditors: readonly Auditor[]) {
  const audits = await world.suite.kbf.queryModelAudits({}, world.deployBlock)
  assert.deepEqual(audits.map((event) => event.auditor), auditors.map((auditor) => auditor.wallet.address))
  assert.equal(new Set(audits.map((event) => event.transactionHash)).size, 1)
  return audits
}

/** What a published audit says about the DIFF it answers. */
async function publishedConfirmation(world: World, evidenceUri: string): Promise<Record<string, unknown>> {
  const directory = join(world.directory, 'ipfs-store', evidenceUri.slice('ipfs://'.length))
  const { evidencePath } = JSON.parse(await readFile(join(directory, 'publication.json'), 'utf8')) as { evidencePath: string }
  const evidence = JSON.parse(await readFile(join(directory, evidencePath), 'utf8')) as { results: Array<{ confirmation?: Record<string, unknown> }> }
  return evidence.results[0]!.confirmation!
}

/** This scenario's uploads to Pinata. */
async function uploadsOf(world: World): Promise<Array<{ model: string; cid: string; files: string[] }>> {
  const lines = (await readFile(join(world.directory, 'pinata-uploads.jsonl'), 'utf8')).trim().split('\n')
  return lines.map((line) => JSON.parse(line) as { tag: string; model: string; cid: string; files: string[] }).filter((entry) => entry.tag === world.tag)
}

/** Writes a completed run that ends at the chain's time, and returns that time. `confirming`: the report its results answer. */
async function writeRun(
  world: World, auditor: Auditor, runId: string, verdicts: Partial<Record<'SAME' | 'DIFF' | 'UNDETERMINED', World['sellers']>>, epoch = EPOCH,
  confirming?: { checks: AuditCheckId[]; reportedAt: number },
): Promise<number> {
  const at = await chainTime(world.provider)
  const reference = referenceFixture(MODEL, 20)
  const audits = (['SAME', 'DIFF', 'UNDETERMINED'] as const).flatMap((verdict) => (verdicts[verdict] ?? []).map((seller): FixtureAudit => ({
    agentId: String(seller.agentId), seller: seller.wallet, model: MODEL, service: MODEL, verdict, reference, ...(confirming ? { confirming } : {}),
  })))
  await writeSignedAuditRun({
    evidenceDir: auditor.evidenceDir, banksDir: auditor.banksDir, runId, epoch: epoch.toString(), auditor: auditor.wallet, audits,
    completedAt: new Date(at * 1_000).toISOString(),
  })
  return at
}

/** Whose turn it is to confirm the waiting report on `seller`, as `verifier run` and `verifier submit` read it from the chain. */
async function confirmerOf(world: World, auditors: readonly Auditor[], seller: World['sellers'][number], epoch = EPOCH): Promise<Auditor> {
  const { pending } = await readModuleReports(v2ReportSource(world.suite, epoch), {
    epoch, epochStartedAt: epochStart(epoch), now: await chainTime(world.provider), auditor: auditors[0]!.wallet.address,
    auditedModels: configuredVerifierModels(undefined),
  })
  const confirmer = pending.find((entry) => entry.agentId === seller.agentId)?.confirmer
  const auditor = auditors.find((entry) => entry.wallet.address === confirmer)
  assert.ok(auditor, `no confirmer for agent ${seller.agentId}`)
  return auditor
}

function submit(world: World, auditor: Auditor): CommandResult {
  const result = runCli(world, auditor, ['submit', '--yes', '--skip-version-check'])
  assert.equal(result.status, 0, result.output)
  return result
}

async function multipliersOf(world: World, agentId: bigint): Promise<[number, number, boolean]> {
  const value = await world.suite.registry.agentMultipliers(agentId)
  return [Number(value.sellerBps), Number(value.buyerBps), value.anyFault]
}

async function verdictOf(world: World, seller: World['sellers'][number]): Promise<number> {
  return Number(await world.suite.kbf.liveModelVerdict(seller.agentId, serviceHash(MODEL)))
}

/** Every report on `seller` as `[auditor key, reports, required]`, in order. */
async function waitingReports(world: World, seller: World['sellers'][number]): Promise<Array<[string, number, number]>> {
  const events = await world.suite.kbf.queryServiceAudits({ agentId: seller.agentId }, world.deployBlock)
  return events.map((event) => [event.auditor, event.reports, event.required])
}

async function send(pending: Promise<unknown>, provider: JsonRpcProvider): Promise<{ logs: readonly Log[]; hash: string }> {
  const transaction = await pending as TransactionResponse
  const deadline = Date.now() + 60_000
  for (;;) {
    const receipt = await provider.getTransactionReceipt(transaction.hash)
    if (receipt) {
      assert.equal(receipt.status, 1, `transaction ${transaction.hash} reverted`)
      return { logs: receipt.logs, hash: transaction.hash }
    }
    if (Date.now() > deadline) throw new Error(`transaction ${transaction.hash} was not mined`)
    await sleep(20)
  }
}

interface ParsedEvent {
  args: Record<string, unknown>
  transactionHash: string
  blockNumber: number
}

async function eventsOf(world: World, signature: string, address = world.suite.addresses.kbfAuditsV2): Promise<ParsedEvent[]> {
  const iface = new Interface([signature])
  const fragment = iface.fragments[0] as unknown as { name: string }
  const event = iface.getEvent(fragment.name)!
  const logs = await world.provider.getLogs({ address, topics: [event.topicHash], fromBlock: world.deployBlock, toBlock: 'latest' })
  return logs.map((entry) => {
    const parsed = iface.parseLog(entry)!
    const args: Record<string, unknown> = {}
    event.inputs.forEach((input, index) => { args[input.name] = parsed.args[index] })
    return { args, transactionHash: entry.transactionHash, blockNumber: entry.blockNumber }
  })
}

async function chainTime(provider: JsonRpcProvider): Promise<number> {
  return (await provider.getBlock('latest'))!.timestamp
}

async function warpTo(provider: JsonRpcProvider, timestamp: number): Promise<void> {
  const now = await chainTime(provider)
  if (timestamp <= now) return
  await provider.send('evm_setNextBlockTimestamp', [timestamp])
  await provider.send('evm_mine', [])
}

async function snapshot(provider: JsonRpcProvider): Promise<string> {
  return await provider.send('evm_snapshot', []) as string
}

/**
 * Back to the snapshot. Anvil restores the state but keeps the clock offset of the last warp, so the next block would
 * carry the reverted scenario's time: the clock is set back to just after the snapshot's block.
 */
async function revert(provider: JsonRpcProvider, id: string): Promise<void> {
  assert.equal(await provider.send('evm_revert', [id]), true, 'the base snapshot is gone')
  await provider.send('evm_setNextBlockTimestamp', [await chainTime(provider) + 1])
  await provider.send('evm_mine', [])
}

// ═══════════════════════════════════════════════════════════════════
//                        CLI
// ═══════════════════════════════════════════════════════════════════

function cliArgs(world: World, auditor: Auditor, args: string[]): string[] {
  return [
    '--import', world.ipfs.importPath, cliEntry, '--data-dir', auditor.dataDir, '--config', auditor.configPath,
    'verifier', ...args, '--rpc-url', world.rpcUrl,
  ]
}

function cliOptions(world: World): { cwd: string; env: NodeJS.ProcessEnv } {
  return {
    cwd: repoRoot,
    env: { ...process.env, HOME: world.cliHome, FORCE_COLOR: '0', NO_COLOR: '1', E2E_TAG: world.tag, ...world.ipfs.env },
  }
}

function runCli(world: World, auditor: Auditor, args: string[]): CommandResult {
  const result = spawnSync(process.execPath, cliArgs(world, auditor, args), {
    ...cliOptions(world),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: CLI_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`verifier ${args.join(' ')} did not finish: ${result.error.message}\n${result.stdout ?? ''}${result.stderr ?? ''}`)
  return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

async function writeMockPinataPreload(path: string, logPath: string, storeDir: string): Promise<void> {
  await writeFile(path, `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

const originalFetch = globalThis.fetch
const logPath = ${JSON.stringify(logPath)}
// Each upload is kept under <store>/<cid>/<path> and the default IPFS gateway serves it, so another auditor's CLI
// reads the published evidence as it would from IPFS.
const store = ${JSON.stringify(storeDir)}
const gateway = 'https://ipfs.io/ipfs/'

globalThis.fetch = async (input, init) => {
  const url = String(input)
  if (url.startsWith(gateway)) {
    const path = resolve(store, ...url.slice(gateway.length).split('/').map(decodeURIComponent))
    if (!path.startsWith(resolve(store) + sep) || !existsSync(path)) return new Response('not found', { status: 404 })
    return new Response(readFileSync(path), { status: 200 })
  }
  // The local chain only: any other request is a test that reached the network.
  if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) return originalFetch(input, init)
  if (url !== 'https://uploads.pinata.cloud/v3/files') throw new Error('the E2E mock refuses a network request to ' + url)
  const form = init.body
  const metadata = JSON.parse(String(form.get('keyvalues')))
  const files = form.getAll('file')
  // A CIDv1 in base32 (b, then a to z and 2 to 7), one per evidence hash: each hex digit becomes a letter.
  const cid = 'bafy' + String(metadata.evidenceHash).slice(2).toLowerCase().replace(/[0-9a-f]/g, (digit) => 'abcdefghijklmnop'[parseInt(digit, 16)])
  appendFileSync(logPath, JSON.stringify({ tag: process.env.E2E_TAG, model: metadata.model, cid, files: files.map((file) => file.name) }) + '\\n')
  for (const file of files) {
    const target = join(store, cid, file.name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, Buffer.from(await file.arrayBuffer()))
  }
  return new Response(JSON.stringify({ data: { cid, size: files.reduce((total, file) => total + file.size, 0), created_at: new Date().toISOString() } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
}
`)
}

// ═══════════════════════════════════════════════════════════════════
//                        PROCESSES
// ═══════════════════════════════════════════════════════════════════

function requireCommand(command: string): void {
  const result = spawnSync('which', [command], { encoding: 'utf8', timeout: 10_000 })
  if (result.status !== 0) throw new Error(`required command not found: ${command}`)
}

async function availablePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('could not allocate an Anvil port')
  const port = address.port
  server.close()
  await once(server, 'close')
  return port
}

async function waitForRpcReady(rpcUrl: string, anvil: ChildProcessWithoutNullStreams, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (anvil.exitCode !== null) throw new Error(`Anvil exited before RPC startup with code ${anvil.exitCode}`)
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      })
      if (response.ok) return
    } catch {
      // Retry until the deadline.
    }
    await sleep(100)
  }
  throw new Error(`Anvil RPC did not start within ${timeoutMs}ms`)
}

async function stopProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), sleep(5_000)])
  if (child.exitCode === null) child.kill('SIGKILL')
}
