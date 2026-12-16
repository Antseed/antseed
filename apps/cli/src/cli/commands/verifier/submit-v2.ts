import { join } from 'node:path'
import chalk from 'chalk'
import { getAddress, type AbstractSigner } from 'ethers'
import { fetchIpfsText } from '@antseed/model-verifier'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { readAuditWindow } from '../../../verifier/audit-window.js'
import { readVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { loadEpochState } from '../../../verifier/epoch-plan.js'
import { closeFinishedWindowsRecovering } from '../../../verifier/first-look-recovery.js'
import {
  modelAuditLedgerPath, prepareModelAudits, readModelAuditLedger, writeModelAuditEvidence, writeModelAuditLedger,
  type AuditPublicationV1, type PreparedModelAudit,
} from '../../../verifier/model-audit.js'
import { createPublishedFlagReader, sameCheckFilter } from '../../../verifier/same-check.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import { auditedModels, findAuditedModelKey } from '../../../verifier/audited-models.js'
import { microUsd, readCapturedOffers, type ExcessivePriceRecordV1 } from '../../../verifier/methods/excessive-price/excessive-price.js'
import { judgeCapturedOffers, previousEpochVolume, sellerUsageShare, writeExcessivePriceFile } from '../../../verifier/methods/excessive-price/judge-epoch.js'
import { prepareKbfV2, recheckKbfV2, sendKbfV2 } from '../../../verifier/publish/kbf-v2.js'
import { attachExcessivePrice, excessivePriceOnlyAudit, prepareBilling, probeBillingEvents, recheckBilling, sendBilling, splitBillingAudit } from '../../../verifier/publish/billing.js'
import { asServiceAudited, v2FlagChain, type DroppedRow } from '../../../verifier/publish/v2-common.js'
import { billingObserveMask, queryBillingServiceAuditsForEpoch } from '../../../verifier/run-chain.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { requireCryptoConfig } from '../../payment-utils.js'
import { epochSubmissionManifest, pendingTransactionCount, publish, sendModelAudits, type PublicationTarget, type SendLoopTally } from './submit.js'

/**
 * `verifier submit` against the V2 contracts (M005), when they are configured. Each model audit goes out twice: its
 * model verdicts to the KBF V2 audits (this epoch only, sent first: KBF has no grace window) and its billing flags to
 * the billing audits (this epoch, or the last one during its grace window). Both name one evidence document, except
 * when the excessive-price check judged sellers of the model: the billing audit's evidence is then that document with
 * the price records added (`attachExcessivePrice`), so the check's chain reads never hold up the KBF V2 send. Each
 * audit has its own ledger, so one never hides the other.
 *
 * With `runId`, only that run is submitted (`v2SubmissionSources`). With `confirm`, every transaction is prepared
 * first and `confirm` is asked once with their number before any is sent; without it each audit is sent as soon as it
 * is prepared.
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
  /** Asked once with the number of transactions before any is sent; it throws to cancel. */
  confirm?: (count: number) => Promise<void>
  /** Delay between the two pending-nonce reads (`pendingTransactionCount`); tests override to 0. */
  pendingTxSettleMs?: number
}

/** One epoch's submission: its manifest and the runs it holds. */
export interface V2SubmissionSource {
  epoch: bigint
  /** KBF V2 takes only the current epoch: it has no grace window. */
  kbf: boolean
  manifest: VerifierRunManifestV1
  runIds: string[]
}

/**
 * What one V2 submit sends: the current epoch's runs merged (KBF and billing), and the last epoch's while its billing
 * grace window is open (billing only). With `runId`, that run alone, and only when it is a completed run of one of
 * those epochs on the on-chain clock: a missing or other run is an error, and no other run is read.
 */
