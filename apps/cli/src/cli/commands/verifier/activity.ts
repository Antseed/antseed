import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import chalk from 'chalk'
import Table from 'cli-table3'
import type { Command } from 'commander'
import { getAddress } from 'ethers'
import {
  ACTIVITY_AUDIT_KIND,
  ACTIVITY_STATE_RULE,
  ACTIVITY_VERDICT,
  UsageAccountingClient,
  activityVerdictName,
  getServiceMetadataId,
  queryInBlockChunks,
  type ActivityAuditsClient,
  type ActivityStateRule,
  type UsagePointsAccruedEvent,
} from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import type { AntseedConfig } from '../../../config/types.js'
import { loadBuyerIdentity } from '../../../buyer-identities/store.js'
import { createActivityAuditsClient, requireCryptoConfig, VERIFIER_LOG_QUERY_CHUNK_BLOCKS } from '../../payment-utils.js'
import { publishVerificationToPinata } from '../../../verifier/ipfs-publication.js'
import { runCanary, DEFAULT_MAX_PROBE_REQUESTS, type CanaryOutcome } from '../../../verifier/activity/canary-runner.js'
import {
  listPendingObservations,
  markSubmitted,
  savePendingObservation,
  activityEpochDir,
} from '../../../verifier/activity/observations.js'
import {
  DEFAULT_SETTLEMENT_LOOKBACK_BLOCKS,
  epochBlockRange,
  epochBlocks,
  readChannelRecord,
  scanChannelSettlements,
} from '../../../verifier/activity/settlements.js'
import { DEFAULT_WITNESS_CHUNK_SIZE, buildStateWitness, submitStateWitness } from '../../../verifier/activity/state-witness.js'
import { selectTopServices, serviceRevenueBySeller, type TopService } from '../../../verifier/activity/top-services.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'

/** Module slots used when `verifier.activity` names none: the order the store is configured in. */
export const DEFAULT_ACTIVITY_MODULES = { captive: 0, quorum: 1, established: 2 } as const
export const DEFAULT_TOP_SERVICES = 3

export interface ActivityModules {
  captive: number
  quorum: number
  established: number
}

export function resolveActivityModules(config: AntseedConfig): ActivityModules {
  const activity = config.verifier?.activity
  return {
    captive: activity?.captiveModule ?? DEFAULT_ACTIVITY_MODULES.captive,
    quorum: activity?.quorumModule ?? DEFAULT_ACTIVITY_MODULES.quorum,
    established: activity?.establishedModule ?? DEFAULT_ACTIVITY_MODULES.established,
  }
}

/** `--agents 7,12,40`: agent ids, ascending, without duplicates. */
export function parseAgentList(value: string): bigint[] {
  const agents = new Set<bigint>()
  for (const part of value.split(',').map((entry) => entry.trim()).filter(Boolean)) {
    if (!/^\d+$/.test(part) || BigInt(part) === 0n) throw new Error(`invalid agent id: ${part}`)
    agents.add(BigInt(part))
  }
  if (agents.size === 0) throw new Error('--agents requires at least one agent id')
  return [...agents].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

export function parseEpoch(value: string): bigint {
  if (!/^\d+$/.test(value.trim())) throw new Error(`invalid epoch: ${value}`)
  return BigInt(value.trim())
}

/** `--state captive|established`. */
export function parseStateRule(value: string): ActivityStateRule {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'captive' || normalized === 'captive-base') return ACTIVITY_STATE_RULE.CAPTIVE_BASE
  if (normalized === 'established' || normalized === 'established-buyers') return ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS
  throw new Error(`--state must be captive or established, not ${value}`)
}

export function defaultBuyerUrl(config: AntseedConfig): string {
  return config.verifier?.activity?.buyerUrl ?? `http://127.0.0.1:${config.buyer.proxyPort}`
}

