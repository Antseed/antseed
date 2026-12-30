import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'
import {
  Contract, ContractFactory, Interface, JsonRpcProvider, TypedDataEncoder, Wallet, ZeroAddress, ZeroHash, getAddress, id, keccak256, toUtf8Bytes,
  type AbstractSigner, type InterfaceAbi, type Log, type TransactionResponse,
} from 'ethers'
import { toPeerId } from '@antseed/node'
import { DEFAULT_DHT_CONFIG, DHTNode } from '@antseed/node/discovery'
import { teeControlFileName } from '@antseed/node/tee-status'
import {
  AUDITOR_ROLE, BILLING_CHECK, BILLING_VERDICT, KBF_V2_CHECK, MODEL_AUDIT_TYPES, TEE_AUDIT_TYPES, TEE_LEVEL, VERIFIER_VERDICT, VerificationV2Suite, billingFlag, modelHash, serviceHash,
  signBillingAudit, signModelAudit, signTeeAudit, type ModelAuditSubmission, type VerifierVerdict,
} from '@antseed/node/payments'
import { billingExchange } from '../cli/commands/verifier/exchange-billing.js'
import type { ExchangeContext, ExchangeModule } from '../cli/commands/verifier/exchange-context.js'
import { kbfExchange } from '../cli/commands/verifier/exchange-kbf.js'
import { loadRunConfirmations } from '../cli/commands/verifier/run.js'
import { acquireSubmitLock } from '../cli/commands/verifier/submit-workflow.js'
import { loadConfig } from '../config/loader.js'
import { FIXTURE_CONFIG, referenceFixture, signedBilling, signedInputOverhead, writeSignedAuditRun, type FixtureAudit } from './model-audit-fixtures.test-support.js'
import { acquirePidFileLock } from './atomic-files.js'
import { noteProgress, readVerifierRunManifest, writeVerifierRunManifest, writeVerifierStatus, type VerifierStatusV1 } from './audit-artifacts.js'
import type { AuditCheckId } from './audit-checks.js'
import { openAuditWindow } from './audit-window.js'
import { auditorRotationForModel } from './audit-assignment.js'
import { readPosts, type AuditorChannel } from './channel/channel.js'
import { ChannelNetwork } from './channel/network.js'
import { loadOwnState, ownStateDirectory, type OwnState } from './channel/own-state.js'
import { channelStorePath, loadChannelStore, type ChannelStore } from './channel/store.js'
import { channelView } from './channel/view.js'
import { modelAuditLedgerPath, readModelAuditLedger } from './model-audit.js'
import { configuredVerifierModels } from './model-config.js'
import { readModuleReports } from './module-reports.js'
import { epochQuestionSetPath } from './probe-bank.js'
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
const LOCALHOST = '127.0.0.1'
/** A lookup waits this long for the nodes of ended exchanges. */
const LOCAL_DHT = { allowPrivateIPs: true, bindHost: LOCALHOST, operationTimeoutMs: 1_000 }

/** Every run has keys of its own, so auditors of two runs on one machine never find each other. Set it to repeat a run: the rotation follows the keys. */
const KEY_SEED = process.env['ANTSEED_E2E_KEY_SEED'] ?? randomUUID()
let keyCount = 0
const testWallet = (): Wallet => new Wallet(keccak256(toUtf8Bytes(`antseed-verifier-v2-e2e:${KEY_SEED}:${++keyCount}`)))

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

/** A world whose chain also has the epoch boundaries and the billing audits. */
interface ModulesWorld extends World {
  contracts: World['contracts'] & Record<'boundaries' | 'billing', Contract>
}

