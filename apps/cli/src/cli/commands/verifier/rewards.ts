import { createInterface } from 'node:readline/promises'
import chalk from 'chalk'
import Table from 'cli-table3'
import type { Command } from 'commander'
import { formatUnits, getAddress } from 'ethers'
import { loadConfig } from '../../../config/loader.js'
import { requireVerificationSuite } from '../../payment-utils.js'
import type { AntseedConfig } from '../../../config/types.js'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { auditorRewards, claimAuditorRewards, isClaimableRewardRow, settleRewardsRemainder } from '../../../verifier/publish/rewards.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'

interface RewardsOptions {
  epochs: string
  claim?: boolean
  yes?: boolean
  auditor?: string
  recipient?: string
  rpcUrl?: string
  settle?: boolean
  force?: boolean
  keystore?: string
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
    .description('Show auditor rewards (paid in proportion to audit credits, to the auditor\'s payout address) and optionally claim them from the verification rewards contract')
    .requiredOption('--epochs <list>', 'comma-separated epochs or ranges, e.g. 12,14-16')
    .option('--claim', 'claim the pending rewards for the listed epochs')
    .option('--yes', 'claim without an interactive confirmation prompt')
    .option('--auditor <address>', 'show rewards for this auditor address instead of verifier.auditor (read-only)')
    .option('--recipient <address>', 'show or claim rewards directly for this payout address (e.g. after an auditor registry swap)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--settle', 'also settle the budget of each listed claimable epoch nobody earned credits in, when it is this auditor\'s turn')
    .option('--force', 'with --settle, settle without waiting for this auditor\'s turn')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .action(async (options: RewardsOptions, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      const epochs = parseEpochList(options.epochs)
      const suite = requireVerificationSuite(config, options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {})
      await suite.assertRewardsWiring()
      await showRewards({ suite, config, dataDir: globalOptions.dataDir, epochs, options })
    })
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

/** Verification credits per epoch from the shared pool, paid to the payout address. */
export async function showRewards(input: { suite: VerificationV2Suite; config: AntseedConfig; dataDir: string; epochs: bigint[]; options: RewardsOptions }): Promise<void> {
  const { suite, options } = input
  if ((options.claim || options.settle) && options.auditor) throw new Error('--claim and --settle sign as your own auditor; drop --auditor')
  const signer = options.claim || options.settle ? await resolveAuditorSigner({
    config: input.config.verifier, dataDir: input.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}),
  }) : null
  const auditor = signer?.address ?? (await resolveAuditorAddress({ config: input.config.verifier, dataDir: input.dataDir, flag: options.auditor })).address
  const rows = await auditorRewards({
    suite, auditor, epochs: input.epochs,
    ...(options.recipient ? { recipient: getAddress(options.recipient) } : {}),
  })
  const table = new Table({ head: ['Epoch', 'Credits', 'Pending ANTS', 'Claimable', 'Claimed', 'Paid to'] })
  for (const row of rows) {
    table.push([row.epoch.toString(), `${row.credits} / ${row.totalCredits}`, formatUnits(row.reward, ANTS_DECIMALS),
      row.claimable ? 'yes' : 'no', row.claimed ? 'yes' : 'no', row.recipient])
  }
  console.log(table.toString())
  console.log(`Auditor: ${auditor}`)
  console.log(`Verification rewards: ${getAddress(suite.addresses.verificationRewards)}`)
  if (options.claim) {
    const due = rows.filter(isClaimableRewardRow)
    if (due.length > 0 && !options.yes) await confirmClaim(due.length, formatUnits(due.reduce((sum, row) => sum + row.reward, 0n), ANTS_DECIMALS))
    for (const result of await claimAuditorRewards({ suite, signer: signer!.wallet, rows })) {
      console.log(result.status === 'sent' ? chalk.green(`${result.reason} (${result.transactionHash})`) : chalk.dim(result.reason))
      if (result.status === 'refused') process.exitCode = 1
    }
  }
  if (options.settle) {
    for (const epoch of input.epochs) {
      const result = await settleRewardsRemainder({ suite, signer: signer!.wallet, epoch, force: options.force === true })
      console.log(result.status === 'sent' ? chalk.green(`${result.reason} (${result.transactionHash})`) : chalk.dim(result.reason))
      if (result.status === 'refused') process.exitCode = 1
    }
  }
}
