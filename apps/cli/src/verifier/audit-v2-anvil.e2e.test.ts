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
  Contract, Interface, JsonRpcProvider, Wallet, getAddress, getCreateAddress, keccak256, toUtf8Bytes,
  type Log, type TransactionResponse,
} from 'ethers'
import {
  AUDITOR_ROLE, BILLING_CHECK, KBF_V2_CHECK, VerificationV2Suite, computeChannelId, computeMetadataHash, encodeMetadata,
  getServiceMetadataId, makeChannelsDomain, makeDepositsDomain, serviceHash, signReserveAuth, signSetOperator, signSpendingAuth,
  type SpendingAuthMetadata, type VerificationV2Addresses,
} from '@antseed/node/payments'
import {
  FIXTURE_CONFIG, peerIdOf, referenceFixture, signedBilling, signedInputOverhead, writeSignedAuditRun, type FixtureAudit,
} from './model-audit-fixtures.test-support.js'
import type { MockSellerBehaviour } from './methods/billing/billing.test-support.js'
import { capturedOffersPath, type CapturedOffersFileV1 } from './methods/excessive-price/excessive-price.js'
import { signedOfferFixture } from './methods/excessive-price/signed-offer.test-support.js'
import { dutyOrder } from './publish/duty.js'
import { loadConfig } from '../config/loader.js'
import { loadRunConfirmations } from '../cli/commands/verifier/run.js'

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

/** How long one CLI or forge call may take before the test fails instead of hanging. */
const CLI_TIMEOUT_MS = 300_000
const FORGE_TIMEOUT_MS = 600_000