test('V2 verification end to end: KBF V2 verdicts and multipliers, one vote per payout address, TEE attestations, rewards, epoch boundaries and billing audits', {
  skip: !RUN_ANVIL_E2E,
  timeout: 1_800_000,
}, async (t) => {
  t.diagnostic(`keys of this run: ANTSEED_E2E_KEY_SEED=${KEY_SEED}`)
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
        // This process counts the nonces it used, also when a scenario starts from the older chain again.
        for (const { address } of world.auditorWallets) await provider.send('anvil_setNonce', [address, `0x${(count * 1_000).toString(16)}`])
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
    await scenario('an auditor replaces its TEE attestation in the same epoch, and another one sends two signed NONE reports at once', replacedTeeScenario)
    await scenario('without the TEE module the other commands work as before and the TEE ones say what to set', withoutTeeScenario)
    await scenario('two signed DIFFs that a third auditor sends in one transaction are recorded at once, for their signers', signedAuditsScenario)
    const localScenario = (name: string, body: (channel: LocalChannel) => Promise<void>) => scenario(`exchange: ${name}`, async (current) => {
      await withMockIpfs(current, () => body(localChannel(current)))
    })
    await localScenario('evidence out of reach holds the other audits up until the first one is overdue', evidenceGoneScenario)
    await localScenario('a second auditor answers one DIFF after the other, and all its audits go out with the first', oneByOneScenario)
    await localScenario('evidence out of reach neither silences the auditor nor holds up other models', starvedScenario)
    await localScenario('evidence that could not be fetched once is sent before a stand-in is asked', fetchedAgainScenario)
    await localScenario('all parts of a model with more than 40 sellers are shared', partsScenario)
    await localScenario('damaged evidence of an own audit is replaced by its encrypted upload', damagedEvidenceScenario)
    await localScenario('two lapsed DIFFs are not sent any more, and a SAME found meanwhile stands', lapsedPairScenario)
    await localScenario('a lapsed audit is prepared again when its auditor is back', lapsedAuthorScenario)
    await localScenario('a lapsed audit is kept while a transaction with it is pending', lapsedPendingScenario)
    await localScenario('a DIFF that a lapsed one agrees with waits for an answer', lapsedAloneScenario)
    await localScenario('a confirmation is sent although a lapsed audit agrees with it', lapsedMixedScenario)
    await localScenario('a turn that is over passes on to the next auditor', turnOverScenario)
    await localScenario('what is not to be shared or sent stays here', refusedScenario)
    await localScenario('an audit with a wrong signature is not shared', wrongSignatureScenario)
    await localScenario('an audit whose auditor was removed is never sent', removedScenario)
    await localScenario('an UNDETERMINED is not sent while the DIFF it answers is not, nor once that DIFF is gone', undecidedAloneScenario)
    await localScenario('a signed SAME never clears a DIFF recorded after it', lateSameScenario)
    await localScenario('a SAME overtaken by a confirmed DIFF during its upload is not shared', overtakenScenario)
    await localScenario('audits that others sent meanwhile are not sent again', meanwhileScenario)
    const connected = <W extends World>(body: (world: W, disconnect: Disconnect) => Promise<void>) => async (current: W) => {
      const disconnect = await connectAuditors(current)
      try {
        await body(current, disconnect)
      } finally {
        await disconnect()
      }
    }
    const channelScenario = (name: string, body: (world: World, disconnect: Disconnect) => Promise<void>) => scenario(`auditor channel: ${name}`, connected(body))
    await channelScenario('a second auditor that agrees sends both audits at once, and nothing shows before', agreeScenario)
    await channelScenario('a second auditor that disagrees sends both audits, and the SAME stands', disagreeScenario)
    await channelScenario('a second auditor that stays undecided sends both audits, and the third one confirms the DIFF on-chain', undecidedScenario)
    await channelScenario('a second auditor that goes offline is passed over, and the third one confirms', secondOfflineScenario)
    await channelScenario('without an answer the first audit goes out alone after a day and is confirmed on-chain', nobodyAnswersScenario)
    await channelScenario('an audit whose auditor went offline is sent by another one', senderOfflineScenario)
    await channelScenario('a DIFF whose first audit nobody can send is confirmed by a third auditor', lostScenario)
    await channelScenario('a stand-in that finds the DIFF of a lapsed audit waits for the next auditor, whose confirmation is sent', lapsedStandInScenario)
    await channelScenario('a first exchange waits for slow DHT nodes', slowDhtScenario)
    await channelScenario('an audit nobody got before a crash is decided again, or shared as it is', crashScenario)
    await channelScenario('damaged channel files are rebuilt from the others, and no DIFF goes out alone', damagedScenario)
    await channelScenario('damaged channel files with nobody in reach stop everything that sends', damagedAloneScenario)
    await channelScenario('a third auditor that took a confirmation on keeps it when the second one comes back', backOnlineScenario)
    await channelScenario('a model a stand-in audits is left to it', takenOverScenario)
    await channelScenario('a stand-in that comes back leaves the model to the next one that took it over', standInBackScenario)
    const teeChannelScenario = (name: string, body: (channel: TeeChannel) => Promise<void>, roles?: readonly number[]) => (
      channelScenario(name, (current) => withTeeChannel(current, body, roles))
    )
    await teeChannelScenario('two failed TEE checks revoke an attestation in one transaction, and nothing shows before', noneConfirmedScenario)
    await teeChannelScenario('a failed TEE check that another auditor\'s pass answers stays off the chain when the seller passes a day later', nonePassedScenario)
    await teeChannelScenario('a failed TEE check nobody answers goes out alone after a day and the author\'s last check, and is confirmed on-chain', noneAloneScenario)
    await teeChannelScenario('a seller that goes offline after a failed TEE check does not keep it off the chain', noneOfflineScenario)
    await teeChannelScenario('after the round moved a failed TEE check is made again', noneRoundScenario)
    await teeChannelScenario('a failed TEE check outlives a damaged state and still waits for the second one', noneDamagedScenario)
    await teeChannelScenario('an auditor with only the TEE role confirms a failed TEE check, and one with only the KBF role is not asked', noneConfirmedScenario, [
      AUDITOR_ROLE.KBF | AUDITOR_ROLE.TEE_ATTESTATION, AUDITOR_ROLE.TEE_ATTESTATION, AUDITOR_ROLE.KBF,
    ])
    await channelScenario('alone in the channel every audit is sent as without one', aloneScenario)
    await channelScenario('a run submitted by its id is sent as it is', oneRunScenario)
    await channelScenario('with nobody in reach every audit is sent as without a channel', channelDownScenario)
    await channelScenario('another auditor reaches a running watch on its port, and the watch stops cleanly', watchScenario)
    await scenario('rewards are claimed to the payout address once the claim delay is over', rewardsScenario)
    const modules = (body: (world: ModulesWorld) => Promise<void>) => async (core: World) => body(await withModules(core))
    await scenario('verifier epoch record proves and stores the epoch\'s first block from its real headers', modules(boundaryScenario))
    await scenario('a billing FAULT from two auditors cuts seller and buyer and cancels the KBF bonus', modules(billingFaultScenario))
    await scenario('as deployed, overbilling that two auditors find is recorded and cuts nothing', async (world) => (
      overbillingObservedScenario(await withModules(world, { penalties: false }))
    ))
    await scenario('after a billing FAULT, the next epoch\'s two CLEANs from assigned auditors make the seller neutral again', modules(billingReplacementScenario))
    await scenario('two keys with one payout address are one billing vote', modules(billingSharedPayoutScenario))
    await scenario('the billing rewards are claimed with the KBF ones, to the payout address', modules(billingRewardsScenario))
    const billingScenario = (name: string, body: (channel: LocalChannel, world: ModulesWorld) => Promise<void>) => localScenario(name, async ({ world }) => {
      const withBilling = await withModules(world)
      await body(localChannel(withBilling), withBilling)
    })
    await billingScenario('a billing FAULT and the CLEAN that answers it go out together', faultClearedScenario)
    await billingScenario('a billing FAULT nobody answers goes out alone after a day and is confirmed on-chain', faultAloneScenario)
    await billingScenario('a model with a DIFF and a billing FAULT waits for the answers to both', diffAndFaultScenario)
    await billingScenario('evidence that shows a FAULT waits until the FAULT is shared, and then for its answer', faultBesideAnswerScenario)
    await billingScenario('a DIFF and a billing FAULT of one auditor are shared together, or neither of them', togetherScenario)
    await billingScenario('a first auditor whose upload fails shares neither its DIFF nor its FAULT, so nobody sends one alone', togetherFirstScenario)
    await billingScenario('a model audit overtaken during the upload of its billing audit takes that one back too', togetherOvertakenScenario)
    await billingScenario('all parts of a model are shared at once when its billing audits show a DIFF', togetherPartsScenario)
    await billingScenario('a billing FAULT among more than 40 sellers goes out in one transaction with its confirmation', faultPartsScenario)
    await billingScenario('a billing FAULT the second auditor neither confirms nor clears goes out alone when nobody else is in reach', (channel) => faultUndecidedScenario(channel, false))
    await billingScenario('a billing FAULT that two auditors neither confirm nor clear goes out alone after the second of them', (channel) => faultUndecidedScenario(channel, true))
    await billingScenario('a second auditor that stays undecided on a billing FAULT sends both audits, and the FAULT keeps waiting', faultUnsureScenario)
    await billingScenario('a tokenizer mismatch counts with one auditor and is not shared first', tokenizerAloneScenario)
    await billingScenario('a tokenizer mismatch that only the second auditor finds is sent with its confirmation of a DIFF', tokenizerSecondScenario)
    await billingScenario('a billing FAULT signed before the owner changed its check is not sent, and prepared again', checkChangedScenario)
    await scenario('auditor channel: a billing FAULT holds the model on both contracts, and a second auditor that agrees sends both', modules(connected(faultConfirmedScenario)))
    await scenario('auditor channel: a damaged state is rebuilt with the audits of both contracts', modules(connected(faultDamagedScenario)))
    await scenario('auditor channel: a confirmation of a billing FAULT still counts once the FAULT has gone on-chain alone', modules(connected(faultOvertakenScenario)))
    await scenario('auditor channel: auditors with only one of the roles share and answer what is theirs', modules(connected(oneRoleScenario)))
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
 * The overbilling and cache checks, which start without a penalty, get one, so that they make a FAULT; not with
 * `penalties` false.
 * Every auditor gets the billing role, and fresh data dirs whose config names the two contracts.
 */
async function withModules(core: World, { penalties: withPenalties = true } = {}): Promise<ModulesWorld> {
  const { provider, contracts: { gate, pools, identity, auditorRegistry, rewards } } = core
  const owner = new Wallet(DEPLOYER_KEY).address
  const boundaries = await deployContract(provider, 'AntseedEpochBoundaries', [gate.target, ZeroAddress])
  const billing = await deployContract(provider, 'AntseedBillingAudits', [auditorRegistry.target, rewards.target, pools.target, identity.target, owner])
  await owned(core, 'rewards', 'setAudit', billing.target, true)
  await owned(core, 'registry', 'setModule', BILLING_SLOT, billing.target, await guardrails({ enabled: true, canRevokeBonuses: true }))
  for (const wallet of core.auditorWallets) await owned(core, 'auditorRegistry', 'setAuditorRoles', wallet.address, AUDITOR_ROLE.KBF | AUDITOR_ROLE.BILLING)
  const penalties = [[BILLING_CHECK.INPUT_OVERBILL, 1_000], [BILLING_CHECK.OUTPUT_OVERBILL, 5_000], [BILLING_CHECK.IMPOSSIBLE_CACHE, 5_000]] as const
  if (withPenalties) await send(billing.getFunction('setChecks')(penalties.map(([bit]) => bit), penalties.map(([, penaltyBps]) => ({ enabled: true, penaltyBps, requiredReports: 2 }))), provider)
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
  await send((contracts.kbf.connect(siblingWallet) as Contract).getFunction('submitModelAudits')([[
    siblingWallet.address, epoch, modelHash(MODEL), keccak256(toUtf8Bytes('sibling evidence')), 'ipfs://bafysiblingevidence',
    [[swapped.agentId, serviceHash(MODEL), VERIFIER_VERDICT.DIFF, 1 << KBF_V2_CHECK.QUESTIONS]], '0x',
  ]]), provider)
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
  await send((contracts.kbf.connect(siblingWallet) as Contract).getFunction('submitModelAudits')([[
    siblingWallet.address, epoch, modelHash(MODEL), keccak256(toUtf8Bytes('own seller')), 'ipfs://bafyownseller',
    [[own.agentId, serviceHash(MODEL), VERIFIER_VERDICT.SAME, 0]], '0x',
  ]]), provider)
  assert.equal(await verdictOf(world, own), VERIFIER_VERDICT.NONE, 'the contract records nothing')
  await writeRun(world, other, 'independent', { SAME: [own] }, epoch)
  submit(world, other)
  assert.equal(await verdictOf(world, own), VERIFIER_VERDICT.SAME, 'another operator audits it')
}

const IMAGE_DIGEST = `0x${'ab'.repeat(32)}`
const TEE_RESULTS = {
  node: { level: TEE_LEVEL.NODE, imageDigest: IMAGE_DIGEST, reason: 'node attested', inconclusive: false },
  full: { level: TEE_LEVEL.FULL_STACK, imageDigest: IMAGE_DIGEST, reason: 'node, provider TDX and GPU confidential computing attested', inconclusive: false },
  noUpstream: { level: TEE_LEVEL.NODE, imageDigest: IMAGE_DIGEST, reason: 'node attested; provider TDX not attested', inconclusive: false, upstreamAbsent: true },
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
    tee.simulateSubmit(siblingWallet.address, [{
      auditor: siblingWallet.address, epoch, round: await tee.currentRound(seller.agentId), agentId: seller.agentId, owner: seller.wallet.address,
      level: TEE_LEVEL.FULL_STACK, imageDigest: IMAGE_DIGEST, evidenceHash: keccak256(toUtf8Bytes('sibling evidence')), signature: '0x',
    }]),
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
    tee.simulateSubmit(siblingWallet.address, [{
      auditor: siblingWallet.address, epoch, round: await tee.currentRound(own.agentId), agentId: own.agentId, owner: own.wallet.address,
      level: TEE_LEVEL.FULL_STACK, imageDigest: IMAGE_DIGEST, evidenceHash: keccak256(toUtf8Bytes('own seller')), signature: '0x',
    }]),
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

/** A seller upgrades within the epoch; later two auditors sign a NONE and a third sends both. The contract must accept what `signTeeAudit` signs. */
async function replacedTeeScenario(world: World): Promise<void> {
  const { suite, sellers, auditors, contracts, provider } = world
  const tee = suite.tee!
  const [first, second] = auditors as [Auditor, Auditor]
  const { agentId, wallet: { address: owner } } = sellers[0]!
  for (const auditor of [first, second]) await reportTee(world, auditor, agentId, 'node')
  assert.equal((await tee.latestAttestation(agentId)).level, TEE_LEVEL.NODE)

  assert.match(await reportTee(world, first, agentId, 'full'), /reported level 2 for agent 1/)
  assert.match(await reportTee(world, first, agentId, 'full'), /already reported agent 1 with the same result/)
  assert.match(await reportTee(world, first, agentId, 'noUpstream'), /this payout reported agent 1 FULL_STACK .*nothing is reported yet/)
  await reportTee(world, second, agentId, 'full')
  assert.equal((await tee.latestAttestation(agentId)).level, TEE_LEVEL.FULL_STACK)
  assert.deepEqual(await multipliersOf(world, agentId), [12_500, 12_500, false])
  assert.equal((await teeEvents(world, TEE_SUBMITTED)).length, 4)

  const sender = testWallet().connect(provider)
  await fund(provider, sender.address)
  await owned(world, 'auditorRegistry', 'setAuditorRoles', sender.address, AUDITOR_ROLE.TEE_ATTESTATION)
  const epoch = EPOCH + 1n
  await enterEpoch(world, epoch, 3_600)
  assert.equal(id(TypedDataEncoder.from(TEE_AUDIT_TYPES).encodeType('TeeAudit')), await contracts.tee.getFunction('TEE_AUDIT_TYPEHASH')())
  const domain = await tee.signingDomain()
  const round = await tee.currentRound(agentId)
  const signed = await Promise.all([first, second].map((auditor) => signTeeAudit(auditor.wallet, domain, {
    epoch, round, agentId, owner, level: TEE_LEVEL.NONE, imageDigest: ZeroHash, evidenceHash: id(`evidence of ${auditor.name}`),
  })))
  const refusal = (from: string, audits: typeof signed) => tee.simulateSubmit(from, audits).then(() => null, (error: unknown) => tee.errorName(error))
  assert.equal(await refusal(testWallet().address, signed), 'NotAuditor')
  assert.equal(await refusal(sender.address, [signed[0]!, { ...signed[1]!, evidenceHash: id('other evidence') }]), 'InvalidSignature')
  await tee.submitTeeAttestations(sender, signed)
  assert.equal(await tee.isTeeVerified(agentId), false, 'one transaction revokes it')
  assert.deepEqual((await teeEvents(world, TEE_SUBMITTED)).slice(4).map((event) => [event.args['auditor'], event.args['level'], event.args['reports']]),
    [[first.wallet.address, 0n, 1n], [second.wallet.address, 0n, 2n]])
}

/** What an auditor's buyer finds when it checks the seller's TEE. */
const TEE_CHECKS = {
  pass: { sellerNodeVerified: true, claims: [
    { claim: 'antseed-verifier:seller-node-tee-genuine', ok: true, detail: `genuine Intel TDX quote (TCB UpToDate); Antseed TEE seller image 0.0.0-test (sha256:${IMAGE_DIGEST.slice(2)}) on dstack test, bound to this connection; bound to this round (antseed-rd-v1)` },
    { claim: 'antseed-verifier:seller-bound', ok: true },
  ] },
  fail: { sellerNodeVerified: false, claims: [{ claim: 'antseed-verifier:seller-node-tee-genuine', ok: false, detail: 'TCB status not acceptable: OutOfDate' }] },
  offline: { sellerNodeVerified: false, unavailable: true, reason: 'timed out', claims: [] },
}

/** A seller that two auditors attested as NODE, and which fails the first one's check now. Every auditor has a running buyer. */
interface TeeChannel {
  world: World
  first: Auditor
  second: Auditor
  third: Auditor
  seller: Seller
  finds: (auditor: Auditor, finding: keyof typeof TEE_CHECKS) => void
  /** How often its buyer checked the seller. */
  checks: (auditor: Auditor) => number
  attest: (auditor: Auditor) => Promise<string>
  /** The auditors of the NONEs on-chain, one list per transaction. */
  sent: () => Promise<string[][]>
}

async function withTeeChannel(world: World, body: (channel: TeeChannel) => Promise<void>, roles?: readonly number[]): Promise<void> {
  const [first, second, third] = world.auditors as [Auditor, Auditor, Auditor]
  const seller = world.sellers[0]!
  for (const [index, role] of (roles ?? []).entries()) await owned(world, 'auditorRegistry', 'setAuditorRoles', world.auditors[index]!.wallet.address, role)
  const peerId = toPeerId(seller.wallet.address.slice(2).toLowerCase())
  const findings = new Map<string, keyof typeof TEE_CHECKS>()
  const counts = new Map<string, number>()
  const server = createHttpServer(async (request, response) => {
    for await (const _ of request);
    const auditor = request.headers.authorization!.slice('Bearer '.length)
    counts.set(auditor, (counts.get(auditor) ?? 0) + 1)
    response.end(JSON.stringify({ evidence: [{
      peerId, verifierId: 'antseed-verifier', fingerprint: 'x', checkedAt: Date.now(), expiresAt: Date.now() + 60_000, ...TEE_CHECKS[findings.get(auditor) ?? 'fail'],
    }] }))
  })
  server.listen(0, LOCALHOST)
  await once(server, 'listening')
  try {
    const { port } = server.address() as AddressInfo
    for (const { dataDir, wallet } of world.auditors) {
      await writeFile(join(dataDir, teeControlFileName(port)), JSON.stringify({ token: wallet.address }))
      await writeFile(join(dataDir, 'buyer.state.json'), JSON.stringify({
        state: 'connected', pid: process.pid, port, discoveredPeers: [{ peerId, providers: ['example'], lastSeen: Date.now(), capabilities: ['verifier.antseed-verifier'] }],
      }))
    }
    for (const auditor of [first, second]) await reportTee(world, auditor, seller.agentId, 'node')
    assert.equal(await world.suite.tee!.isTeeVerified(seller.agentId), true)
    for (const auditor of [first, second, third, first, second]) await exchange(world, auditor)
    const channel: TeeChannel = {
      world, first, second, third, seller,
      finds: ({ wallet }, finding) => { findings.set(wallet.address, finding) },
      checks: ({ wallet }) => counts.get(wallet.address) ?? 0,
      attest: async (auditor) => {
        const { status, output } = await spawnCli(world, auditor, ['tee', 'attest', '--all'])
        assert.equal(status, 0, output)
        return output
      },
      sent: async () => {
        const transactions = new Map<string, string[]>()
        for (const event of await teeEvents(world, TEE_SUBMITTED)) {
          if (Number(event.args['level']) !== TEE_LEVEL.NONE) continue
          transactions.set(event.transactionHash, [...transactions.get(event.transactionHash) ?? [], String(event.args['auditor'])])
        }
        return [...transactions.values()]
      },
    }
    // The first check of `--all` on this computer, though the seller is attested: there is no record of an earlier one.
    assert.match(await channel.attest(first), /goes to the other auditors first/)
    assert.match(await channel.attest(first), /waits for the other auditors/)
    assert.equal(channel.checks(first), 1)
    await exchange(world, first)
    assert.deepEqual(await channel.sent(), [], 'nothing on-chain')
    await body(channel)
  } finally {
    server.close()
  }
}

async function noneConfirmedScenario({ world, first, second, third, seller, checks, sent }: TeeChannel): Promise<void> {
  await exchange(world, second)
  assert.deepEqual(await sent(), [[first.wallet.address, second.wallet.address]])
  assert.equal(await world.suite.tee!.isTeeVerified(seller.agentId), false)
  for (const auditor of [third, first, second]) assert.match((await exchange(world, auditor)).output, /; 0 of this auditor's audits wait there/)
  assert.deepEqual([first, second, third].map(checks), [1, 1, 0], 'nobody checks again')
  assert.equal((await sent()).length, 1)
}

async function noneDamagedScenario({ world, first, second, checks, attest, sent }: TeeChannel): Promise<void> {
  await writeFile(channelFiles(world, first).own, '{"version":1,"epo')
  assert.match((await spawnCli(world, first, ['tee', 'attest', '--all'])).output, /is damaged \(/)
  assert.match((await exchange(world, first)).output, /rebuilt from what the others have: 1 shared audit\(s\)/)
  assert.match(await attest(first), /waits for the other auditors/)
  assert.deepEqual([await sent(), checks(first)], [[], 1])
  await exchange(world, second)
  assert.deepEqual(await sent(), [[first.wallet.address, second.wallet.address]])
}

async function nonePassedScenario({ world, first, second, seller, finds, checks, sent }: TeeChannel): Promise<void> {
  finds(second, 'pass')
  for (let round = 0; round < 2; round += 1) await exchange(world, second)
  assert.equal(checks(second), 1, 'one check is its answer')
  assert.match((await exchange(world, first)).output, /1 found that the seller passes/)
  await warpBy(world, 24 * 3_600)
  finds(first, 'pass')
  assert.match((await exchange(world, first)).output, /; 0 of this auditor's audits wait there/)
  assert.equal(checks(first), 2)
  assert.deepEqual(await sent(), [])
  assert.equal(await world.suite.tee!.isTeeVerified(seller.agentId), true)
}

async function noneAloneScenario({ world, first, second, seller, attest, checks, sent }: TeeChannel): Promise<void> {
  await warpBy(world, 23 * 3_600)
  await exchange(world, first)
  assert.deepEqual([await sent(), checks(first)], [[], 1])
  await warpBy(world, 3_600)
  await exchange(world, first)
  assert.deepEqual([await sent(), checks(first)], [[[first.wallet.address]], 2])
  assert.equal(await world.suite.tee!.isTeeVerified(seller.agentId), true, 'one NONE is below the quorum')
  // It is public now, so the second one need not wait.
  assert.match(await attest(second), /reported level 0/)
  assert.deepEqual(await sent(), [[first.wallet.address], [second.wallet.address]])
  assert.equal(await world.suite.tee!.isTeeVerified(seller.agentId), false)
}

async function noneOfflineScenario({ world, first, second, finds, checks, sent }: TeeChannel): Promise<void> {
  finds(second, 'offline')
  for (let round = 0; round < 2; round += 1) await exchange(world, second)
  assert.equal(checks(second), 2, 'no answer yet, so it tries again')
  await warpBy(world, 24 * 3_600)
  finds(first, 'offline')
  await exchange(world, first)
  assert.deepEqual([await sent(), checks(first)], [[[first.wallet.address]], 2])
}

async function noneRoundScenario({ world, first, second, third, seller, checks, sent }: TeeChannel): Promise<void> {
  await owned(world, 'auditorRegistry', 'setAuditorRoles', third.wallet.address, 0)
  await exchange(world, second)
  assert.deepEqual([await sent(), checks(second)], [[], 0], 'the NONE of the old round is no request')
  await exchange(world, first)
  assert.deepEqual([await sent(), checks(first)], [[], 2])
  await exchange(world, second)
  assert.deepEqual(await sent(), [[first.wallet.address, second.wallet.address]])
  assert.equal(await world.suite.tee!.isTeeVerified(seller.agentId), false)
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

/** Two auditors sign a DIFF on one seller; a third sends both. The contract must accept what `signModelAudit` signs. */
async function signedAuditsScenario(world: World): Promise<void> {
  const { suite: { kbf, rewards }, sellers, auditorWallets, provider } = world
  const [first, second, sender] = auditorWallets as [Wallet, Wallet, Wallet]
  const [honest, swapped] = sellers as [World['sellers'][number], World['sellers'][number]]
  const domain = await kbf.signingDomain()
  const typeHash = await world.contracts.kbf.getFunction('MODEL_AUDIT_TYPEHASH')() as string
  assert.equal(id(TypedDataEncoder.from(MODEL_AUDIT_TYPES).encodeType('ModelAudit')), typeHash)

  const signedBy = async (auditor: Wallet): Promise<ModelAuditSubmission> => {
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

  const refusal = async (from: string, batch: readonly ModelAuditSubmission[]): Promise<string | null> => (
    kbf.simulateSubmit(from, batch).then(() => null, (error: unknown) => kbf.errorName(error))
  )
  assert.equal(await refusal(testWallet().address, audits), 'NotAuditor')
  assert.equal(await refusal(sender.address, [audits[0]!, { ...audits[1]!, evidenceHash: id('other evidence') }]), 'InvalidSignature')
  const unsigned = [{ ...audits[0]!, signature: '0x' }, audits[1]!]
  assert.equal(await refusal(sender.address, unsigned), 'InvalidSignature')
  assert.equal(await refusal(first.address, unsigned), null, 'only the sender\'s own audit goes without a signature')
  assert.equal(await refusal(sender.address, audits), null)

  const sent = await kbf.submitModelAudits(sender, audits)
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
  const [first, second, third] = rotationOf(world)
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
  const [log] = await readdir(join(second.evidenceDir, 'logs'))
  assert.match(await readFile(join(second.evidenceDir, 'logs', log!), 'utf8'), / exchange.*Submitted 2 audit\(s\)/)
  const bundled = runCli(world, second, ['logs', '--bundle', '--out', join(world.directory, `${world.tag}.log.gz`)])
  assert.match(bundled.output, /not on-chain yet, so do not post it publicly/)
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

/** The second auditor audits the seller as often as a confirmation may, and decides nothing. */
async function stayUndecided(world: World, second: Auditor, seller: Seller, sharedAt: number): Promise<void> {
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  // An undecided confirmation is audited again before it counts as an answer.
  for (const attempt of [1, 2]) {
    await writeRun(world, second, `second-${attempt}`, { UNDETERMINED: [seller] }, EPOCH, { checks: ['kbf'], reportedAt: sharedAt })
    await warpBy(world, 2 * 3_600)
  }
}

async function undecidedScenario(world: World): Promise<void> {
  const { first, second, third, swapped, sharedAt } = await shareDiff(world)
  await stayUndecided(world, second, swapped, sharedAt)
  await exchange(world, first)
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [], 'no answer yet')
  await exchange(world, second)
  await assertSentTogether(world, [first, second])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.UNDETERMINED)
  await exchange(world, third)
  // The DIFF still has one of its two reports, so only the third auditor is asked. Neither audit goes out a second time.
  assert.deepEqual(await askedToConfirm(world, second), [])
  await withMockIpfs(world, async () => assert.deepEqual(await askedToConfirm(world, third), [String(swapped.agentId)]))
  for (const auditor of [first, second]) {
    await exchange(world, auditor)
    submit(world, auditor)
  }
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 2)

  await writeRun(world, third, 'third', { DIFF: [swapped] })
  await exchange(world, third)
  submit(world, third)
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
  // Its last post is hours old, so the channel does not work now; the audit is known to the others all the same.
  submit(world, first)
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

async function lostScenario(world: World): Promise<void> {
  const { second, third, swapped, sharedAt } = await shareDiff(world)
  for (const { cid } of await uploadsOf(world)) await rm(join(world.directory, 'ipfs-store', cid, 'evidence.bin'))
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await exchange(world, second, { status: 1 })
  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  await exchange(world, second)
  await assertSentTogether(world, [second])

  await exchange(world, third, { status: 1 })
  assert.deepEqual(await askedToConfirm(world, third), [], 'the first one may still be sent')
  await warpTo(world.provider, sharedAt + 26 * 3_600)
  for (const auditor of [second, third]) await exchange(world, auditor)
  // It reads the second one's evidence for this.
  await withMockIpfs(world, async () => assert.deepEqual(await askedToConfirm(world, third), [String(swapped.agentId)]))
  await writeRun(world, third, 'third', { DIFF: [swapped] })
  submit(world, third)
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
}

async function lapsedStandInScenario(world: World): Promise<void> {
  const { second, third, swapped, sharedAt } = await shareDiff(world)
  const other = world.sellers[2]!
  await hideEvidence(world)
  await exchange(world, third)
  await warpTo(world.provider, sharedAt + 26 * 3_600 + 1_800)
  for (const auditor of [second, third, second]) {
    await noteProgress(auditor.evidenceDir)
    await exchange(world, auditor)
  }
  assert.match(runCli(world, second, ['run', '--skip-version-check']).output, new RegExp(`Stand-in: ${MODEL}:`))
  await writeRun(world, second, 'second-1', { DIFF: [swapped] })
  await exchange(world, second)
  submit(world, second)
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 0, 'the lapsed DIFF is no answer')
  await warpBy(world, 60)
  await writeRun(world, second, 'second-2', { DIFF: [other] })
  await exchange(world, second)

  await warpBy(world, 2 * 3_600)
  for (const auditor of [second, third]) await exchange(world, auditor)
  await withMockIpfs(world, async () => assert.deepEqual((await askedToConfirm(world, third)).sort(), [String(swapped.agentId), String(other.agentId)]))
  await writeRun(world, third, 'third', { DIFF: [swapped, other] })
  await exchange(world, third)
  await assertSentTogether(world, [second, second, third])
  assert.deepEqual([await verdictOf(world, swapped), await verdictOf(world, other)], [VERIFIER_VERDICT.DIFF, VERIFIER_VERDICT.DIFF])
}

async function slowDhtScenario(world: World): Promise<void> {
  const [auditor] = world.auditors as [Auditor]
  const env = { E2E_DHT_DELAY_MS: '12000' }
  const { output } = await exchange(world, auditor, { env })
  assert.doesNotMatch(output, /no other auditor heard from this one/)
  assert.ok((await storeOf(world, auditor)).addresses[world.listener.address])
  await writeRun(world, auditor, 'first', { DIFF: [world.sellers[1]!] })
  await exchange(world, auditor, { env })
  assert.match(submit(world, auditor).output, /goes to the other auditors first/)
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [])
}

async function crashScenario(world: World): Promise<void> {
  const { first, second, third, swapped } = await shareDiff(world)
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { SAME: [swapped] })
  await crashBeforeSharing(world, second)

  await warpBy(world, 2 * 3_600)
  await exchange(world, third)
  await writeRun(world, third, 'third', { DIFF: [swapped] })
  await crashBeforeSharing(world, third)
  const encrypted = async () => (await uploadsOf(world)).filter(({ files }) => files.includes('evidence.bin')).length
  const before = await encrypted()
  await exchange(world, third)
  assert.equal(await encrypted(), before, 'the same audit is not signed and uploaded a second time')
  await assertSentTogether(world, [first, third])

  await warpBy(world, 600)
  await exchange(world, second)
  submit(world, second)
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF, 'the SAME nobody got is a third opinion by now')
}

/** An exchange killed once it has signed an audit, before any other auditor gets it. */
async function crashBeforeSharing(world: World, auditor: Auditor): Promise<void> {
  const { output } = await exchange(world, auditor, { status: null, env: { E2E_KILL_AT: 'signed; the other auditors get it' } })
  assert.match(output, /signed; the other auditors get it/)
}

function channelFiles(world: World, { dataDir }: Auditor): { own: string; posts: string } {
  const registry = world.suite.auditorRegistry.contractAddress
  return { own: join(ownStateDirectory(dataDir, 31337, registry), 'state.json'), posts: channelStorePath(dataDir, 31337, registry) }
}

/** `submit` fails and says why, and nothing is on-chain. */
async function assertSubmitStops(world: World, auditor: Auditor, why: RegExp): Promise<void> {
  const { status, output } = runCli(world, auditor, ['submit', '--yes', '--skip-version-check'])
  assert.notEqual(status, 0, output)
  assert.match(output, why)
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [])
}

async function damagedScenario(world: World): Promise<void> {
  const { first, second, swapped } = await shareDiff(world)
  const files = channelFiles(world, first)
  for (const damaged of [[files.own], [files.posts], [files.own, files.posts]]) {
    for (const path of damaged) await writeFile(path, '{"version":1,"epo')
    await assertSubmitStops(world, first, /is damaged \(.*`antseed verifier exchange`/)
    const { output } = await exchange(world, first)
    if (damaged.includes(files.own)) assert.match(output, /rebuilt from what the others have: 1 shared audit\(s\)/)
    if (damaged.includes(files.posts)) assert.match(output, /is read again from them/)
    assert.match(output, /1 of this auditor's audits wait there/)
    assert.match(submit(world, first).output, /goes to the other auditors first/)
    assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [])
  }
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  await exchange(world, first)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await exchange(world, second)
  await assertSentTogether(world, [first, second])
  for (const auditor of [first, second]) {
    await exchange(world, auditor)
    submit(world, auditor)
  }
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 2, 'nothing is sent twice')
}

async function damagedAloneScenario(world: World, disconnect: Disconnect): Promise<void> {
  const { first } = await shareDiff(world)
  const files = channelFiles(world, first)
  await disconnect()
  // The posts alone: what is held is known, but not whether the channel works.
  await writeFile(files.posts, '')
  await exchange(world, first)
  await assertSubmitStops(world, first, /files were damaged and rebuilt.*nothing is sent for another \d+ minute/)
  // What is held: nobody can say what of it the others have.
  await writeFile(files.own, '')
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { output } = await exchange(world, first, { status: 1 })
    assert.match(output, /state\.json\) and no other auditor is in reach to rebuild it from/)
  }
  await assertSubmitStops(world, first, /is damaged/)
}