/** One peer of the running buyer, reduced to what the canary needs. */
export interface ActivityPeer {
  peerId: string
  seller: string
  agentId: bigint | null
  services: string[]
}

/** Peers of `GET /_antseed/peers`: the seller address is the peer id, the services those it prices. */
export function activityPeersFromBuyer(payload: unknown): ActivityPeer[] {
  const list = Array.isArray(payload) ? payload : (payload as { peers?: unknown[] } | null)?.peers ?? []
  return list.flatMap((entry) => {
    const peer = entry as {
      peerId?: string
      onChainAgentId?: number | string | null
      providerPricing?: Record<string, { services?: Record<string, unknown> }>
    }
    if (!peer.peerId || !/^(0x)?[0-9a-fA-F]{40}$/.test(peer.peerId)) return []
    const services = new Set<string>()
    for (const pricing of Object.values(peer.providerPricing ?? {})) {
      for (const service of Object.keys(pricing.services ?? {})) if (service.trim()) services.add(service.trim())
    }
    const agentId = peer.onChainAgentId === null || peer.onChainAgentId === undefined ? null : BigInt(peer.onChainAgentId)
    return [{
      peerId: peer.peerId,
      seller: getAddress(peer.peerId.startsWith('0x') ? peer.peerId : `0x${peer.peerId}`),
      agentId: agentId && agentId > 0n ? agentId : null,
      services: [...services].sort(),
    }]
  })
}

async function fetchBuyerPeers(buyerUrl: string): Promise<ActivityPeer[]> {
  const response = await fetch(`${buyerUrl.replace(/\/+$/, '')}/_antseed/peers`).catch((error: Error) => {
    throw new Error(`The buyer at ${buyerUrl} is not reachable (${error.message}). Start it with \`antseed buyer start\`.`)
  })
  if (!response.ok) throw new Error(`The buyer at ${buyerUrl} answered HTTP ${response.status} for its peers`)
  return activityPeersFromBuyer(await response.json())
}

/**
 * The services to probe for one seller, at most `count`: the services it still advertises in order of
 * settled revenue in the ranking window (`ranking` is the full ranking, so a delisted top earner does
 * not take a slot), then its other advertised services in name order.
 */
export function probeCandidates(ranking: readonly TopService[], advertised: readonly string[], count: number): Array<{ service: string; serviceId: string }> {
  const candidates: Array<{ service: string; serviceId: string }> = []
  const seen = new Set<string>()
  const add = (service: string, serviceId: string) => {
    if (candidates.length >= count || seen.has(serviceId)) return
    seen.add(serviceId)
    candidates.push({ service, serviceId })
  }
  for (const entry of ranking) if (entry.service !== null) add(entry.service, entry.serviceId)
  for (const service of advertised) add(service, getServiceMetadataId(service).toLowerCase())
  return candidates
}

interface ActivityCommonOptions {
  rpcUrl?: string
  epoch?: string
  agents?: string
  auditor?: string
}

function rpcOverrides(options: { rpcUrl?: string }) {
  return options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {}
}

async function epochOrCurrent(client: ActivityAuditsClient, epoch?: string): Promise<bigint> {
  return epoch === undefined ? (await client.currentEpochWindow()).epoch : parseEpoch(epoch)
}