export async function v2SubmissionSources(input: {
  evidenceDir: string
  epoch: bigint
  previousWindowOpen: boolean
  testTiming: TestTimingConfig | null
  runId?: string
}): Promise<V2SubmissionSource[]> {
  const { epoch } = input
  if (input.runId) {
    const manifest = await readVerifierRunManifest(input.evidenceDir, input.runId)
    if (manifest.state === 'running') throw new Error(`run ${manifest.runId} has not completed yet`)
    if (manifest.epochSource !== 'onchain') {
      throw new Error(`run ${manifest.runId} used the ${manifest.epochSource} epoch fallback; only runs on an on-chain epoch can be submitted`)
    }
    const runEpoch = /^\d+$/.test(manifest.epoch) ? BigInt(manifest.epoch) : null
    if (runEpoch === epoch) return [{ epoch, kbf: true, manifest, runIds: [manifest.runId] }]
    if (runEpoch !== null && epoch > 0n && runEpoch === epoch - 1n && input.previousWindowOpen) {
      return [{ epoch: runEpoch, kbf: false, manifest, runIds: [manifest.runId] }]
    }
    throw new Error(`run ${manifest.runId} belongs to epoch ${manifest.epoch}; the current on-chain epoch is ${epoch}`
      + (input.previousWindowOpen ? `, and only epoch ${epoch - 1n}'s billing grace window is still open` : ''))
  }
  const sources: V2SubmissionSource[] = []
  const epochs: Array<{ epoch: bigint; kbf: boolean }> = [{ epoch, kbf: true }]
  if (epoch > 0n && input.previousWindowOpen) epochs.push({ epoch: epoch - 1n, kbf: false })
  for (const entry of epochs) {
    const merged = await epochSubmissionManifest(input.evidenceDir, entry.epoch, input.testTiming)
    if (merged) sources.push({ ...entry, manifest: merged.manifest, runIds: merged.runIds })
  }
  return sources
}

export interface SubmitV2Result {
  kbf: SendLoopTally | null
  billing: SendLoopTally[]
  dropped: Array<DroppedRow & { audit: 'kbf' | 'billing'; model: string }>
  excessivePrice: number
}

function deferredTally(keys: readonly string[], reason: string): SendLoopTally {
  return {
    submitted: 0,
    recovered: 0,
    rerun: 0,
    failed: keys.length,
    notMined: 0,
    deferred: keys.length,
    held: 0,
    heldForRun: 0,
    unsent: keys.map((key) => `${key}: ${reason}`),
  }
}

interface PendingBatch {
  label: 'KBF V2' | 'billing'
  keys: string[]
  send: () => Promise<SendLoopTally>
  record: (tally: SendLoopTally) => void
}

