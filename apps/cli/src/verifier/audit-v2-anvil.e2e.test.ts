import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'
import {
  Contract, Interface, JsonRpcProvider, Wallet, getAddress, getCreateAddress, hexlify, randomBytes,
  type Log, type TransactionResponse,
} from 'ethers'
import {
  AUDITOR_ROLE, BILLING_CHECK, BILLING_SEVERITY, VerificationV2Suite, computeChannelId, computeMetadataHash, encodeMetadata,
  getServiceMetadataId, makeChannelsDomain, makeDepositsDomain, serviceHash, signReserveAuth, signSetOperator, signSpendingAuth,
  type SpendingAuthMetadata, type VerificationV2Addresses,
} from '@antseed/node/payments'
import {
  FIXTURE_CONFIG, peerIdOf, referenceFixture, signedBilling, signedInputOverhead, writeSignedAuditRun, type FixtureAudit,
} from './model-audit-fixtures.test-support.js'
import type { MockSellerBehaviour } from './methods/billing/billing.test-support.js'
import { capturedOffersPath, type CapturedOffersFileV1 } from './methods/excessive-price/excessive-price.js'
import { dutyOrder } from './publish/duty.js'

/**
 * The V2 verification contracts (M005) end to end on a local Anvil: the full local stack (`e2e/testbench`'s deploy,
 * staked sellers in their pools, the recognized-usage accounting), M005 on top of it and the V2 points policy wired in
 * its place. Auditors run the real CLI (`antseed verifier ...`) on fixture runs; every scenario starts from the same
 * snapshot. Opt-in: ANTSEED_RUN_VERIFIER_ANVIL_E2E=1, with anvil and forge on the PATH. Run it alone (`AGENTS.md`).
 */

const RUN_ANVIL_E2E = process.env['ANTSEED_RUN_VERIFIER_ANVIL_E2E'] === '1'
const compiledTestDirectory = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(compiledTestDirectory, '../../../..')
const contractsDirectory = join(repoRoot, 'packages', 'contracts')
const cliEntry = join(repoRoot, 'apps', 'cli', 'dist', 'cli', 'index.js')

const MODEL = 'model-a'
const OTHER_MODEL = 'model-z'
const GRACE_SECONDS = 3_600
/** KBF | STATE_WITNESS | TEE_ATTESTATION | BILLING: every auditor sends every audit. */
const AUDITOR_ROLES = AUDITOR_ROLE.KBF | AUDITOR_ROLE.STATE_WITNESS | AUDITOR_ROLE.TEE_ATTESTATION | AUDITOR_ROLE.BILLING
const BILLING_FAULT = 2
const BILLING_CLEAN = 1
const BILLING_UNDETERMINED = 3
const MODEL_SAME = 1
const MODEL_DIFF = 2
const HONEST: MockSellerBehaviour = { protocols: ['anthropic-messages'], cache: 'exact' }

const randomWallet = (): Wallet => new Wallet(Wallet.createRandom().privateKey)

interface LocalDeployLib {
  LOCAL_DEPLOYER: string
  LOCAL_DEPLOYER_KEY: string
  MAINNET_ANTS_TOKEN: string
  localGenesisTimestamp(layout: string, nowMs?: number): number | null
  deployLocalStack(input: Record<string, unknown>): Promise<{ contracts: Record<string, string> }>
}
interface ChainLib {
  ANVIL_FEE_ARGS: readonly string[]
  prepareLocalChain(input: Record<string, unknown>): Promise<{ chain: Record<string, string>; sellers: Array<{ id: string; address: string; agentId: string }> }>
}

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

interface Settled {
  /** False when the accounting recorded nothing: zero seller and buyer points emit no accrual. */
  accrued: boolean
  /** The USDC the channel settled. */
  settled: bigint
  rawPoints: bigint
  sellerPoints: bigint
  buyerPoints: bigint
  epoch: bigint
}

/** Everything the scenarios share: the chain, its contracts and the actors. */
interface World {
  directory: string
  rpcUrl: string
  provider: JsonRpcProvider
  deployer: Wallet
  chain: Record<string, string>
  addresses: VerificationV2Addresses
  suite: VerificationV2Suite
  sellers: Array<{ wallet: Wallet; agentId: bigint }>
  /** This scenario's auditors (`makeAuditors`). */
  auditors: Auditor[]
  auditorWallets: Wallet[]
  crypto: Record<string, unknown>
  cliHome: string
  ipfs: { importPath: string; env: Record<string, string> }
  v2DeployBlock: number
}