async function backOnlineScenario(world: World): Promise<void> {
  const { first, second, third, swapped } = await shareDiff(world)
  await exchange(world, second) // Its turn, and then it goes silent.
  await warpBy(world, CONFIRMATION_SECONDS - 600)
  await exchange(world, third)
  await warpBy(world, 900)
  await exchange(world, first)
  assert.deepEqual(await askedToConfirm(world, third), [], 'its turn, but nobody was told yet: the second one could come back and audit too')
  await exchange(world, third)
  assert.deepEqual(await askedToConfirm(world, third), [String(swapped.agentId)], 'the second one was not heard for an hour')
  await exchange(world, second)
  await exchange(world, third)
  assert.deepEqual(await askedToConfirm(world, second), [])
  assert.deepEqual(await askedToConfirm(world, third), [String(swapped.agentId)])
  await writeRun(world, third, 'third', { DIFF: [swapped] })
  await exchange(world, third)
  await assertSentTogether(world, [first, third])
}

async function takenOverScenario(world: World): Promise<void> {
  const [assigned, standIn] = rotationOf(world)
  for (const auditor of [assigned, standIn, assigned]) await exchange(world, auditor)
  await warpBy(world, 13 * 3_600)
  await noteProgress(standIn.evidenceDir)
  const lock = await acquirePidFileLock(join(standIn.evidenceDir, '.run.lock'))
  await writeVerifierStatus(standIn.evidenceDir, {
    state: 'running', runId: 'takeover', auditsCompleted: 0, models: [MODEL, 'glm-5.2'], confirmationOnly: ['glm-5.2'],
  } as VerifierStatusV1)
  try {
    await exchange(world, standIn)
    await exchange(world, assigned)
  } finally {
    await lock.release()
  }
  const { state } = (await storeOf(world, assigned)).posts[standIn.wallet.address]!
  assert.deepEqual(state.working, [modelHash(MODEL)])
  assert.ok(await chainTime(world.provider) - state.progressAt < 600, 'its progress is not that of its first exchange')
  // No buyer runs there, so the run ends after its plan.
  const { output } = runCli(world, assigned, ['run', '--skip-version-check'])
  assert.match(output, new RegExp(`Leaving ${MODEL} out: another auditor took it over`))
}