export function registerVerifierActivityCommands(verifierCmd: Command): void {
  const activity = verifierCmd
    .command('activity')
    .description('Seller activity audits: canary probes of sellers you are assigned to (quorum), state audits of a seller\'s buyers, and their status')

  activity
    .command('assignment')
    .description('Show which auditors are assigned to each seller this epoch for the canary (quorum) audit, and whether you may report')
    .option('--epoch <n>', 'epoch (default: the current one)')
    .option('--agents <ids>', 'comma-separated seller agent ids (default: the sellers your running buyer sees)')
    .option('--auditor <address>', 'auditor address (default: verifier.auditor)')
    .option('--buyer-url <url>', 'running buyer to list sellers from')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ActivityCommonOptions & { buyerUrl?: string }, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const client = createActivityAuditsClient(config, rpcOverrides(options))
      const modules = resolveActivityModules(config)
      const epoch = await epochOrCurrent(client, options.epoch)
      const auditor = (await resolveAuditorAddress({ config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor })).address
      const agents = options.agents
        ? parseAgentList(options.agents)
        : [...new Set((await fetchBuyerPeers(options.buyerUrl ?? defaultBuyerUrl(config))).flatMap((peer) => (peer.agentId ? [peer.agentId] : [])))]
      const table = new Table({ head: ['Agent', 'Assigned', 'Standby', 'You may report'] })
      for (const agentId of agents) {
        const [assigned, standby, canReport] = await Promise.all([
          client.assignedAuditors(epoch, agentId, modules.quorum),
          client.standbyAuditors(epoch, agentId, modules.quorum),
          client.canReport(epoch, agentId, modules.quorum, auditor),
        ])
        table.push([agentId.toString(), assigned.join('\n') || '-', standby.join('\n') || '-', canReport ? chalk.green('yes') : 'no'])
      }
      console.log(table.toString())
      console.log(`Epoch ${epoch}, auditor ${auditor}, quorum module ${modules.quorum}. Standbys may report as the epoch runs out (half: one, three quarters: both).`)
    })

  activity
    .command('run')
    .description('Probe each seller you may report on: buy from its top services by revenue with your probe identity, close the channel, and keep a GOOD proof or BAD evidence for `submit`')
    .option('--agents <ids>', 'only these seller agent ids')
    .option('--services <n>', `services per seller to try, highest revenue first (default ${DEFAULT_TOP_SERVICES})`)
    .option('--identity <name>', 'buyer identity the probes pay with (default verifier.activity.buyerIdentity)')
    .option('--buyer-url <url>', 'running buyer the probes go through')
    .option('--auditor <address>', 'auditor address (default: verifier.auditor)')
    .option('--dry-run', 'show the plan without sending a request')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ActivityCommonOptions & { services?: string; identity?: string; buyerUrl?: string; dryRun?: boolean }, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const settings = config.verifier?.activity
      const client = createActivityAuditsClient(config, rpcOverrides(options))
      const crypto = requireCryptoConfig(config, rpcOverrides(options))
      const modules = resolveActivityModules(config)
      const identityName = options.identity ?? settings?.buyerIdentity
      if (!identityName) throw new Error('Set verifier.activity.buyerIdentity or pass --identity: probes pay with a buyer identity kept for them (`antseed buyer identity create`).')
      const identity = await loadBuyerIdentity(globalOptions.dataDir, identityName)
      if (!identity) throw new Error(`Buyer identity "${identityName}" not found in ${globalOptions.dataDir}`)
      const servicesPerSeller = options.services ? Number.parseInt(options.services, 10) : settings?.topServices ?? DEFAULT_TOP_SERVICES
      if (!Number.isInteger(servicesPerSeller) || servicesPerSeller < 1) throw new Error('--services must be a positive integer')
      const auditor = (await resolveAuditorAddress({ config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor })).address
      const buyerUrl = options.buyerUrl ?? defaultBuyerUrl(config)

      const window = await client.currentEpochWindow()
      const epoch = window.epoch
      const params = await client.quorumParams()
      const peers = (await fetchBuyerPeers(buyerUrl)).filter((peer) => peer.agentId !== null)
      const only = options.agents ? new Set(parseAgentList(options.agents)) : null

      // Rank services by what buyers paid in the epoch before this one (a full epoch); in epoch 0,
      // which has none before it, by what they paid so far.
      const provider = client.provider
      const duration = window.endsAt - window.startedAt
      const range = epoch === 0n
        ? await epochBlockRange(provider, { startedAt: window.startedAt, endsAt: window.endsAt })
        : await epochBlocks(client, provider, epoch - 1n, { startedAt: window.startedAt - duration, endsAt: window.startedAt })
      const lookback = settings?.settlementLookbackBlocks ?? DEFAULT_SETTLEMENT_LOOKBACK_BLOCKS
      const settlements = await scanChannelSettlements(
        provider,
        crypto.channelsContractAddress,
        Math.max(crypto.channelsDeployBlock ?? 0, range.fromBlock - lookback),
        range.toBlock,
        config.verifier?.logQueryChunkBlocks ?? VERIFIER_LOG_QUERY_CHUNK_BLOCKS,
      )
      const revenue = serviceRevenueBySeller(settlements, range)

      const plan: Array<{ peer: ActivityPeer; agentId: bigint; candidates: Array<{ service: string; serviceId: string }> }> = []
      for (const peer of peers) {
        const agentId = peer.agentId!
        if (only && !only.has(agentId)) continue
        if (!(await client.canReport(epoch, agentId, modules.quorum, auditor))) continue
        if ((await client.observation(epoch, agentId, modules.quorum, auditor)) !== ACTIVITY_VERDICT.NONE) continue
        const ranking = selectTopServices(revenue.get(peer.seller) ?? new Map(), peer.services, Number.POSITIVE_INFINITY)
        const candidates = probeCandidates(ranking, peer.services, servicesPerSeller)
        if (candidates.length > 0) plan.push({ peer, agentId, candidates })
      }
      if (plan.length === 0) {
        console.log(chalk.dim(`Nothing to probe in epoch ${epoch}: you are not assigned to a seller your buyer sees, or you reported on each already.`))
        return
      }
      for (const entry of plan) {
        console.log(`Agent ${entry.agentId} (${entry.peer.peerId}): ${entry.candidates.map((candidate) => candidate.service).join(', ')}`)
      }
      if (options.dryRun) return

      for (const entry of plan) {
        let outcome: CanaryOutcome | null = null
        for (const candidate of entry.candidates) {
          outcome = await runCanary(
            { peerId: entry.peer.peerId, seller: entry.peer.seller, agentId: entry.agentId, ...candidate },
            {
              buyerUrl,
              identity: identityName,
              identitySigner: identity.wallet,
              epoch,
              epochStartTime: BigInt(window.startedAt),
              auditor,
              chainId: BigInt(crypto.evmChainId),
              quorumAddress: client.quorumAuditsAddress,
              minProbeSpend: params.minProbeSpend,
              maxRequests: settings?.maxProbeRequests ?? DEFAULT_MAX_PROBE_REQUESTS,
              readChannel: (channelId) => readChannelRecord(provider, crypto.channelsContractAddress, channelId),
            },
          )
          if (outcome.verdict !== 'inconclusive') break
          console.log(chalk.dim(`  ${candidate.service}: inconclusive (${outcome.reason})`))
        }
        if (!outcome || outcome.verdict === 'inconclusive') continue
        const path = await savePendingObservation({ dataDir: globalOptions.dataDir, epoch, moduleIdx: modules.quorum, peerId: entry.peer.peerId, outcome })
        const label = outcome.verdict === ACTIVITY_VERDICT.GOOD ? chalk.green('GOOD') : chalk.red(`BAD (${outcome.reason})`)
        console.log(`  ${label} saved to ${path}`)
      }
      console.log(`Send them with \`antseed verifier activity submit\` (epoch ${epoch}).`)
    })

  activity
    .command('submit')
    .description('Submit the canary outcomes `run` saved for an epoch, or with --state run a state audit of the listed sellers')
    .option('--epoch <n>', 'epoch (default: the current one; state audits need a finished epoch)')
    .option('--state <rule>', 'run a state audit instead: captive or established')
    .option('--agents <ids>', 'only these sellers (required with --state)')
    .option('--no-publish-ipfs', 'do not publish BAD transcripts to IPFS (a BAD then needs --evidence-uri)')
    .option('--evidence-uri <uri>', 'ipfs:// or https:// link where you published the BAD transcript yourself (one BAD at a time: pick it with --agents)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ActivityCommonOptions & { state?: string; publishIpfs?: boolean; evidenceUri?: string }, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const client = createActivityAuditsClient(config, rpcOverrides(options))
      const modules = resolveActivityModules(config)
      const signer = await resolveAuditorSigner({ config: config.verifier, dataDir: globalOptions.dataDir })

      if (options.state !== undefined) {
        const rule = parseStateRule(options.state)
        if (!options.agents) throw new Error('--state needs --agents')
        const current = (await client.currentEpochWindow()).epoch
        if (current === 0n) throw new Error('State audits judge a finished epoch, and epoch 0 is still running.')
        const epoch = options.epoch === undefined ? current - 1n : parseEpoch(options.epoch)
        if (epoch >= current) throw new Error(`State audits judge a finished epoch; epoch ${epoch} is still running.`)
        await submitStateAudits({ config, client, signer, rule, epoch, agents: parseAgentList(options.agents), modules, rpc: rpcOverrides(options) })
        return
      }

      const epoch = await epochOrCurrent(client, options.epoch)
      const pending = selectPendingToSubmit(
        await listPendingObservations(globalOptions.dataDir, epoch),
        options.agents ? parseAgentList(options.agents) : null,
        options.evidenceUri,
      )
      if (pending.length === 0) {
        console.log(chalk.dim(`No unsent canary outcomes for epoch ${epoch}${options.agents ? ' for those agents' : ''} in ${activityEpochDir(globalOptions.dataDir, epoch)}.`))
        return
      }
      for (const { path, record } of pending) {
        const input = {
          epoch,
          agentId: BigInt(record.agentId),
          moduleIdx: record.moduleIdx,
          verdict: record.verdict === 'GOOD' ? ACTIVITY_VERDICT.GOOD : ACTIVITY_VERDICT.BAD,
          serviceId: record.serviceId,
        }
        let evidenceUri: string | undefined
        if (record.verdict === 'BAD') {
          evidenceUri = options.evidenceUri ?? (options.publishIpfs === false
            ? undefined
            : await publishTranscript(join(activityEpochDir(globalOptions.dataDir, epoch), record.transcriptFile!), record.evidenceHash!, epoch))
          if (!evidenceUri) {
            console.log(chalk.yellow(`Agent ${record.agentId}: BAD needs an evidence link; publish ${record.transcriptFile} and pass --evidence-uri, or set PINATA_JWT.`))
            continue
          }
        }
        const observation = record.verdict === 'GOOD'
          ? { ...input, probeProof: record.probeProof! }
          : { ...input, evidenceHash: record.evidenceHash!, evidenceUri: evidenceUri! }
        try {
          await client.simulateObservation(signer.address, observation)
        } catch (error) {
          console.log(chalk.yellow(`Agent ${record.agentId}: not sent, the contract would reject it (${(error as Error).message})`))
          continue
        }
        const txHash = await client.submitObservation(signer.wallet, observation)
        await markSubmitted(path, record, txHash, evidenceUri)
        console.log(chalk.green(`Agent ${record.agentId}: ${record.verdict} submitted (${txHash})`))
      }
    })

  activity
    .command('status')
    .description('Show the activity modules and, per seller, its verdicts, probation, standing and claim share')
    .option('--epoch <n>', 'epoch (default: the current one)')
    .option('--agents <ids>', 'comma-separated seller agent ids')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ActivityCommonOptions, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const client = createActivityAuditsClient(config, rpcOverrides(options))
      const window = await client.currentEpochWindow()
      const epoch = options.epoch === undefined ? window.epoch : parseEpoch(options.epoch)
      console.log(`Epoch ${window.epoch} runs ${new Date(window.startedAt * 1000).toISOString()} to ${new Date(window.endsAt * 1000).toISOString()}.`)
      const configs = await client.moduleConfigs()
      const kinds = Object.fromEntries(Object.entries(ACTIVITY_AUDIT_KIND).map(([name, value]) => [value, name]))
      const modulesTable = new Table({ head: ['Module', 'Kind', 'Enabled', 'Version', 'Valid epochs', 'BAD penalty', 'Zeroes seller'] })
      for (const module of configs) {
        modulesTable.push([
          module.moduleIdx, kinds[module.kind] ?? module.kind, module.enabled ? 'yes' : 'no', module.configVersion,
          module.validityEpochs, `${module.badPenaltyBps / 100}%`, module.zeroesSellerOnBad ? 'yes' : 'no',
        ])
      }
      console.log(modulesTable.toString())
      if (!options.agents) return
      for (const agentId of parseAgentList(options.agents)) {
        const [standing, probation, probationWindow, claimBps, multiplier] = await Promise.all([
          client.isInGoodStanding(epoch, agentId),
          client.isOnProbation(epoch, agentId),
          client.probationOf(agentId),
          client.agentClaimBps(agentId, epoch),
          client.activityMultiplierBps(agentId, false),
        ])
        const table = new Table({ head: ['Module', `Verdict in ${epoch}`, 'Latest', 'Valid until'] })
        for (const module of configs) {
          const [at, latest] = await Promise.all([client.verdictAt(epoch, agentId, module.moduleIdx), client.latestVerdict(agentId, module.moduleIdx)])
          table.push([
            module.moduleIdx,
            at.verdict === ACTIVITY_VERDICT.NONE ? '-' : `${activityVerdictName(at.verdict)} tier ${at.tier}`,
            latest.verdict === ACTIVITY_VERDICT.NONE ? '-' : `${activityVerdictName(latest.verdict)} (epoch ${latest.auditedEpoch})`,
            latest.verdict === ACTIVITY_VERDICT.NONE ? '-' : latest.validUntilEpoch.toString(),
          ])
        }
        console.log(`Agent ${agentId}: ${standing ? 'in good standing' : 'not in good standing'}; `
          + `${probation ? `on probation (epochs ${probationWindow.fromEpoch} to ${probationWindow.untilEpoch - 1n})` : 'not on probation'}; `
          + `claim share ${claimBps / 100}% of epoch ${epoch}; seller points now ${multiplier.sellerBps / 100}%.`)
        console.log(table.toString())
      }
    })
}