test('V2 verification end to end: KBF V2, billing bits 0..4, grace, captive base, TEE, duties and rewards', {
  skip: !RUN_ANVIL_E2E,
  timeout: 1_800_000,
}, async (t) => {
  requireCommand('anvil')
  requireCommand('forge')
  const directory = await mkdtemp(join(tmpdir(), 'antseed-verifier-v2-e2e-'))
  const local = await import(pathToFileURL(join(repoRoot, 'e2e', 'testbench', 'lib', 'local-deploy.mjs')).href) as LocalDeployLib
  const chainLib = await import(pathToFileURL(join(repoRoot, 'e2e', 'testbench', 'lib', 'chain.mjs')).href) as ChainLib
  const port = await availablePort()
  const rpcUrl = `http://127.0.0.1:${port}`
  const anvilHome = join(directory, 'anvil-home')
  await mkdir(anvilHome, { recursive: true })
  const anvil = spawn('anvil', [
    '--host', '127.0.0.1', '--port', String(port), '--silent', '--chain-id', '31337',
    '--timestamp', String(local.localGenesisTimestamp('full')), ...chainLib.ANVIL_FEE_ARGS,
  ], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: anvilHome } })
  const provider = new JsonRpcProvider(rpcUrl, 31337, { cacheTimeout: -1, batchMaxCount: 1, staticNetwork: true })
  provider.pollingInterval = 50
  try {
    await waitForRpcReady(rpcUrl, anvil)
    const world = await setUpWorld({ directory, rpcUrl, provider, local, chainLib })
    let base = await snapshot(provider)
    let count = 0
    const scenario = async (name: string, body: (t: TestContext) => Promise<void>) => {
      count += 1
      const tag = `scenario-${count}`
      await t.test(name, async (inner) => {
        await revert(provider, base)
        base = await snapshot(provider)
        // Each scenario's auditors start with no runs and no ledgers.
        world.auditors = await makeAuditors(world, tag)
        await body(inner)
      })
    }

    await scenario('KBF V2 takes the model verdicts and billing the billing bits 0..3, from one evidence document', async () => {
      await kbfAndBillingScenario(world)
    })
    await scenario('the excessive-price bit is only observed, then two auditors make it a CRITICAL fault: no incentives', async () => {
      await excessivePriceScenario(world)
    })
    await scenario('billing about the last epoch lands during its grace window and is refused after it', async () => {
      await graceScenario(world)
    })
    await scenario('captive-base audits: one transaction for a few buyers, staged chunks for seventy', async () => {
      await captiveScenario(world)
    })
    await scenario('TEE attestations: NODE confirmed by two auditors, lost on an owner transfer, revoked by NONE', async () => {
      await teeScenario(world)
    })
    await scenario('permissionless duties go round three auditors: the primary first, number two from its turn on', async () => {
      await dutiesScenario(world)
    })
    await scenario('rewards: credits from audits, claimed in a batch to the payout address, the remainder settled once', async () => {
      await rewardsScenario(world)
    })
  } finally {
    provider.destroy()
    await stopProcess(anvil)
    if (process.env['ANTSEED_KEEP_E2E_DIR'] !== '1') await rm(directory, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════
//                        SET-UP
// ═══════════════════════════════════════════════════════════════════

async function setUpWorld(input: {
  directory: string
  rpcUrl: string
  provider: JsonRpcProvider
  local: LocalDeployLib
  chainLib: ChainLib
}): Promise<World> {
  const { directory, rpcUrl, provider, local, chainLib } = input
  const toolHome = userInfo().homedir
  const deployed = await local.deployLocalStack({
    repo: repoRoot, rpcUrl, layout: 'full', logPath: join(directory, 'forge.log'), broadcastDir: join(directory, 'broadcast'), toolHome,
  })
  const sdk = await import(pathToFileURL(join(repoRoot, 'packages', 'node', 'dist', 'index.js')).href)
  const sellerWallets = Array.from({ length: 6 }, () => randomWallet())
  const buyerWallet = randomWallet()
  const prepared = await chainLib.prepareLocalChain({
    rpcUrl, sdk, layout: 'full', depositMicros: 5_000_000n,
    sellers: sellerWallets.map((wallet, index) => ({ id: `s${index + 1}`, identity: { wallet } })),
    buyer: { wallet: buyerWallet },
  })
  const chain = { ...deployed.contracts, ...prepared.chain }
  const deployer = new Wallet(local.LOCAL_DEPLOYER_KEY, provider)
  const sellers = prepared.sellers.map((seller, index) => ({ wallet: sellerWallets[index]!.connect(provider), agentId: BigInt(seller.agentId) }))
  // A fresh epoch with room before its end, an hour in: every scenario runs from here.
  const gate = new Contract(chain['emissionsGateAddress']!, ['function currentEpoch() view returns (uint256)', 'function genesis() view returns (uint256)', 'function epochDuration() view returns (uint256)'], provider)
  const [genesis, duration, current] = await Promise.all([gate.getFunction('genesis')(), gate.getFunction('epochDuration')(), gate.getFunction('currentEpoch')()]) as bigint[]
  await warpTo(provider, Number(genesis! + (current! + 1n) * duration!) + 3_600)

  const auditorWallets = [randomWallet(), randomWallet(), randomWallet()]
  for (const wallet of auditorWallets) await provider.send('anvil_setBalance', [wallet.address, '0x56BC75E2D63100000'])
  const epoch = await gate.getFunction('currentEpoch')() as bigint
  const nonce = await provider.getTransactionCount(deployer.address, 'latest')
  const v2DeployBlock = await provider.getBlockNumber()
  runForge(['script', 'script/migrations/M005VerificationModules/Deploy.s.sol'], rpcUrl, local.LOCAL_DEPLOYER_KEY, directory, toolHome, {
    EXPECTED_CHAIN_ID: '31337',
    ANTSEED_REGISTRY: chain['registryContractAddress']!,
    EXPECTED_IDENTITY_REGISTRY: chain['identityRegistryAddress']!,
    SELLER_POOLS: chain['sellerPoolsAddress']!,
    USAGE_ACCOUNTING: chain['usageAccountingAddress']!,
    POINTS_POLICY_REGISTRY: chain['pointsPolicyRegistryAddress']!,
    VERIFICATION_OWNER: deployer.address,
    VERIFICATION_V2_DEPLOYMENT_NONCE: String(nonce),
    V2_AUDITORS: auditorWallets.map((wallet) => wallet.address).join(','),
    V2_AUDITOR_ROLE_MASK: String(AUDITOR_ROLES),
    V2_REWARDS_START_EPOCH: String(epoch),
    VERIFICATION_REGISTRY_GRACE_SECONDS: String(GRACE_SECONDS),
    VERIFICATION_REGISTRY_CLAIM_DELAY_EPOCHS: '0',
    VERIFICATION_REWARDS_GRACE_SECONDS: String(GRACE_SECONDS),
    VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS: '0',
  })
  const at = (offset: number) => getCreateAddress({ from: deployer.address, nonce: nonce + offset })
  const addresses: VerificationV2Addresses = {
    auditorRegistry: at(0), verificationRegistry: at(1), verificationRewards: at(2), epochBoundaries: at(3),
    verificationPointsPolicyV2: at(4), kbfAuditsV2: at(5), billingAudits: at(6), captiveBaseAudits: at(7), teeAttestationAudits: at(8),
  }
  runForge(['script', 'script/DeployLocalFull.s.sol', '--sig', 'wireVerificationV2()'], rpcUrl, local.LOCAL_DEPLOYER_KEY, directory, toolHome, {
    EMISSIONS_GATE: chain['emissionsGateAddress']!,
    POINTS_POLICY_REGISTRY: chain['pointsPolicyRegistryAddress']!,
    VERIFICATION_REWARDS: addresses.verificationRewards,
    VERIFICATION_POINTS_POLICY_V2: addresses.verificationPointsPolicyV2,
    VERIFICATION_POINTS_POLICY: chain['verificationPointsPolicy']!,
  })
  const suite = new VerificationV2Suite({ rpcUrl, evmChainId: 31337, addresses, fallbackRpcUrls: [] } as ConstructorParameters<typeof VerificationV2Suite>[0])
  await suite.assertWiring()

  const cliHome = join(directory, 'cli-home')
  await mkdir(cliHome, { recursive: true })
  const ipfsLog = join(directory, 'pinata-uploads.jsonl')
  const importPath = join(directory, 'mock-ipfs.mjs')
  await writeMockPinataPreload(importPath, ipfsLog, join(directory, 'ipfs-store'))
  const crypto = {
    chainId: 'base-local',
    rpcUrl,
    ...Object.fromEntries(Object.entries(addresses).map(([key, address]) => [`${key}Address`, address])),
    verificationV2DeployBlock: v2DeployBlock,
  }
  // The claim configurations M005 set count from the next epoch on: the scenarios run there, an hour in.
  await warpTo(provider, Number(await suite.registry.epochStartTime(epoch + 1n)) + 3_600)
  const world: World = {
    directory, rpcUrl, provider, deployer, chain, addresses, suite, sellers, auditors: [], auditorWallets: auditorWallets.map((wallet) => wallet.connect(provider)), crypto, cliHome,
    ipfs: { importPath, env: { PINATA_JWT: 'test-pinata-jwt' } }, v2DeployBlock,
  }
  return world
}

/** The three auditors' data dirs under `tag`: identity, config, and empty evidence and banks. */
async function makeAuditors(world: World, tag: string): Promise<Auditor[]> {
  const auditors: Auditor[] = []
  for (const [index, wallet] of world.auditorWallets.entries()) {
    const name = `auditor-${index + 1}`
    const dataDir = join(world.directory, tag, name)
    const evidenceDir = join(dataDir, 'verifier', 'evidence')
    const banksDir = join(dataDir, 'verifier', 'banks')
    const configPath = join(dataDir, 'config.json')
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'identity.key'), `${wallet.privateKey.slice(2)}\n`, { mode: 0o600 })
    await writeFile(configPath, JSON.stringify({
      payments: { preferredMethod: 'crypto', crypto: world.crypto },
      verifier: { evidenceDir, banksDir, auditor: wallet.address, testModels: [MODEL], ...FIXTURE_CONFIG },
    }))
    auditors.push({ name, wallet, dataDir, configPath, evidenceDir, banksDir })
  }
  return auditors
}