let keySeed = 0
/** Deterministic test keys and salts: every run makes the same actors in the same order. */
const testWallet = (): Wallet => new Wallet(keccak256(toUtf8Bytes(`antseed-verifier-v2-e2e:key:${++keySeed}`)))
const testSalt = (): string => keccak256(toUtf8Bytes(`antseed-verifier-v2-e2e:salt:${++keySeed}`))
const SERVICE_BILLING_AUDITED = 'event ServiceBillingAudited(uint256 indexed agentId, bytes32 indexed serviceHash, address indexed auditor, bytes32 modelHash, uint8 verdict, uint16 faultFlags, uint256 round, uint256 reports, uint256 required)'
const MODEL_AUDITED = 'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)'
const BILLING_MODEL_AUDITED = 'event BillingModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)'
const CAPTIVE_FINALIZED = 'event CaptiveAuditFinalized(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, (bool captiveHit, uint8 tier, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch) record, uint256 agentEpochPoints, uint256 captiveEpochPoints, uint256 witnessedEpochPoints, bool recorded)'
const BOUNDARY_RECORDED = 'event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder)'
const STAGED = 'event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, address stager)'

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
    await scenario('agents of the auditor or its payout address and disabled checks are left out, never a revert', async () => {
      await dropsScenario(world)
    })
    await scenario('the excessive-price bit is only observed, then two auditors make it a 100% fault: no incentives', async () => {
      await excessivePriceScenario(world)
    })
    await scenario('a top-used model with no audited seller still reports its excessive-price flags, on evidence of its own', async () => {
      await standaloneExcessivePriceScenario(world)
    })
    await scenario('billing about the last epoch lands during its grace window and is refused after it', async () => {
      await graceScenario(world)
    })
    await scenario('captive-base audits: one transaction for a few buyers, staged chunks for seventy', async () => {
      await captiveScenario(world)
    })
    await scenario('captive-base audits under the default clocks: a claimable epoch is still audited, once, with its bad agents', async () => {
      await captiveDefaultClocksScenario(world)
    })
    await scenario('TEE attestations: Full TEE (+25% symmetric) lost on owner transfer, Partial TEE (badge-only) revoked by NONE', async () => {
      await teeScenario(world)
    })
    await scenario('permissionless duties go round three auditors: the primary first, number two at 50%, number three at 75%', async () => {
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
  const sellerWallets = Array.from({ length: 6 }, () => testWallet())
  const buyerWallet = testWallet()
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

  const auditorWallets = [testWallet(), testWallet(), testWallet()]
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
    // Explicitly split 50/50 here (default is 100% KBF / 0% billing) so rewardsScenario tests multi-audit batch claiming.
    KBF_V2_SHARE_BPS: '5000',
    BILLING_SHARE_BPS: '5000',
    VERIFICATION_REGISTRY_GRACE_SECONDS: String(GRACE_SECONDS),
    VERIFICATION_REWARDS_GRACE_SECONDS: String(GRACE_SECONDS),
    VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS: '1',
  })
  const at = (offset: number) => getCreateAddress({ from: deployer.address, nonce: nonce + offset })
  const addresses: VerificationV2Addresses = {
    // N is the auditor roster, which the suite finds through the registry (`backendAt`).
    auditorRegistry: at(1), verificationRegistry: at(2), verificationRewards: at(3), epochBoundaries: at(4),
    verificationPointsPolicyV2: at(5), kbfAuditsV2: at(6), billingAudits: at(7), captiveBaseAudits: at(8), teeAttestationAudits: at(9),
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
  // This process reads published evidence too (the confirmation targets): through the same mock, and nothing else.
  await import(pathToFileURL(importPath).href)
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
      // Local Anvil settlements stay under FIRST_SIGN_CAP ($1), so lower the $500 excessive-price floor for e2e fixtures.
      verifier: { evidenceDir, banksDir, auditor: wallet.address, testModels: [MODEL], excessivePriceMinVolumeUsd: 0.05, ...FIXTURE_CONFIG },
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
 * input (bit 0), output (bit 1) and an impossible cache read (bit 2), while one seller's cumulative paid-above-usage
 * diagnostic stays local-only (never raising CLAIM_OVERCHARGE on-chain). The model verdicts go to KBF V2 only (a
 * billing flag is never a KBF DIFF), the billing bits to the billing audits only, from the same evidence hash. A second
 * auditor confirms; a settlement then carries the multipliers.
 */
async function kbfAndBillingScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  const [a1, a2] = auditors as [Auditor, Auditor]
  const epoch = await suite.registry.currentEpoch()
  const reference = referenceFixture(MODEL, 20)
  const plan = (auditor: Auditor) => billingPlan(sellers, reference, auditor)

  const firstAt = await chainTime(world.provider)
  await writeRun(a1, `v2-first-${epoch}`, epoch, await plan(a1), firstAt)
  const status = runCli(world, a1, ['v2-status'])
  assert.equal(status.status, 0, status.output)
  assert.match(status.output, new RegExp(`Epoch: ${epoch}; grace ${GRACE_SECONDS}s`))
  assert.match(status.output, new RegExp(`Roles: ${AUDITOR_ROLES}`))
  assert.match(status.output, /Model bit 0 the questions \(kbf\): on/)
  assert.match(status.output, /Model bit 1 the randomness check \(flips\): on/)
  assert.match(status.output, /Billing TOKENIZER: 50%/)
  // A dry run prints what would go out and sends nothing.
  const dry = runCli(world, a1, ['submit', '--dry-run', '--skip-version-check'])
  assert.equal(dry.status, 0, dry.output)
  assert.match(dry.output, /KBF V2: 6 result\(s\)/)
  assert.match(dry.output, /billing epoch \d+: /)
  assert.equal((await eventsOf(world, world.addresses.kbfAuditsV2, MODEL_AUDITED)).length, 0, 'a dry run sends nothing')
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

  // One report of two: the DIFF and the FAULTs are not recorded yet, so they move no multiplier (a SAME needs one report).
  const svc = serviceHash(MODEL)
  const pendingDiff = await suite.kbf.serviceStatus(sellers[5]!.agentId, svc)
  assert.notEqual(Number(pendingDiff.verdict), MODEL_DIFF, 'one DIFF report is below the quorum')
  assert.notEqual(Number(await suite.kbf.liveModelVerdict(sellers[5]!.agentId, svc)), MODEL_DIFF)
  assert.notEqual(Number((await suite.billing.serviceStatus(sellers[1]!.agentId, svc)).verdict), BILLING_FAULT, 'one FAULT report is below the quorum')
  const multipliersOf = async (agentId: bigint) => {
    const value = await suite.registry.agentMultipliers(agentId)
    return [Number(value.sellerBps), Number(value.buyerBps), value.anyFault]
  }
  assert.deepEqual(await multipliersOf(sellers[5]!.agentId), [10_000, 10_000, false], 'a pending DIFF is no penalty')
  assert.deepEqual(await multipliersOf(sellers[1]!.agentId), [10_200, 10_200, false], 'its SAME counts, its pending FAULT not')

  // The second auditor confirms an hour later, from its own run.
  await warpTo(world.provider, firstAt + 3_700)
  // `verifier run` finds both kinds of waiting report on V2: the KBF DIFF and the billing FAULTs, one confirmer each.
  const window = {
    epoch: epoch.toString(), source: 'onchain' as const,
    startedAt: Number(await suite.registry.epochStartTime(epoch)), endsAt: Number(await suite.registry.epochStartTime(epoch + 1n)),
  }
  const lines: string[] = []
  const log = console.log
  const warn = console.warn
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ').replace(/\u001b\[[0-9;]*m/g, '')) }
  console.warn = (...parts: unknown[]) => { lines.push(`warning: ${parts.map(String).join(' ').replace(/\u001b\[[0-9;]*m/g, '')}`) }
  try {
    for (const auditor of auditors.slice(1)) {
      // On the chain's clock, as `verifier run` passes it. `verifier.testModels` takes built-in models only, and the
      // fixture model is not one: the rotation is over the built-in list, and the reports are read for the fixture model.
      const config = await loadConfig(auditor.configPath)
      delete config.verifier!.testModels
      await loadRunConfirmations({ config, dataDir: auditor.dataDir, epochWindow: window, models: [MODEL], now: await chainTime(world.provider) })
    }
  } finally {
    console.log = log
    console.warn = warn
  }
  // Each V2 audit is its own source: the billing FAULTs wait on the billing audits, the DIFF on KBF V2.
  const waiting = (label: string) => lines.filter((line) => line.startsWith(`${label} reports waiting for a confirmation this epoch: `))
  assert.ok(waiting('billing').length > 0 && waiting('KBF V2').length > 0, `no waiting reports read:\n${lines.join('\n')}`)
  // The entries under each header (a FAULT tallies as the DIFF of the confirmation planner).
  const under = new Map<string, string[]>()
  let source = ''
  for (const line of lines) {
    const header = /^(.+) reports waiting for a confirmation this epoch: /.exec(line)
    if (header) source = header[1]!
    else if (source && /^\s+\S+: agent \d+ /.test(line)) under.set(source, [...(under.get(source) ?? []), line])
  }
  for (const seller of [sellers[1]!, sellers[2]!, sellers[3]!]) {
    assert.ok((under.get('billing') ?? []).some((line) => line.includes(`agent ${seller.agentId} DIFF 1/`)), `agent ${seller.agentId}'s FAULT waits on billing:\n${lines.join('\n')}`)
  }
  assert.ok((under.get('KBF V2') ?? []).some((line) => line.includes(`agent ${sellers[5]!.agentId} DIFF 1/`)), `the KBF V2 DIFF waits:\n${lines.join('\n')}`)
  await writeRun(a2, `v2-second-${epoch}`, epoch, await plan(a2), firstAt + 3_660)
  const second = runCli(world, a2, ['submit', '--yes', '--skip-version-check'])
  assert.equal(second.status, 0, second.output)

  const billing = await Promise.all(sellers.map((seller) => suite.billing.serviceStatus(seller.agentId, svc)))
  const model = await Promise.all(sellers.map((seller) => suite.kbf.liveModelVerdict(seller.agentId, svc)))
  assert.deepEqual(model.map(Number), [MODEL_SAME, MODEL_SAME, MODEL_SAME, MODEL_SAME, MODEL_SAME, MODEL_DIFF], 'billing flags never make a KBF DIFF')
  // Both auditors flagged the same check (the fixture's DIFF comes from the questions), so the DIFF names it.
  assert.equal(Number((await suite.kbf.serviceStatus(sellers[5]!.agentId, svc)).diffChecks), 1 << KBF_V2_CHECK.QUESTIONS)
  assert.deepEqual(billing.map((status) => [Number(status.verdict), Number(status.faultFlags)]), [
    [BILLING_CLEAN, 0],
    [BILLING_FAULT, 1 << BILLING_CHECK.INPUT_OVERBILL],
    [BILLING_FAULT, 1 << BILLING_CHECK.OUTPUT_OVERBILL],
    [BILLING_FAULT, 1 << BILLING_CHECK.IMPOSSIBLE_CACHE],
    [BILLING_CLEAN, 0],
    [BILLING_CLEAN, 0],
  ])
  assert.equal(Number(billing[4]!.observedFlags), 0, 'paid above usage stays local-only and never raises on-chain CLAIM_OVERCHARGE')
  assert.equal(Number(billing[1]!.penaltyBps), 1_000, 'the input-overbill check\'s penalty, frozen at confirmation')

  // Settlements carry the live multipliers into the points: an honest seller's, and a faulted one's below its raw points.
  const honest = await settleUsage(world, testWallet(), sellers[0]!.wallet, 400_000n, [MODEL])
  const faulted = await settleUsage(world, testWallet(), sellers[1]!.wallet, 400_000n, [MODEL])
  const { sellerBps: honestSeller } = await suite.registry.settlementMultipliers(sellers[0]!.agentId)
  const { sellerBps: faultedSeller, buyerBps: faultedBuyer } = await suite.registry.settlementMultipliers(sellers[1]!.agentId)
  assert.ok(honest.accrued && faulted.accrued)
  assert.equal(Number(honestSeller), 10_200, 'a SAME from two auditors is the policy\'s 2% bonus')
  assert.equal(Number(faultedSeller), 9_000)
  assert.equal(Number(faultedBuyer), 9_000)
  assert.equal(honest.sellerPoints, honest.rawPoints * BigInt(honestSeller) / 10_000n)
  assert.equal(faulted.sellerPoints, faulted.rawPoints * 9_000n / 10_000n)
  assert.equal(faulted.buyerPoints, faulted.rawPoints * 9_000n / 10_000n)
}