/**
 * The saved canary outcomes `submit` sends: unsent ones, only for `agents` when given. One
 * `--evidence-uri` names one transcript, so it may cover only one BAD.
 */
export function selectPendingToSubmit<T extends { record: { agentId: string; verdict: string; submittedTx?: string } }>(
  pending: readonly T[],
  agents: readonly bigint[] | null,
  evidenceUri: string | undefined,
): T[] {
  const only = agents ? new Set(agents.map(String)) : null
  const selected = pending.filter((entry) => !entry.record.submittedTx && (!only || only.has(String(BigInt(entry.record.agentId)))))
  const bad = selected.filter((entry) => entry.record.verdict === 'BAD')
  if (evidenceUri !== undefined && bad.length > 1) {
    throw new Error(`--evidence-uri names one transcript, but ${bad.length} BAD outcomes would be sent (agents ${bad.map((entry) => entry.record.agentId).join(', ')}). Pick one with --agents.`)
  }
  return selected
}

async function publishTranscript(path: string, evidenceHash: string, epoch: bigint): Promise<string | undefined> {
  const jwt = process.env.PINATA_JWT?.trim()
  if (!jwt) return undefined
  const bytes = new Uint8Array(await readFile(path))
  const name = path.split('/').pop()!
  const published = await publishVerificationToPinata({
    version: 1,
    kind: 'antseed-verifier-ipfs-publication-package',
    runId: `activity-${epoch}`,
    model: 'activity-canary',
    evidenceHash,
    packageName: `antseed-activity-${epoch}-${name}`,
    files: [{ path: name, bytes, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }],
    fileCount: 1,
    totalBytes: bytes.byteLength,
  }, jwt)
  // One file pins as itself: the CID is the transcript.
  return published.uri
}