// ═══════════════════════════════════════════════════════════════════
//                        SCENARIOS
// ═══════════════════════════════════════════════════════════════════

/**
 * One run per auditor over six sellers of one model. The questions pass for all but the sixth; the billing tests flag
 * input (bit 0), output (bit 1) and an impossible cache read (bit 2), and one seller is paid above its usage (bit 3,
 * observed). The model verdicts go to KBF V2 only (a billing flag is never a KBF DIFF), the billing bits to the billing
 * audits only, from the same evidence hash. A second auditor confirms; a settlement then carries the multipliers.
 */
async function kbfAndBillingScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  const [a1, a2] = auditors as [Auditor, Auditor]
  const epoch = await suite.registry.currentEpoch()
  const reference = referenceFixture(MODEL, 20)
  const plan = (auditor: Auditor) => billingPlan(sellers, reference, auditor)

  const firstAt = await chainTime(world.provider)
  await writeRun(a1, `v2-first-${epoch}`, epoch, await plan(a1), firstAt)
  const first = runCli(world, a1, ['submit', '--yes', '--skip-version-check'])
  assert.equal(first.status, 0, first.output)
  assert.match(first.output, /KBF V2: /)
  assert.match(first.output, /billing/i)

  const kbfAudit = await lastEvent(world, world.addresses.kbfAuditsV2, 'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)')
  const billingAudit = await lastEvent(world, world.addresses.billingAudits, 'event BillingModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)')
  assert.equal(kbfAudit.args['auditor'], a1.wallet.address)
  assert.equal(billingAudit.args['auditor'], a1.wallet.address)
  assert.equal(kbfAudit.args['evidenceHash'], billingAudit.args['evidenceHash'], 'one evidence document carries both audits')
  assert.equal(kbfAudit.args['resultCount'], 6n)
  assert.equal(billingAudit.args['epoch'], epoch)

  // A re-run sends nothing: both ledgers already hold the audit.
  const again = runCli(world, a1, ['submit', '--yes', '--skip-version-check'])
  assert.equal(again.status, 0, again.output)
  assert.equal((await eventsOf(world, world.addresses.kbfAuditsV2, 'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)')).length, 1)

  // The second auditor confirms an hour later, from its own run.
  await warpTo(world.provider, firstAt + 3_700)
  await writeRun(a2, `v2-second-${epoch}`, epoch, await plan(a2), firstAt + 3_660)
  const second = runCli(world, a2, ['submit', '--yes', '--skip-version-check'])
  assert.equal(second.status, 0, second.output)

  const svc = serviceHash(MODEL)
  const billing = await Promise.all(sellers.map((seller) => suite.billing.serviceStatus(seller.agentId, svc)))
  const model = await Promise.all(sellers.map((seller) => suite.kbf.liveModelVerdict(seller.agentId, svc)))
  assert.deepEqual(model.map(Number), [MODEL_SAME, MODEL_SAME, MODEL_SAME, MODEL_SAME, MODEL_SAME, MODEL_DIFF], 'billing flags never make a KBF DIFF')
  assert.deepEqual(billing.map((status) => [Number(status.verdict), Number(status.faultFlags)]), [
    [BILLING_CLEAN, 0],
    [BILLING_FAULT, 1 << BILLING_CHECK.INPUT_OVERBILL],
    [BILLING_FAULT, 1 << BILLING_CHECK.OUTPUT_OVERBILL],
    [BILLING_FAULT, 1 << BILLING_CHECK.IMPOSSIBLE_CACHE],
    [BILLING_CLEAN, 0],
    [BILLING_CLEAN, 0],
  ])
  assert.equal(Number(billing[4]!.observedFlags), 1 << BILLING_CHECK.CLAIM_OVERCHARGE, 'paid above usage is observed only')

  // The claim of a seller with one MINOR fault (1,000 bps per fault squared) is cut to 90%; an honest one keeps it all.
  assert.equal(Number(await suite.registry.agentClaimBps(sellers[1]!.agentId, epoch)), 9_000)
  assert.equal(Number(await suite.registry.agentClaimBps(sellers[0]!.agentId, epoch)), 10_000)

  // Settlements carry the live multipliers into the points: an honest seller's, and a faulted one's below its raw points.
  const honest = await settleUsage(world, randomWallet(), sellers[0]!.wallet, 400_000n, [MODEL])
  const faulted = await settleUsage(world, randomWallet(), sellers[1]!.wallet, 400_000n, [MODEL])
  const { sellerBps: honestSeller } = await suite.registry.settlementMultipliers(sellers[0]!.agentId)
  const { sellerBps: faultedSeller, buyerBps: faultedBuyer } = await suite.registry.settlementMultipliers(sellers[1]!.agentId)
  assert.ok(honest.accrued && faulted.accrued)
  assert.ok(Number(honestSeller) >= 10_000)
  assert.equal(Number(faultedSeller), 9_000)
  assert.equal(Number(faultedBuyer), 9_000)
  assert.equal(honest.sellerPoints, honest.rawPoints * BigInt(honestSeller) / 10_000n)
  assert.equal(faulted.sellerPoints, faulted.rawPoints * 9_000n / 10_000n)
  assert.equal(faulted.buyerPoints, faulted.rawPoints * 9_000n / 10_000n)
}

