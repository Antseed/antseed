import { createInterface } from 'node:readline/promises'
import chalk from 'chalk'
import Table from 'cli-table3'
import type { Command } from 'commander'
import { formatUnits, getAddress } from 'ethers'
import { VERIFICATION_REWARDS_OFF } from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import { createVerificationSuite, createVerifierClient, requireCryptoConfig, shouldUseVerificationV2 } from '../../payment-utils.js'
import type { AntseedConfig } from '../../../config/types.js'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { auditorRewards, claimAuditorRewards, settleRewardsRemainder } from '../../../verifier/publish/rewards.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'

interface RewardsOptions {
  epochs: string
  claim?: boolean
  yes?: boolean
  auditor?: string
  rpcUrl?: string
  settle?: boolean
  force?: boolean
  legacy?: boolean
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

export function registerVerifierRewardsCommand(verifierCmd: Command): void {
  verifierCmd
    .command('rewards')
    .description('Show KBF auditor rewards (paid in proportion to audit credits) and optionally claim them from the verification results contract')
    .requiredOption('--epochs <list>', 'comma-separated epochs or ranges, e.g. 12,14-16')
    .option('--claim', 'claim the pending rewards for the listed epochs')
    .option('--yes', 'claim without an interactive confirmation prompt')
    .option('--auditor <address>', 'show rewards for this auditor address instead of verifier.auditor (read-only)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--settle', 'V2: also settle each listed claimable epoch\'s unpaid remainder, when it is this auditor\'s turn')
    .option('--force', 'V2: with --settle, settle without waiting for this auditor\'s turn')
    .option('--legacy', 'show (and with --claim, claim) the M003 KBF audits contract\'s rewards on a network with the V2 contracts')
    .action(async (options: RewardsOptions, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const epochs = parseEpochList(options.epochs)
      if (options.legacy && (options.settle || options.force)) throw new Error('--settle and --force are V2 only; drop --legacy')
      // M003 rewards stay active pre-cutover and remain claimable with --legacy after V2 takes over.
      const cryptoOverrides = options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {}
      const candidateSuite = options.legacy ? null : createVerificationSuite(config, cryptoOverrides)
      if ((options.settle || options.force) && !candidateSuite) {
        throw new Error('--settle and --force require the V2 verification contracts to be configured for this chain')
      }
      const hasM003 = Boolean(requireCryptoConfig(config, cryptoOverrides).verificationContractAddress)
      const suite = (await shouldUseVerificationV2({
        suite: candidateSuite,
        hasM003,
        explicitV2: Boolean(options.settle || options.force),
      })) ? candidateSuite : null
      if (suite) {
        await v2Rewards({ suite, config, dataDir: globalOptions.dataDir, epochs, options })
        return
      }
      const verifierClient = createVerifierClient(config, options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {})
      if (options.claim && options.auditor) throw new Error('--claim signs as your own auditor; drop --auditor')
      const signer = options.claim
        ? await resolveAuditorSigner({ config: config.verifier, dataDir: globalOptions.dataDir })
        : null
      const auditor = signer?.address ?? (await resolveAuditorAddress({
        config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor,
      })).address

      const resultsAddress = await verifierClient.resultsAddress()
      const kbf = getAddress(verifierClient.contractAddress)
      const settings = await verifierClient.rewardSettings()
      const pending = await Promise.all(epochs.map(async (epoch) => {
        const [amount, credits] = await Promise.all([
          verifierClient.pendingAuditorReward(auditor, epoch),
          verifierClient.auditCredits(auditor, epoch),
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
      console.log(table.toString())
      console.log(`Auditor: ${auditor}`)
      console.log(`Audit: KBF audits ${kbf}`)
      console.log(`Verification results: ${resultsAddress}`)
      console.log(`Total pending: ${formatUnits(total, ANTS_DECIMALS)} ANTS`)
      console.log(describeRewardSettings(settings))
      if (!options.claim) return

      const claimable = pending.filter((entry) => entry.amount > 0n).map((entry) => entry.epoch)
      if (claimable.length === 0) {
        console.log(chalk.dim('Nothing to claim.'))
        return
      }
      if (!options.yes) await confirmClaim(claimable.length, formatUnits(total, ANTS_DECIMALS))
      // The results contract claims one epoch per transaction.
      const transactionHashes = await verifierClient.claimAuditorRewards(signer!.wallet, claimable)
      console.log(chalk.green(
        `Claimed KBF auditor rewards for epoch(s) ${claimable.join(', ')} from ${resultsAddress} `
        + `(audit ${kbf}) (${transactionHashes.join(', ')})`,
      ))
    })
}

/** One line on KBF's reward settings: whether audits earn credits yet, its share, and the per-auditor cap. */
export function describeRewardSettings(settings: { rewardsStartEpoch: bigint; shareBps: number; maxAuditorShareBps: number }): string {
  const start = settings.rewardsStartEpoch === VERIFICATION_REWARDS_OFF
    ? 'KBF rewards are off: audits earn no credits yet'
    : `audits earn credits from epoch ${settings.rewardsStartEpoch}`
  return `Rewards: ${start}; KBF share ${settings.shareBps / 100}% of the verification bucket (latest setting), `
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

/** `verifier rewards` on the V2 contracts: KBF V2 and billing credits per epoch, paid to the payout address. */
async function v2Rewards(input: { suite: VerificationV2Suite; config: AntseedConfig; dataDir: string; epochs: bigint[]; options: RewardsOptions }): Promise<void> {
  const { suite, options } = input
  if ((options.claim || options.settle) && options.auditor) throw new Error('--claim and --settle sign as your own auditor; drop --auditor')
  const signer = options.claim || options.settle ? await resolveAuditorSigner({ config: input.config.verifier, dataDir: input.dataDir }) : null
  const auditor = signer?.address ?? (await resolveAuditorAddress({ config: input.config.verifier, dataDir: input.dataDir, flag: options.auditor })).address
  const rows = await auditorRewards({ suite, auditor, epochs: input.epochs })
  const table = new Table({ head: ['Epoch', 'Audit', 'Credits', 'Pending ANTS', 'Claimable', 'Claimed', 'Paid to'] })
  for (const row of rows) {
    table.push([row.epoch.toString(), row.audit, `${row.credits} / ${row.totalCredits}`, formatUnits(row.reward, ANTS_DECIMALS),
      row.claimable ? 'yes' : 'no', row.claimed ? 'yes' : 'no', row.recipient])
  }
  console.log(table.toString())
  console.log(`Auditor: ${auditor}`)
  console.log(`Verification rewards: ${getAddress(suite.addresses.verificationRewards)}`)
  if (options.claim) {
    const due = rows.filter((row) => row.claimable && !row.claimed && row.reward > 0n)
    if (due.length > 0 && !options.yes) await confirmClaim(due.length, formatUnits(due.reduce((sum, row) => sum + row.reward, 0n), ANTS_DECIMALS))
    for (const result of await claimAuditorRewards({ suite, signer: signer!.wallet, rows })) {
      console.log(result.status === 'sent' ? chalk.green(`${result.reason} (${result.transactionHash})`) : chalk.dim(result.reason))
      if (result.status === 'refused') process.exitCode = 1
    }
  }
  if (options.settle) {
    const now = (await suite.provider.getBlock('latest'))!.timestamp
    for (const epoch of input.epochs) {
      const result = await settleRewardsRemainder({ suite, signer: signer!.wallet, epoch, now, force: options.force === true })
      console.log(result.status === 'sent' ? chalk.green(`${result.reason} (${result.transactionHash})`) : chalk.dim(result.reason))
      if (result.status === 'refused') process.exitCode = 1
    }
  }
}
