import { createInterface } from 'node:readline/promises'
import chalk from 'chalk'
import Table from 'cli-table3'
import type { Command } from 'commander'
import { formatUnits, getAddress, type AbstractSigner } from 'ethers'
import { VERIFICATION_REWARDS_OFF } from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import type { AntseedConfig } from '../../../config/types.js'
import { createActivityAuditsClient, createVerifierClient, requireCryptoConfig } from '../../payment-utils.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'

interface RewardsOptions {
  epochs: string
  audit?: string
  claim?: boolean
  yes?: boolean
  auditor?: string
  rpcUrl?: string
}

/** Emission rewards are ANTS, an 18-decimal ERC-20. */
const ANTS_DECIMALS = 18

export function parseEpochList(value: string): bigint[] {
  const epochs = new Set<bigint>()
  for (const part of value.split(',').map((entry) => entry.trim()).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(part)
    if (range) {
      const start = BigInt(range[1]!)
      const end = BigInt(range[2]!)
      if (end < start || end - start > 1_000n) throw new Error(`invalid epoch range: ${part}`)
      for (let epoch = start; epoch <= end; epoch += 1n) epochs.add(epoch)
      continue
    }
    if (!/^\d+$/.test(part)) throw new Error(`invalid epoch: ${part}`)
    epochs.add(BigInt(part))
  }
  if (epochs.size === 0) throw new Error('--epochs requires at least one epoch')
  return [...epochs].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

export type RewardsAudit = 'kbf' | 'quorum'

/** `--audit kbf|quorum|all` (default kbf). */
export function parseRewardsAudit(value: string | undefined): RewardsAudit[] {
  const normalized = (value ?? 'kbf').trim().toLowerCase()
  if (normalized === 'kbf') return ['kbf']
  if (normalized === 'quorum' || normalized === 'activity') return ['quorum']
  if (normalized === 'all') return ['kbf', 'quorum']
  throw new Error(`--audit must be kbf, quorum or all, not ${value}`)
}

/** One audit contract's rewards on the results layer, as both audit clients expose them. */
interface RewardsSource {
  audit: RewardsAudit
  label: string
  auditAddress: string
  resultsAddress(): Promise<string>
  rewardSettings(): Promise<{ rewardsStartEpoch: bigint; shareBps: number; maxAuditorShareBps: number }>
  pendingAuditorReward(auditor: string, epoch: bigint): Promise<bigint>
  auditCredits(auditor: string, epoch: bigint): Promise<{ auditor: bigint; total: bigint }>
  claimAuditorRewards(signer: AbstractSigner, epochs: readonly bigint[]): Promise<string[]>
}

/** Whether the activity store and quorum audits resolve, from config.json or the chain's built-in addresses. */
export function activityQuorumConfigured(config: AntseedConfig, overrides: { rpcUrl?: string } = {}): boolean {
  const resolved = requireCryptoConfig(config, overrides)
  return Boolean(resolved.activityStoreAddress && resolved.activityQuorumAuditsAddress)
}

function rewardsSources(config: AntseedConfig, audits: readonly RewardsAudit[], overrides: { rpcUrl?: string }): RewardsSource[] {
  const sources: RewardsSource[] = []
  for (const audit of audits) {
    if (audit === 'kbf') {
      const client = createVerifierClient(config, overrides)
      sources.push({
        audit, label: 'KBF', auditAddress: getAddress(client.contractAddress),
        resultsAddress: () => client.resultsAddress(),
        rewardSettings: () => client.rewardSettings(),
        pendingAuditorReward: (auditor, epoch) => client.pendingAuditorReward(auditor, epoch),
        auditCredits: (auditor, epoch) => client.auditCredits(auditor, epoch),
        claimAuditorRewards: (signer, epochs) => client.claimAuditorRewards(signer, epochs),
      })
      continue
    }
    // `all` skips activity audits that are not configured (in config or the chain's defaults);
    // `quorum` alone asks for them.
    if (audits.length > 1 && !activityQuorumConfigured(config, overrides)) continue
    const client = createActivityAuditsClient(config, overrides)
    sources.push({
      audit, label: 'Activity quorum', auditAddress: client.quorumAuditsAddress,
      resultsAddress: () => client.resultsAddress(),
      rewardSettings: () => client.rewardSettings(),
      pendingAuditorReward: (auditor, epoch) => client.pendingAuditorReward(auditor, epoch),
      auditCredits: (auditor, epoch) => client.auditCredits(auditor, epoch),
      claimAuditorRewards: (signer, epochs) => client.claimAuditorRewards(signer, epochs),
    })
  }
  return sources
}

export function registerVerifierRewardsCommand(verifierCmd: Command): void {
  verifierCmd
    .command('rewards')
    .description('Show auditor rewards (paid in proportion to audit credits) for KBF and activity quorum audits, and optionally claim them from the verification results contract')
    .requiredOption('--epochs <list>', 'comma-separated epochs or ranges, e.g. 12,14-16')
    .option('--audit <audit>', 'which audit\'s rewards: kbf, quorum (activity canary audits) or all', 'kbf')
    .option('--claim', 'claim the pending rewards for the listed epochs')
    .option('--yes', 'claim without an interactive confirmation prompt')
    .option('--auditor <address>', 'show rewards for this auditor address instead of verifier.auditor (read-only)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: RewardsOptions, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const epochs = parseEpochList(options.epochs)
      const sources = rewardsSources(config, parseRewardsAudit(options.audit), options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {})
      if (options.claim && options.auditor) throw new Error('--claim signs as your own auditor; drop --auditor')
      const signer = options.claim
        ? await resolveAuditorSigner({ config: config.verifier, dataDir: globalOptions.dataDir })
        : null
      const auditor = signer?.address ?? (await resolveAuditorAddress({
        config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor,
      })).address

      const claims: Array<{ source: RewardsSource; epochs: bigint[]; total: bigint }> = []
      for (const source of sources) {
        const resultsAddress = await source.resultsAddress()
        const settings = await source.rewardSettings()
        const pending = await Promise.all(epochs.map(async (epoch) => {
          const [amount, credits] = await Promise.all([
            source.pendingAuditorReward(auditor, epoch),
            source.auditCredits(auditor, epoch),
          ])
          return { epoch, amount, credits }
        }))
        const table = new Table({ head: ['Epoch', 'Credits', 'Share of credits', 'Pending ANTS'] })
        for (const entry of pending) {
          table.push([
            entry.epoch.toString(),
            `${entry.credits.auditor} / ${entry.credits.total}`,
            formatShare(entry.credits.auditor, entry.credits.total),
            formatUnits(entry.amount, ANTS_DECIMALS),
          ])
        }
        const total = pending.reduce((sum, entry) => sum + entry.amount, 0n)
        if (sources.length > 1) console.log(chalk.bold(`${source.label} audits`))
        console.log(table.toString())
        console.log(`Auditor: ${auditor}`)
        console.log(`Audit: ${source.label} audits ${source.auditAddress}`)
        console.log(`Verification results: ${resultsAddress}`)
        console.log(`Total pending: ${formatUnits(total, ANTS_DECIMALS)} ANTS`)
        console.log(describeRewardSettings(settings, source.label))
        const claimable = pending.filter((entry) => entry.amount > 0n).map((entry) => entry.epoch)
        if (claimable.length > 0) claims.push({ source, epochs: claimable, total })
      }
      if (!options.claim) return

      if (claims.length === 0) {
        console.log(chalk.dim('Nothing to claim.'))
        return
      }
      const total = claims.reduce((sum, claim) => sum + claim.total, 0n)
      const epochCount = claims.reduce((sum, claim) => sum + claim.epochs.length, 0)
      if (!options.yes) await confirmClaim(epochCount, formatUnits(total, ANTS_DECIMALS))
      for (const claim of claims) {
        // The results contract claims one epoch of one audit per transaction.
        const transactionHashes = await claim.source.claimAuditorRewards(signer!.wallet, claim.epochs)
        console.log(chalk.green(
          `Claimed ${claim.source.label} auditor rewards for epoch(s) ${claim.epochs.join(', ')} from ${await claim.source.resultsAddress()} `
          + `(audit ${claim.source.auditAddress}) (${transactionHashes.join(', ')})`,
        ))
      }
    })
}

/** One line on an audit's reward settings: whether it earns credits yet, its share, and the per-auditor cap. */
export function describeRewardSettings(
  settings: { rewardsStartEpoch: bigint; shareBps: number; maxAuditorShareBps: number },
  label = 'KBF',
): string {
  const start = settings.rewardsStartEpoch === VERIFICATION_REWARDS_OFF
    ? `${label} rewards are off: audits earn no credits yet`
    : `audits earn credits from epoch ${settings.rewardsStartEpoch}`
  return `Rewards: ${start}; ${label} share ${settings.shareBps / 100}% of the verification bucket (latest setting), `
    + `at most ${settings.maxAuditorShareBps / 100}% of it per auditor and epoch; anything above goes to the emissions reserve.`
}

function formatShare(part: bigint, total: bigint): string {
  if (total === 0n) return '-'
  return `${(Number((part * 10_000n) / total) / 100).toFixed(2)}%`
}

async function confirmClaim(epochCount: number, total: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('refusing non-interactive claim without --yes')
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await prompt.question(`Claim ${total} ANTS across ${epochCount} epoch(s)? [y/N] `)
    if (!['y', 'yes'].includes(answer.trim().toLowerCase())) throw new Error('claim cancelled')
  } finally {
    prompt.close()
  }
}