/**
 * The model was more than 10% of last epoch's settled volume. A seller that the audit skipped for its price, at ten
 * times the reference, is a price-only billing row: observed while bit 4 is OBSERVE (M005's default), then a CRITICAL
 * FAULT from two auditors once the owner promotes it, which takes every incentive and sets the fault flag.
 */
async function excessivePriceScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, deployer } = world
  const [a1, a2, a3] = auditors as [Auditor, Auditor, Auditor]
  // Last epoch: the model is most of the settled volume.
  await settleUsage(world, randomWallet(), sellers[0]!.wallet, 900_000n, [MODEL])
  await settleUsage(world, randomWallet(), sellers[2]!.wallet, 100_000n, [OTHER_MODEL])
  const previous = await suite.registry.currentEpoch()
  await warpTo(world.provider, Number(await suite.registry.epochStartTime(previous + 1n)) + 2 * GRACE_SECONDS)
  const epoch = await suite.registry.currentEpoch()
  assert.equal(epoch, previous + 1n)
  assert.equal(Number(await suite.billing.checkSeverity(BILLING_CHECK.EXCESSIVE_PRICE)), BILLING_SEVERITY.OBSERVE)

  const reference = referenceFixture(MODEL, 20)
  const priced = sellers[1]!
  const run = async (auditor: Auditor, runId: string, at: number) => {
    const carrier: FixtureAudit = { agentId: String(sellers[0]!.agentId), seller: sellers[0]!.wallet, model: MODEL, service: MODEL, verdict: 'SAME', reference }
    carrier.billing = await signedBilling({ audit: carrier, behaviour: HONEST })
    carrier.inputOverhead = await signedInputOverhead({ audit: carrier, auditor: auditor.wallet, overhead: 0 })
    await writeRun(auditor, runId, epoch, [carrier], at)
    await writeOffers(auditor, runId, epoch, priced, at)
  }
  const now = await chainTime(world.provider)
  await run(a1, `v2-price-observe-${epoch}`, now)
  const observed = runCli(world, a1, ['submit', '--yes', '--skip-version-check'])
  assert.equal(observed.status, 0, observed.output)
  assert.match(observed.output, /Excessive-price check: 1 offer\(s\) judged, 1 flagged/)
  const svc = serviceHash(MODEL)
  const watched = await eventsOf(world, world.addresses.billingAudits, 'event BillingCheckObserved(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint16 observedFlags)')
  assert.deepEqual(watched.map((event) => [event.args['agentId'], Number(event.args['observedFlags'])]), [[priced.agentId, 1 << BILLING_CHECK.EXCESSIVE_PRICE]])
  const reported = await suite.billing.reportOf(await suite.billing.reportKey(epoch, priced.agentId, svc, modelHashOf(MODEL), await suite.billing.reportRoundAt(epoch, priced.agentId, svc)), a1.wallet.address)
  assert.equal(Number(reported.verdict), BILLING_UNDETERMINED)
  assert.equal((await suite.registry.agentMultipliers(priced.agentId)).anyFault, false)

  // The owner promotes the check; two other auditors report it.
  await send(new Contract(world.addresses.billingAudits, ['function setCheckSeverity(uint8 checkBit, uint8 severity)'], deployer).getFunction('setCheckSeverity')(BILLING_CHECK.EXCESSIVE_PRICE, BILLING_SEVERITY.CRITICAL), world.provider)
  for (const [index, auditor] of [a2, a3].entries()) {
    await run(auditor, `v2-price-critical-${index}-${epoch}`, now)
    const result = runCli(world, auditor, ['submit', '--yes', '--skip-version-check'])
    assert.equal(result.status, 0, result.output)
  }
  const status = await suite.billing.serviceStatus(priced.agentId, svc)
  assert.equal(Number(status.verdict), BILLING_FAULT)
  assert.equal(Number(status.faultFlags), 1 << BILLING_CHECK.EXCESSIVE_PRICE)
  assert.equal(Number(status.severity), BILLING_SEVERITY.CRITICAL)
  const multipliers = await suite.registry.agentMultipliers(priced.agentId)
  assert.deepEqual([Number(multipliers.sellerBps), Number(multipliers.buyerBps), multipliers.anyFault], [0, 0, true])
  assert.equal(Number(await suite.registry.agentClaimBps(priced.agentId, epoch)), 0)
  // A settlement with the seller still pays it, but earns neither side any points: nothing is accrued.
  const usage = new Contract(world.chain['usageAccountingAddress']!, [
    'function buyerEpochUsage(uint256 epoch, address buyer) external view returns (tuple(uint256 points, uint256 weightedPoints))',
    'function agentEpochUsage(uint256 epoch, uint256 agentId) external view returns (tuple(uint256 points, uint256 weightedPoints))',
  ], world.provider)
  const agentBefore = (await usage.getFunction('agentEpochUsage')(epoch, priced.agentId)).points as bigint
  const buyer = randomWallet()
  const settled = await settleUsage(world, buyer, priced.wallet, 300_000n, [MODEL])
  assert.equal(settled.settled, 300_000n)
  assert.equal(settled.accrued, false, 'zero seller and buyer points accrue nothing')
  assert.equal((await usage.getFunction('buyerEpochUsage')(epoch, buyer.address)).points, 0n)
  assert.equal((await usage.getFunction('agentEpochUsage')(epoch, priced.agentId)).points, agentBefore)
}