/**
 * The first seller's agent moves to the auditor and the fifth's to its payout address, and the owner disables the
 * impossible-cache check. The auditor's submit leaves those two agents out of both audits and sends the cache finding
 * without its disabled bit: no SelfAudit and no InvalidResults revert.
 */
async function dropsScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [a1] = auditors as [Auditor]
  const payout = testWallet().address
  await send(new Contract(await suite.auditorRegistry.backendAt(0), ['function setAuditorPayout(address auditor, address newPayout)'], a1.wallet).getFunction('setAuditorPayout')(a1.wallet.address, payout), provider)
  const previous = await suite.registry.currentEpoch()
  await warpTo(provider, Number(await suite.registry.epochStartTime(previous + 1n)) + 2 * GRACE_SECONDS)
  const epoch = previous + 1n
  assert.equal(getAddress(await suite.auditorRegistry.payoutOfAt(a1.wallet.address, epoch)), getAddress(payout))
  const transfer = (seller: World['sellers'][number], to: string) => send(
    new Contract(world.chain['identityRegistryAddress']!, ['function transferAgent(uint256 agentId, address to)'], seller.wallet).getFunction('transferAgent')(seller.agentId, to), provider)
  await transfer(sellers[0]!, a1.wallet.address)
  await transfer(sellers[4]!, payout)
  await setBillingCheck(world, BILLING_CHECK.IMPOSSIBLE_CACHE, false, 0)

  await writeRun(a1, `v2-drops-${epoch}`, epoch, await billingPlan(sellers, referenceFixture(MODEL, 20), a1), await chainTime(provider))
  const result = runCli(world, a1, ['submit', '--yes', '--skip-version-check'])
  assert.equal(result.status, 0, result.output)
  assert.doesNotMatch(result.output, /SelfAudit|InvalidResults/)
  // The auditor's own agent is left out when the audits are prepared; the payout address's by both publishers.
  assert.doesNotMatch(result.output, new RegExp(`agent ${sellers[0]!.agentId} `))
  for (const audit of ['kbf', 'billing']) {
    assert.match(result.output, new RegExp(`agent ${sellers[4]!.agentId} \\(${audit}\\): left out: the agent is owned by this auditor or its payout address`))
  }
  assert.equal((await lastEvent(world, world.addresses.kbfAuditsV2, MODEL_AUDITED)).args['resultCount'], 4n)
  const svc = serviceHash(MODEL)
  const reportOf = async (agentId: bigint) => suite.billing.reportOf(
    await suite.billing.reportKey(epoch, agentId, svc, modelHashOf(MODEL), await suite.billing.reportRoundAt(epoch, agentId, svc)), a1.wallet.address)
  assert.equal(Number((await reportOf(sellers[0]!.agentId)).verdict), 0, 'no report on the auditor\'s own agent')
  assert.equal(Number((await reportOf(sellers[4]!.agentId)).verdict), 0, 'no report on its payout address\'s agent')
  // The impossible cache read is still a finding of a billing test, but its bit is off: an UNDETERMINED without flags.
  const cache = await reportOf(sellers[3]!.agentId)
  assert.deepEqual([Number(cache.verdict), Number(cache.faultFlags)], [BILLING_UNDETERMINED, 0])
  assert.deepEqual([Number((await reportOf(sellers[1]!.agentId)).verdict), Number((await reportOf(sellers[1]!.agentId)).faultFlags)], [BILLING_FAULT, 1 << BILLING_CHECK.INPUT_OVERBILL])
}

/**
 * The overpriced seller had more than 20% of its own settled volume last epoch on `MODEL` (even though `MODEL` is under
 * 10% of the whole network), and the run audited none of its sellers (each was priced above the audit's cap). Its flag
 * at ten times the reference still goes out, as a billing audit of its own whose evidence names no seller result: a
 * FAULT under bit 4's default 50% penalty. KBF V2 gets nothing.
 */