export async function submitV2(input: SubmitV2Input): Promise<SubmitV2Result> {
  const { suite, evidenceDir, banksDir, address } = input
  const result: SubmitV2Result = { kbf: null, billing: [], dropped: [], excessivePrice: 0 }
  await suite.assertWiring()
  const epoch = await suite.registry.currentEpoch()
  const chainId = (await suite.provider.getNetwork()).chainId
  const deployBlock = suite.kbf.deploymentBlock ?? 0
  const billingDeployBlock = suite.billing.deploymentBlock ?? deployBlock
  const firstBlock = Number(await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(epoch), deployBlock) ?? deployBlock)
  const fetchText = (cidPath: string) => fetchIpfsText(cidPath, input.testGatewayUrl ? { ipfsGateway: input.testGatewayUrl } : {})

  // The epochs to submit: this one (KBF and billing), and the last one for billing while its grace window is open.
  const sources = await v2SubmissionSources({
    evidenceDir, epoch, testTiming: input.testTiming,
    previousWindowOpen: epoch > 0n && await suite.registry.isAuditWindowOpen(epoch - 1n),
    ...(input.runId ? { runId: input.runId } : {}),
  })

  // Pending-transaction guard (matches M003 submit): check the signer's pending nonce once before the first V2 send,
  // and stop every remaining V2 batch (including billing) whenever any send loop leaves an unmined transaction.
  let pendingChecked = false
  let haltedReason: string | null = null
  const ensureReadyToSend = async (): Promise<boolean> => {
    if (haltedReason) return false
    if (pendingChecked) return true
    pendingChecked = true
    const sender = input.signer ? await input.signer.getAddress() : address
    const stillPending = await pendingTransactionCount(suite, sender, input.pendingTxSettleMs)
    if (stillPending !== 0) {
      console.warn(chalk.yellow(stillPending === null
        ? `Could not read whether ${sender} has a transaction still pending, so nothing is sent this time, `
          + 'to be sure no audit goes out twice. The next `antseed verifier submit` or watch tick tries again.'
        : `${stillPending} transaction(s) from ${sender} are still pending, perhaps an earlier submit's. `
          + 'Nothing is sent until they are mined or dropped, so no audit goes out twice; the next `antseed verifier submit` or watch tick checks again. '
          + 'If one stays stuck, replace it: send 0 ETH to your own address on the same nonce (`cast nonce --block latest <address>`) with a higher fee, '
          + 'or wait until the RPC drops it. Results not sent by the end of the epoch are lost.'))
      haltedReason = stillPending === null
        ? 'not sent: could not check pending transactions'
        : 'not sent while earlier transaction(s) are pending'
      return false
    }
    return true
  }
  const runBatch = async (batch: PendingBatch): Promise<void> => {
    if (!await ensureReadyToSend()) {
      batch.record(deferredTally(batch.keys, haltedReason!))
      return
    }
    const tally = await batch.send()
    batch.record(tally)
    if (tally.notMined > 0) {
      haltedReason = 'not sent after an unmined transaction'
      console.warn(chalk.yellow(
        `Stopping remaining V2 submissions after an unmined ${batch.label} transaction; the next submit or watch tick sends them.`,
      ))
    }
  }
  // With a confirmation, every send waits until all are prepared and the count is confirmed.
  const pending: PendingBatch[] = []
  const dispatch = async (batch: PendingBatch) => {
    if (input.confirm) pending.push(batch)
    else await runBatch(batch)
  }

  // One upload per evidence document, whichever audit asks first.
  const published = new Map<string, Promise<AuditPublicationV1>>()
  for (const { epoch: audited, kbf, manifest, runIds } of sources) {
    if (haltedReason) break
    const dropped: SubmitV2Result['dropped'] = []
    const flushDropped = () => {
      for (const drop of dropped) console.log(chalk.dim(`${drop.model} agent ${drop.agentId} (${drop.audit}): left out: ${drop.reason}`))
      result.dropped.push(...dropped)
    }
    const auditedFirstBlock = audited === epoch && billingDeployBlock === deployBlock
      ? firstBlock
      : Number(await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(audited), billingDeployBlock) ?? billingDeployBlock)

    // Close audit windows whose sellers are all finished (or that the end of the epoch closes), matching M003 submit.
    if (!input.dryRun) {
      const [auditedEndsAt, latestBlock] = await Promise.all([
        suite.registry.epochStartTime(audited + 1n),
        suite.provider.getBlock('latest'),
      ])
      const chainTime = latestBlock ? Number(latestBlock.timestamp) : Math.floor(Date.now() / 1000)
      const secondsLeftInEpoch = Number(auditedEndsAt) - chainTime
      const epochState = await loadEpochState(evidenceDir, manifest.epoch, input.testTiming)
      for (const closed of await closeFinishedWindowsRecovering({
        evidenceDir, epoch: manifest.epoch, state: epochState, secondsLeftInEpoch, timing: input.testTiming,
      })) console.log(chalk.green(`${closed.model}: audit window closed (${closed.closeReason})`))
    }

    const { audits: prepared, excluded } = await prepareModelAudits({
      evidenceDir, banksDir, manifest, auditor: address,
      resolveAgentOwner: (agentId) => suite.agentOwner(agentId),
      config: input.config.verifier,
      auditWindow: (model) => readAuditWindow(evidenceDir, manifest.epoch, model),
    })
    if (excluded.length > 0) {
      const byReason = new Map<string, number>()
      for (const entry of excluded) {
        const key = `${entry.model}: ${entry.reason}`
        byReason.set(key, (byReason.get(key) ?? 0) + 1)
      }
      for (const [key, count] of byReason) {
        console.log(chalk.dim(`Held back ${count} seller(s) — ${key}`))
      }
    }

    const signer = input.dryRun ? null : input.signer
    if (!input.dryRun && !signer) throw new Error('a signer is required to submit')
    const readEpoch = async () => audited
    const publishOnce = input.target
      ? (audit: PreparedModelAudit) => {
        let pending = published.get(audit.evidenceHash)
        if (!pending) {
          // An excessive-price-only audit holds no question set, so nothing is retired with it.
          const retireQuestions = audit.evidence.references.length > 0
          pending = publish(evidenceDir, banksDir, manifest, audit, input.target!, readEpoch, { retireQuestions })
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
    // This auditor's own model audits of the epoch, read once per contract and pass (every model's lookup filters them).
    const ownEvents = (read: () => Promise<Array<{ modelHash: string; evidenceHash: string; transactionHash: string; blockNumber: number; evidenceUri: string; epoch: bigint }>>) => {
      let events: ReturnType<typeof read> | null = null
      return async (audit: { modelHash: string; evidenceHash: string }) => {
        events ??= read()
        try {
          return (await events).find((event) => normalized(event.modelHash) === normalized(audit.modelHash)
            && normalized(event.evidenceHash) === normalized(audit.evidenceHash) && event.epoch === audited) ?? null
        } catch (error) {
          events = null
          throw new Error(`could not check whether this audit is already on-chain, so it is not sent (${asError(error).message})`)
        }
      }
    }

    // KBF V2 first: it has no grace window, so nothing it sends waits on the billing side's reads.
    if (kbf) {
      const kbfFlags = createPublishedFlagReader(v2FlagChain({
        provider: suite.provider,
        modelAudits: memoized((filter, from) => suite.kbf.queryModelAudits({ modelHash: filter.modelHash, auditor: filter.auditor, epoch: audited }, from)),
        reportRound: (agentId, service) => suite.kbf.reportRound(agentId, service),
      }), fetchText)
      const kbfEvents = (await suite.kbf.queryServiceAudits({}, firstBlock)).map(asServiceAudited)
      const kbfItems: Array<{ audit: PreparedModelAudit; results: Awaited<ReturnType<typeof prepareKbfV2>>['results'] }> = []
      for (const audit of prepared) {
        const kbfPrepared = await prepareKbfV2({
          suite, self: address, audit,
          sameCheck: sameCheckFilter({ events: kbfEvents, auditor: address, reader: kbfFlags, timing: input.testTiming }),
        })
        dropped.push(...kbfPrepared.dropped.map((row) => ({ ...row, audit: 'kbf' as const, model: audit.model })))
        if (kbfPrepared.audit) kbfItems.push({ audit: kbfPrepared.audit, results: kbfPrepared.results })
        else console.log(chalk.dim(`${audit.key}: KBF V2: ${kbfPrepared.reason}`))
      }
      if (input.dryRun) {
        for (const { audit, results } of kbfItems) console.log(`${audit.key}: KBF V2: ${results.length} result(s): ${results.map((r) => `${r.agentId}=${r.verdict}/${r.checks}`).join(' ')}`)
      } else if (kbfItems.length > 0) {
        const contract = getAddress(suite.addresses.kbfAuditsV2)
        const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
        const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
        const kbfResultsOf = new Map(kbfItems.map(({ audit, results }) => [audit.key, results]))
        await dispatch({
          label: 'KBF V2',
          keys: kbfItems.map(({ audit }) => audit.key),
          send: () => sendModelAudits(kbfItems.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
            ...deps('KBF V2', ledgerPath, ownEvents(() => suite.kbf.queryModelAudits({ auditor: address, epoch: audited }, firstBlock))),
            recheckBeforeSend: (audit) => recheckKbfV2(suite, address, audit),
            submit: (audit, evidenceUri) => sendKbfV2({ suite, signer: signer!, audit, results: kbfResultsOf.get(audit.key)!, evidenceUri }),
          }),
          record: (tally) => { result.kbf = tally },
        })
        if (haltedReason) {
          flushDropped()
          break
        }
      }
    }

    // Then billing, with the excessive-price check: read only now, and only when the runs captured offers.
    const excessive = await excessivePriceRecords({ ...input, audited, runIds, chainId })
    result.excessivePrice += excessive.filter((record) => record.outcome === 'flag').length
    const billingAudits = attachExcessivePrice(prepared, excessive)
    // A top-used model with flags and no audited seller gets a billing audit of its own, so its flags are never silent.
    for (const model of new Set(excessive.filter((record) => record.outcome === 'flag').map((record) => record.model))) {
      if (prepared.some((audit) => normalized(audit.model) === normalized(model))) continue
      const standalone = excessivePriceOnlyAudit({ evidenceDir, runId: manifest.runId, epoch: manifest.epoch, auditor: address, model, records: excessive })
      if (standalone) {
        console.log(chalk.dim(`${model}: no seller of the model was audited in epoch ${manifest.epoch}; its excessive-price flags go out on their own evidence`))
        billingAudits.push(standalone)
      }
    }
    const billingFlags = createPublishedFlagReader(v2FlagChain({
      provider: suite.provider,
      modelAudits: memoized((filter, from) => suite.billing.queryBillingModelAudits({ modelHash: filter.modelHash, auditor: filter.auditor, epoch: audited }, from)),
      reportRound: (agentId, service) => suite.billing.reportRoundAt(audited, agentId, service),
    }), fetchText)
    const [scopedBillingEvents, observeMask] = await Promise.all([
      queryBillingServiceAuditsForEpoch(suite.billing, audited, auditedFirstBlock),
      billingObserveMask(suite.billing),
    ])
    const billingEvents = probeBillingEvents(scopedBillingEvents, observeMask)
    const billingItems: Array<{ audit: PreparedModelAudit; results: Awaited<ReturnType<typeof prepareBilling>>['results'] }> = []
    for (const audit of billingAudits) {
      const billing = await prepareBilling({
        suite, self: address, audit,
        sameCheck: sameCheckFilter({
          events: billingEvents, auditor: address, reader: billingFlags, timing: input.testTiming, allowPriceOnly: true,
        }),
      })
      dropped.push(...billing.dropped.map((row) => ({ ...row, audit: 'billing' as const, model: audit.model })))
      // At most one transaction's rows each: price flags on unaudited sellers can take a part past the limit.
      if (billing.audit) billingItems.push(...splitBillingAudit(billing.audit, billing.results))
      else console.log(chalk.dim(`${audit.key}: billing: ${billing.reason}`))
    }
    // This epoch's drops, once.
    flushDropped()
    if (input.dryRun) {
      for (const { audit, results } of billingItems) console.log(`${audit.key}: billing epoch ${audit.expectedEpoch}: ${results.map((r) => `${r.agentId}=${r.verdict}/${r.faultFlags}`).join(' ')}`)
      continue
    }
    if (billingItems.length > 0) {
      const contract = getAddress(suite.addresses.billingAudits)
      const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
      const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
      const resultsOf = new Map(billingItems.map(({ audit, results }) => [audit.key, results]))
      await dispatch({
        label: 'billing',
        keys: billingItems.map(({ audit }) => audit.key),
        send: () => sendModelAudits(billingItems.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
          ...deps('billing', ledgerPath, ownEvents(() => suite.billing.queryBillingModelAudits({ auditor: address, epoch: audited }, auditedFirstBlock))),
          recheckBeforeSend: (audit) => recheckBilling(suite, address, audit),
          submit: (audit, evidenceUri) => sendBilling({ suite, signer: signer!, audit, results: resultsOf.get(audit.key)!, evidenceUri }),
        }),
        record: (tally) => { result.billing.push(tally) },
      })
      if (haltedReason) break
    }
  }
  if (input.confirm && pending.length > 0) {
    await input.confirm(pending.reduce((sum, entry) => sum + entry.keys.length, 0))
    for (const entry of pending) await runBatch(entry)
  }
  return result
}