/** An auditor's run of the last epoch goes to the billing audits during the grace window only, and never to KBF V2. */
async function graceScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  const [a1, a2] = auditors as [Auditor, Auditor]
  const epoch = await suite.registry.currentEpoch()
  const reference = referenceFixture(MODEL, 20)
  const now = await chainTime(world.provider)
  for (const auditor of [a1, a2]) {
    const audit: FixtureAudit = { agentId: String(sellers[1]!.agentId), seller: sellers[1]!.wallet, model: MODEL, service: MODEL, verdict: 'DIFF', reference }
    audit.billing = await signedBilling({ audit, behaviour: { ...HONEST, inflateInput: 1_500, inflateFrom: 2 } })
    await writeRun(auditor, `v2-grace-${auditor.name}`, epoch, [audit], now)
  }
  const nextStart = Number(await suite.registry.epochStartTime(epoch + 1n))
  await warpTo(world.provider, nextStart + 60)
  assert.equal(await suite.registry.isAuditWindowOpen(epoch), true)
  const inGrace = runCli(world, a1, ['submit', '--yes', '--skip-version-check'])
  assert.equal(inGrace.status, 0, inGrace.output)
  const billing = await eventsOf(world, world.addresses.billingAudits, 'event BillingModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)')
  assert.deepEqual(billing.map((event) => [event.args['auditor'], event.args['epoch']]), [[a1.wallet.address, epoch]])
  assert.equal((await eventsOf(world, world.addresses.kbfAuditsV2, 'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)')).length, 0,
    'KBF V2 takes the current epoch only')

  await warpTo(world.provider, nextStart + GRACE_SECONDS + 60)
  assert.equal(await suite.registry.isAuditWindowOpen(epoch), false)
  const late = runCli(world, a2, ['submit', '--yes', '--skip-version-check'])
  assert.equal(late.status, 0, late.output)
  assert.equal((await eventsOf(world, world.addresses.billingAudits, 'event BillingModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)')).length, 1,
    'after the grace window the last epoch takes no billing audit')
}

/**
 * Two agents whose buyers buy from them alone. The one with two buyers is audited in one transaction; the one with
 * seventy, more than a witness chunk holds, in a staged audit: stage, two chunks and the finalize.
 */
async function captiveScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  await lowerCaptiveThresholds(world)
  const epoch = await suite.registry.currentEpoch()
  const few = sellers[0]!
  const many = sellers[2]!
  for (let i = 0; i < 2; i += 1) await settleUsage(world, randomWallet(), few.wallet, 200_000n, [MODEL])
  for (let i = 0; i < 70; i += 1) await settleUsage(world, randomWallet(), many.wallet, 20_000n, [MODEL])
  await warpTo(world.provider, Number(await suite.registry.epochStartTime(epoch + 1n)) + 60)

  const result = runCli(world, auditors[0]!, ['captive', 'submit', '--epoch', String(epoch), '--force'])
  assert.equal(result.status, 0, result.output)
  const finalized = await eventsOf(world, world.addresses.captiveBaseAudits, 'event CaptiveAuditFinalized(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, (bool captiveHit, uint8 tier, bool beforeClaimable, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch) record, uint256 agentEpochPoints, uint256 captiveEpochPoints, uint256 witnessedEpochPoints, bool recorded)')
  const byAgent = new Map(finalized.map((event) => [event.args['agentId'] as bigint, event]))
  assert.deepEqual([...byAgent.keys()].sort(), [few.agentId, many.agentId].sort())
  for (const agent of [few, many]) {
    const record = await suite.captive.recordAt(epoch, agent.agentId)
    assert.equal(record.captiveHit, true)
    assert.equal(Number(record.tier), 1)
    assert.equal(record.beforeClaimable, true)
  }
  const staged = await eventsOf(world, world.addresses.captiveBaseAudits, 'event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, address stager)')
  const chunks = await eventsOf(world, world.addresses.captiveBaseAudits, 'event WitnessChunkAdded(bytes32 indexed subId, uint256 buyers, address lastBuyer)')
  const txOf = (agentId: bigint) => new Set([
    ...staged.filter((event) => event.args['agentId'] === agentId).map((event) => event.transactionHash),
    ...chunks.filter((event) => event.args['subId'] === byAgent.get(agentId)!.args['subId']).map((event) => event.transactionHash),
    byAgent.get(agentId)!.transactionHash,
  ])
  assert.equal(txOf(few.agentId).size, 1, 'a few buyers: one transaction')
  assert.equal(txOf(many.agentId).size, 4, 'seventy buyers: stage, two chunks, finalize')
  assert.deepEqual(chunks.filter((event) => event.args['subId'] === byAgent.get(many.agentId)!.args['subId']).map((event) => Number(event.args['buyers'])), [64, 6])
  // The penalty lands on the finished epoch's claim.
  assert.equal(Number(await suite.registry.agentClaimBps(many.agentId, epoch)), 5_000)
}

/** NODE from two auditors is confirmed; an owner transfer ends it; two NONE reports revoke another agent's. */
async function teeScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  const [a1, a2] = auditors as [Auditor, Auditor]
  const digest = `0x${'ab'.repeat(32)}`
  const node = join(world.directory, 'tee-node.json')
  const none = join(world.directory, 'tee-none.json')
  await writeFile(node, JSON.stringify({ level: 1, imageDigest: digest, reason: 'node attestation verified' }))
  await writeFile(none, JSON.stringify({ level: 0, imageDigest: null, reason: 'no attestation' }))
  const attest = (auditor: Auditor, agentId: bigint, file: string) => {
    const result = runCli(world, auditor, ['tee', 'attest', '--agent', String(agentId), '--result', file])
    assert.equal(result.status, 0, result.output)
    return result
  }
  const [moved, revoked] = [sellers[3]!, sellers[4]!]
  for (const agent of [moved, revoked]) {
    attest(a1, agent.agentId, node)
    assert.equal(await suite.tee.isTeeVerified(agent.agentId), false, 'one report is below the quorum of two')
    attest(a2, agent.agentId, node)
    assert.equal(await suite.tee.isTeeVerified(agent.agentId), true)
    const latest = await suite.tee.latestAttestation(agent.agentId)
    assert.equal(Number(latest.level), 1)
    assert.equal(latest.owner, agent.wallet.address)
  }
  const { sellerBps: teeSeller } = await suite.registry.settlementMultipliers(moved.agentId)
  assert.ok(Number(teeSeller) > 10_000, 'a live NODE attestation is a seller bonus')

  // The agent changes hands: the attestation was of the old owner.
  await send(new Contract(world.chain['identityRegistryAddress']!, ['function transferAgent(uint256 agentId, address to)'], moved.wallet).getFunction('transferAgent')(moved.agentId, randomWallet().address), world.provider)
  assert.equal(await suite.tee.isTeeVerified(moved.agentId), false)

  attest(a1, revoked.agentId, none)
  attest(a2, revoked.agentId, none)
  assert.equal(await suite.tee.isTeeVerified(revoked.agentId), false)
  const revocations = await eventsOf(world, world.addresses.teeAttestationAudits, 'event TeeAttestationRevoked(uint256 indexed epoch, uint256 indexed agentId, bytes32 evidenceHash)')
  assert.deepEqual(revocations.map((event) => event.args['agentId']), [revoked.agentId])
}