async function standInBackScenario(world: World): Promise<void> {
  const [assigned, second, third] = rotationOf(world)
  for (const auditor of [assigned, second, third, assigned, second, assigned]) await exchange(world, auditor)
  await warpBy(world, 11 * 3_600)
  await noteProgress(second.evidenceDir)
  await exchange(world, second)
  await warpBy(world, 2 * 3_600)
  await noteProgress(third.evidenceDir)
  await exchange(world, third)
  const standsIn = new RegExp(`Stand-in: ${MODEL}`)
  assert.match(runCli(world, third, ['run', '--skip-version-check']).output, standsIn, 'the second one is out of reach')
  const lock = await acquirePidFileLock(join(third.evidenceDir, '.run.lock'))
  await writeVerifierStatus(third.evidenceDir, { state: 'running', runId: 'takeover', auditsCompleted: 0, models: [MODEL] } as unknown as VerifierStatusV1)
  try {
    await exchange(world, third)
    await exchange(world, second)
  } finally {
    await lock.release()
  }
  const leaves = () => {
    const { output } = runCli(world, second, ['run', '--skip-version-check'])
    assert.match(output, new RegExp(`Leaving ${MODEL} out`))
    assert.doesNotMatch(output, standsIn)
  }
  leaves()
  // The third one's computer sleeps, not for 12 hours.
  await warpBy(world, 61 * 60)
  await exchange(world, second)
  leaves()
  // Had it begun the model itself, it would go on.
  await openAuditWindow({ evidenceDir: second.evidenceDir, epoch: String(EPOCH), model: MODEL, runId: 'begun', sellers: ['1'.repeat(40)] })
  assert.match(runCli(world, second, ['run', '--skip-version-check']).output, standsIn)
}

async function aloneScenario(world: World, disconnect: Disconnect): Promise<void> {
  const [auditor] = world.auditors as [Auditor]
  const [honest, swapped] = world.sellers as [Seller, Seller]
  await disconnect({ dht: false })
  await exchange(world, auditor, { env: { PINATA_JWT: '' } })
  await writeRun(world, auditor, 'alone', { SAME: [honest], DIFF: [swapped] })
  await exchange(world, auditor)
  // An exchange of a running watch, say: `submit` waits for it.
  const lock = (await acquireSubmitLock(auditor.evidenceDir))!
  setTimeout(() => lock.releaseSync(), 3_000)
  const { status, output } = await spawnCli(world, auditor, ['submit', '--yes', '--skip-version-check'])
  assert.equal(status, 0, output)
  assert.deepEqual(await waitingReports(world, swapped), [[auditor.wallet.address, 1, 2]])
}

async function oneRunScenario(world: World): Promise<void> {
  const [auditor] = world.auditors as [Auditor]
  const swapped = world.sellers[1]!
  await exchange(world, auditor)
  await writeRun(world, auditor, 'one-run', { DIFF: [swapped] })
  submit(world, auditor)
  assert.deepEqual(await waitingReports(world, swapped), [])
  const { status, output } = runCli(world, auditor, ['submit', '--yes', '--skip-version-check', '--run-id', 'one-run'])
  assert.equal(status, 0, output)
  assert.deepEqual(await waitingReports(world, swapped), [[auditor.wallet.address, 1, 2]])
}

async function evidenceGoneScenario(channel: LocalChannel): Promise<void> {
  const { world, step } = channel
  const [first, second] = rotationOf(world)
  const swapped = world.sellers[1]!
  const sharedAt = await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  const store = join(world.directory, 'ipfs-store')
  for (const { cid } of await uploadsOf(world)) await rm(join(store, cid, 'evidence.bin'))
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await step(second, 'hold')
  await assert.rejects(step(second, 'send'), /not sent: .*evidence\.bin/s)
  assert.ok((await uploadsOf(world)).every(({ files }) => files.includes('evidence.bin')), 'nothing is published before all of it is at hand')

  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  await step(second, 'send')
  await assertSentTogether(world, [second])
  await step(first, 'send')
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF, 'the author has the evidence itself')
}

/** The first auditor's evidence of five models hangs on every gateway; the audits of a sixth are ready. */
async function starvedScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const swapped = world.sellers[1]!
  const domain = await world.suite.kbf.signingDomain()
  for (const { name, wallet, ...auditor } of [first, second]) {
    for (const model of ['stuck-1', 'stuck-2', 'stuck-3', 'stuck-4', 'stuck-5']) {
      const { epoch, serviceResults, ...signed } = await signModelAudit(wallet, domain, {
        expectedEpoch: EPOCH, modelHash: modelHash(model), evidenceHash: id(`${model} of ${name}`),
        results: [{ agentId: swapped.agentId, serviceHash: serviceHash(model), verdict: VERIFIER_VERDICT.DIFF, checks: 1 << KBF_V2_CHECK.QUESTIONS }],
      })
      own({ name, wallet, ...auditor }).audits.push({
        audit: {
          ...signed, kind: 'kbf', epoch: Number(epoch), finishedAt: await chainTime(world.provider),
          serviceResults: serviceResults.map((row) => ({ ...row, agentId: String(row.agentId) })),
          evidence: { uri: `ipfs://bafyhangs${model}/evidence.bin`, key: id('key'), hash: id('hash') },
        },
        shared: true, model, key: model, runId: 'run', evidencePath: 'evidence.json', packagePath: null,
      })
      await warpBy(world, 5)
    }
  }
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await step(second, 'hold')

  const { fetch } = globalThis
  let hung = 0
  globalThis.fetch = async (input, init) => {
    if (!String(input).includes('bafyhangs')) return fetch(input, init)
    hung += 1
    await warpBy(world, 5 * 60)
    throw new Error('timed out')
  }
  let postedAt = await chainTime(world.provider)
  let longestSilence = 0
  const send = () => step(second, 'send', { postedAt: () => postedAt, onShare: async () => {
    const at = await chainTime(world.provider)
    longestSilence = Math.max(longestSilence, at - postedAt)
    postedAt = at
  } })
  await assert.rejects(send(), /timed out/)
  await assertSentTogether(world, [first, second])
  assert.ok(longestSilence < 20 * 60, `no post for ${longestSilence} s`)
  assert.equal(hung, 5 * 3)
  await assert.rejects(send(), /tried again 30 minutes after the last failed download/)
  assert.equal(hung, 5 * 3, 'the next exchange does not wait for them again')
}

async function fetchedAgainScenario({ world, step }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const send = () => step(second, 'send', { offline: [first] })
  const sharedAt = await writeRun(world, first, 'first', { DIFF: [world.sellers[1]!] })
  await step(first, 'hold')
  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  const restore = await hideEvidence(world)
  await assert.rejects(send(), /not sent: /)
  await restore()
  await warpBy(world, 20 * 60)
  await assert.rejects(send(), /tried again 30 minutes after/)
  await warpBy(world, 10 * 60)
  await send()
  await assertSentTogether(world, [first])
}

/** 41 sellers: one more than an audit takes. */
async function manySellers(world: World): Promise<Seller[]> {
  const sellers = [...world.sellers]
  for (let agentId = 4n; agentId <= 41n; agentId += 1n) {
    const wallet = testWallet()
    await owned(world, 'identity', 'register()')
    await owned(world, 'identity', 'setOwner', agentId, wallet.address)
    await owned(world, 'pools', 'setSeller', wallet.address, agentId)
    sellers.push({ wallet, agentId })
  }
  return sellers
}

async function partsScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const sellers = await manySellers(world)
  const [swapped] = sellers.splice(1, 1)
  await writeRun(world, first, 'first', { SAME: sellers, DIFF: [swapped!] })
  await step(first, 'hold')
  const keys = () => own(first).audits.map(({ key }) => key)
  assert.deepEqual(keys(), [`${MODEL}#1`, `${MODEL}#2`])
  // Had the second part failed, the next exchange would share it.
  own(first).audits.pop()
  await step(first, 'hold')
  assert.deepEqual(keys(), [`${MODEL}#1`, `${MODEL}#2`])

  // More sellers than one transaction carries: the DIFF is still never on-chain without its confirmation.
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped!] })
  await step(second, 'hold')
  await step(second, 'send')
  const audits = await world.suite.kbf.queryModelAudits({}, world.deployBlock)
  assert.deepEqual(audits.map(({ auditor }) => auditor), [first, second, first].map(({ wallet }) => wallet.address))
  assert.equal(audits[0]!.transactionHash, audits[1]!.transactionHash)
  assert.notEqual(audits[1]!.transactionHash, audits[2]!.transactionHash)
  assert.equal(await verdictOf(world, swapped!), VERIFIER_VERDICT.DIFF)
}

/** The author sends its DIFF although its evidence on this machine can't be read. */
async function damagedEvidenceScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const swapped = world.sellers[1]!
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await step(second, 'hold')
  await writeFile(own(first).audits[0]!.packagePath!, 'damaged')
  await warpBy(world, 3_700)
  await step(first, 'send')
  await assertSentTogether(world, [first, second])
}

/** Two auditors' DIFFs lapse; a third one, which goes on, finds SAME. */
async function lapsedPairScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second, third] = rotationOf(world)
  const swapped = world.sellers[1]!
  const sharedAt = await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await step(second, 'hold')
  const restore = await hideEvidence(world)

  await warpTo(world.provider, sharedAt + 28 * 3_600)
  await writeRun(world, third, 'third', { SAME: [swapped] })
  await restore()
  await step(third, 'send', { offline: [first, second] })
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [], 'they are not sent, whoever could')
  await step(third, 'hold', { offline: [first, second] })
  assert.deepEqual(own(third).audits, [], 'its SAME answers nobody, so `submit` sends it')
  await world.suite.kbf.submitModelAudits(third.wallet, [await signedResult(world, third, swapped, VERIFIER_VERDICT.SAME)])

  for (const auditor of [first, second]) for (const name of ['settle', 'hold', 'send'] as const) await step(auditor, name)
  assert.deepEqual([first, second].map((auditor) => own(auditor).audits), [[], []])
  await assertSentTogether(world, [third])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.SAME)
}

/** The auditor of a lapsed DIFF comes back while nobody else has reported. */
async function lapsedAuthorScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const swapped = world.sellers[1]!
  const sharedAt = await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  const [lapsed] = own(first).audits
  const lapsesAt = sharedAt + 26 * 3_600
  await warpTo(world.provider, lapsesAt - 60)
  await step(first, 'settle')
  assert.deepEqual(own(first).audits, [lapsed])
  await warpTo(world.provider, lapsesAt + 60)
  await step(first, 'settle')
  assert.deepEqual(own(first).audits, [])
  await step(first, 'hold')
  await step(first, 'send')
  const [again] = own(first).audits
  assert.equal(again!.audit.evidenceHash, lapsed!.audit.evidenceHash)
  assert.ok(again!.audit.finishedAt > lapsesAt)
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 0, 'it waits for an answer again')

  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await step(second, 'hold')
  await step(second, 'send')
  await assertSentTogether(world, [first, second])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
}

async function lapsedPendingScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first] = rotationOf(world)
  const { provider } = world
  const sharedAt = await writeRun(world, first, 'first', { DIFF: [world.sellers[1]!] })
  await step(first, 'hold')
  const [{ audit, runId, key }] = own(first).audits as [OwnState['audits'][number]]
  await warpTo(provider, sharedAt + 26 * 3_600 + 60)
  await provider.send('evm_setAutomine', [false])
  const kbf = world.contracts.kbf.connect(first.wallet) as Contract
  await kbf.getFunction('submitModelAudits')([{ ...audit, evidenceUri: 'ipfs://bafyfirst' }])
  await step(first, 'settle')
  assert.equal(own(first).audits.length, 1, 'its transaction may still record it')
  await provider.send('evm_mine', [])
  await provider.send('evm_setAutomine', [true])
  await step(first, 'settle')
  assert.deepEqual(own(first).audits, [])
  assert.equal((await ledgerEntry(world, first, runId, key))?.status, 'submitted')
}

/** The stand-in for an auditor whose DIFF lapsed finds the same DIFF. */
async function lapsedAloneScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const offline = [first]
  const sharedAt = await writeRun(world, first, 'first', { DIFF: [world.sellers[1]!] })
  await step(first, 'hold')
  await hideEvidence(world)
  await warpTo(world.provider, sharedAt + 28 * 3_600)
  await writeRun(world, second, 'second', { DIFF: [world.sellers[1]!] })
  await step(second, 'hold', { offline })
  await step(second, 'send', { offline })
  assert.equal(own(second).audits.length, 1)
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 0, 'it waits for an answer, and the seller learns nothing')
}

