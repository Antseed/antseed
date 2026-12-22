import { writeFile } from 'node:fs/promises'
import type { Command } from 'commander'
import { modelHash, type ModelAuditedEvent } from '@antseed/node/payments'
import {
  AnthropicMessagesEndpoint,
  OpenAIChatEndpoint,
  auditEndpoint,
  auditSummaryJson,
  formatAuditSummary,
  resolveAuditReference,
  verdictExitCode,
  type ModelEndpoint,
  type ResolvedAuditReference,
} from '@antseed/model-verifier'
import { loadConfig } from '../../../config/loader.js'
import { requireVerificationSuite } from '../../payment-utils.js'
import { getGlobalOptions } from '../types.js'

interface CheckOptions {
  baseUrl: string
  targetModel?: string
  protocol: string
  apiKeyEnv: string
  audit?: string
  ipfsGateway?: string
  rpcUrl?: string
  fromBlock?: string
  out?: string
  json?: boolean
}

/** Newest `ModelAudited` event that published evidence to IPFS. */
export function latestPublishedAudit(events: readonly ModelAuditedEvent[]): ModelAuditedEvent | null {
  let latest: ModelAuditedEvent | null = null
  for (const event of events) {
    if (!event.evidenceUri.startsWith('ipfs://')) continue
    if (
      !latest
      || event.blockNumber > latest.blockNumber
      || (event.blockNumber === latest.blockNumber && event.logIndex > latest.logIndex)
    ) latest = event
  }
  return latest
}

export function createCheckEndpoint(protocol: string, baseUrl: string, apiKey: string | undefined): ModelEndpoint {
  const options = { baseUrl, ...(apiKey ? { apiKey } : {}) }
  if (protocol === 'openai') return new OpenAIChatEndpoint(options)
  if (protocol === 'anthropic') return new AnthropicMessagesEndpoint(options)
  throw new Error(`unsupported --protocol "${protocol}" (expected openai or anthropic)`)
}

/** Default block window size for backward scan when looking up the latest published audit. */
const CHECK_SCAN_WINDOW_BLOCKS = 10_000

/**
 * Scans backward from the chain head down to `floorBlock` in bounded windows and returns the newest
 * `ModelAudited` event with an `ipfs://` evidence URI, stopping at the first window that contains one
 * so repeated `verifier check` calls never rescan the entire deployment history.
 */
export async function findLatestPublishedAudit(input: {
  latestBlockNumber: () => Promise<bigint | number>
  queryModelAudits: (filter: { modelHash: string }, fromBlock: number, toBlock: number) => Promise<ModelAuditedEvent[]>
  modelHash: string
  floorBlock: number
  windowSize?: number
}): Promise<ModelAuditedEvent | null> {
  const windowSize = input.windowSize ?? CHECK_SCAN_WINDOW_BLOCKS
  const head = Number(await input.latestBlockNumber())
  if (head < input.floorBlock) return null
  for (let toBlock = head; toBlock >= input.floorBlock; toBlock -= windowSize) {
    const fromBlock = Math.max(input.floorBlock, toBlock - windowSize + 1)
    const events = await input.queryModelAudits({ modelHash: input.modelHash }, fromBlock, toBlock)
    const latest = latestPublishedAudit(events)
    if (latest) return latest
    if (fromBlock === input.floorBlock) break
  }
  return null
}

/** Resolves the starting block for on-chain `verifier check` lookups, requiring either `--from-block` or a configured deploy block. */
export function resolveCheckFromBlock(flagValue: string | undefined, deploymentBlock: number | undefined): number {
  if (flagValue !== undefined) {
    if (!/^\d+$/.test(flagValue.trim())) throw new Error(`invalid --from-block "${flagValue}" (expected a non-negative integer)`)
    return Number(flagValue.trim())
  }
  if (deploymentBlock === undefined) {
    throw new Error(
      'cannot scan for the latest published audit without a starting block; '
      + 'set payments.crypto.verificationV2DeployBlock in config, pass --from-block <block>, or pass --audit <ipfs://cid>',
    )
  }
  return deploymentBlock
}

export function registerVerifierCheckCommand(verifier: Command): void {
  verifier
    .command('check')
    .description('Audit any OpenAI- or Anthropic-compatible endpoint against the latest published audit for a model')
    .argument('<model>', 'model as audited on-chain, e.g. meta-llama/llama-3.3-70b-instruct')
    .requiredOption('--base-url <url>', 'endpoint base URL including the version, e.g. https://api.example.com/v1')
    .option('--target-model <id>', 'model id to request from the endpoint (default: the reference model)')
    .option('--protocol <name>', 'openai or anthropic', 'openai')
    .option('--api-key-env <name>', 'environment variable holding the endpoint API key', 'VERIFY_API_KEY')
    .option('--audit <ipfs://cid>', 'use this published audit instead of the latest on-chain one')
    .option('--ipfs-gateway <url>', 'use only this IPFS gateway (default: try ipfs.io, then other public gateways)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--from-block <number>', 'starting block for on-chain audit lookup (overrides payments.crypto.verificationV2DeployBlock)')
    .option('--out <file>', 'write the full audit record (including raw responses) as JSON')
    .option('--json', 'print the result as JSON')
    .action(async (model: string, options: CheckOptions, command: Command) => {
      const endpoint = createCheckEndpoint(options.protocol, options.baseUrl, process.env[options.apiKeyEnv])
      const log = (message: string): void => {
        if (!options.json) process.stderr.write(`${message}\n`)
      }
      const resolveOptions = options.ipfsGateway ? { ipfsGateway: options.ipfsGateway } : {}

      let resolved: ResolvedAuditReference
      if (options.audit) {
        resolved = await resolveAuditReference(options.audit, resolveOptions)
      } else {
        const config = await loadConfig(getGlobalOptions(command).config)
        const suite = requireVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
        // Read-only audit lookup uses the lighter wiring check so historical audits remain readable after KBF retirement.
        await suite.assertRewardsWiring()
        const floorBlock = resolveCheckFromBlock(options.fromBlock, suite.kbf.deploymentBlock)
        const latest = await findLatestPublishedAudit({
          latestBlockNumber: () => suite.registry.latestBlockNumber(),
          queryModelAudits: (filter, from, to) => suite.kbf.queryModelAudits(filter, from, to),
          modelHash: modelHash(model),
          floorBlock,
        })
        if (!latest) throw new Error(`no published on-chain audit found for ${model}`)
        log(`Audit      ${latest.evidenceUri} (epoch ${latest.epoch}, block ${latest.blockNumber})`)
        resolved = await resolveAuditReference(latest.evidenceUri, { ...resolveOptions, evidenceHash: latest.evidenceHash })
      }
      if (resolved.model.trim().toLowerCase() !== model.trim().toLowerCase()) {
        throw new Error(`audit ${resolved.cid} is for ${resolved.model}, not ${model}`)
      }

      const result = await auditEndpoint({
        endpoint,
        reference: resolved.reference,
        ...(options.targetModel ? { model: options.targetModel } : {}),
        onBatch: options.json
          ? undefined
          : ({ completed, total }) => process.stderr.write(`\r  batches ${completed}/${total}`),
      }).finally(() => {
        if (!options.json) process.stderr.write('\n')
      })
      if (options.out) await writeFile(options.out, `${JSON.stringify(result, null, 2)}\n`)
      if (options.json) {
        console.log(JSON.stringify({ ...auditSummaryJson(result), audit: `ipfs://${resolved.cid}` }, null, 2))
      } else {
        for (const line of formatAuditSummary(result)) console.log(line)
      }
      process.exitCode = verdictExitCode(result)
    })
}
