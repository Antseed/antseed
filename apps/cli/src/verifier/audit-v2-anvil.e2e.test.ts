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
  Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, ZeroAddress, getAddress, keccak256, toUtf8Bytes,
  type InterfaceAbi, type Log, type TransactionResponse,
} from 'ethers'
import {
  AUDITOR_ROLE, BILLING_CHECK, BILLING_VERDICT, KBF_V2_CHECK, TEE_LEVEL, VERIFIER_VERDICT, VerificationV2Suite, billingFlag, modelHash, serviceHash,
} from '@antseed/node/payments'
import { FIXTURE_CONFIG, referenceFixture, signedBilling, signedInputOverhead, writeSignedAuditRun, type FixtureAudit } from './model-audit-fixtures.test-support.js'
import { loadConfig } from '../config/loader.js'
import { loadRunConfirmations } from '../cli/commands/verifier/run.js'
import { auditorRotationForModel } from './audit-assignment.js'
import { configuredVerifierModels } from './model-config.js'
import { readModuleReports } from './module-reports.js'
import { dutyOrder } from './publish/duty.js'
import { v2BillingSource, v2ReportSource } from './run-chain.js'

/**
 * The four V2 verification contracts (auditor registry, verification registry, rewards and KBF V2) and the optional TEE
 * attestation module end to end on a local Anvil: deployed from the Foundry artifacts over a mock emissions gate, seller
 * pools and identity registry, with the guardrails the migrations give them. Auditors run the real CLI
 * (`antseed verifier ...`) on fixture runs; every scenario starts from the same snapshot. The last scenarios add the epoch
 * boundaries and the billing audits (`withModules`); the ones before run without them. Opt-in:
 * ANTSEED_RUN_VERIFIER_ANVIL_E2E=1, with anvil on the PATH and the contracts built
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

let keySeed = 0
/** Deterministic test keys: every run makes the same actors in the same order. */
const testWallet = (): Wallet => new Wallet(keccak256(toUtf8Bytes(`antseed-verifier-v2-e2e:key:${++keySeed}`)))

const MODEL_AUDITED = 'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)'
const TEE_SUBMITTED = 'event TeeAttestationSubmitted(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, address reporter, uint256 round, uint8 level, bytes32 imageDigest, bytes32 evidenceHash, uint256 reports)'
const TEE_REVOKED = 'event TeeAttestationRevoked(uint256 indexed epoch, uint256 indexed agentId, bytes32 evidenceHash)'

const BILLING_MODEL_AUDITED = 'event BillingModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)'
const CREDITS_RECORDED = 'event CreditsRecorded(address indexed audit, uint256 indexed auditedEpoch, address indexed recipient, uint256 requested, uint256 credited)'
const INPUT_OVERBILL = billingFlag(BILLING_CHECK.INPUT_OVERBILL)
/** The registry slot the migration gives the billing audits. */
const BILLING_SLOT = 2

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
  contracts: Record<'gate' | 'pools' | 'identity' | 'pointsPolicyRegistry' | 'usageAccounting' | 'auditorRegistry' | 'registry' | 'rewards' | 'kbf' | 'tee', Contract>
  suite: VerificationV2Suite
  /** The emissions reserve: gets what is above an auditor's share cap. */
  reserve: string
  sellers: Array<{ wallet: Wallet; agentId: bigint }>
  /** This scenario's three auditors, each its own payout address. */
  auditors: Auditor[]
  auditorWallets: Wallet[]
  crypto: Record<string, unknown>
  cliHome: string
  ipfs: { importPath: string; env: Record<string, string> }
  deployBlock: number
  tag: string
}

/** A world whose chain also has the epoch boundaries and the billing audits. */
interface ModulesWorld extends World {
  contracts: World['contracts'] & Record<'boundaries' | 'billing', Contract>
}