/** As above with a second DIFF, and the next auditor confirms both. */
async function lapsedMixedScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second, third] = rotationOf(world)
  const [, one, two] = world.sellers as [Seller, Seller, Seller]
  const offline = [first]
  const sharedAt = await writeRun(world, first, 'first', { DIFF: [one] })
  await step(first, 'hold')
  await hideEvidence(world)
  await warpTo(world.provider, sharedAt + 28 * 3_600)
  await writeRun(world, second, 'second', { DIFF: [one, two] })
  await step(second, 'hold', { offline })
  await step(second, 'send', { offline })
  await warpBy(world, 2 * 3_600)
  await step(third, 'hold', { offline })
  assert.deepEqual(own(third).confirming.map(({ agentId }) => agentId).sort(), [String(one.agentId), String(two.agentId)])
  await writeRun(world, third, 'third', { DIFF: [one, two] })
  await step(third, 'hold', { offline })
  await step(third, 'send', { offline })
  await assertSentTogether(world, [second, third])
  assert.deepEqual([await verdictOf(world, one), await verdictOf(world, two)], [VERIFIER_VERDICT.DIFF, VERIFIER_VERDICT.DIFF])
}

async function turnOverScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second, third] = rotationOf(world)
  await writeRun(world, first, 'first', { DIFF: [world.sellers[1]!] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await step(third, 'hold', { offline: [second] })
  const [turn] = own(third).confirming
  assert.ok(turn, 'the second one was out of reach')
  await step(second, 'hold')
  assert.deepEqual(own(second).confirming, [])

  await warpBy(world, 12 * 3_600)
  for (const auditor of [third, second, third]) await step(auditor, 'hold')
  assert.equal(own(second).confirming.length, 1, 'the third one had its 12 hours')
  assert.deepEqual(own(third).confirming, [turn], 'and does not take it on again')
}

async function oneByOneScenario(channel: LocalChannel): Promise<void> {
  const { world, step, own } = channel
  const [first, second] = rotationOf(world)
  const [one, two] = world.sellers as [Seller, Seller]
  const setPath = epochQuestionSetPath(first.banksDir, MODEL, String(EPOCH))
  await writeRun(world, first, 'first', { DIFF: [one, two] })
  const [fixtureSet] = await readdir(join(dirname(setPath), 'fixture-sets'))
  await copyFile(join(dirname(setPath), 'fixture-sets', fixtureSet!), setPath)
  await step(first, 'hold')
  assert.ok((await readdir(dirname(setPath))).includes('set.published-1.json'), 'its questions are asked no more')
  await assert.rejects(readFile(setPath), /ENOENT/)

  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second-1', { DIFF: [one] })
  await step(second, 'hold')
  await step(second, 'send')
  assert.equal((await eventsOf(world, MODEL_AUDITED)).length, 0, 'the other DIFF has no answer yet')
  await warpBy(world, 2 * 3_600)
  await writeRun(world, second, 'second-2', { DIFF: [two] })
  await step(second, 'hold')
  const held = own(second).audits
  assert.deepEqual(held.map(({ key }) => key), [MODEL, `${MODEL}~2`])
  assert.deepEqual(held.map(({ audit }) => audit.kind === 'kbf' && audit.serviceResults.map((row) => row.agentId)), [[String(one.agentId)], [String(two.agentId)]])

  const before = (await uploadsOf(world)).length
  const uploads: number[] = []
  await step(second, 'send', { onShare: async () => { uploads.push((await uploadsOf(world)).length - before) } })
  assert.deepEqual(uploads, [0, 1, 2, 3], 'it posts after every fetch and upload, so that it stays online')
  await assertSentTogether(world, [first, second, second])
  assert.deepEqual([await verdictOf(world, one), await verdictOf(world, two)], [VERIFIER_VERDICT.DIFF, VERIFIER_VERDICT.DIFF])
  for (const { key, runId, audit } of held) {
    const entry = await ledgerEntry(world, second, runId, key)
    assert.deepEqual([entry?.status, entry?.evidenceHash], ['submitted', audit.evidenceHash])
  }
}

/** What the auditor's submit ledger says about one of its audits. */
async function ledgerEntry(world: World, { evidenceDir, wallet }: Auditor, runId: string, key: string) {
  const contract = world.suite.addresses.kbfAuditsV2
  const ledger = await readModelAuditLedger(modelAuditLedgerPath(evidenceDir, runId, 31337n, contract), {
    runId, epoch: String(EPOCH), auditor: wallet.address, chainId: 31337n, contract,
  })
  return ledger.models[key]
}

async function refusedScenario(channel: LocalChannel): Promise<void> {
  const { world, step, own } = channel
  const { provider } = world
  const [first, second] = rotationOf(world)
  const swapped = world.sellers[1]!
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  for (const working of [new Set([MODEL]), null]) await step(first, 'hold', { workingModels: async () => working })
  assert.deepEqual(own(first).audits, [], 'a run may still be auditing the model')
  const manifest = await readVerifierRunManifest(first.evidenceDir, 'first')
  await writeVerifierRunManifest(first.evidenceDir, { ...manifest, testTiming: { confirmationWindowSeconds: 60 } as NonNullable<typeof manifest.testTiming> })
  await assert.rejects(step(first, 'hold', { rpcUrl: 'https://chain.example' }), /waited less than the audit rules/)
  await writeVerifierRunManifest(first.evidenceDir, manifest)
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await step(second, 'hold')

  await assert.rejects(step(second, 'send', { target: null }), /a DIFF goes out only with its evidence published/)
  await provider.send('evm_setAutomine', [false])
  await second.wallet.sendTransaction({ to: second.wallet.address })
  await assert.rejects(step(second, 'send'), /pending/)
  await provider.send('evm_setAutomine', [true])
  await provider.send('evm_mine', [])
  await owned(world, 'gate', 'setCurrentEpoch', EPOCH + 1n)
  await assert.rejects(step(second, 'send'), /the epoch is over/)
  await owned(world, 'gate', 'setCurrentEpoch', EPOCH)
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [])
  await step(second, 'send')
  await assertSentTogether(world, [first, second])
}

async function wrongSignatureScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  await writeRun(world, first, 'first', { DIFF: [world.sellers[1]!] })
  const signer = {
    getAddress: () => first.wallet.getAddress(),
    signTypedData: (...data: Parameters<Wallet['signTypedData']>) => second.wallet.signTypedData(...data),
  } as unknown as AbstractSigner
  await assert.rejects(step(first, 'hold', { signer }), /its signature is not valid/)
  assert.deepEqual(own(first).audits, [])

  await step(first, 'hold')
  const [held] = own(first).audits.splice(0)
  const otherContract = { ...await world.suite.kbf.signingDomain(), verifyingContract: first.wallet.address }
  const { signature } = held!.audit
  const outdated = await first.wallet.signTypedData(otherContract, MODEL_AUDIT_TYPES, held!.audit)
  await step(first, 'hold', { unshared: [{ ...held!, shared: false, audit: { ...held!.audit, signature: outdated } }] })
  assert.deepEqual(own(first).audits.map(({ audit }) => audit.signature), [signature], 'one signed for another contract is signed again')
}

async function removedScenario(channel: LocalChannel): Promise<void> {
  const { world, step, own } = channel
  const [first, second, third] = rotationOf(world)
  const swapped = world.sellers[1]!
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { SAME: [swapped] })
  await step(second, 'hold')
  await world.suite.kbf.submitModelAudits(first.wallet, [{ ...own(first).audits[0]!.audit, evidenceUri: 'ipfs://bafyfirst' } as ModelAuditSubmission])
  await owned(world, 'auditorRegistry', 'setAuditorRoles', second.wallet.address, 0)
  await warpBy(world, 3 * 3_600)
  await step(third, 'send')
  await assertSentTogether(world, [first])
}

async function undecidedAloneScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const swapped = world.sellers[1]!
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  const { finishedAt: sharedAt, evidenceHash } = own(first).audits[0]!.audit
  await warpBy(world, CONFIRMATION_SECONDS)
  for (const attempt of [1, 2]) {
    await writeRun(world, second, `second-${attempt}`, { UNDETERMINED: [swapped] }, EPOCH, { checks: ['kbf'], reportedAt: sharedAt })
    await warpBy(world, 2 * 3_600)
  }
  await step(second, 'hold')
  assert.deepEqual(own(second).audits.map(({ audit }) => 'undecidedOn' in audit && audit.undecidedOn), [[evidenceHash]])

  for (const { cid } of await uploadsOf(world)) await rm(join(world.directory, 'ipfs-store', cid, 'evidence.bin'))
  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  await assert.rejects(step(second, 'send'), /not sent: .*evidence\.bin.*the DIFF it answers is not sent/s)
  assert.equal(own(second).audits.length, 1, 'the first auditor can still send both')
  // As when its auditor was removed, or dropped the lapsed audit: it is in no post any more.
  own(first).audits.length = 0
  await step(second, 'send')
  assert.deepEqual(own(second).audits, [])
  assert.deepEqual(await world.suite.kbf.queryModelAudits({}, world.deployBlock), [])
}

async function lateSameScenario(channel: LocalChannel): Promise<void> {
  const { world, step, own } = channel
  const [first, second, third] = rotationOf(world)
  const [honest, swapped] = world.sellers as [Seller, Seller]
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  // Its DIFF on the other seller has no answer, so its SAME waits with it.
  const at = await writeRun(world, second, 'second', { SAME: [swapped], DIFF: [honest] })
  await step(second, 'hold')
  await warpBy(world, 60)
  const diffs = await Promise.all([first, third].map((auditor) => signedResult(world, auditor, swapped, VERIFIER_VERDICT.DIFF)))
  await world.suite.kbf.submitModelAudits(third.wallet, diffs)
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)

  await warpTo(world.provider, at + 24 * 3_600 + 120)
  await step(second, 'send')
  assert.deepEqual(own(second).audits, [], 'it is prepared again')
  await step(second, 'hold')
  await step(second, 'send')
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
}

/** The seller's billing verdict on-chain. */
async function billingVerdictOf(world: World, seller: Seller): Promise<number> {
  return Number((await world.suite.billing!.serviceStatus(seller.agentId, serviceHash(MODEL))).verdict)
}

async function assertNothingSent(world: World): Promise<void> {
  assert.deepEqual([await auditsOn(world, 'kbf'), await auditsOn(world, 'billing')], [[], []], 'nothing on-chain')
}

async function faultClearedScenario({ world, step }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const seller = world.sellers[1]!
  await writeAudits(world, first, 'first', [await billedAudit(first, seller, true)])
  await step(first, 'hold')
  await step(first, 'send')
  await assertNothingSent(world)
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second', [await billedAudit(second, seller)])
  await step(second, 'hold')
  await step(second, 'send')
  await assertSentTogether(world, [first, second], 'billing')
  // The first auditor shared its SAME with the FAULT, and one SAME is enough.
  await assertSentTogether(world, [first])
  assert.equal(await billingVerdictOf(world, seller), BILLING_VERDICT.CLEAN)
}

async function faultAloneScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const seller = world.sellers[1]!
  await writeAudits(world, first, 'first', [await billedAudit(first, seller, true)])
  await step(first, 'hold')
  await step(first, 'hold')
  assert.deepEqual(own(first).audits.map(({ audit }) => audit.kind), ['billing', 'kbf'], 'the whole model waits, and is shared once')
  const sharedAt = own(first).audits[0]!.audit.finishedAt
  await warpTo(world.provider, sharedAt + 24 * 3_600 - 60)
  await step(first, 'send')
  await assertNothingSent(world)
  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  await step(first, 'send')
  await assertSentTogether(world, [first], 'billing')
  await assertSentTogether(world, [first])
  assert.deepEqual(own(first).audits, [])
  assert.equal(await billingVerdictOf(world, seller), BILLING_VERDICT.NONE)

  await warpBy(world, CONFIRMATION_SECONDS)
  assert.equal(await confirmerOf(world, world.auditors, seller, EPOCH, 'billing'), second)
  await writeAudits(world, second, 'second', [await billedAudit(second, seller, true)])
  await step(second, 'hold')
  assert.deepEqual(own(second).audits, [], 'its answer need not wait')
  submit(world, second)
  assert.equal(await billingVerdictOf(world, seller), BILLING_VERDICT.FAULT)
}

async function diffAndFaultScenario({ world, step }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const [swapped, overbilling] = world.sellers as [Seller, Seller]
  const swappedAudit: FixtureAudit = {
    agentId: String(swapped.agentId), seller: swapped.wallet, model: MODEL, service: MODEL, verdict: 'DIFF', reference: referenceFixture(MODEL, 20),
  }
  await writeAudits(world, first, 'first', [swappedAudit, await billedAudit(first, overbilling, true)])
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second-1', [swappedAudit])
  await step(second, 'hold')
  await step(second, 'send')
  await assertNothingSent(world)
  await warpBy(world, 2 * 3_600)
  await writeAudits(world, second, 'second-2', [await billedAudit(second, overbilling, true)])
  await step(second, 'hold')
  await step(second, 'send')
  const [kbf] = await assertSentTogether(world, [first, second])
  const [billing] = await assertSentTogether(world, [first, second], 'billing')
  assert.ok(kbf!.blockNumber < billing!.blockNumber, 'KBF first, then billing')
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
  assert.equal(await billingVerdictOf(world, overbilling), BILLING_VERDICT.FAULT)
}