/**
 * The epoch boundary and the last epoch's captive audits, as `verifier duties` runs them for three auditors. Early in
 * the epoch only the primary may act; from its turn on (13 minutes for the boundary, half the captive window) number
 * two acts when the primary did not; number three waits for its own (20 minutes, 75%).
 */
async function dutiesScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  await lowerCaptiveThresholds(world)
  const previous = await suite.registry.currentEpoch()
  for (let i = 0; i < 2; i += 1) await settleUsage(world, randomWallet(), sellers[0]!.wallet, 200_000n, [MODEL])
  const epoch = previous + 1n
  const start = Number(await suite.registry.epochStartTime(epoch))
  const order = dutyOrder(epoch, auditors.map((auditor) => auditor.wallet.address))
  const byAddress = (address: string) => auditors.find((auditor) => auditor.wallet.address === getAddress(address))!
  const [, second, third] = order.map(byAddress) as [Auditor, Auditor, Auditor]

  await warpTo(world.provider, start + 30)
  const early = runCli(world, second, ['duties'])
  assert.equal(early.status, 0, early.output)
  assert.match(early.output, /epoch boundary: .*is primary/)
  assert.equal(await suite.boundaries.epochStartBlock(epoch), 0n)
  assert.equal((await suite.captive.recordAt(previous, sellers[0]!.agentId)).captiveHit, false)

  // Fifteen minutes in: number two's boundary turn (13 minutes) has opened, number three's (20 minutes) has not.
  await warpTo(world.provider, start + 15 * 60)
  const thirdEarly = runCli(world, third, ['duties'])
  assert.equal(thirdEarly.status, 0, thirdEarly.output)
  assert.equal(await suite.boundaries.epochStartBlock(epoch), 0n, 'number three waits for its own turn')
  const boundaryTurn = runCli(world, second, ['duties'])
  assert.equal(boundaryTurn.status, 0, boundaryTurn.output)
  const recorded = await eventsOf(world, world.addresses.epochBoundaries, 'event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder)')
  assert.deepEqual(recorded.map((event) => [event.args['epoch'], event.args['recorder']]), [[epoch, second.wallet.address]], 'number two recorded the boundary')
  assert.equal((await suite.captive.recordAt(previous, sellers[0]!.agentId)).captiveHit, false, 'the captive turn of number two opens at half its window')

  // Half the captive window (the grace hour) has passed: number two's captive turn is open, number three's (75%) not.
  await warpTo(world.provider, start + GRACE_SECONDS / 2 + 60)
  const thirdLater = runCli(world, third, ['duties'])
  assert.equal(thirdLater.status, 0, thirdLater.output)
  assert.equal((await suite.captive.recordAt(previous, sellers[0]!.agentId)).captiveHit, false, 'number three waits for 75%')
  const captiveTurn = runCli(world, second, ['duties'])
  assert.equal(captiveTurn.status, 0, captiveTurn.output)
  assert.equal((await suite.captive.recordAt(previous, sellers[0]!.agentId)).captiveHit, true, 'number two sent the captive audit')
  const after = runCli(world, third, ['duties'])
  assert.equal(after.status, 0, after.output)
  assert.equal((await eventsOf(world, world.addresses.epochBoundaries, 'event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder)')).length, 1, 'done once')
  assert.equal((await eventsOf(world, world.addresses.captiveBaseAudits, 'event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, address stager)')).length, 1, 'audited once')
}

/**
 * Two auditors audit a staked seller's model; one routes its rewards to a payout address from the next epoch on. Once
 * that epoch is claimable, `verifier rewards --claim` claims both audits in one batch, paid to the payout address, and
 * `--settle` sends the epoch's unpaid remainder once.
 */
async function rewardsScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [a1, a2] = auditors as [Auditor, Auditor]
  const payout = randomWallet().address
  await send(new Contract(world.addresses.auditorRegistry, ['function setAuditorPayout(address auditor, address newPayout)'], a1.wallet).getFunction('setAuditorPayout')(a1.wallet.address, payout), provider)
  const startEpoch = await suite.registry.currentEpoch()
  await warpTo(provider, Number(await suite.registry.epochStartTime(startEpoch + 1n)) + 2 * GRACE_SECONDS)
  const epoch = startEpoch + 1n
  assert.equal(getAddress(await suite.auditorRegistry.payoutOfAt(a1.wallet.address, epoch)), getAddress(payout))

  const reference = referenceFixture(MODEL, 20)
  const firstAt = await chainTime(provider)
  for (const [index, auditor] of [a1, a2].entries()) {
    const at = firstAt + index * 3_660
    if (index > 0) await warpTo(provider, at + 40)
    await writeRun(auditor, `v2-rewards-${auditor.name}`, epoch, await billingPlan(sellers.slice(0, 2), reference, auditor), at)
    const result = runCli(world, auditor, ['submit', '--yes', '--skip-version-check'])
    assert.equal(result.status, 0, result.output)
  }
  const credited = await Promise.all([world.addresses.kbfAuditsV2, world.addresses.billingAudits].map((audit) => suite.rewards.recipientCredits(audit, epoch, payout)))
  assert.ok(credited.every((credits) => credits > 0n), `credits to the payout address: ${credited.join(', ')}`)

  await warpTo(provider, Number(await suite.registry.epochStartTime(epoch + 1n)) + GRACE_SECONDS + 60)
  assert.equal(await suite.rewards.isClaimable(epoch), true)
  const pending = await Promise.all([world.addresses.kbfAuditsV2, world.addresses.billingAudits].map((audit) => suite.rewards.pendingAuditorReward(audit, payout, epoch)))
  const due = pending.reduce((sum, entry) => sum + entry.reward, 0n)
  assert.ok(due > 0n, 'the audits earned a share of the epoch')
  const ants = new Contract(world.chain['antsTokenAddress']!, ['function balanceOf(address) view returns (uint256)'], provider)
  const before = await ants.getFunction('balanceOf')(payout) as bigint
  const claim = runCli(world, a1, ['rewards', '--epochs', String(epoch), '--claim', '--yes'])
  assert.equal(claim.status, 0, claim.output)
  assert.equal((await ants.getFunction('balanceOf')(payout) as bigint) - before, due)
  const batches = await eventsOf(world, world.addresses.verificationRewards, 'event AuditorRewardClaimed(address indexed audit, uint256 indexed epoch, address indexed recipient, uint256 credits, uint256 totalCredits, uint256 grossAmount, uint256 claimableAmount, uint256 reserveAmount)')
  assert.equal(batches.length, 2)
  assert.equal(new Set(batches.map((event) => event.transactionHash)).size, 1, 'both audits in one batch transaction')

  // The audited epoch's budget went to the audits whole; the scenario's first epoch had no audit, so all of its budget
  // is the remainder. It is settled once.
  assert.equal(await suite.rewards.pendingEpochRemainder(epoch), 0n)
  const remainder = await suite.rewards.pendingEpochRemainder(startEpoch)
  assert.ok(remainder > 0n, 'an epoch without audits leaves its budget unallocated')
  assert.equal(await suite.rewards.epochRemainderSettled(startEpoch), false)
  const settle = runCli(world, a2, ['rewards', '--epochs', `${startEpoch}-${epoch}`, '--settle', '--force'])
  assert.equal(settle.status, 0, settle.output)
  assert.match(settle.output, new RegExp(`epoch ${epoch} has no remainder to settle`))
  assert.equal(await suite.rewards.epochRemainderSettled(startEpoch), true, settle.output)
  const again = runCli(world, a1, ['rewards', '--epochs', String(startEpoch), '--settle', '--force'])
  assert.equal(again.status, 0, again.output)
  assert.match(again.output, /already settled/)
  const settledEvents = await eventsOf(world, world.addresses.verificationRewards, 'event VerificationRemainderSettled(uint256 indexed epoch, uint256 unallocatedAmount, uint256 burnedAmount, uint256 reserveAmount)')
  assert.deepEqual(settledEvents.map((event) => [event.args['epoch'], event.args['unallocatedAmount']]), [[startEpoch, remainder]])
}