/** A log query answered once per arguments for the rest of the pass (one submit reads one epoch's logs many times). */
function memoized<A extends { modelHash: string; auditor: string }, T>(query: (filter: A, from: number) => Promise<T>): (filter: A, from: number) => Promise<T> {
  const answers = new Map<string, Promise<T>>()
  return (filter, from) => {
    const key = `${normalized(filter.modelHash)}:${normalized(filter.auditor)}:${from}`
    let answer = answers.get(key)
    if (!answer) {
      answer = query(filter, from)
      answers.set(key, answer)
      answer.catch(() => answers.delete(key))
    }
    return answer
  }
}

/**
 * The excessive-price check of one audited epoch: the offers its runs captured, judged against the last finished
 * epoch's usage share (cached on disk once read: `previousEpochVolume`). Empty when the runs captured no offer, and when
 * the check cannot run (said, and billing goes out without it).
 */
async function excessivePriceRecords(input: SubmitV2Input & { audited: bigint; runIds: readonly string[]; chainId: bigint }): Promise<ExcessivePriceRecordV1[]> {
  const offers = await readCapturedOffers(input.evidenceDir, input.runIds)
  if (offers.length === 0) return []
  const crypto = requireCryptoConfig(input.config, input.rpcUrl ? { rpcUrl: input.rpcUrl } : {})
  if (!crypto.channelsContractAddress) {
    console.warn(chalk.yellow('The excessive-price check could not run: no channels contract is configured'))
    return []
  }
  try {
    const models = new Map<string, string[]>()
    for (const model of new Set(offers.map((offer) => offer.model))) {
      const names = new Set(builtInModelNames(model))
      const vendorQualified = model.includes('/')
      for (const offer of offers) {
        if (normalized(offer.model) !== normalized(model)) continue
        names.add(offer.offer.service)
        if (offer.cap.upstreamModel) {
          names.add(offer.cap.upstreamModel)
          if (!vendorQualified) {
            const slash = offer.cap.upstreamModel.indexOf('/')
            if (slash >= 0) names.add(offer.cap.upstreamModel.slice(slash + 1))
          }
        }
      }
      models.set(model, [...names])
    }
    const verifier = input.config.verifier
    const read = await previousEpochVolume({
      suite: input.suite, provider: input.suite.provider, epoch: input.audited, chainId: input.chainId,
      channelsAddress: crypto.channelsContractAddress, channelsDeployBlock: crypto.channelsDeployBlock ?? 0,
      cacheDir: join(input.evidenceDir, 'chain-cache'),
      ...(verifier?.predecessorLookbackBlocks ? { lookbackBlocks: verifier.predecessorLookbackBlocks } : {}),
      ...(verifier?.logQueryChunkBlocks ? { chunkBlocks: verifier.logQueryChunkBlocks } : {}),
    })
    if (!read) return []
    const agentIds = [...new Set(offers.map((offer) => offer.agentId).filter((id): id is string => Boolean(id)))]
    const owners = await input.suite.agentOwners(agentIds.map((id) => BigInt(id)))
    const sellerByAgent = new Map<string, string>()
    agentIds.forEach((id, index) => {
      const owner = owners[index]
      if (typeof owner === 'string') sellerByAgent.set(id, owner)
    })
    const records = judgeCapturedOffers({
      epoch: input.audited,
      offers,
      usage: sellerUsageShare(read, models, sellerByAgent),
      ...(verifier?.excessivePriceRatio !== undefined ? { ratio: verifier.excessivePriceRatio } : {}),
      ...(verifier?.excessivePriceMinVolumeUsd !== undefined
        ? { minModelVolumeUsdc: microUsd(verifier.excessivePriceMinVolumeUsd) }
        : {}),
    })
    const path = await writeExcessivePriceFile(input.evidenceDir, input.audited.toString(), records)
    console.log(chalk.dim(`Excessive-price check: ${records.length} offer(s) judged, ${records.filter((r) => r.outcome === 'flag').length} flagged, epoch ${read.epoch}'s volume ${read.cached ? 'from the cache' : 'read from the chain'} (${path})`))
    return records
  } catch (error) {
    console.warn(chalk.yellow(`The excessive-price check could not run: ${asError(error).message}; billing results go out without it`))
    return []
  }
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