async function faultBesideAnswerScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second, third] = rotationOf(world)
  const [swapped, overbilling] = world.sellers as [Seller, Seller]
  const swappedAudit: FixtureAudit = {
    agentId: String(swapped.agentId), seller: swapped.wallet, model: MODEL, service: MODEL, verdict: 'DIFF', reference: referenceFixture(MODEL, 20),
  }
  await writeAudits(world, first, 'first', [swappedAudit])
  await step(first, 'hold')
  const sharedAt = own(first).audits[0]!.audit.finishedAt
  await warpBy(world, CONFIRMATION_SECONDS)
  // The second auditor agrees on the DIFF and finds a FAULT on another seller, but can't read the billing audits' settings.
  await writeAudits(world, second, 'second', [swappedAudit, await billedAudit(second, overbilling, true)])
  const bound = <T extends object>(target: T, changed: Partial<T>): T => new Proxy(target, {
    get: (_, key) => {
      if (key in changed) return changed[key as keyof T]
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) as unknown : value
    },
  })
  const suite = bound(world.suite, { billing: bound(world.suite.billing!, { checkConfigs: async () => { throw new Error('billing rpc down') } }) })
  await assert.rejects(step(second, 'hold', { suite }), /billing rpc down/)
  await step(second, 'send')
  await assertNothingSent(world)
  assert.deepEqual(own(second).audits, [], 'its answer would show the FAULT')

  await step(second, 'hold')
  assert.deepEqual(own(second).audits.map(({ audit }) => audit.kind), ['billing', 'kbf'])
  await step(second, 'send')
  await assertNothingSent(world)
  await warpTo(world.provider, sharedAt + 24 * 3_600 + 60)
  await step(first, 'send')
  await assertSentTogether(world, [first])
  assert.deepEqual(await auditsOn(world, 'billing'), [], 'the FAULT still has most of its day')

  await writeAudits(world, third, 'third', [await billedAudit(third, overbilling, true)])
  for (const name of ['hold', 'send'] as const) await step(third, name)
  await assertSentTogether(world, [second, third], 'billing')
  assert.deepEqual((await auditsOn(world, 'kbf')).map(({ auditor }) => auditor), [first, second].map(({ wallet }) => wallet.address))
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
  assert.equal(await billingVerdictOf(world, overbilling), BILLING_VERDICT.FAULT)
}

/** A run with a DIFF at a seller that bills honestly, and a FAULT at another one. */
async function writeBothFindings(world: World, auditor: Auditor, runId: string): Promise<void> {
  const [swapped, overbilling] = world.sellers as [Seller, Seller]
  await writeAudits(world, auditor, runId, [{ ...await billedAudit(auditor, swapped), verdict: 'DIFF' }, await billedAudit(auditor, overbilling, true)])
}

/** Uploads fail after the next `count`, until the function returned is called. */
function failUploadsAfter(count: number): () => void {
  const { fetch } = globalThis
  let left = count
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('uploads.pinata.cloud') && left-- <= 0) throw new Error('upload lost')
    return fetch(input, init)
  }
  return () => { globalThis.fetch = fetch }
}

const packagesOf = async (world: World, { dataDir }: Auditor): Promise<string[]> => (
  (await readdir(ownStateDirectory(dataDir, 31337, world.suite.auditorRegistry.contractAddress))).filter((name) => name.endsWith('.json.gz'))
)

async function togetherScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const [swapped, overbilling] = world.sellers as [Seller, Seller]
  await writeAudits(world, first, 'first', [await billedAudit(first, overbilling, true)])
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeBothFindings(world, second, 'second')
  const kinds = () => own(second).audits.map(({ audit }) => audit.kind).sort()
  const restore = failUploadsAfter(1)
  await assert.rejects(step(second, 'hold'), /upload/i)
  restore()
  assert.deepEqual([kinds(), await packagesOf(world, second)], [[], []], 'the FAULT alone would show the DIFF')
  await step(second, 'send')
  await assertNothingSent(world)

  // A stop between the two uploads leaves nothing half shared either.
  const stop = new AbortController()
  const posted: string[][] = []
  await step(second, 'hold', { signal: stop.signal, onShare: async () => { posted.push(kinds()); stop.abort() } })
  assert.deepEqual([posted, kinds(), await packagesOf(world, second)], [[[]], [], []])

  posted.length = 0
  await step(second, 'hold', { onShare: async () => { posted.push(kinds()) } })
  assert.deepEqual(posted, [[], ['billing', 'kbf']])
  assert.equal(new Set(own(second).audits.map(({ audit }) => audit.finishedAt)).size, 1)
  await step(second, 'send')
  await assertNothingSent(world)

  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, first, 'first-again', { DIFF: [swapped] })
  for (const name of ['hold', 'send'] as const) await step(first, name)
  // The second auditor signed the newest billing audit, so it sends those.
  await step(second, 'send')
  await assertSentTogether(world, [first, second], 'billing')
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
  assert.equal(await billingVerdictOf(world, overbilling), BILLING_VERDICT.FAULT)
}

async function togetherFirstScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  await writeBothFindings(world, first, 'first')
  const restore = failUploadsAfter(1)
  await assert.rejects(step(first, 'hold'), /upload/i)
  restore()
  assert.deepEqual(own(first).audits, [])
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second', [await billedAudit(second, world.sellers[1]!, true)])
  for (const name of ['hold', 'send'] as const) await step(second, name)
  await assertNothingSent(world)
  await step(first, 'hold')
  assert.deepEqual(own(first).audits.map(({ audit }) => audit.kind).sort(), ['billing', 'kbf'])
  await step(first, 'send')
  await assertNothingSent(world)
}

async function togetherOvertakenScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second, third] = rotationOf(world)
  const [reported, overbilling, swapped] = world.sellers as [Seller, Seller, Seller]
  await writeRun(world, first, 'first', { DIFF: [reported] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second', [
    await billedAudit(second, reported), await billedAudit(second, overbilling, true), { ...await billedAudit(second, swapped), verdict: 'DIFF' },
  ])
  const { fetch } = globalThis
  let uploads = 0
  // The second upload, the billing audit's, takes two hours, and the next auditor confirms the DIFF the model audit answers.
  globalThis.fetch = async (input, init) => {
    if (!String(input).includes('uploads.pinata.cloud') || ++uploads < 2) return fetch(input, init)
    globalThis.fetch = fetch
    await warpBy(world, 2 * 3_600)
    await writeRun(world, third, 'third', { DIFF: [reported] })
    for (const name of ['hold', 'send'] as const) await step(third, name, { offline: [second] })
    return fetch(input, init)
  }
  await step(second, 'hold') // Overtaken is no failure.
  assert.deepEqual([own(second).audits, await packagesOf(world, second)], [[], []], 'the billing evidence alone would show the new DIFF')
  await step(second, 'hold')
  assert.deepEqual(own(second).audits.map(({ audit }) => audit.kind).sort(), ['billing', 'kbf'])
}

async function togetherPartsScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first] = rotationOf(world)
  const sellers = await manySellers(world)
  const audits = await Promise.all(sellers.map(async (seller, index): Promise<FixtureAudit> => {
    // A DIFF in each of the two parts, and a FAULT.
    if (index === 1) return billedAudit(first, seller, true)
    return { ...await billedAudit(first, seller), ...(index === 0 || index === 40 ? { verdict: 'DIFF' } : {}) }
  }))
  await writeAudits(world, first, 'first', audits)
  const restore = failUploadsAfter(3)
  await assert.rejects(step(first, 'hold'), /upload/i)
  restore()
  assert.deepEqual(own(first).audits, [], 'one of the four uploads failed')
  const posted = new Set<number>()
  await step(first, 'hold', { onShare: async () => { posted.add(own(first).audits.length) } })
  assert.deepEqual([...posted], [0, 4])
  assert.deepEqual(own(first).audits.map(({ audit, key }) => `${audit.kind} ${key}`).sort(), ['billing', 'kbf'].flatMap((kind) => [`${kind} ${MODEL}#1`, `${kind} ${MODEL}#2`]))
}

/** More sellers than one transaction carries: a FAULT is still never on-chain without its confirmation. */
async function faultPartsScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second] = rotationOf(world)
  const sellers = await manySellers(world)
  const overbilling = sellers[1]!
  await writeAudits(world, first, 'first', await Promise.all(sellers.map((seller) => billedAudit(first, seller, seller === overbilling))))
  await step(first, 'hold')
  const sizes = own(first).audits.flatMap(({ audit }) => (audit.kind === 'billing' ? [audit.serviceResults.length] : []))
  assert.deepEqual(sizes, [1, 40], 'the FAULT is signed apart')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second', [await billedAudit(second, overbilling, true)])
  await step(second, 'hold')
  await step(second, 'send')
  const audits = await auditsOn(world, 'billing')
  assert.deepEqual(audits.map(({ auditor }) => auditor), [first, second, first].map(({ wallet }) => wallet.address))
  assert.equal(audits[0]!.transactionHash, audits[1]!.transactionHash)
  assert.notEqual(audits[1]!.transactionHash, audits[2]!.transactionHash)
  assert.equal(await billingVerdictOf(world, overbilling), BILLING_VERDICT.FAULT)
}

async function faultUndecidedScenario({ world, step, own }: LocalChannel, thirdInReach: boolean): Promise<void> {
  const [first, second, third] = rotationOf(world)
  const seller = world.sellers[1]!
  await writeAudits(world, first, 'first', [await billedAudit(first, seller, 'input')])
  await step(first, 'hold')
  const reportedAt = own(first).audits[0]!.audit.finishedAt
  await warpBy(world, CONFIRMATION_SECONDS)
  // A confirmation that finds the seller's cache reads impossible instead: no answer on-chain, but one in the channel.
  const otherCheck = async (auditor: Auditor, runId: string) => {
    await writeAudits(world, auditor, runId, [await billedAudit(auditor, seller, 'cache', { checks: ['billing'], reportedAt })])
    for (let exchanged = 0; exchanged < 2; exchanged += 1) {
      await step(auditor, 'hold')
      await step(auditor, 'send')
    }
    assert.deepEqual(own(auditor).answers.map(({ kind, to }) => [kind, to]), [['billing', first.wallet.address]])
    assert.deepEqual(own(auditor).audits.filter(({ audit }) => audit.kind === 'billing'), [], 'its own FAULT is not shared')
  }
  await otherCheck(second, 'second')
  await step(first, 'send')
  assert.deepEqual(await auditsOn(world, 'billing'), [], 'the third auditor has not looked yet')
  await step(second, 'hold', { onShare: async () => assert.fail('it has nothing more to say') })

  if (thirdInReach) await otherCheck(third, 'third')
  await step(first, 'send', { offline: thirdInReach ? [] : [third] })
  assert.deepEqual((await auditsOn(world, 'billing')).map(({ auditor }) => auditor), [first.wallet.address])
  const [report] = await world.suite.billing!.queryServiceBillingAudits({ agentId: seller.agentId }, world.deployBlock)
  assert.deepEqual([report!.reports, report!.required], [1, 2])
  assert.notEqual(await billingVerdictOf(world, seller), BILLING_VERDICT.FAULT)
}

async function faultUnsureScenario({ world, step, own }: LocalChannel): Promise<void> {
  const [first, second, third] = rotationOf(world)
  const seller = world.sellers[1]!
  await writeAudits(world, first, 'first', [await billedAudit(first, seller, 'input')])
  await step(first, 'hold')
  const reportedAt = own(first).audits[0]!.audit.finishedAt
  await warpBy(world, CONFIRMATION_SECONDS)
  for (const attempt of [1, 2]) {
    const { billing: _, ...audit } = await billedAudit(second, seller, false, { checks: ['billing'], reportedAt })
    const unanswered = await signedBilling({ audit, behaviour: { protocols: ['anthropic-messages'], cache: 'exact', unavailable: true } })
    await writeAudits(world, second, `second-${attempt}`, [{ ...audit, verdict: 'UNDETERMINED', questionsVerdict: 'SAME', billing: unanswered }])
    if (attempt === 1) await step(second, 'hold')
    if (attempt === 1) assert.deepEqual(own(second).audits, [], 'it is asked again first')
    await warpBy(world, 2 * 3_600)
  }
  await step(second, 'hold')
  await step(second, 'send')
  assert.deepEqual((await auditsOn(world, 'billing')).map(({ auditor }) => auditor), [first, second].map(({ wallet }) => wallet.address))
  const reports = await world.suite.billing!.queryServiceBillingAudits({ agentId: seller.agentId }, world.deployBlock)
  assert.deepEqual(reports.map(({ verdict, reports: count, required }) => [verdict, count, required]), [[BILLING_VERDICT.FAULT, 1, 2], [BILLING_VERDICT.UNDETERMINED, 1, 1]])
  assert.equal(await confirmerOf(world, [first, second, third], seller, EPOCH, 'billing'), third, 'the next one is asked')
}

async function tokenizerAloneScenario({ step, own }: LocalChannel, world: ModulesWorld): Promise<void> {
  const [first] = rotationOf(world)
  const seller = world.sellers[1]!
  await writeAudits(world, first, 'first', [{ ...await billedAudit(first, seller), verdict: 'DIFF', questionsVerdict: 'SAME', tokenizerMismatch: true }])
  await step(first, 'hold')
  assert.deepEqual(own(first).audits, [], 'it waits for nobody')
  submit(world, first)
  const { verdict, faultFlags, penaltyBps } = await world.suite.billing!.serviceStatus(seller.agentId, serviceHash(MODEL))
  assert.deepEqual([Number(verdict), Number(faultFlags), Number(penaltyBps)], [BILLING_VERDICT.FAULT, 1 << BILLING_CHECK.TOKENIZER, 5_000])
  assert.deepEqual(await multipliersOf(world, seller.agentId), [5_000, 5_000, true])
}