async function submitStateAudits(input: {
  config: AntseedConfig
  client: ActivityAuditsClient
  signer: Awaited<ReturnType<typeof resolveAuditorSigner>>
  rule: ActivityStateRule
  epoch: bigint
  agents: bigint[]
  modules: ActivityModules
  rpc: { rpcUrl?: string }
}): Promise<void> {
  const { client, config, epoch, rule } = input
  const crypto = requireCryptoConfig(config, input.rpc)
  if (!crypto.usageAccountingAddress) throw new Error('No usage accounting address configured (payments.crypto.usageAccountingAddress).')
  const usage = new UsageAccountingClient({
    rpcUrl: crypto.rpcUrl,
    contractAddress: crypto.usageAccountingAddress,
    evmChainId: crypto.evmChainId,
  }).withProvider(client.provider)
  const moduleIdx = rule === ACTIVITY_STATE_RULE.CAPTIVE_BASE ? input.modules.captive : input.modules.established
  const operatorMode = rule === ACTIVITY_STATE_RULE.CAPTIVE_BASE ? await client.isWitnessOperator(input.signer.address) : true
  const chunkBlocks = config.verifier?.logQueryChunkBlocks ?? VERIFIER_LOG_QUERY_CHUNK_BLOCKS
  const startedAt = await client.epochStartTime(epoch)
  const endsAt = await client.epochStartTime(epoch + 1n)
  const range = await epochBlocks(client, client.provider, epoch, { startedAt, endsAt })
  const scan = (fromBlock: number, toBlock: number, filter: { epoch?: bigint } = {}) => queryInBlockChunks<UsagePointsAccruedEvent>(
    fromBlock, toBlock, (start, end) => usage.queryUsagePointsAccrued(start, end === 'latest' ? toBlock : end, filter), { chunkBlocks },
  )
  const epochLogs = await scan(range.fromBlock, range.toBlock, { epoch })
  // Where else each buyer spends: the operator's list. The contract weighs each named agent by the
  // buyer's lifetime usage with it, read when the audit finalizes, so the list covers all of the
  // usage contract's history up to now, not only the audited epoch.
  const otherAgentLogs = operatorMode
    ? await scan(crypto.usageAccountingDeployBlock ?? 0, await client.provider.getBlockNumber())
    : []
  if (rule === ACTIVITY_STATE_RULE.CAPTIVE_BASE && !operatorMode) {
    console.log(chalk.dim('Not a witness operator: buyers count as captive only when on-chain totals prove it.'))
  }
  for (const agentId of input.agents) {
    const witness = buildStateWitness({
      rule, epoch, agentId, epochLogs, otherAgentLogs, operatorMode,
      chunkSize: config.verifier?.activity?.witnessChunkSize ?? DEFAULT_WITNESS_CHUNK_SIZE,
    })
    if (witness.buyers.length === 0) {
      console.log(chalk.dim(`Agent ${agentId}: no buyer points in epoch ${epoch}; nothing to audit.`))
      continue
    }
    const result = await submitStateWitness({
      client, signer: input.signer.wallet, from: input.signer.address, witness, moduleIdx,
      onProgress: (message) => console.log(chalk.dim(`  ${message}`)),
    })
    const verdict = result.verdict === ACTIVITY_VERDICT.NONE ? 'no verdict' : `${activityVerdictName(result.verdict)} tier ${result.tier}`
    console.log(chalk.green(`Agent ${agentId}: state audit ${result.subId} finalized, ${verdict} (${witness.buyers.length} buyer(s), ${result.transactions.length} transaction(s))`))
  }
}