// ═══════════════════════════════════════════════════════════════════
//                        FIXTURES
// ═══════════════════════════════════════════════════════════════════

/**
 * The six sellers' audits for one auditor: honest, input billed above the prompt, output billed above the answers, a
 * cache read past the edits, paid above the signed usage, and a seller whose questions fail. Billing records are made
 * fresh for each auditor; a clean seller's input overhead check passes too.
 */
async function billingPlan(sellers: World['sellers'], reference: FixtureAudit['reference'], auditor: Auditor): Promise<FixtureAudit[]> {
  const shapes: Array<{ verdict: FixtureAudit['verdict']; behaviour: MockSellerBehaviour; paidPercent?: bigint; clean: boolean }> = [
    { verdict: 'SAME', behaviour: HONEST, clean: true },
    { verdict: 'DIFF', behaviour: { ...HONEST, inflateInput: 1_500, inflateFrom: 2 }, clean: false },
    { verdict: 'DIFF', behaviour: { protocols: ['openai-chat-completions'], cache: 'exact', inflateOutputTo: 30 }, clean: false },
    { verdict: 'DIFF', behaviour: { ...HONEST, cache: 'blind' }, clean: false },
    { verdict: 'SAME', behaviour: HONEST, paidPercent: 139n, clean: true },
    { verdict: 'DIFF', behaviour: HONEST, clean: true },
  ]
  const audits: FixtureAudit[] = []
  for (const [index, seller] of sellers.entries()) {
    const shape = shapes[index]!
    const audit: FixtureAudit = {
      agentId: String(seller.agentId), seller: seller.wallet, model: MODEL, service: MODEL, verdict: shape.verdict, reference,
      ...(index === 5 ? { questionsVerdict: 'DIFF' as const } : index > 0 && index < 4 ? { questionsVerdict: 'SAME' as const } : {}),
    }
    audit.billing = await signedBilling({ audit, behaviour: shape.behaviour, ...(shape.paidPercent ? { paidPercent: shape.paidPercent } : {}) })
    if (shape.clean) audit.inputOverhead = await signedInputOverhead({ audit, auditor: auditor.wallet, overhead: 0 })
    audits.push(audit)
  }
  return audits
}

async function writeRun(auditor: Auditor, runId: string, epoch: bigint, audits: FixtureAudit[], at: number): Promise<void> {
  await writeSignedAuditRun({
    evidenceDir: auditor.evidenceDir, banksDir: auditor.banksDir, runId, epoch: epoch.toString(), auditor: auditor.wallet, audits,
    completedAt: new Date(at * 1_000).toISOString(),
  })
}