async function tokenizerSecondScenario({ step, own }: LocalChannel, world: ModulesWorld): Promise<void> {
  const [first, second] = rotationOf(world)
  const seller = world.sellers[1]!
  await writeAudits(world, first, 'first', [{ ...await billedAudit(first, seller), verdict: 'DIFF' }])
  await step(first, 'hold')
  const { finishedAt: reportedAt } = own(first).audits.find(({ audit }) => audit.kind === 'kbf')!.audit
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second', [{
    ...await billedAudit(second, seller, false, { checks: ['kbf'], reportedAt }), verdict: 'DIFF', questionsVerdict: 'DIFF', tokenizerMismatch: true,
  }])
  await step(second, 'hold')
  await step(second, 'send')
  assert.equal(await billingVerdictOf(world, seller), BILLING_VERDICT.FAULT)
  const reports = await world.suite.billing!.queryServiceBillingAudits({ agentId: seller.agentId }, world.deployBlock)
  assert.deepEqual(reports.filter(({ verdict }) => verdict === BILLING_VERDICT.FAULT).map(({ auditor, reports, required }) => [auditor, reports, required]), [
    [second.wallet.address, 1, 1],
  ])
  assert.equal(await verdictOf(world, seller), VERIFIER_VERDICT.DIFF)
  await assertSentTogether(world, [first, second])
  submit(world, first)
  assert.equal(await billingVerdictOf(world, seller), BILLING_VERDICT.FAULT, 'the first auditor found the billing CLEAN, which alone clears nothing')
}

async function checkChangedScenario({ step, own }: LocalChannel, world: ModulesWorld): Promise<void> {
  const [first, second] = rotationOf(world)
  const seller = world.sellers[1]!
  const setPenalty = (penaltyBps: number) => (
    send(world.contracts.billing.getFunction('setCheck')(BILLING_CHECK.INPUT_OVERBILL, { enabled: true, penaltyBps, requiredReports: 2 }), world.provider)
  )
  const faults = (auditor: Auditor) => own(auditor).audits.filter(({ audit }) => audit.kind === 'billing')
  await writeAudits(world, first, 'first', [await billedAudit(first, seller, true)])
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second', [await billedAudit(second, seller, true)])
  await step(second, 'hold')

  await setPenalty(0)
  await step(second, 'send')
  assert.deepEqual(await auditsOn(world, 'billing'), [], 'the check has no penalty now')
  for (const auditor of [first, second]) await step(auditor, 'settle')
  assert.deepEqual([first, second].flatMap(faults), [])

  await setPenalty(1_000)
  for (const auditor of [first, second]) await step(auditor, 'hold')
  assert.deepEqual([first, second].map((auditor) => faults(auditor).length), [1, 0], 'prepared again as a new finding, which needs a new answer')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeAudits(world, second, 'second-again', [await billedAudit(second, seller, true)])
  await step(second, 'hold')
  await step(second, 'send')
  await assertSentTogether(world, [first, second], 'billing')
  assert.equal(await billingVerdictOf(world, seller), BILLING_VERDICT.FAULT)
}

async function overbillingObservedScenario(world: ModulesWorld): Promise<void> {
  const [first, second] = rotationOf(world)
  const seller = world.sellers[1]!
  const flag = 1 << BILLING_CHECK.INPUT_OVERBILL
  for (const [auditor, run] of [[first, 'first'], [second, 'second']] as const) {
    await writeAudits(world, auditor, run, [await billedAudit(auditor, seller, true)])
    assert.doesNotMatch(submit(world, auditor).output, /FAULT 1\/2|goes to the other auditors first/)
    await warpBy(world, CONFIRMATION_SECONDS)
  }
  const { verdict, faultFlags, observedFlags, penaltyBps } = await world.suite.billing!.serviceStatus(seller.agentId, serviceHash(MODEL))
  assert.deepEqual([Number(verdict), Number(faultFlags), Number(penaltyBps)], [BILLING_VERDICT.UNDETERMINED, 0, 0])
  assert.equal(Number(observedFlags) & flag, flag, 'the finding is on-chain')
  assert.deepEqual(await multipliersOf(world, seller.agentId), [10_200, 10_200, false], 'only the SAME counts')
}

async function faultConfirmedScenario(world: ModulesWorld): Promise<void> {
  const [honest, overbilling] = world.sellers as [Seller, Seller]
  const [first, second, third] = rotationOf(world)
  for (const auditor of [first, second, third, first, second]) await exchange(world, auditor)
  await writeAudits(world, first, 'first', [await billedAudit(first, honest), await billedAudit(first, overbilling, true)])
  await exchange(world, first)
  assert.match(submit(world, first).output, /goes to the other auditors first/)
  await assertNothingSent(world)
  await exchange(world, second)
  await warpBy(world, CONFIRMATION_SECONDS)
  for (const auditor of [first, second]) await exchange(world, auditor)
  assert.deepEqual(await askedToConfirm(world, second), [String(overbilling.agentId)])
  await writeAudits(world, second, 'second', [await billedAudit(second, overbilling, true)])
  await exchange(world, second)

  // How a seller bills is no finding about its model, so there the second auditor has nothing to add.
  const [kbf] = await assertSentTogether(world, [first])
  const [billing] = await assertSentTogether(world, [first, second], 'billing')
  assert.ok(kbf!.blockNumber < billing!.blockNumber, 'KBF first, then billing')
  assert.equal(await verdictOf(world, overbilling), VERIFIER_VERDICT.SAME)
  assert.deepEqual([await billingVerdictOf(world, honest), await billingVerdictOf(world, overbilling)], [BILLING_VERDICT.CLEAN, BILLING_VERDICT.FAULT])
  for (const auditor of [first, second]) {
    await exchange(world, auditor)
    submit(world, auditor)
  }
  await assertSentTogether(world, [first])
  await assertSentTogether(world, [first, second], 'billing')
}

/** After a power cut, both contracts' audits of the model are held again, and each goes out once. */
async function faultDamagedScenario(world: ModulesWorld): Promise<void> {
  const overbilling = world.sellers[1]!
  const [first, second, third] = rotationOf(world)
  for (const auditor of [first, second, third, first, second]) await exchange(world, auditor)
  await writeAudits(world, first, 'first', [await billedAudit(first, overbilling, true)])
  await exchange(world, first)
  await writeFile(channelFiles(world, first).own, '{"version":1,"epo')
  await assertSubmitStops(world, first, /is damaged \(/)
  assert.match((await exchange(world, first)).output, /rebuilt from what the others have: 2 shared audit\(s\)/)
  assert.match(submit(world, first).output, /goes to the other auditors first/)
  await assertNothingSent(world)

  await warpBy(world, CONFIRMATION_SECONDS)
  for (const auditor of [first, second]) await exchange(world, auditor)
  await writeAudits(world, second, 'second', [await billedAudit(second, overbilling, true)])
  await exchange(world, second)
  for (const auditor of [first, second]) {
    await exchange(world, auditor)
    submit(world, auditor)
  }
  await assertSentTogether(world, [first])
  await assertSentTogether(world, [first, second], 'billing')
  assert.equal(await billingVerdictOf(world, overbilling), BILLING_VERDICT.FAULT)
}

async function faultOvertakenScenario(world: ModulesWorld): Promise<void> {
  const overbilling = world.sellers[1]!
  const [first, second, third] = rotationOf(world)
  for (const auditor of [first, second, third, first, second]) await exchange(world, auditor)
  const at = await writeAudits(world, first, 'first', [await billedAudit(first, overbilling, true)])
  await exchange(world, first)
  await exchange(world, second)
  await warpTo(world.provider, at + 23 * 3_600)
  for (const auditor of [first, second]) await exchange(world, auditor)
  const { firstChecks: checks, firstReportedAt: reportedAt } = (await confirmationsOf(world, second)).get(String(overbilling.agentId))!
  assert.deepEqual(checks, ['billing'], 'the test that flagged, and no other one behind the same bit')
  await writeAudits(world, second, 'second', [await billedAudit(second, overbilling, true, { checks: checks!, reportedAt: reportedAt! })])

  await warpTo(world.provider, reportedAt! + 24 * 3_600 + 60)
  await exchange(world, first)
  await assertSentTogether(world, [first], 'billing')
  await exchange(world, second)
  submit(world, second)
  assert.equal(await billingVerdictOf(world, overbilling), BILLING_VERDICT.FAULT)
}

async function oneRoleScenario(world: ModulesWorld): Promise<void> {
  const overbilling = world.sellers[1]!
  const [first, second, third] = rotationOf(world)
  await owned(world, 'auditorRegistry', 'setAuditorRoles', first.wallet.address, AUDITOR_ROLE.BILLING)
  await owned(world, 'auditorRegistry', 'setAuditorRoles', second.wallet.address, AUDITOR_ROLE.KBF)
  for (const auditor of [first, second, third, first, second]) await exchange(world, auditor)
  await writeAudits(world, first, 'first', [await billedAudit(first, overbilling, true)])
  await exchange(world, first)
  submit(world, first)
  for (const auditor of [second, third]) await exchange(world, auditor)
  await warpBy(world, CONFIRMATION_SECONDS)
  for (const auditor of [first, second, third]) await exchange(world, auditor)
  assert.deepEqual([await askedToConfirm(world, second), await askedToConfirm(world, third)], [[], [String(overbilling.agentId)]])
  // The second auditor's own audit of the model would show the FAULT too, so it waits with it.
  await writeAudits(world, second, 'second', [await billedAudit(second, overbilling)])
  submit(world, second)
  await assertNothingSent(world)
  await exchange(world, second)
  await writeAudits(world, third, 'third', [await billedAudit(third, overbilling, true)])
  await exchange(world, third)
  await assertSentTogether(world, [second])
  await assertSentTogether(world, [first, third], 'billing')
  assert.equal(await billingVerdictOf(world, overbilling), BILLING_VERDICT.FAULT)
}

/** A signed audit with one result, made without a run. */
async function signedResult(world: World, { wallet }: Auditor, seller: Seller, verdict: VerifierVerdict): Promise<ModelAuditSubmission> {
  const signed = await signModelAudit(wallet, await world.suite.kbf.signingDomain(), {
    expectedEpoch: EPOCH, modelHash: modelHash(MODEL), evidenceHash: id(`later evidence of ${wallet.address}`),
    results: [{ agentId: seller.agentId, serviceHash: serviceHash(MODEL), verdict, checks: verdict === VERIFIER_VERDICT.DIFF ? 1 << KBF_V2_CHECK.QUESTIONS : 0 }],
  })
  return { ...signed, evidenceUri: 'ipfs://bafylater' }
}

async function overtakenScenario(channel: LocalChannel): Promise<void> {
  const { world, step, own } = channel
  const [first, second, third] = rotationOf(world)
  const swapped = world.sellers[1]!
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { SAME: [swapped] })
  const { fetch } = globalThis
  // The upload takes two hours, as on a computer that sleeps, and the next auditor confirms the DIFF.
  globalThis.fetch = async (input, init) => {
    if (!String(input).includes('uploads.pinata.cloud')) return fetch(input, init)
    globalThis.fetch = fetch
    await warpBy(world, 2 * 3_600)
    await writeRun(world, third, 'third', { DIFF: [swapped] })
    await step(third, 'hold', { offline: [second] })
    await step(third, 'send', { offline: [second] })
    return fetch(input, init)
  }
  await step(second, 'hold') // Overtaken is no failure.
  assert.deepEqual(own(second).audits, [])
  for (const name of ['hold', 'send'] as const) await step(second, name)
  await assertSentTogether(world, [first, third])
  assert.equal(await verdictOf(world, swapped), VERIFIER_VERDICT.DIFF)
}

async function meanwhileScenario(channel: LocalChannel): Promise<void> {
  const { world, step, own } = channel
  const [first, second, third] = rotationOf(world)
  const swapped = world.sellers[1]!
  await writeRun(world, first, 'first', { DIFF: [swapped] })
  await step(first, 'hold')
  await warpBy(world, CONFIRMATION_SECONDS)
  await writeRun(world, second, 'second', { DIFF: [swapped] })
  await step(second, 'hold')
  let sent = false
  await step(second, 'send', { onShare: async () => {
    if (sent) return
    sent = true
    await world.suite.kbf.submitModelAudits(third.wallet, [first, second].map((auditor) => (
      { ...own(auditor).audits[0]!.audit, evidenceUri: 'ipfs://bafyother' } as ModelAuditSubmission
    )))
  } })
  await assertSentTogether(world, [first, second])
}

