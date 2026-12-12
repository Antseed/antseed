import chalk from 'chalk'
import { getAddress, type AbstractSigner } from 'ethers'
import { fetchIpfsText } from '@antseed/model-verifier'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { readAuditWindow } from '../../../verifier/audit-window.js'
import {
  modelAuditLedgerPath, prepareModelAudits, readModelAuditLedger, writeModelAuditEvidence, writeModelAuditLedger,
  type AuditPublicationV1, type PreparedModelAudit,
} from '../../../verifier/model-audit.js'
import { createPublishedFlagReader, sameCheckFilter } from '../../../verifier/same-check.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import { auditedModels, findAuditedModelKey } from '../../../verifier/audited-models.js'
import { readCapturedOffers } from '../../../verifier/methods/excessive-price/excessive-price.js'
import { judgeCapturedOffers, previousEpochUsage, writeExcessivePriceFile } from '../../../verifier/methods/excessive-price/judge-epoch.js'
import { prepareKbfV2, recheckKbfV2, sendKbfV2 } from '../../../verifier/publish/kbf-v2.js'
import { attachExcessivePrice, prepareBilling, recheckBilling, sendBilling } from '../../../verifier/publish/billing.js'
import { asServiceAudited, v2FlagChain, type DroppedRow } from '../../../verifier/publish/v2-common.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { requireCryptoConfig } from '../../payment-utils.js'
import { epochSubmissionManifest, publish, sendModelAudits, type PublicationTarget, type SendLoopTally } from './submit.js'

/**
 * `verifier submit` against the V2 contracts (M005), when they are configured. Each model audit goes out twice from
 * one evidence document: its model verdicts to the KBF V2 audits (this epoch only) and its billing flags to the billing
 * audits (this epoch, or the last one during its grace window). Each has its own ledger, so one never hides the other.
 */
export interface SubmitV2Input {
  config: AntseedConfig
  suite: VerificationV2Suite
  evidenceDir: string
  banksDir: string
  address: string
  signer: AbstractSigner | null
  rpcUrl?: string
  testTiming: TestTimingConfig | null
  /** IPFS publication; null when off (a DIFF or FAULT is then held). */
  target: PublicationTarget | null
  testGatewayUrl?: string
  dryRun: boolean
  runId?: string
}

export interface SubmitV2Result {
  kbf: SendLoopTally | null
  billing: SendLoopTally[]
  dropped: Array<DroppedRow & { audit: 'kbf' | 'billing'; model: string }>
  excessivePrice: number
}