test('V2 verification end to end: KBF V2 verdicts and multipliers, one vote per payout address, TEE attestations, rewards, epoch boundaries and billing audits', {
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
    await scenario('two TEE attestations give FULL_STACK +25% on both sides and NODE nothing, beside KBF, until two NONE reports revoke them', teeScenario)
    await scenario('two keys with one payout address are one TEE report', sharedPayoutTeeScenario)
    await scenario('without the TEE module the other commands work as before and the TEE ones say what to set', withoutTeeScenario)
    await scenario('rewards are claimed to the payout address once the claim delay is over', rewardsScenario)
    const modules = (body: (world: ModulesWorld) => Promise<void>) => async (core: World) => body(await withModules(core))
    await scenario('verifier epoch record proves and stores the epoch\'s first block from its real headers', modules(boundaryScenario))
    await scenario('a billing FAULT from two auditors cuts seller and buyer and cancels the KBF bonus', modules(billingFaultScenario))
    await scenario('after a billing FAULT, the next epoch\'s two CLEANs from assigned auditors make the seller neutral again', modules(billingReplacementScenario))
    await scenario('two keys with one payout address are one billing vote', modules(billingSharedPayoutScenario))
    await scenario('the billing rewards are claimed with the KBF ones, to the payout address', modules(billingRewardsScenario))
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
  const owner = new Wallet(DEPLOYER_KEY).address
  const deployBlock = await provider.getBlockNumber()
  const deployFrom = (file: string, name: string, ...args: unknown[]) => deployContract(provider, name, args, file)
  const deploy = (name: string, ...args: unknown[]) => deployFrom(name, name, ...args)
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
  const tee = await deploy('AntseedTeeAttestationAudits', auditorRegistry.target, identity.target, owner)
  const contracts = { gate, pools, identity, pointsPolicyRegistry, usageAccounting, auditorRegistry, registry, rewards, kbf, tee }

  // The migration's guardrails (up to +20% per side, no floor), but with `canRevokeBonuses` on, which the
  // migration leaves off, so a DIFF cancels every bonus and shows as a fault.
  await call(registry, 'setModule', 0, kbf.target, await guardrails({ enabled: true, maxSellerBonusBps: 2_000, maxBuyerBonusBps: 2_000, canRevokeBonuses: true }))
  // M007's: a bonus of up to +25% per side, and no effect below the raw points.
  await call(registry, 'setModule', 1, tee.target, await guardrails({
    enabled: true, minSellerCapBps: 10_000, minBuyerCapBps: 10_000, maxSellerBonusBps: 2_500, maxBuyerBonusBps: 2_500,
  }))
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
    await call(auditorRegistry, 'setAuditorRoles', wallet.address, AUDITOR_ROLE.KBF | AUDITOR_ROLE.TEE_ATTESTATION)
  }

  const addresses = {
    auditorRegistry: String(auditorRegistry.target), verificationRegistry: String(registry.target),
    verificationRewards: String(rewards.target), kbfAuditsV2: String(kbf.target), teeAttestationAudits: String(tee.target),
  }
  const suite = new VerificationV2Suite({ rpcUrl, evmChainId: 31337, addresses, deploymentBlock: deployBlock })
  await suite.assertWiring()

  const cliHome = join(directory, 'cli-home')
  await mkdir(cliHome, { recursive: true })
  const importPath = join(directory, 'mock-ipfs.mjs')
  await writeMockPinataPreload(importPath, join(directory, 'pinata-uploads.jsonl'), join(directory, 'ipfs-store'))
  const world: World = {
    directory, rpcUrl, provider, contracts, suite, reserve, sellers, auditors: [], auditorWallets, cliHome, deployBlock, tag: '',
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

/** Deploys a contract from its Foundry artifact, connected to its owner. */
async function deployContract(provider: JsonRpcProvider, name: string, args: unknown[], file = name): Promise<Contract> {
  const signer = new Wallet(DEPLOYER_KEY, provider)
  const { abi, bytecode } = await artifact(name, file)
  const contract = await new ContractFactory(abi, bytecode, signer).deploy(...args)
  await contract.waitForDeployment()
  return new Contract(await contract.getAddress(), abi, signer)
}

/**
 * Adds the epoch boundaries and the billing audits to the chain as the migration does: billing in slot 2, where it can
 * cut both sides to 0 and cancel every bonus but gives none, and credits the same rewards pool as KBF V2.
 * Every auditor gets the billing role, and fresh data dirs whose config names the two contracts.
 */
async function withModules(core: World): Promise<ModulesWorld> {
  const { provider, contracts: { gate, pools, identity, auditorRegistry, rewards } } = core
  const owner = new Wallet(DEPLOYER_KEY).address
  const boundaries = await deployContract(provider, 'AntseedEpochBoundaries', [gate.target, ZeroAddress])
  const billing = await deployContract(provider, 'AntseedBillingAudits', [auditorRegistry.target, rewards.target, pools.target, identity.target, owner])
  await owned(core, 'rewards', 'setAudit', billing.target, true)
  await owned(core, 'registry', 'setModule', BILLING_SLOT, billing.target, await guardrails({ enabled: true, canRevokeBonuses: true }))
  for (const wallet of core.auditorWallets) await owned(core, 'auditorRegistry', 'setAuditorRoles', wallet.address, AUDITOR_ROLE.KBF | AUDITOR_ROLE.BILLING)
  const modules = { epochBoundaries: String(boundaries.target), billingAudits: String(billing.target) }
  const suite = new VerificationV2Suite({
    rpcUrl: core.rpcUrl, evmChainId: 31337, addresses: { ...core.suite.addresses, ...modules }, deploymentBlock: core.deployBlock,
  })
  await suite.assertWiring()
  const world: ModulesWorld = {
    ...core, suite, contracts: { ...core.contracts, boundaries, billing },
    crypto: { ...core.crypto, ...Object.fromEntries(Object.entries(modules).map(([key, address]) => [`${key}Address`, address])) },
  }
  world.auditors = await Promise.all(core.auditorWallets.map((wallet, index) => makeAuditor(world, `auditor-${index + 1}`, wallet)))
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

/** `ModuleGuardrails` by field name, KBF V2's by default, so a reordered struct cannot change what is set. */
async function guardrails(
  set: Record<string, unknown> = { enabled: true, maxSellerBonusBps: 2_000, maxBuyerBonusBps: 2_000, canRevokeBonuses: true },
): Promise<Record<string, unknown>> {
  const { abi } = await artifact('AntseedVerificationRegistry')
  const fields = new Interface(abi).getFunction('setModule')!.inputs[2]!.components!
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
    verifier: { evidenceDir, banksDir, auditor: wallet.address, ...FIXTURE_CONFIG },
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
  assert.match(status.output, /reports needed 2; an attestation holds 2 epoch\(s\); seller and buyer bonus NODE 0%, FULL_STACK 25%/)
  assert.match(status.output, /TEE slot 1: enabled; lowest cap seller 100%, buyer 100%; highest bonus seller 25%, buyer 25%; cannot revoke bonuses/)
  assert.match(status.output, /3 auditor\(s\) with the TEE role/)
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

const IMAGE_DIGEST = `0x${'ab'.repeat(32)}`
const TEE_RESULTS = {
  node: { level: TEE_LEVEL.NODE, imageDigest: IMAGE_DIGEST, reason: 'node attested', inconclusive: false },
  full: { level: TEE_LEVEL.FULL_STACK, imageDigest: IMAGE_DIGEST, reason: 'node, provider TDX and GPU confidential computing attested', inconclusive: false },
  failed: { level: TEE_LEVEL.NONE, imageDigest: null, reason: 'TCB status not acceptable: OutOfDate', inconclusive: false },
  contradictory: { level: TEE_LEVEL.NONE, imageDigest: IMAGE_DIGEST, reason: 'an unmapped level', inconclusive: false },
  unreachable: { level: TEE_LEVEL.NONE, imageDigest: null, reason: 'attestation request failed: connect ECONNREFUSED', inconclusive: true },
}

/** `verifier tee submit` of one result, observed for the agent's owner, epoch and round now, by `auditor`; returns what it printed. */
async function reportTee(world: World, auditor: Auditor, agentId: bigint, result: keyof typeof TEE_RESULTS, exitCode = 0): Promise<string> {
  const path = join(auditor.dataDir, `tee-${result}.json`)
  const { suite } = world
  const [owner, epoch, round] = await Promise.all([suite.agentOwner(agentId), suite.tee!.currentEpoch(), suite.tee!.currentRound(agentId)])
  await writeFile(path, JSON.stringify({ ...TEE_RESULTS[result], agentId: String(agentId), owner, epoch: String(epoch), round: String(round) }))
  const { status, output } = runCli(world, auditor, ['tee', 'submit', '--agent', String(agentId), '--result', path])
  assert.equal(status, exitCode, output)
  return output
}

const teeEvents = (world: World, signature: string) => eventsOf(world, signature, world.suite.addresses.teeAttestationAudits!)

async function teeScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  const tee = suite.tee!
  const [first, second, third] = auditors as [Auditor, Auditor, Auditor]
  const [full, node, untouched] = sellers as [World['sellers'][number], World['sellers'][number], World['sellers'][number]]

  // FULL_STACK: one report is below the quorum of two; the second gives both sides +25%.
  assert.match(await reportTee(world, first, full.agentId, 'full'), /reported level 2 for agent 1/)
  assert.equal(await tee.isTeeVerified(full.agentId), false)
  assert.deepEqual(await multipliersOf(world, full.agentId), [10_000, 10_000, false])
  assert.match(await reportTee(world, first, full.agentId, 'full'), /already reported agent 1/)
  await reportTee(world, second, full.agentId, 'full')
  assert.equal(await tee.isTeeVerified(full.agentId), true)
  assert.deepEqual(await multipliersOf(world, full.agentId), [12_500, 12_500, false], 'the same bonus for seller and buyer')
  const { sellerPoints, buyerPoints } = await suite.registry.points(full.wallet.address, 1_000_000n, 1_000_000n)
  assert.deepEqual([sellerPoints, buyerPoints], [1_250_000n, 1_250_000n], 'settlements carry it')

  // NODE: verified, with no bonus.
  for (const auditor of [first, second]) await reportTee(world, auditor, node.agentId, 'node')
  const attestation = await tee.latestAttestation(node.agentId)
  assert.deepEqual(attestation, { owner: node.wallet.address, level: TEE_LEVEL.NODE, auditedEpoch: EPOCH, validUntilEpoch: EPOCH + 2n })
  assert.equal(await tee.isTeeVerified(node.agentId), true)
  assert.deepEqual(await multipliersOf(world, node.agentId), [10_000, 10_000, false])

  // A KBF SAME adds its own +2%.
  await writeRun(world, first, 'same', { SAME: [full] })
  submit(world, first)
  assert.deepEqual(await multipliersOf(world, full.agentId), [12_700, 12_700, false])

  const status = runCli(world, third, ['tee', 'status', '--agent', `${full.agentId},${untouched.agentId}`])
  assert.equal(status.status, 0, status.output)
  assert.match(status.output, new RegExp(`Agent 1: FULL_STACK of ${full.wallet.address} from epoch ${EPOCH}, live until epoch ${EPOCH + 2n}; round 0; this auditor reported nothing`))
  assert.match(status.output, /Agent 3: no attestation/)

  // An unreachable seller is no vote, and neither is a NONE for an agent that was never attested.
  assert.match(await reportTee(world, first, full.agentId, 'unreachable'), /inconclusive/)
  assert.match(await reportTee(world, first, untouched.agentId, 'failed'), /no unexpired attestation to revoke/)
  assert.match(await reportTee(world, first, full.agentId, 'contradictory', 1), /imageDigest/)
  assert.equal((await teeEvents(world, TEE_SUBMITTED)).length, 4, 'none of these was sent')
  await reportTee(world, first, full.agentId, 'failed')
  assert.equal(await tee.isTeeVerified(full.agentId), true, 'one NONE is below the quorum')
  await reportTee(world, third, full.agentId, 'failed')
  assert.equal(await tee.isTeeVerified(full.agentId), false)
  assert.deepEqual(await multipliersOf(world, full.agentId), [10_200, 10_200, false], 'the raw points and the KBF bonus, never a cut')
  assert.deepEqual((await teeEvents(world, TEE_REVOKED)).map((event) => event.args['agentId']), [full.agentId])
  assert.equal(await tee.isTeeVerified(node.agentId), true, 'another agent\'s attestation stands')
  assert.equal((await teeEvents(world, TEE_SUBMITTED)).length, 6, 'nothing else was sent')
}

/** One operator's two keys share a payout address: the CLI does not send the second report, and the contract refuses it. */
async function sharedPayoutTeeScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider, contracts } = world
  const tee = suite.tee!
  const [first, other] = auditors as [Auditor, Auditor]
  const seller = sellers[0]!
  const siblingWallet = testWallet().connect(provider)
  await fund(provider, siblingWallet.address)
  await owned(world, 'auditorRegistry', 'setAuditorPayout', siblingWallet.address, first.wallet.address)
  await owned(world, 'auditorRegistry', 'setAuditorRoles', siblingWallet.address, AUDITOR_ROLE.TEE_ATTESTATION)
  const sibling = await makeAuditor(world, 'sibling', siblingWallet)
  const epoch = EPOCH + 1n
  await enterEpoch(world, epoch, 3_600)
  assert.equal(await suite.auditorRegistry.payoutOfAt(siblingWallet.address, epoch), first.wallet.address)

  await reportTee(world, first, seller.agentId, 'full')
  assert.match(await reportTee(world, sibling, seller.agentId, 'full'), /this payout already reported agent 1/)
  await assert.rejects(
    tee.simulateAttestation(siblingWallet.address, {
      expectedEpoch: epoch, expectedRound: await tee.currentRound(seller.agentId), agentId: seller.agentId, expectedOwner: seller.wallet.address,
      level: TEE_LEVEL.FULL_STACK, imageDigest: IMAGE_DIGEST, evidenceHash: keccak256(toUtf8Bytes('sibling evidence')),
    }),
    (error: unknown) => tee.errorName(error) === 'AlreadyReported',
  )
  assert.equal(await tee.isTeeVerified(seller.agentId), false, 'still one report')
  await reportTee(world, other, seller.agentId, 'full')
  assert.equal(await tee.isTeeVerified(seller.agentId), true, 'another operator confirms it')
  assert.deepEqual((await teeEvents(world, TEE_SUBMITTED)).map((event) => [event.args['reporter'], event.args['reports']]),
    [[first.wallet.address, 1n], [other.wallet.address, 2n]])

  // A seller whose owner has that payout address is the operator's own: no key of it reports on the seller, also past the CLI.
  const own = sellers[1]!
  await owned(world, 'auditorRegistry', 'setAuditorPayout', own.wallet.address, first.wallet.address)
  assert.match(await reportTee(world, sibling, own.agentId, 'full'), /owned by this auditor, its payout address or another key with that payout address/)
  await assert.rejects(
    tee.simulateAttestation(siblingWallet.address, {
      expectedEpoch: epoch, expectedRound: await tee.currentRound(own.agentId), agentId: own.agentId, expectedOwner: own.wallet.address,
      level: TEE_LEVEL.FULL_STACK, imageDigest: IMAGE_DIGEST, evidenceHash: keccak256(toUtf8Bytes('own seller')),
    }),
    (error: unknown) => tee.errorName(error) === 'SelfAudit',
  )
  assert.equal((await teeEvents(world, TEE_SUBMITTED)).length, 2, 'nothing was sent')
  await reportTee(world, other, own.agentId, 'full')

  // An auditor without the role checks nobody: `tee attest --all`, as watch runs it, needs no running buyer then.
  await send((contracts.auditorRegistry).getFunction('setAuditorRoles')(other.wallet.address, AUDITOR_ROLE.KBF), provider)
  const sweep = runCli(world, other, ['tee', 'attest', '--all'])
  assert.equal(sweep.status, 0, sweep.output)
  assert.match(sweep.output, /does not hold the TEE attestation role/)
}

async function withoutTeeScenario(world: World): Promise<void> {
  const { teeAttestationAuditsAddress: _tee, ...crypto } = world.crypto
  const auditor = await makeAuditor({ ...world, crypto }, 'core-only', world.auditorWallets[0]!)
  const status = runCli(world, auditor, ['v2-status'])
  assert.equal(status.status, 0, status.output)
  assert.match(status.output, /TEE attestation audits: not configured/)
  await writeRun(world, auditor, 'same', { SAME: [world.sellers[0]!] })
  submit(world, auditor)
  assert.deepEqual(await multipliersOf(world, world.sellers[0]!.agentId), [10_200, 10_200, false])
  for (const args of [['tee', 'status'], ['tee', 'attest', '--all']]) {
    const refused = runCli(world, auditor, args)
    assert.notEqual(refused.status, 0)
    assert.match(refused.output, /TEE attestation audits are not configured for chain `base-local`.*teeAttestationAuditsAddress/)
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

/**
 * The primary records the new epoch's first block: not while it is the chain head, whose hash no transaction can prove,
 * then once, from the two headers the chain really has. A chain without the contract says what to configure.
 */
async function boundaryScenario(world: ModulesWorld): Promise<void> {
  const { suite, auditors, provider } = world
  const epoch = EPOCH + 1n
  await enterEpoch(world, epoch, 30)
  const first = await provider.getBlockNumber()
  const [primary, next] = dutyOrder(epoch, auditors.map((auditor) => auditor.wallet.address))
    .map((address) => auditors.find((auditor) => auditor.wallet.address === address)!) as [Auditor, Auditor]
  const record = (auditor: Auditor) => {
    const result = runCli(world, auditor, ['epoch', 'record'])
    assert.equal(result.status, 0, result.output)
    return result.output
  }
  assert.match(record(primary), /is the chain head; it is provable once the next block is mined/)
  assert.equal(await suite.boundaries!.epochStartBlock(epoch), 0n)

  await provider.send('evm_mine', [])
  assert.match(record(next), new RegExp(`${primary.wallet.address} is primary`), 'the next auditor waits for its turn')
  assert.equal(await suite.boundaries!.epochStartBlock(epoch), 0n)
  assert.match(record(primary), new RegExp(`epoch boundary: recorded block ${first} as epoch ${epoch}'s first`))
  const [block, parent] = await Promise.all([provider.getBlock(first), provider.getBlock(first - 1)])
  assert.ok(block!.timestamp >= epochStart(epoch) && parent!.timestamp < epochStart(epoch), 'the first block at or after the epoch\'s start')
  assert.deepEqual([await suite.boundaries!.epochStartBlock(epoch), await suite.boundaries!.epochStartBlockHash(epoch)], [BigInt(first), block!.hash])
  assert.match(record(primary), /already recorded/)

  const show = runCli(world, next, ['epoch', 'show', '--epoch', String(epoch)])
  assert.equal(show.status, 0, show.output)
  assert.ok(show.output.includes(`First block: ${first} (${block!.hash})`), show.output)
  const other = runCli(world, next, ['epoch', 'show', '--epoch', String(EPOCH)])
  assert.match(other.output, /First block: not recorded/)

  const { epochBoundariesAddress: _none, ...crypto } = world.crypto
  const unconfigured = await makeAuditor({ ...world, crypto, tag: `${world.tag}-unconfigured` }, 'auditor-1', auditors[0]!.wallet)
  const refused = runCli(world, unconfigured, ['epoch', 'record'])
  assert.notEqual(refused.status, 0)
  assert.match(refused.output, /The epoch boundaries contract is not configured .*Set epochBoundariesAddress/)
}

/**
 * Both sellers serve the model; the second bills more input than its prompts hold. KBF V2 takes a SAME for each. The
 * first auditor's billing FAULT waits; the second auditor's makes it one, which cuts both sides and takes the +2% away.
 */
async function billingFaultScenario(world: ModulesWorld): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [first] = auditors as [Auditor]
  const [honest, overbilling] = sellers as [World['sellers'][number], World['sellers'][number]]
  const status = runCli(world, first, ['v2-status'])
  assert.equal(status.status, 0, status.output)
  assert.match(status.output, /billing slot 2: enabled; .*highest bonus seller 0%, buyer 0%; can revoke bonuses/)
  assert.match(status.output, /this auditor holds the billing role/)
  assert.match(status.output, /reports needed CLEAN 1, FAULT 2 per check/)
  assert.match(status.output, /bit 0 INPUT_OVERBILL: 10%/)
  assert.match(status.output, /bit 3 CLAIM_OVERCHARGE: observe/)

  const reportedAt = await writeAudits(world, first, 'first', [await billedAudit(first, honest), await billedAudit(first, overbilling, true)])
  const reported = submit(world, first)
  assert.match(reported.output, new RegExp(`agent ${overbilling.agentId}: FAULT 1/2`))
  const [billingAudit] = await eventsOf(world, BILLING_MODEL_AUDITED, suite.addresses.billingAudits)
  assert.deepEqual([billingAudit!.args['auditor'], billingAudit!.args['epoch'], billingAudit!.args['resultCount']], [first.wallet.address, EPOCH, 2n])
  const billingOf = async (seller: World['sellers'][number]) => {
    const { verdict, faultFlags, penaltyBps } = await suite.billing!.serviceStatus(seller.agentId, serviceHash(MODEL))
    return [Number(verdict), Number(faultFlags), Number(penaltyBps)]
  }
  assert.deepEqual(await billingOf(honest), [BILLING_VERDICT.CLEAN, 0, 0], 'one CLEAN is enough')
  assert.deepEqual(await billingOf(overbilling), [BILLING_VERDICT.NONE, 0, 0], 'one FAULT report is below the quorum')
  for (const seller of [honest, overbilling]) {
    assert.equal(await verdictOf(world, seller), VERIFIER_VERDICT.SAME, 'how a seller bills is no finding about its model')
    assert.deepEqual(await multipliersOf(world, seller.agentId), [10_200, 10_200, false])
  }
  submit(world, first)
  assert.equal((await eventsOf(world, BILLING_MODEL_AUDITED, suite.addresses.billingAudits)).length, 1, 'a re-run sends nothing')

  await warpTo(provider, reportedAt + CONFIRMATION_SECONDS + 60)
  const second = await confirmerOf(world, auditors, overbilling, EPOCH, 'billing')
  assert.notEqual(second, first)
  await writeAudits(world, second, 'second', [await billedAudit(second, overbilling, true)])
  submit(world, second)
  assert.deepEqual(await billingOf(overbilling), [BILLING_VERDICT.FAULT, INPUT_OVERBILL, 1_000])
  assert.equal(await verdictOf(world, overbilling), VERIFIER_VERDICT.SAME, 'its model verdict stays')
  assert.deepEqual(await multipliersOf(world, overbilling.agentId), [9_000, 9_000, true], '-10% on both sides, without the +2% of the SAME')
  assert.deepEqual(await multipliersOf(world, honest.agentId), [10_200, 10_200, false])
  const { sellerPoints, buyerPoints } = await suite.registry.points(overbilling.wallet.address, 1_000_000n, 1_000_000n)
  assert.deepEqual([sellerPoints, buyerPoints], [900_000n, 900_000n], 'settlements carry it')
}

/**
 * A seller with a live FAULT fixed its billing. In the next epoch the first CLEAN is 1 of 2 and changes nothing; the
 * rotation's auditor plans the second, sends it, and the cut is gone. An auditor whose turn it is not sends nothing.
 */
async function billingReplacementScenario(world: ModulesWorld): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [first] = auditors as [Auditor]
  const seller = sellers[1]!
  const reportedAt = await writeAudits(world, first, 'fault-1', [await billedAudit(first, seller, true)])
  submit(world, first)
  await warpTo(provider, reportedAt + CONFIRMATION_SECONDS + 60)
  const second = await confirmerOf(world, auditors, seller, EPOCH, 'billing')
  await writeAudits(world, second, 'fault-2', [await billedAudit(second, seller, true)])
  submit(world, second)
  assert.deepEqual(await multipliersOf(world, seller.agentId), [9_000, 9_000, true])

  const epoch = EPOCH + 1n
  await enterEpoch(world, epoch, 3_600)
  await writeAudits(world, first, 'clean-1', [await billedAudit(first, seller)], epoch)
  assert.match(submit(world, first).output, new RegExp(`agent ${seller.agentId}: CLEAN 1/2`))
  const billingVerdict = async () => Number((await suite.billing!.serviceStatus(seller.agentId, serviceHash(MODEL))).verdict)
  assert.equal(await billingVerdict(), BILLING_VERDICT.FAULT, 'one CLEAN does not clear a live FAULT')

  const planned = async (auditor: Auditor) => {
    const config = await loadConfig(auditor.configPath)
    const targets = await loadRunConfirmations({
      config, dataDir: auditor.dataDir, models: [MODEL], now: await chainTime(provider),
      epochWindow: { epoch: epoch.toString(), startedAt: epochStart(epoch), endsAt: epochStart(epoch + 1n), source: 'onchain' },
    })
    return targets.get(MODEL)?.get(String(seller.agentId))?.waiting
  }
  const asked = await confirmerOf(world, auditors, seller, epoch, 'billing')
  const other = auditors.find((auditor) => auditor !== first && auditor !== asked)!
  assert.notEqual(asked, first)
  assert.deepEqual(await planned(asked), [{ verdict: 'SAME', reports: 1, required: 2 }], 'the planner gives it the seller')
  for (const auditor of [first, other]) assert.equal(await planned(auditor), undefined, 'nobody else pays for it')

  const reports = async () => (await eventsOf(world, BILLING_MODEL_AUDITED, suite.addresses.billingAudits)).length
  const before = await reports()
  await writeAudits(world, other, 'clean-other', [await billedAudit(other, seller)], epoch)
  submit(world, other)
  assert.equal(await reports(), before, 'not its turn')
  await writeAudits(world, asked, 'clean-2', [await billedAudit(asked, seller)], epoch)
  submit(world, asked)
  assert.equal(await billingVerdict(), BILLING_VERDICT.CLEAN)
  assert.deepEqual(await multipliersOf(world, seller.agentId), [10_200, 10_200, false], 'the cut is gone; the +2% is its model SAME')
  const { sellerPoints, buyerPoints } = await suite.registry.points(seller.wallet.address, 1_000_000n, 1_000_000n)
  assert.deepEqual([sellerPoints, buyerPoints], [1_020_000n, 1_020_000n], 'settlements carry it')
  submit(world, other)
  assert.equal(await reports(), before + 1, 'never a third')
}

/** One operator's two keys flag the same seller: one billing vote. Another operator's FAULT is the second. */
async function billingSharedPayoutScenario(world: ModulesWorld): Promise<void> {
  const { suite, sellers, auditors, provider, contracts } = world
  const [first, sibling, other] = auditors as [Auditor, Auditor, Auditor]
  const overbilling = sellers[1]!
  const cold = testWallet().address
  for (const auditor of [first, sibling]) await owned(world, 'auditorRegistry', 'setAuditorPayout', auditor.wallet.address, cold)
  const epoch = EPOCH + 1n
  await enterEpoch(world, epoch, 3_600)
  for (const auditor of [first, sibling]) assert.equal(await suite.auditorRegistry.payoutOfAt(auditor.wallet.address, epoch), cold)
  const audits = () => eventsOf(world, BILLING_MODEL_AUDITED, suite.addresses.billingAudits)
  const reports = async () => (await suite.billing!.queryServiceBillingAudits({ agentId: overbilling.agentId }, world.deployBlock))
    .map((event) => [event.auditor, event.reporter, event.reports, event.required])
  const verdict = async () => Number((await suite.billing!.serviceStatus(overbilling.agentId, serviceHash(MODEL))).verdict)

  const reportedAt = await writeAudits(world, first, 'first', [await billedAudit(first, overbilling, true)], epoch)
  submit(world, first)
  assert.deepEqual(await reports(), [[first.wallet.address, cold, 1, 2]])

  // The sibling's own FAULT, an hour later: the CLI finds the operator's report on the chain and sends none.
  await warpTo(provider, reportedAt + CONFIRMATION_SECONDS + 60)
  await writeAudits(world, sibling, 'sibling', [await billedAudit(sibling, overbilling, true)], epoch)
  const again = submit(world, sibling)
  assert.match(again.output, new RegExp(`agent ${overbilling.agentId}: FAULT 1/2`), 'the shared vote still waits for another auditor')
  assert.equal((await audits()).length, 1, again.output)
  // Sent past the CLI, the contract counts the sibling's report as the same voter.
  const branch = await snapshot(provider)
  await send((contracts.billing.connect(sibling.wallet) as Contract).getFunction('submitBillingAudit')(
    epoch, modelHash(MODEL), keccak256(toUtf8Bytes('sibling evidence')), 'ipfs://bafysiblingevidence',
    [[overbilling.agentId, serviceHash(MODEL), BILLING_VERDICT.FAULT, INPUT_OVERBILL]]), provider)
  assert.deepEqual((await reports()).at(-1), [sibling.wallet.address, cold, 1, 2], 'still one vote')
  assert.notEqual(await verdict(), BILLING_VERDICT.FAULT)
  await revert(provider, branch)

  assert.equal(await confirmerOf(world, auditors, overbilling, epoch, 'billing'), other, 'the confirmer is another operator')
  await writeAudits(world, other, 'other', [await billedAudit(other, overbilling, true)], epoch)
  submit(world, other)
  assert.equal(await verdict(), BILLING_VERDICT.FAULT, 'another operator confirms it')
  // The pool is shared with KBF V2, so the billing audits' own credits are read from their events.
  const billingCredits = (await eventsOf(world, CREDITS_RECORDED, suite.addresses.verificationRewards))
    .filter((event) => event.args['audit'] === suite.addresses.billingAudits)
    .map((event) => [event.args['recipient'], event.args['credited']])
  assert.deepEqual(billingCredits, [[cold, 1n], [other.wallet.address, 1n]], 'one billing credit per payout address')
}

/** KBF V2 and the billing audits credit one pool: the auditor's credits from both are one claim, to its payout address. */
async function billingRewardsScenario(world: ModulesWorld): Promise<void> {
  const { suite, sellers, auditors, contracts } = world
  const [auditor, second] = auditors as [Auditor, Auditor]
  const cold = testWallet().address
  await owned(world, 'auditorRegistry', 'setAuditorPayout', auditor.wallet.address, cold)
  const epoch = EPOCH + 1n
  await enterEpoch(world, epoch, 3_600)
  for (const [index, entry] of [auditor, second].entries()) {
    await writeAudits(world, entry, entry.name, [await billedAudit(entry, sellers[index]!)], epoch)
    submit(world, entry)
  }
  const credited = (await eventsOf(world, CREDITS_RECORDED, suite.addresses.verificationRewards))
    .filter((event) => event.args['recipient'] === cold && (event.args['credited'] as bigint) > 0n)
    .map((event) => event.args['audit'])
  assert.deepEqual(credited, [suite.addresses.kbfAuditsV2, suite.addresses.billingAudits], 'both audits credit the payout address')
  await enterEpoch(world, epoch + 1n, 60)
  const { reward } = await suite.rewards.pendingAuditorReward(cold, epoch)
  // An auditor gets at most 20% of the epoch, whichever audits earned its credits.
  assert.equal(reward, BUDGET / 5n)
  const claim = () => {
    const result = runCli(world, auditor, ['rewards', '--epochs', String(epoch), '--claim', '--yes'])
    assert.equal(result.status, 0, result.output)
    return result.output
  }
  assert.match(claim(), new RegExp(`claimed epoch ${epoch} for ${cold}`))
  const minted = async (address: string) => await contracts.gate.getFunction('minted')(address) as bigint
  assert.deepEqual([await minted(cold), await minted(auditor.wallet.address)], [reward, 0n], 'paid to the payout address')
  assert.match(claim(), /nothing claimable/)
}

// ═══════════════════════════════════════════════════════════════════
//                        HELPERS
// ═══════════════════════════════════════════════════════════════════

/**
 * `auditor`'s audit of a seller whose questions match: its signed bills are honest, so both billing tests pass, or count
 * more input than its prompts hold.
 */
async function billedAudit(auditor: Auditor, seller: World['sellers'][number], overbills = false): Promise<FixtureAudit> {
  const audit: FixtureAudit = {
    agentId: String(seller.agentId), seller: seller.wallet, model: MODEL, service: MODEL, reference: referenceFixture(MODEL, 20),
    ...(overbills ? { verdict: 'DIFF', questionsVerdict: 'SAME' } : { verdict: 'SAME' }),
  }
  audit.billing = await signedBilling({
    audit, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', ...(overbills ? { inflateInput: 1_500, inflateFrom: 2 } : {}) },
  })
  if (!overbills) audit.inputOverhead = await signedInputOverhead({ audit, auditor: auditor.wallet, overhead: 0 })
  return audit
}

/** Writes a completed run of questions alone that ends at the chain's time, and returns that time. */
async function writeRun(
  world: World, auditor: Auditor, runId: string, verdicts: Partial<Record<'SAME' | 'DIFF', World['sellers']>>, epoch = EPOCH,
): Promise<number> {
  const reference = referenceFixture(MODEL, 20)
  const audits = (['SAME', 'DIFF'] as const).flatMap((verdict) => (verdicts[verdict] ?? []).map((seller): FixtureAudit => ({
    agentId: String(seller.agentId), seller: seller.wallet, model: MODEL, service: MODEL, verdict, reference,
  })))
  return writeAudits(world, auditor, runId, audits, epoch)
}

/** Writes a completed run of `audits` that ends at the chain's time, and returns that time. */
async function writeAudits(world: World, auditor: Auditor, runId: string, audits: FixtureAudit[], epoch = EPOCH): Promise<number> {
  const at = await chainTime(world.provider)
  await writeSignedAuditRun({
    evidenceDir: auditor.evidenceDir, banksDir: auditor.banksDir, runId, epoch: epoch.toString(), auditor: auditor.wallet, audits,
    completedAt: new Date(at * 1_000).toISOString(),
  })
  return at
}

/** Whose turn it is to confirm the waiting report on `seller`, as `verifier run` and `verifier submit` read it from the chain. */
async function confirmerOf(world: World, auditors: readonly Auditor[], seller: World['sellers'][number], epoch = EPOCH, audit: 'KBF V2' | 'billing' = 'KBF V2'): Promise<Auditor> {
  const source = audit === 'billing' ? v2BillingSource(world.suite, epoch)! : v2ReportSource(world.suite, epoch)
  const { pending } = await readModuleReports(source, {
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

function runCli(world: World, auditor: Auditor, args: string[]): CommandResult {
  const result = spawnSync(process.execPath, [
    '--import', world.ipfs.importPath, cliEntry, '--data-dir', auditor.dataDir, '--config', auditor.configPath,
    'verifier', ...args, '--rpc-url', world.rpcUrl,
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, HOME: world.cliHome, FORCE_COLOR: '0', NO_COLOR: '1', ...world.ipfs.env },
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
  appendFileSync(logPath, JSON.stringify({ model: metadata.model, evidenceHash: metadata.evidenceHash, files: files.map((file) => file.name) }) + '\\n')
  // A CIDv1 in base32 (b, then a to z and 2 to 7), one per evidence hash: each hex digit becomes a letter.
  const cid = 'bafy' + String(metadata.evidenceHash).slice(2).toLowerCase().replace(/[0-9a-f]/g, (digit) => 'abcdefghijklmnop'[parseInt(digit, 16)])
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