async function standaloneExcessivePriceScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [a1] = auditors as [Auditor]
  const priced = sellers[1]!
  // `priced` gets 100% of its own settled volume from MODEL, while another seller dominates network volume on OTHER_MODEL.
  await settleUsage(world, testWallet(), priced.wallet, 100_000n, [MODEL])
  // 2 USDC in two channels: a first reserve is capped at 1 USDC (`FIRST_SIGN_CAP` in AntseedChannels).
  for (let i = 0; i < 2; i += 1) await settleUsage(world, testWallet(), sellers[2]!.wallet, 1_000_000n, [OTHER_MODEL])
  const previous = await suite.registry.currentEpoch()
  await warpTo(provider, Number(await suite.registry.epochStartTime(previous + 1n)) + 2 * GRACE_SECONDS)
  const epoch = previous + 1n
  const now = await chainTime(provider)
  const runId = `v2-price-alone-${epoch}`
  await writeRun(a1, runId, epoch, [], now, {
    [MODEL]: [{
      peerId: peerIdOf(priced.wallet), agentId: priced.agentId.toString(), service: MODEL, status: 'SKIPPED', code: 'price_above_reference',
      reason: 'priced above the audit cap', source: 'runtime', evidencePath: null,
    } as never],
  })
  await writeOffers(a1, runId, epoch, priced, now)
  const result = runCli(world, a1, ['submit', '--yes', '--skip-version-check'])
  assert.equal(result.status, 0, result.output)
  assert.match(result.output, /no seller of the model was audited in epoch \d+; its excessive-price flags go out on their own evidence/)
  const audits = await eventsOf(world, world.addresses.billingAudits, BILLING_MODEL_AUDITED)
  assert.deepEqual(audits.map((event) => [event.args['auditor'], event.args['epoch'], event.args['resultCount']]), [[a1.wallet.address, epoch, 1n]])
  assert.equal((await eventsOf(world, world.addresses.kbfAuditsV2, MODEL_AUDITED)).length, 0, 'nothing for KBF V2')
  const rows = await eventsOf(world, world.addresses.billingAudits, SERVICE_BILLING_AUDITED)
  assert.deepEqual(rows.map((event) => [event.args['agentId'], Number(event.args['verdict']), Number(event.args['faultFlags'])]),
    [[priced.agentId, BILLING_FAULT, 1 << BILLING_CHECK.EXCESSIVE_PRICE]])
}

/**
 * `MODEL` made up more than 20% of the overpriced seller's own settled volume last epoch (even though it is under 10%
 * network-wide). That seller — skipped by the audit for its price, at ten times the reference — is a price-only billing
 * row: observed while the owner keeps bit 4 observe-only (its default is a 50% penalty), then a FAULT from two auditors
 * once the owner sets a 100% penalty, which takes every incentive and sets the fault flag.
 */