async function channelDownScenario(world: World, disconnect: Disconnect): Promise<void> {
  const [auditor] = world.auditors as [Auditor]
  const [honest, swapped] = world.sellers as [Seller, Seller]
  await disconnect()
  await writeRun(world, auditor, 'alone', { SAME: [honest], DIFF: [swapped] })
  const { output } = await exchange(world, auditor)
  assert.match(output, /no other auditor heard from this one in the last hour \(0x\w+…: not found in the DHT/)
  submit(world, auditor)
  assert.deepEqual(await waitingReports(world, swapped), [[auditor.wallet.address, 1, 2]])

  // An auditor with only the TEE role takes part too, as the exchange step of its watch does; one without any role can't.
  const { network, verifier: { channel } } = JSON.parse(await readFile(auditor.configPath, 'utf8')) as { network: unknown; verifier: { channel: unknown } }
  for (const [name, wallet, status] of [['tee-only', world.listener, 0], ['no-role', testWallet(), 1]] as const) {
    const other = await makeAuditor(world, name, wallet)
    const config = JSON.parse(await readFile(other.configPath, 'utf8')) as { verifier: object }
    await writeFile(other.configPath, JSON.stringify({ ...config, network, verifier: { ...config.verifier, channel } }))
    assert.match((await exchange(world, other, { status })).output, status === 0 ? /no other auditor heard from this one/ : /holds no auditor role in epoch/)
  }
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
    assert.deepEqual((await storeOf(world, other)).addresses[watching.wallet.address], { host: LOCALHOST, port })
    assert.ok((await storeOf(world, other)).posts[watching.wallet.address], 'the caller has the post of the watch')
    assert.ok((await storeOf(world, watching)).posts[other.wallet.address], 'and the watch the caller\'s, between its own exchanges')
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
  assert.match(status.output, /reports needed CLEAN 1, UNDETERMINED 1, to replace a FAULT 2, for a FAULT per check as listed/)
  assert.match(status.output, /bit 0 INPUT_OVERBILL: 10%, 2 auditor\(s\)/)
  assert.match(status.output, /bit 4 TOKENIZER: 50%, 1 auditor\(s\)/)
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
  const { suite, sellers, auditors, provider } = world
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
  const siblingAudit = await signBillingAudit(sibling.wallet, await suite.billing!.signingDomain(), {
    expectedEpoch: epoch, modelHash: modelHash(MODEL), evidenceHash: keccak256(toUtf8Bytes('sibling evidence')),
    results: [{ agentId: overbilling.agentId, serviceHash: serviceHash(MODEL), verdict: BILLING_VERDICT.FAULT, faultFlags: INPUT_OVERBILL }],
  })
  await suite.billing!.submitBillingAudits(sibling.wallet, [{ ...siblingAudit, evidenceUri: 'ipfs://bafysiblingevidence', signature: '0x' }])
  assert.deepEqual((await reports()).at(-1), [sibling.wallet.address, cold, 1, 2], 'still one vote')
  await revert(provider, branch)
  // Another auditor may send it too, as the sibling signed it.
  const signed = await snapshot(provider)
  await suite.billing!.submitBillingAudits(other.wallet, [{ ...siblingAudit, evidenceUri: 'ipfs://bafysiblingevidence' }])
  assert.deepEqual((await reports()).at(-1), [sibling.wallet.address, cold, 1, 2], 'the report is its signer\'s')
  assert.notEqual(await verdict(), BILLING_VERDICT.FAULT)
  await revert(provider, signed)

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
/** `overbills`: true or 'input' for too much input, 'cache' for impossible cache reads. */
async function billedAudit(auditor: Auditor, seller: World['sellers'][number], overbills: boolean | 'input' | 'cache' = false, confirming?: FixtureAudit['confirming']): Promise<FixtureAudit> {
  const audit: FixtureAudit = {
    agentId: String(seller.agentId), seller: seller.wallet, model: MODEL, service: MODEL, reference: referenceFixture(MODEL, 20),
    ...(overbills ? { verdict: 'DIFF', questionsVerdict: 'SAME' } : { verdict: 'SAME' }), ...(confirming ? { confirming } : {}),
  }
  audit.billing = await signedBilling({
    audit, behaviour: { protocols: ['anthropic-messages'], cache: overbills === 'cache' ? 'blind' : 'exact', ...(overbills && overbills !== 'cache' ? { inflateInput: 1_500, inflateFrom: 2 } : {}) },
  })
  if (!overbills) audit.inputOverhead = await signedInputOverhead({ audit, auditor: auditor.wallet, overhead: 0 })
  return audit
}

type Seller = World['sellers'][number]

/** One exchange of the auditor over the channel. Not `runCli`: the listener is in this process (`connectAuditors`). */
async function exchange(
  world: World, auditor: Auditor, { status: expected = 0, env = {} }: { status?: number | null; env?: Record<string, string> } = {},
): Promise<{ output: string }> {
  await world.listen()
  const { status, output } = await spawnCli(world, auditor, ['exchange', '--skip-version-check'], env)
  assert.equal(status, expected, output)
  return { output }
}

/** `runCli` that leaves this process free meanwhile. */
async function spawnCli(world: World, auditor: Auditor, args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; output: string }> {
  const options = cliOptions(world)
  const child = spawn(process.execPath, cliArgs(world, auditor, args), { ...options, env: { ...options.env, ...env } })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => { output += text })
  const timer = setTimeout(() => child.kill('SIGKILL'), CLI_TIMEOUT_MS)
  const [status] = await once(child, 'close') as [number | null]
  clearTimeout(timer)
  return { status, output }
}

/** The scenario's auditors in the order they are asked about `MODEL`; the first one is assigned to it. */
function rotationOf(world: World): [Auditor, Auditor, Auditor] {
  const rotation = auditorRotationForModel(MODEL, {
    auditors: world.auditors.map((auditor) => auditor.wallet.address), epoch: EPOCH, availableModels: configuredVerifierModels(undefined),
  })
  return rotation.map((address) => world.auditors.find((auditor) => auditor.wallet.address === address)!) as [Auditor, Auditor, Auditor]
}

/** The sellers of `MODEL` that `verifier run` of this auditor would audit as confirmations now. */
async function askedToConfirm(world: World, auditor: Auditor): Promise<string[]> {
  return [...(await confirmationsOf(world, auditor)).keys()]
}

/** What it is asked about each of them, by agent id. */
async function confirmationsOf(world: World, auditor: Auditor) {
  const confirmations = await loadRunConfirmations({
    config: await loadConfig(auditor.configPath), dataDir: auditor.dataDir, models: [MODEL], now: await chainTime(world.provider),
    epochWindow: { source: 'onchain', epoch: String(EPOCH), startedAt: epochStart(EPOCH), endsAt: epochStart(EPOCH + 1n) },
  })
  return confirmations.get(MODEL) ?? new Map<string, never>()
}

function storeOf(world: World, auditor: Auditor): Promise<ChannelStore> {
  return loadChannelStore(channelStorePath(auditor.dataDir, 31337, world.suite.auditorRegistry.contractAddress), Number(EPOCH))
}

/**
 * An exchange in this process, with billing where the chain has it, in the order of the real one and on the real contracts:
 * every auditor's state reaches the others at once.
 */
interface LocalChannel {
  world: World
  own: (auditor: Auditor) => OwnState
  /** `onShare` runs each time the auditor posts. All posts are new, unless `postedAt` gives this auditor's; those of `offline` are too old. */
  step: (auditor: Auditor, step: Exclude<keyof ExchangeModule, 'role'>, overrides?: Partial<ExchangeContext> & {
    onShare?: () => Promise<void>; postedAt?: () => number; offline?: readonly Auditor[]
  }) => Promise<void>
}

function localChannel(world: World): LocalChannel {
  const now = () => chainTime(world.provider)
  const owns = new Map(world.auditors.map(({ wallet }): [string, OwnState] => [
    wallet.address, { version: 1, auditor: wallet.address, epoch: Number(EPOCH), startedAt: epochStart(EPOCH), audits: [], nones: [], confirming: [], answers: [], unfetched: {} },
  ]))
  const own = ({ wallet }: Auditor) => owns.get(wallet.address)!
  const step: LocalChannel['step'] = async (auditor, name, { onShare, postedAt, offline = [], ...overrides } = {}) => {
    const ownDirectory = ownStateDirectory(auditor.dataDir, 31337, world.suite.auditorRegistry.contractAddress)
    await mkdir(ownDirectory, { recursive: true })
    const context: ExchangeContext = {
      config: await loadConfig(auditor.configPath), suite: world.suite, signer: auditor.wallet, auditor: auditor.wallet.address, now,
      window: { epoch: EPOCH, startedAt: epochStart(EPOCH), endsAt: epochStart(EPOCH + 1n) },
      dataDir: auditor.dataDir, evidenceDir: auditor.evidenceDir, banksDir: auditor.banksDir,
      target: { kind: 'pinata', jwt: 'test-pinata-jwt' }, testTiming: null, own: own(auditor), ownDirectory, save: async () => {},
      share: async () => {
        const at = await now()
        for (const held of own(auditor).audits) if (!held.shared) Object.assign(held, { shared: true, audit: { ...held.audit, finishedAt: at } })
        await onShare?.()
      },
      view: async () => {
        const at = await now()
        const createdAt = (address: string) => {
          if (offline.some(({ wallet }) => wallet.address === address)) return at - 3_600
          return address === auditor.wallet.address && postedAt ? postedAt() : at
        }
        const posts = Object.fromEntries([...owns].map(([address, state]) => [address, {
          id: address, createdAt: createdAt(address),
          state: { progressAt: at, working: [], audits: state.audits.map(({ audit }) => audit), confirming: state.confirming, answers: state.answers },
        }]))
        const sharedAt = Object.fromEntries([...owns.values()].flatMap(({ audits }) => audits.map(({ audit }) => [audit.evidenceHash, audit.finishedAt])))
        return channelView(own(auditor), { version: 1, epoch: Number(EPOCH), posts, publicKeys: {}, addresses: {}, sealed: {}, sharedAt }, at)
      },
      unshared: [], billingWithDiff: [], workingModels: async () => new Set(),
      ...overrides,
    }
    const modules = world.suite.billing ? [kbfExchange, billingExchange] : [kbfExchange]
    const errors: unknown[] = []
    for (const module of name === 'hold' ? modules.reverse() : modules) await module[name](context).catch((error: unknown) => errors.push(error))
    if (errors.length > 0) throw errors[0]
  }
  return { world, own, step }
}

/** The CLI's stand-in for Pinata and the IPFS gateway (`writeMockPinataPreload`), in this process. */
async function withMockIpfs(world: World, body: () => Promise<void>): Promise<void> {
  const { fetch } = globalThis
  process.env['E2E_TAG'] = world.tag
  await import(`${pathToFileURL(world.ipfs.importPath).href}?${world.tag}`)
  try {
    await body()
  } finally {
    globalThis.fetch = fetch
    delete process.env['E2E_TAG']
  }
}

/** Ends the listener and, unless `dht` is false, the DHT. */
type Disconnect = (options?: { dht?: boolean }) => Promise<void>

/**
 * Lets the auditors reach each other: a DHT of their own on this machine and, in this process, the listener. The others
 * only call it, like auditors without an open port.
 */
async function connectAuditors(world: World): Promise<Disconnect> {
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
  return async (options) => {
    world.listen = async () => {}
    await network.close()
    if (options?.dht !== false) await dht.stop()
  }
}

async function warpBy(world: World, seconds: number): Promise<void> {
  await warpTo(world.provider, await chainTime(world.provider) + seconds)
}

const auditsOn = ({ suite, deployBlock }: World, contract: 'kbf' | 'billing') => (
  contract === 'kbf' ? suite.kbf.queryModelAudits({}, deployBlock) : suite.billing!.queryBillingModelAudits({}, deployBlock)
)

/** The model audits on the contract are exactly one of each auditor, in this order and in one transaction. */
async function assertSentTogether(world: World, auditors: readonly Auditor[], contract: 'kbf' | 'billing' = 'kbf') {
  const audits = await auditsOn(world, contract)
  assert.deepEqual(audits.map((event) => event.auditor), auditors.map((auditor) => auditor.wallet.address))
  assert.equal(new Set(audits.map((event) => event.transactionHash)).size, 1)
  return audits
}

/** Takes this scenario's encrypted evidence off the gateway; the function returned puts it back. */
async function hideEvidence(world: World): Promise<() => Promise<void>> {
  const paths = (await uploadsOf(world)).filter(({ files }) => files.includes('evidence.bin')).map(({ cid }) => join(world.directory, 'ipfs-store', cid, 'evidence.bin'))
  const contents = await Promise.all(paths.map((path) => readFile(path)))
  await Promise.all(paths.map((path) => rm(path)))
  return async () => { await Promise.all(paths.map((path, index) => writeFile(path, contents[index]!))) }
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

/** Writes a completed run of questions alone that ends at the chain's time, and returns that time. `confirming`: the report its results answer. */
async function writeRun(
  world: World, auditor: Auditor, runId: string, verdicts: Partial<Record<'SAME' | 'DIFF' | 'UNDETERMINED', World['sellers']>>, epoch = EPOCH,
  confirming?: { checks: AuditCheckId[]; reportedAt: number },
): Promise<number> {
  const reference = referenceFixture(MODEL, 20)
  const audits = (['SAME', 'DIFF', 'UNDETERMINED'] as const).flatMap((verdict) => (verdicts[verdict] ?? []).map((seller): FixtureAudit => ({
    agentId: String(seller.agentId), seller: seller.wallet, model: MODEL, service: MODEL, verdict, reference, ...(confirming ? { confirming } : {}),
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

function cliArgs(world: World, auditor: Auditor, args: string[]): string[] {
  return [
    '--import', world.ipfs.importPath, cliEntry, '--data-dir', auditor.dataDir, '--config', auditor.configPath,
    // `run` takes the RPC from the config, and `logs` needs none.
    'verifier', ...args, ...(['run', 'logs'].includes(args[0]!) ? [] : ['--rpc-url', world.rpcUrl]),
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

if (process.env.E2E_KILL_AT) {
  const { log } = console
  console.log = (...args) => {
    log(...args)
    if (args.join(' ').includes(process.env.E2E_KILL_AT)) process.kill(process.pid, 'SIGKILL')
  }
}

if (process.env.E2E_DHT_DELAY_MS) {
  const { DHTNode } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'packages', 'node', 'dist', 'discovery', 'index.js')).href)})
  const { lookupEach } = DHTNode.prototype
  DHTNode.prototype.lookupEach = async function (topics) {
    const found = await lookupEach.call(this, topics)
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.E2E_DHT_DELAY_MS)))
    return found
  }
}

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