/** A run's captured offer of `seller` for the model at ten times its reference price, as `OfferCapture` writes it. */
async function writeOffers(auditor: Auditor, runId: string, epoch: bigint, seller: World['sellers'][number], at: number): Promise<void> {
  const file: CapturedOffersFileV1 = {
    version: 1, kind: 'antseed-verifier-captured-offers', runId, epoch: epoch.toString(),
    offers: [{
      model: MODEL,
      agentId: seller.agentId.toString(),
      offer: {
        peerId: peerIdOf(seller.wallet), service: MODEL, pricing: { inputUsdPerMillion: 10, outputUsdPerMillion: 30 },
        signedMetadata: hexlify(randomBytes(32)), metadataVersion: 1, receivedAt: at * 1_000,
      },
      cap: { model: MODEL, reference: { inputUsdPerMillion: 1, outputUsdPerMillion: 3 }, source: 'configured' },
    }],
  }
  const path = capturedOffersPath(auditor.evidenceDir, runId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`)
}

/** Captive-base parameters an E2E can reach: a handful of USDC is enough points to be audited. */
async function lowerCaptiveThresholds(world: World): Promise<void> {
  const captive = new Contract(world.addresses.captiveBaseAudits, [
    'function params() view returns (uint8 windowEpochs, uint8 validityEpochs, uint8 severeValidityEpochs, uint8 tier1Hits, uint8 tier2Hits, uint8 tier3Hits, uint16 minExternalBps, uint16 minCaptiveShareBps, uint16 tier1CapBps, uint16 tier2CapBps, uint16 tier3CapBps, uint128 minEpochPoints, uint128 maxNonCaptivePoints)',
    'function setParams((uint8 windowEpochs, uint8 validityEpochs, uint8 severeValidityEpochs, uint8 tier1Hits, uint8 tier2Hits, uint8 tier3Hits, uint16 minExternalBps, uint16 minCaptiveShareBps, uint16 tier1CapBps, uint16 tier2CapBps, uint16 tier3CapBps, uint128 minEpochPoints, uint128 maxNonCaptivePoints) params)',
  ], world.deployer)
  const params = await captive.getFunction('params')() as unknown as unknown[]
  const next = [...params]
  next[11] = 1n
  await send(captive.getFunction('setParams')(next), world.provider)
}

// ═══════════════════════════════════════════════════════════════════
//                        CHAIN
// ═══════════════════════════════════════════════════════════════════

const CHANNELS_ABI = [
  'function reserve(address buyer, bytes32 salt, uint128 maxAmount, uint256 deadline, bytes buyerSig)',
  'function settle(bytes32 channelId, uint128 cumulativeAmount, bytes metadata, bytes buyerSig)',
]
const SETTLED_EVENT = 'event ChannelSettled(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 cumulativeAmount, uint128 delta, uint128 totalSettled, uint256 platformFee, bytes metadata)'
const USAGE_EVENT = 'event UsagePointsAccrued(uint256 indexed epoch, address indexed buyer, address indexed seller, uint256 agentId, uint256 rawPoints, uint256 buyerPoints, uint256 sellerPoints, uint256 poolPower, uint256 poolWeight, uint256 weightedBuyerPoints, uint256 weightedSellerPoints)'

/**
 * A fresh buyer pays `seller` `amount` micro-USDC through a real channel: deposited by the deployer, reserved and settled
 * by the seller with the buyer's signatures, the services named in the SpendingAuth metadata. Returns the accrual.
 */
async function settleUsage(world: World, buyer: Wallet, seller: Wallet, amount: bigint, services: string[]): Promise<Settled> {
  const { provider, deployer, chain } = world
  const usdc = new Contract(chain['usdcContractAddress']!, ['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)'], deployer)
  const deposits = new Contract(chain['depositsContractAddress']!, ['function setOperator(address,address,uint256,bytes)', 'function deposit(address,uint256)'], deployer)
  const depositAmount = amount > 1_000_000n ? amount : 1_000_000n
  const operatorSig = await signSetOperator(buyer, makeDepositsDomain(31337, chain['depositsContractAddress']!), { operator: buyer.address, nonce: 0n })
  await send(deposits.getFunction('setOperator')(buyer.address, buyer.address, 0n, operatorSig), provider)
  await send(usdc.getFunction('mint')(deployer.address, depositAmount), provider)
  await send(usdc.getFunction('approve')(chain['depositsContractAddress']!, depositAmount), provider)
  await send(deposits.getFunction('deposit')(buyer.address, depositAmount), provider)

  const channels = new Contract(chain['channelsContractAddress']!, CHANNELS_ABI, seller.connect(provider))
  const domain = makeChannelsDomain(31337, chain['channelsContractAddress']!)
  const salt = hexlify(randomBytes(32))
  const channelId = computeChannelId(buyer.address, seller.address, salt)
  const deadline = BigInt(await chainTime(provider) + 86_400)
  await send(channels.getFunction('reserve')(buyer.address, salt, amount, deadline, await signReserveAuth(buyer, domain, { channelId, maxAmount: amount, deadline })), provider)
  const share = amount / BigInt(services.length)
  const metadata: SpendingAuthMetadata = {
    cumulativeInputTokens: 1_000n, cumulativeOutputTokens: 100n, cumulativeRequestCount: BigInt(services.length),
    services: services.map((name) => ({
      serviceId: getServiceMetadataId(name), cumulativeAmount: share, cumulativeInputTokens: 1_000n, cumulativeCachedInputTokens: 0n,
      cumulativeOutputTokens: 100n, cumulativeRequestCount: 1n, cumulativeOutputImages: 0n,
    })),
  }
  const signature = await signSpendingAuth(buyer, domain, { channelId, cumulativeAmount: amount, metadataHash: computeMetadataHash(metadata) })
  const receipt = await send(channels.getFunction('settle')(channelId, amount, encodeMetadata(metadata), signature), provider)
  const usage = new Interface([USAGE_EVENT, SETTLED_EVENT])
  const parsed = receipt.logs
    .map((entry) => { try { return usage.parseLog(entry) } catch { return null } })
  const channelSettled = parsed.find((entry) => entry?.name === 'ChannelSettled')
  assert.ok(channelSettled, 'the channel settled')
  const accrued = parsed.find((entry) => entry?.name === 'UsagePointsAccrued')
  if (!accrued) return { accrued: false, settled: channelSettled.args['delta'] as bigint, epoch: 0n, rawPoints: 0n, sellerPoints: 0n, buyerPoints: 0n }
  return {
    accrued: true,
    settled: channelSettled.args['delta'] as bigint,
    epoch: accrued.args['epoch'] as bigint,
    rawPoints: accrued.args['rawPoints'] as bigint,
    sellerPoints: accrued.args['sellerPoints'] as bigint,
    buyerPoints: accrued.args['buyerPoints'] as bigint,
  }
}

function modelHashOf(model: string): string {
  return serviceHash(model)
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

async function eventsOf(world: World, address: string, signature: string): Promise<ParsedEvent[]> {
  const iface = new Interface([signature])
  const fragment = iface.fragments[0] as unknown as { name: string }
  const event = iface.getEvent(fragment.name)!
  const logs = await world.provider.getLogs({ address, topics: [event.topicHash], fromBlock: world.v2DeployBlock, toBlock: 'latest' })
  return logs.map((entry) => {
    const parsed = iface.parseLog(entry)!
    const args: Record<string, unknown> = {}
    event.inputs.forEach((input, index) => { args[input.name] = parsed.args[index] })
    return { args, transactionHash: entry.transactionHash, blockNumber: entry.blockNumber }
  })
}

async function lastEvent(world: World, address: string, signature: string): Promise<ParsedEvent> {
  const events = await eventsOf(world, address, signature)
  assert.ok(events.length > 0, `no ${signature.split('(')[0]} event`)
  return events.at(-1)!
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

function runForge(args: string[], rpcUrl: string, key: string, directory: string, toolHome: string, env: Record<string, string>): void {
  const result = spawnSync('forge', [
    ...args, '--rpc-url', rpcUrl, '--broadcast', '--slow', '--private-key', key, '--skip', 'test', '--skip', '*.t.sol',
  ], {
    cwd: contractsDirectory,
    encoding: 'utf8',
    env: { ...process.env, HOME: toolHome, FOUNDRY_BROADCAST: join(directory, 'broadcast'), FOUNDRY_DISABLE_NIGHTLY_WARNING: '1', ...env },
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`forge ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`)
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
  })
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
  if (url !== 'https://uploads.pinata.cloud/v3/files') return originalFetch(input, init)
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
  const result = spawnSync('which', [command], { encoding: 'utf8' })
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