async function excessivePriceScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  const [a1, a2, a3] = auditors as [Auditor, Auditor, Auditor]
  const priced = sellers[1]!
  // Last epoch: `priced` had >20% of its own settled volume on MODEL (100% here), while network volume is mostly OTHER_MODEL.
  await settleUsage(world, testWallet(), priced.wallet, 100_000n, [MODEL])
  // 2 USDC in two channels: a first reserve is capped at 1 USDC (`FIRST_SIGN_CAP` in AntseedChannels).
  for (let i = 0; i < 2; i += 1) await settleUsage(world, testWallet(), sellers[2]!.wallet, 1_000_000n, [OTHER_MODEL])
  const previous = await suite.registry.currentEpoch()
  await warpTo(world.provider, Number(await suite.registry.epochStartTime(previous + 1n)) + 2 * GRACE_SECONDS)
  const epoch = await suite.registry.currentEpoch()
  assert.equal(epoch, previous + 1n)
  assert.deepEqual(await suite.billing.checkConfig(BILLING_CHECK.EXCESSIVE_PRICE), { enabled: true, penaltyBps: 5_000 }, 'the default: a 50% cut')
  await setBillingCheck(world, BILLING_CHECK.EXCESSIVE_PRICE, true, 0)

  const reference = referenceFixture(MODEL, 20)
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
  const reported = await suite.billing.reportOf(await suite.billing.reportKey(epoch, priced.agentId, svc, modelHashOf(MODEL), await suite.billing.reportRoundAt(epoch, priced.agentId, svc)), a1.wallet.address)
  assert.deepEqual([Number(reported.verdict), Number(reported.faultFlags)], [BILLING_UNDETERMINED, 1 << BILLING_CHECK.EXCESSIVE_PRICE])
  const observedEvent = 'event BillingCheckObserved(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint16 observedFlags)'
  assert.equal((await eventsOf(world, world.addresses.billingAudits, observedEvent)).length, 0, 'an observation needs a second auditor too')
  assert.equal((await suite.registry.agentMultipliers(priced.agentId)).anyFault, false)

  // The owner sets a 100% penalty, which restarts the votes; two other auditors report it. (Two auditors confirming an
  // observation is the first scenario's claim-overcharge bit.)
  await setBillingCheck(world, BILLING_CHECK.EXCESSIVE_PRICE, true, 10_000)
  for (const [index, auditor] of [a2, a3].entries()) {
    await run(auditor, `v2-price-critical-${index}-${epoch}`, now)
    const result = runCli(world, auditor, ['submit', '--yes', '--skip-version-check'])
    assert.equal(result.status, 0, result.output)
  }
  const status = await suite.billing.serviceStatus(priced.agentId, svc)
  assert.equal(Number(status.verdict), BILLING_FAULT)
  assert.equal(Number(status.faultFlags), 1 << BILLING_CHECK.EXCESSIVE_PRICE)
  assert.equal(Number(status.penaltyBps), 10_000)
  const multipliers = await suite.registry.agentMultipliers(priced.agentId)
  assert.deepEqual([Number(multipliers.sellerBps), Number(multipliers.buyerBps), multipliers.anyFault], [0, 0, true])
  // A settlement with the seller still pays it, but earns neither side any points: nothing is accrued.
  const usage = new Contract(world.chain['usageAccountingAddress']!, [
    'function buyerEpochUsage(uint256 epoch, address buyer) external view returns (tuple(uint256 points, uint256 weightedPoints))',
    'function agentEpochUsage(uint256 epoch, uint256 agentId) external view returns (tuple(uint256 points, uint256 weightedPoints))',
  ], world.provider)
  const agentBefore = (await usage.getFunction('agentEpochUsage')(epoch, priced.agentId)).points as bigint
  const buyer = testWallet()
  const settled = await settleUsage(world, buyer, priced.wallet, 300_000n, [MODEL])
  assert.equal(settled.settled, 300_000n)
  assert.equal(settled.accrued, false, 'zero seller and buyer points accrue nothing')
  assert.equal((await usage.getFunction('buyerEpochUsage')(epoch, buyer.address)).points, 0n)
  assert.equal((await usage.getFunction('agentEpochUsage')(epoch, priced.agentId)).points, agentBefore)

  // The faulted seller lowers its price to 1.1x the reference: above the audit's cap (1.0x), so the audit skips it,
  // and under the excessive-price line (1.2x), so the check passes. Nothing about it may go out: a bare UNDETERMINED or
  // CLEAN would be a way to clear its FAULT without any billing test behind it.
  const rowsBefore = (await eventsOf(world, world.addresses.billingAudits, SERVICE_BILLING_AUDITED)).filter((event) => event.args['agentId'] === priced.agentId).length
  const runId = `v2-price-lowered-${epoch}`
  // A later run's offer is the one judged (the latest a seller signed).
  await warpTo(world.provider, now + 600)
  const later = await chainTime(world.provider)
  const carrier: FixtureAudit = { agentId: String(sellers[0]!.agentId), seller: sellers[0]!.wallet, model: MODEL, service: MODEL, verdict: 'SAME', reference }
  carrier.billing = await signedBilling({ audit: carrier, behaviour: HONEST })
  carrier.inputOverhead = await signedInputOverhead({ audit: carrier, auditor: a1.wallet, overhead: 0 })
  await writeRun(a1, runId, epoch, [carrier], later)
  await writeOffers(a1, runId, epoch, priced, later, 1.1)
  const lowered = runCli(world, a1, ['submit', '--yes', '--skip-version-check'])
  assert.equal(lowered.status, 0, lowered.output)
  assert.match(lowered.output, /Excessive-price check: 1 offer\(s\) judged, 0 flagged/)
  assert.equal((await eventsOf(world, world.addresses.billingAudits, SERVICE_BILLING_AUDITED)).filter((event) => event.args['agentId'] === priced.agentId).length, rowsBefore)
  assert.equal(Number((await suite.billing.serviceStatus(priced.agentId, svc)).verdict), BILLING_FAULT, 'the FAULT stands')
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
  for (let i = 0; i < 2; i += 1) await settleUsage(world, testWallet(), few.wallet, 200_000n, [MODEL])
  for (let i = 0; i < 70; i += 1) await settleUsage(world, testWallet(), many.wallet, 20_000n, [MODEL])
  await warpTo(world.provider, Number(await suite.registry.epochStartTime(epoch + 1n)) + 60)

  // A scan decides and sends nothing.
  const scan = runCli(world, auditors[0]!, ['captive', 'scan', '--epoch', String(epoch)])
  assert.equal(scan.status, 0, scan.output)
  for (const agent of [few, many]) assert.match(scan.output, new RegExp(`agent ${agent.agentId}: dry run: would send`))
  assert.equal((await eventsOf(world, world.addresses.captiveBaseAudits, CAPTIVE_FINALIZED)).length, 0)
  const result = runCli(world, auditors[0]!, ['captive', 'submit', '--epoch', String(epoch), '--force'])
  assert.equal(result.status, 0, result.output)
  const finalized = await eventsOf(world, world.addresses.captiveBaseAudits, 'event CaptiveAuditFinalized(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, (bool captiveHit, uint8 tier, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch) record, uint256 agentEpochPoints, uint256 captiveEpochPoints, uint256 witnessedEpochPoints, bool recorded)')
  const byAgent = new Map(finalized.map((event) => [event.args['agentId'] as bigint, event]))
  assert.deepEqual([...byAgent.keys()].sort(), [few.agentId, many.agentId].sort())
  for (const agent of [few, many]) {
    const record = await suite.captive.recordAt(epoch, agent.agentId)
    assert.equal(record.captiveHit, true)
    assert.equal(Number(record.tier), 1)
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
}

/**
 * The registry's default clock (no grace): a finished epoch is claimable the moment it ends. Its
 * captive audits still record (the live cap and the tier ladder), as the epoch's primary sends them on its own turn.
 * One captive buyer also spent a little at an agent that is no established seller: that agent is its bad agent, proven
 * in the same transaction. A second run of the primary finds the hit recorded and sends nothing.
 */
async function captiveDefaultClocksScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, deployer, provider } = world
  await lowerCaptiveThresholds(world)
  await send(new Contract(world.addresses.verificationRegistry, ['function setGraceSeconds(uint32 seconds_)'], deployer).getFunction('setGraceSeconds')(0), provider)
  assert.equal(Number(await suite.registry.graceSeconds()), 0)
  const epoch = await suite.registry.currentEpoch()
  const agent = sellers[0]!
  const elsewhere = sellers[5]!
  const mixed = testWallet()
  await settleUsage(world, mixed, agent.wallet, 200_000n, [MODEL])
  await settleUsage(world, mixed, elsewhere.wallet, 1_000n, [MODEL])
  await settleUsage(world, testWallet(), agent.wallet, 200_000n, [MODEL])
  assert.equal(await suite.captive.isEstablishedSeller(epoch, elsewhere.agentId), false)
  const next = Number(await suite.registry.epochStartTime(epoch + 1n))
  await warpTo(provider, next + 60)
  assert.equal(await suite.registry.claimableAt(epoch), true, 'claimable as soon as it ends')

  const primary = auditors.find((auditor) => auditor.wallet.address === dutyOrder(epoch + 1n, auditors.map((entry) => entry.wallet.address))[0])!
  const first = runCli(world, primary, ['captive', 'submit', '--epoch', String(epoch)])
  assert.equal(first.status, 0, first.output)
  assert.match(first.output, /post-claimable/)
  // (The agent paid elsewhere may be audited too: its one buyer bought from no established seller either.)
  const finalizedOf = async () => (await eventsOf(world, world.addresses.captiveBaseAudits, CAPTIVE_FINALIZED)).filter((event) => event.args['agentId'] === agent.agentId)
  const [finalized] = await finalizedOf()
  assert.ok(finalized, first.output)
  const record = await suite.captive.recordAt(epoch, agent.agentId)
  assert.equal(record.captiveHit, true)
  // The witness named the agent the mixed buyer also paid.
  const sent = await provider.getTransaction(finalized.transactionHash)
  const decoded = new Interface(['function audit(uint256 epoch, uint256 agentId, address[] buyers, uint256[][] badAgents)']).parseTransaction({ data: sent!.data })!
  const buyers = (decoded.args[2] as string[]).map((buyer) => getAddress(buyer))
  const bad = decoded.args[3] as bigint[][]
  assert.deepEqual([...bad[buyers.indexOf(mixed.address)]!], [elsewhere.agentId])

  const again = runCli(world, primary, ['captive', 'submit', '--epoch', String(epoch)])
  assert.equal(again.status, 0, again.output)
  assert.match(again.output, new RegExp(`agent ${agent.agentId}: a captive hit for epoch ${epoch} is already recorded`))
  assert.equal((await finalizedOf()).length, 1, 'audited once')
}