export async function submitV2(input: SubmitV2Input): Promise<SubmitV2Result> {
  const { suite, evidenceDir, banksDir, address } = input
  const result: SubmitV2Result = { kbf: null, billing: [], dropped: [], excessivePrice: 0 }
  await suite.assertWiring()
  const epoch = await suite.registry.currentEpoch()
  const chainId = (await suite.provider.getNetwork()).chainId
  const deployBlock = suite.kbf.deploymentBlock ?? 0
  const firstBlock = Number(await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(epoch), deployBlock) ?? deployBlock)
  const fetchText = (cidPath: string) => fetchIpfsText(cidPath, input.testGatewayUrl ? { ipfsGateway: input.testGatewayUrl } : {})

  // The epochs to submit: this one (KBF and billing), and the last one for billing while its grace window is open.
  const epochs: Array<{ epoch: bigint; kbf: boolean }> = [{ epoch, kbf: true }]
  if (epoch > 0n && await suite.registry.isAuditWindowOpen(epoch - 1n)) epochs.push({ epoch: epoch - 1n, kbf: false })

  // One upload per evidence document, whichever audit asks first.
  const published = new Map<string, Promise<AuditPublicationV1>>()
  for (const { epoch: audited, kbf } of epochs) {
    const merged = await epochSubmissionManifest(evidenceDir, audited, input.testTiming)
    if (!merged) continue
    const { manifest, runIds } = merged
    const crypto = requireCryptoConfig(input.config, input.rpcUrl ? { rpcUrl: input.rpcUrl } : {})

    // The excessive-price check: the offers the runs captured, judged against the last finished epoch's usage share.
    let excessive: Awaited<ReturnType<typeof judgeCapturedOffers>> = []
    const offers = await readCapturedOffers(evidenceDir, runIds)
    if (offers.length > 0 && crypto.channelsContractAddress) {
      try {
        const models = new Map<string, string[]>()
        for (const model of new Set(offers.map((offer) => offer.model))) {
          const names = new Set(builtInModelNames(model))
          for (const offer of offers) if (normalized(offer.model) === normalized(model)) names.add(offer.offer.service)
          models.set(model, [...names])
        }
        const usage = await previousEpochUsage({
          suite, provider: suite.provider, epoch: audited, channelsAddress: crypto.channelsContractAddress,
          channelsDeployBlock: crypto.channelsDeployBlock ?? 0, models,
          ...(input.config.verifier?.logQueryChunkBlocks ? { chunkBlocks: input.config.verifier.logQueryChunkBlocks } : {}),
        })
        excessive = judgeCapturedOffers({ epoch: audited, offers, usage, ...(input.config.verifier?.excessivePriceRatio ? { ratio: input.config.verifier.excessivePriceRatio } : {}) })
        const path = await writeExcessivePriceFile(evidenceDir, manifest.epoch, excessive)
        result.excessivePrice += excessive.filter((record) => record.outcome === 'flag').length
        console.log(chalk.dim(`Excessive-price check: ${excessive.length} offer(s) judged, ${excessive.filter((r) => r.outcome === 'flag').length} flagged (${path})`))
      } catch (error) {
        console.warn(chalk.yellow(`The excessive-price check could not run: ${asError(error).message}; billing results go out without it`))
      }
    }

    const kbfFlags = createPublishedFlagReader(v2FlagChain({
      provider: suite.provider,
      modelAudits: (filter, from) => suite.kbf.queryModelAudits({ modelHash: filter.modelHash, auditor: filter.auditor }, from),
      reportRound: (agentId, service) => suite.kbf.reportRound(agentId, service),
    }), fetchText)
    const billingFlags = createPublishedFlagReader(v2FlagChain({
      provider: suite.provider,
      modelAudits: (filter, from) => suite.billing.queryBillingModelAudits({ modelHash: filter.modelHash, auditor: filter.auditor }, from),
      reportRound: (agentId, service) => suite.billing.reportRoundAt(audited, agentId, service),
    }), fetchText)
    const kbfEvents = kbf ? (await suite.kbf.queryServiceAudits({}, firstBlock)).map(asServiceAudited) : []
    const auditedFirstBlock = audited === epoch ? firstBlock
      : Number(await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(audited), deployBlock) ?? deployBlock)
    const billingEvents = (await suite.billing.queryServiceBillingAudits({}, auditedFirstBlock)).map(asServiceAudited)

    const { audits: prepared } = await prepareModelAudits({
      evidenceDir, banksDir, manifest, auditor: address,
      resolveAgentOwner: (agentId) => suite.agentOwner(agentId),
      config: input.config.verifier,
      auditWindow: (model) => readAuditWindow(evidenceDir, manifest.epoch, model),
    })
    // A model with excessive-price records but no audited seller this epoch has no evidence to carry them.
    for (const model of new Set(excessive.filter((record) => record.outcome === 'flag').map((record) => record.model))) {
      if (!prepared.some((audit) => normalized(audit.model) === normalized(model))) {
        console.warn(chalk.yellow(`${model}: excessive-price flag(s) not sent: no seller of the model was audited in epoch ${manifest.epoch}, so no evidence carries them`))
      }
    }
    const audits = prepared.map((audit) => attachExcessivePrice(audit, excessive))

    const kbfItems: Array<{ audit: PreparedModelAudit }> = []
    const billingItems: Array<{ audit: PreparedModelAudit; results: Awaited<ReturnType<typeof prepareBilling>>['results'] }> = []
    for (const audit of audits) {
      if (kbf) {
        const prepared = await prepareKbfV2({
          suite, self: address, audit,
          sameCheck: sameCheckFilter({ events: kbfEvents, auditor: address, reader: kbfFlags, timing: input.testTiming }),
        })
        result.dropped.push(...prepared.dropped.map((row) => ({ ...row, audit: 'kbf' as const, model: audit.model })))
        if (prepared.audit) kbfItems.push({ audit: prepared.audit })
        else console.log(chalk.dim(`${audit.key}: KBF V2: ${prepared.reason}`))
      }
      const billing = await prepareBilling({
        suite, self: address, audit,
        sameCheck: sameCheckFilter({ events: billingEvents, auditor: address, reader: billingFlags, timing: input.testTiming }),
      })
      result.dropped.push(...billing.dropped.map((row) => ({ ...row, audit: 'billing' as const, model: audit.model })))
      if (billing.audit) billingItems.push({ audit: billing.audit, results: billing.results })
      else console.log(chalk.dim(`${audit.key}: billing: ${billing.reason}`))
    }
    for (const drop of result.dropped) console.log(chalk.dim(`${drop.model} agent ${drop.agentId} (${drop.audit}): left out: ${drop.reason}`))
    if (input.dryRun) {
      for (const { audit } of kbfItems) console.log(`${audit.key}: KBF V2: ${audit.results.length} result(s)`)
      for (const { audit, results } of billingItems) console.log(`${audit.key}: billing epoch ${audit.expectedEpoch}: ${results.map((r) => `${r.agentId}=${r.verdict}/${r.faultFlags}`).join(' ')}`)
      continue
    }
    if (!input.signer) throw new Error('a signer is required to submit')
    const signer = input.signer
    const readEpoch = async () => audited
    const publishOnce = input.target
      ? (audit: PreparedModelAudit) => {
        let pending = published.get(audit.evidenceHash)
        if (!pending) {
          pending = publish(evidenceDir, banksDir, manifest, audit, input.target!, readEpoch)
          published.set(audit.evidenceHash, pending)
          pending.catch(() => published.delete(audit.evidenceHash))
        }
        return pending
      }
      : null
    const submitAgain = input.runId ? `antseed verifier submit --run-id ${input.runId}` : 'antseed verifier submit'
    const deps = (contract: string, ledgerPath: string, findIn: (audit: { modelHash: string; evidenceHash: string }) => Promise<{ transactionHash: string; blockNumber: number; evidenceUri?: string } | null>) => ({
      findSubmission: findIn,
      writeEvidence: (audit: PreparedModelAudit) => writeModelAuditEvidence(audit),
      publish: publishOnce,
      writeLedger: (value: Parameters<typeof writeModelAuditLedger>[1]) => writeModelAuditLedger(ledgerPath, value),
      warn: (line: string) => console.warn(chalk.yellow(line)),
      log: (kind: 'recovered' | 'submitted', line: string) => console.log(kind === 'recovered' ? chalk.dim(line) : chalk.green(`${contract}: ${line}`)),
      submitAgain,
    })
    const ownEvent = async (events: Promise<Array<{ evidenceHash: string; transactionHash: string; blockNumber: number; evidenceUri: string; epoch: bigint }>>, audit: { evidenceHash: string }) => {
      try {
        return (await events).find((event) => normalized(event.evidenceHash) === normalized(audit.evidenceHash) && event.epoch === audited) ?? null
      } catch (error) {
        throw new Error(`could not check whether this audit is already on-chain, so it is not sent (${asError(error).message})`)
      }
    }

    if (kbfItems.length > 0) {
      const contract = getAddress(suite.addresses.kbfAuditsV2)
      const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
      const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
      result.kbf = await sendModelAudits(kbfItems.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
        ...deps('KBF V2', ledgerPath, (audit) => ownEvent(suite.kbf.queryModelAudits({ modelHash: audit.modelHash, auditor: address }, firstBlock), audit)),
        recheckBeforeSend: (audit) => recheckKbfV2(suite, address, audit),
        submit: (audit, evidenceUri) => sendKbfV2({ suite, signer, audit, evidenceUri }),
      })
    }
    if (billingItems.length > 0) {
      const contract = getAddress(suite.addresses.billingAudits)
      const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
      const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
      const resultsOf = new Map(billingItems.map(({ audit, results }) => [audit.key, results]))
      result.billing.push(await sendModelAudits(billingItems.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
        ...deps('billing', ledgerPath, (audit) => ownEvent(suite.billing.queryBillingModelAudits({ modelHash: audit.modelHash, auditor: address }, auditedFirstBlock), audit)),
        recheckBeforeSend: (audit) => recheckBilling(suite, address, audit),
        submit: (audit, evidenceUri) => sendBilling({ suite, signer, audit, results: resultsOf.get(audit.key)!, evidenceUri }),
      }))
    }
  }
  return result
}

/**
 * The service names a model is settled under: the built-in model's name and aliases, or the name alone. Only the
 * models of captured offers need a usage share, so the configured model list is not read.
 */
function builtInModelNames(model: string): string[] {
  const key = findAuditedModelKey(model)
  const entry = key ? auditedModels()[key] : undefined
  return key && entry ? [key, ...(entry.serviceAliases ?? [])] : [model.trim()]
}