/**
 * FULL_STACK from two auditors gives a +25% symmetric bonus and an owner transfer ends it; NODE is confirmed as a
 * badge-only attestation (0% bonus); an inconclusive check (the seller unreachable) sends nothing; two NONE reports
 * from failed quotes revoke it.
 */
async function teeScenario(world: World): Promise<void> {
  const { suite, sellers, auditors } = world
  const [a1, a2] = auditors as [Auditor, Auditor]
  const digest = `0x${'ab'.repeat(32)}`
  const node = join(world.directory, 'tee-node.json')
  const fullStack = join(world.directory, 'tee-full-stack.json')
  const none = join(world.directory, 'tee-none.json')
  await writeFile(node, JSON.stringify({ level: 1, imageDigest: digest, reason: 'partial TEE (node) attestation verified' }))
  await writeFile(fullStack, JSON.stringify({ level: 2, imageDigest: digest, reason: 'full TEE attestation verified' }))
  const unreachable = join(world.directory, 'tee-unreachable.json')
  await writeFile(none, JSON.stringify({ level: 0, imageDigest: null, reason: 'TCB status not acceptable: OutOfDate', inconclusive: false }))
  await writeFile(unreachable, JSON.stringify({ level: 0, imageDigest: null, reason: 'attestation request failed: peer unreachable', inconclusive: true }))
  const attest = (auditor: Auditor, agentId: bigint, file: string) => {
    const result = runCli(world, auditor, ['tee', 'attest', '--agent', String(agentId), '--result', file])
    assert.equal(result.status, 0, result.output)
    return result
  }
  const [moved, revoked] = [sellers[3]!, sellers[4]!]
  // Full TEE: +25% symmetric bonus for seller and buyers.
  attest(a1, moved.agentId, fullStack)
  assert.equal(await suite.tee.isTeeVerified(moved.agentId), false, 'one report is below the quorum of two')
  attest(a2, moved.agentId, fullStack)
  assert.equal(await suite.tee.isTeeVerified(moved.agentId), true)
  const fullLatest = await suite.tee.latestAttestation(moved.agentId)
  assert.equal(Number(fullLatest.level), 2)
  assert.equal(fullLatest.owner, moved.wallet.address)
  const { sellerBps: fullSeller, buyerBps: fullBuyer } = await suite.registry.settlementMultipliers(moved.agentId)
  assert.equal(Number(fullSeller), 12_500, 'Full TEE gives a +25% seller bonus')
  assert.equal(Number(fullBuyer), 12_500, 'Full TEE gives a +25% buyer bonus symmetrically')

  // Partial TEE (NODE): verified badge only, no points bonus.
  attest(a1, revoked.agentId, node)
  assert.equal(await suite.tee.isTeeVerified(revoked.agentId), false, 'one report is below the quorum of two')
  attest(a2, revoked.agentId, node)
  assert.equal(await suite.tee.isTeeVerified(revoked.agentId), true)
  const nodeLatest = await suite.tee.latestAttestation(revoked.agentId)
  assert.equal(Number(nodeLatest.level), 1)
  assert.equal(nodeLatest.owner, revoked.wallet.address)
  const { sellerBps: nodeSeller, buyerBps: nodeBuyer } = await suite.registry.settlementMultipliers(revoked.agentId)
  assert.equal(Number(nodeSeller), 10_000, 'Partial TEE (NODE) is badge-only with 0% seller bonus')
  assert.equal(Number(nodeBuyer), 10_000, 'Partial TEE (NODE) is badge-only with 0% buyer bonus')

  // The agent changes hands: the attestation was of the old owner.
  await send(new Contract(world.chain['identityRegistryAddress']!, ['function transferAgent(uint256 agentId, address to)'], moved.wallet).getFunction('transferAgent')(moved.agentId, testWallet().address), world.provider)
  assert.equal(await suite.tee.isTeeVerified(moved.agentId), false)
  const { sellerBps: afterTransferSeller, buyerBps: afterTransferBuyer } = await suite.registry.settlementMultipliers(moved.agentId)
  assert.equal(Number(afterTransferSeller), 10_000)
  assert.equal(Number(afterTransferBuyer), 10_000)

  const skipped = attest(a1, revoked.agentId, unreachable)
  assert.match(skipped.output, /the check was inconclusive, so nothing is reported/)
  const a1Payout = await suite.auditorRegistry.payoutOfAt(a1.wallet.address, await suite.tee.currentEpoch())
  assert.equal(await suite.tee.hasReported(revoked.agentId, true, a1Payout), false, 'no revocation vote')
  assert.equal(await suite.tee.isTeeVerified(revoked.agentId), true)
  attest(a1, revoked.agentId, none)
  attest(a2, revoked.agentId, none)
  assert.equal(await suite.tee.isTeeVerified(revoked.agentId), false)
  const revocations = await eventsOf(world, world.addresses.teeAttestationAudits, 'event TeeAttestationRevoked(uint256 indexed epoch, uint256 indexed agentId, bytes32 evidenceHash)')
  assert.deepEqual(revocations.map((event) => event.args['agentId']), [revoked.agentId])

  // An agent with one report pending moves to an auditor: that auditor's report would be about its own agent, so its
  // CLI refuses it before any transaction (no SelfAudit revert), and the pending report names the stale owner.
  const pending = sellers[2]!
  attest(a2, pending.agentId, node)
  const submitted = 'event TeeAttestationSubmitted(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, address reporter, uint256 round, uint8 level, bytes32 imageDigest, bytes32 evidenceHash, uint256 reports)'
  const before = (await eventsOf(world, world.addresses.teeAttestationAudits, submitted)).length
  await send(new Contract(world.chain['identityRegistryAddress']!, ['function transferAgent(uint256 agentId, address to)'], pending.wallet).getFunction('transferAgent')(pending.agentId, a1.wallet.address), world.provider)
  const own = attest(a1, pending.agentId, node)
  assert.match(own.output, new RegExp(`agent ${pending.agentId} is owned by this auditor or its payout`))
  assert.doesNotMatch(own.output, /SelfAudit/)
  assert.equal((await eventsOf(world, world.addresses.teeAttestationAudits, submitted)).length, before, 'nothing sent')
  assert.equal(await suite.tee.isTeeVerified(pending.agentId), false)
}

/**
 * The epoch boundary and the last epoch's captive audits, as `verifier duties` runs them for three auditors, in three
 * branches from one state. The primary acts at once while numbers two and three skip. With the primary offline,
 * number two acts from its turn (13 minutes for the boundary, half the captive window); with both offline, number three
 * from its own (20 minutes, 75%). The boundary is never sent while the epoch's first block is the chain head.
 */
async function dutiesScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  await lowerCaptiveThresholds(world)
  const previous = await suite.registry.currentEpoch()
  for (let i = 0; i < 2; i += 1) await settleUsage(world, testWallet(), sellers[0]!.wallet, 200_000n, [MODEL])
  const epoch = previous + 1n
  const start = Number(await suite.registry.epochStartTime(epoch))
  const order = dutyOrder(epoch, auditors.map((auditor) => auditor.wallet.address))
  const byAddress = (address: string) => auditors.find((auditor) => auditor.wallet.address === getAddress(address))!
  const [primary, second, third] = order.map(byAddress) as [Auditor, Auditor, Auditor]
  const recorders = async () => (await eventsOf(world, world.addresses.epochBoundaries, BOUNDARY_RECORDED)).map((event) => [event.args['epoch'], event.args['recorder']])
  const stagers = async () => (await eventsOf(world, world.addresses.captiveBaseAudits, STAGED)).map((event) => [event.args['epoch'], event.args['agentId'], event.args['stager']])
  const captiveHit = async () => (await suite.captive.recordAt(previous, sellers[0]!.agentId)).captiveHit
  const duties = (auditor: Auditor) => {
    const result = runCli(world, auditor, ['duties'])
    assert.equal(result.status, 0, result.output)
    return result
  }

  await warpTo(provider, start + 30)
  // The epoch's first block is the chain head: blockhash() of it is zero until the next block, so nothing is sent.
  const atHead = runCli(world, primary, ['epoch', 'record'])
  assert.equal(atHead.status, 0, atHead.output)
  assert.match(atHead.output, /is the chain head; it is provable once the next block is mined/)
  assert.equal(await suite.boundaries.epochStartBlock(epoch), 0n)
  await provider.send('evm_mine', [])
  let branch = await snapshot(provider)

  // 1. The primary acts at once; numbers two and three wait for their turns.
  for (const auditor of [second, third]) assert.match(duties(auditor).output, /epoch boundary: .*is primary/)
  assert.deepEqual(await recorders(), [])
  assert.equal(await captiveHit(), false)
  duties(primary)
  assert.deepEqual(await recorders(), [[epoch, primary.wallet.address]], 'the primary recorded the boundary')
  assert.deepEqual(await stagers(), [[previous, sellers[0]!.agentId, primary.wallet.address]], 'the primary sent the captive audit')
  const show = runCli(world, third, ['epoch', 'show', '--epoch', String(epoch)])
  assert.equal(show.status, 0, show.output)
  assert.match(show.output, new RegExp(`First block: ${await suite.boundaries.epochStartBlock(epoch)} \\(0x[0-9a-f]{64}\\)`))
  for (const auditor of [second, third]) duties(auditor)
  assert.equal((await recorders()).length, 1, 'done once')
  assert.equal((await stagers()).length, 1, 'audited once')

  // 2. The primary is offline. Fifteen minutes in, number two's boundary turn (13 minutes) has opened, number three's
  // (20 minutes) has not; half the captive window in, number two's captive turn opens, number three's (75%) not.
  await revert(provider, branch)
  branch = await snapshot(provider)
  await warpTo(provider, start + 15 * 60)
  duties(third)
  assert.deepEqual(await recorders(), [], 'number three waits for its own turn')
  duties(second)
  assert.deepEqual(await recorders(), [[epoch, second.wallet.address]], 'number two recorded the boundary')
  assert.equal(await captiveHit(), false, 'the captive turn of number two opens at half its window')
  await warpTo(provider, start + GRACE_SECONDS / 2 + 60)
  duties(third)
  assert.equal(await captiveHit(), false, 'number three waits for 75%')
  duties(second)
  assert.deepEqual(await stagers(), [[previous, sellers[0]!.agentId, second.wallet.address]], 'number two sent the captive audit')

  // 3. The primary and number two are offline: number three records the boundary at twenty minutes and audits at 75%.
  await revert(provider, branch)
  await warpTo(provider, start + 21 * 60)
  const record = runCli(world, third, ['epoch', 'record'])
  assert.equal(record.status, 0, record.output)
  assert.deepEqual(await recorders(), [[epoch, third.wallet.address]], 'number three recorded the boundary')
  await warpTo(provider, start + (GRACE_SECONDS * 3) / 4 - 120)
  duties(third)
  assert.equal(await captiveHit(), false, 'not before 75% of the captive window')
  await warpTo(provider, start + (GRACE_SECONDS * 3) / 4 + 60)
  duties(third)
  assert.deepEqual(await stagers(), [[previous, sellers[0]!.agentId, third.wallet.address]], 'number three sent the captive audit')
}

/**
 * Two auditors audit a staked seller's model; one routes its rewards to a payout address from the next epoch on. Once
 * that epoch is claimable, `verifier rewards --claim` claims both audits in one batch, paid to the payout address, and
 * `--settle` sends the epoch's unpaid remainder once.
 */
async function rewardsScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, provider } = world
  const [a1, a2] = auditors as [Auditor, Auditor]
  const payout = testWallet().address
  await send(new Contract(await suite.auditorRegistry.backendAt(0), ['function setAuditorPayout(address auditor, address newPayout)'], a1.wallet).getFunction('setAuditorPayout')(a1.wallet.address, payout), provider)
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

  await warpTo(provider, Number(await suite.registry.epochStartTime(epoch + 2n)) + GRACE_SECONDS + 60)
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
  // The output-inflating Chat seller has a thinking setting: Chat output is judged only on calls that carry one.
  const suppressed = { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false }
  const shapes: Array<{ verdict: FixtureAudit['verdict']; behaviour: MockSellerBehaviour; paidPercent?: bigint; thinking?: typeof suppressed; clean: boolean }> = [
    { verdict: 'SAME', behaviour: HONEST, clean: true },
    { verdict: 'DIFF', behaviour: { ...HONEST, inflateInput: 1_500, inflateFrom: 2 }, clean: false },
    { verdict: 'DIFF', behaviour: { protocols: ['openai-chat-completions'], cache: 'exact', inflateOutputTo: 30 }, thinking: suppressed, clean: false },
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
    audit.billing = await signedBilling({
      audit, behaviour: shape.behaviour, ...(shape.paidPercent ? { paidPercent: shape.paidPercent } : {}), ...(shape.thinking ? { thinking: shape.thinking } : {}),
    })
    if (shape.clean) audit.inputOverhead = await signedInputOverhead({ audit, auditor: auditor.wallet, overhead: 0 })
    audits.push(audit)
  }
  return audits
}

async function writeRun(
  auditor: Auditor, runId: string, epoch: bigint, audits: FixtureAudit[], at: number,
  skipped?: Parameters<typeof writeSignedAuditRun>[0]['skipped'],
): Promise<void> {
  await writeSignedAuditRun({
    evidenceDir: auditor.evidenceDir, banksDir: auditor.banksDir, runId, epoch: epoch.toString(), auditor: auditor.wallet, audits,
    completedAt: new Date(at * 1_000).toISOString(), ...(skipped ? { skipped } : {}),
  })
}

/**
 * A run's captured offer of `seller` for the model at `multiple` times its reference price, as `OfferCapture` writes it:
 * metadata the seller's own key signed, so the excessive-price check can verify it.
 */
async function writeOffers(auditor: Auditor, runId: string, epoch: bigint, seller: World['sellers'][number], at: number, multiple = 10): Promise<void> {
  const reference = { inputUsdPerMillion: 1, outputUsdPerMillion: 3 }
  const offer = signedOfferFixture({
    privateKeyHex: seller.wallet.privateKey,
    service: MODEL,
    pricing: { inputUsdPerMillion: reference.inputUsdPerMillion * multiple, outputUsdPerMillion: reference.outputUsdPerMillion * multiple },
    receivedAt: at * 1_000,
  })
  assert.equal(offer.peerId, peerIdOf(seller.wallet))
  const file: CapturedOffersFileV1 = {
    version: 1, kind: 'antseed-verifier-captured-offers', runId, epoch: epoch.toString(),
    offers: [{ model: MODEL, agentId: seller.agentId.toString(), offer, cap: { model: MODEL, reference, source: 'configured' } }],
  }
  const path = capturedOffersPath(auditor.evidenceDir, runId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`)
}

/** The owner sets one billing check: on or off, and its penalty in bps (0 observes only). */
async function setBillingCheck(world: World, bit: number, enabled: boolean, penaltyBps: number): Promise<void> {
  const billing = new Contract(world.addresses.billingAudits, ['function setCheck(uint8 checkBit, (bool enabled, uint16 penaltyBps) config)'], world.deployer)
  await send(billing.getFunction('setCheck')(bit, { enabled, penaltyBps }), world.provider)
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

/** Buyers whose operator is set (keys are never reused across scenarios, so a revert never undoes one listed here). */
const operatorsSet = new Set<string>()

/**
 * A fresh buyer pays `seller` `amount` micro-USDC through a real channel: deposited by the deployer, reserved and settled
 * by the seller with the buyer's signatures, the services named in the SpendingAuth metadata. Returns the accrual.
 */
async function settleUsage(world: World, buyer: Wallet, seller: Wallet, amount: bigint, services: string[]): Promise<Settled> {
  const { provider, deployer, chain } = world
  const usdc = new Contract(chain['usdcContractAddress']!, ['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)'], deployer)
  const deposits = new Contract(chain['depositsContractAddress']!, ['function setOperator(address,address,uint256,bytes)', 'function deposit(address,uint256)'], deployer)
  const depositAmount = amount > 1_000_000n ? amount : 1_000_000n
  // A buyer that pays a second seller already has its operator.
  if (!operatorsSet.has(buyer.address)) {
    const operatorSig = await signSetOperator(buyer, makeDepositsDomain(31337, chain['depositsContractAddress']!), { operator: buyer.address, nonce: 0n })
    await send(deposits.getFunction('setOperator')(buyer.address, buyer.address, 0n, operatorSig), provider)
    operatorsSet.add(buyer.address)
  }
  await send(usdc.getFunction('mint')(deployer.address, depositAmount), provider)
  await send(usdc.getFunction('approve')(chain['depositsContractAddress']!, depositAmount), provider)
  await send(deposits.getFunction('deposit')(buyer.address, depositAmount), provider)

  const channels = new Contract(chain['channelsContractAddress']!, CHANNELS_ABI, seller.connect(provider))
  const domain = makeChannelsDomain(31337, chain['channelsContractAddress']!)
  const salt = testSalt()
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
    timeout: FORGE_TIMEOUT_MS,
  })
  if (result.status !== 0) throw new Error(`forge ${args.join(' ')} failed${result.error ? ` (${result.error.message})` : ''}:\n${result.stdout}\n${result.stderr}`)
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

