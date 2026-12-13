import type { KbfReferenceV1 } from '@antseed/fingerprints'
import { stored, type RecordCheck } from '../../audit-method.js'
import {
  INPUT_OVERHEAD_RULE,
  createInputOverheadScreen,
  describeInputOverhead,
  describeInputOverheadSummary,
  inputOverheadFingerprint,
  inputOverheadPaidRequests,
  isCorroboratedInputOverheadClean,
  isInputOverheadRecord,
  measureInputOverheadReference,
  summarizeInputOverhead,
  validateInputOverhead,
} from './input-overhead.js'
import { createIdleBudgetTracker, runOffClock, type SellerClock } from '../shared/seller-clock.js'
import { ProbeIdleTimeoutError, SIGNED_REQUEST_TIMEOUT_MS } from '../shared/signed-seller-request.js'
import { debugFailureDetail } from '../shared/stored-failure.js'
import { screenSettingsKey } from '../shared/audited-model.js'

/**
 * The input overhead check as the list of tests holds it (`../index.ts`): how its record is read, and how a run and an
 * audit run it. Inflated input is a DIFF of its own (`input-overhead`, a billing finding): the seller bills input the
 * buyer never sent. It is flag-only (`AUDIT_TEST_COUNTS`): no result never keeps an audit from SAME. Every seller is
 * asked the run's long text; it reads no other test's record.
 *
 * The long text is built of several sections, each of a different structure, so no one line grammar runs through it.
 * A local text generator can in principle still be learned by a seller that wants to answer it alone honestly; the
 * backstop is the crowd (the model's other sellers backing the reference) and confirmation by a second, independent
 * auditor.
 *
 * The long text is asked before the questions on a clock of its own (`boundedProbeClock`): a seller slow on the long
 * text ends this check inconclusive, without stopping the audit, while the audit's own stop still ends it at once. The
 * probe runs off the audit's total time (`runOffClock`), so a slow long text never uses up the time the questions need.
 */
export const INPUT_OVERHEAD_CHECK: RecordCheck<'inputOverhead'> = {
  slot: 'inputOverhead',
  findings: [{
    id: 'input-overhead', subject: 'billing', label: 'the input overhead check',
    ofRecord: (record) => (record.outcome === 'inflated' ? 'flag' : isCorroboratedInputOverheadClean(record) ? 'pass' : 'inconclusive'),
    ofSummary: (summary) => (summary.outcome === 'inflated' ? 'flag' : summary.outcome === 'clean' && summary.corroborated === true ? 'pass' : 'inconclusive'),
    // Without a reference count of the long text no seller of the model is asked: the check did not run for the model.
    // `validateInputOverhead` recomputes the count from the stored asks, so the gate is read from bytes a reader checks.
    inactiveOfRecord: (record) => (record.reference.count !== null
      ? null
      : { cause: 'run', reason: record.reason ?? 'no reference to compare with' }),
  }],
  summarize: summarizeInputOverhead,
  // An input overhead check must follow from the signed responses it stores.
  validate: (record, context) => validateInputOverhead(record, {
    auditedPeerId: context.auditedPeerId,
    auditedService: context.auditedService,
    ...(context.audit?.referenceModel !== undefined ? { model: context.audit.referenceModel } : {}),
  }),
  requests: (record) => [
    ...record.seller.map((request) => stored('audited', request)),
    // Every vote that can change the tally: the backers and the sellers off the reference alike, each bound to the
    // audited model whatever service is stored beside it.
    ...[...(record.crowd?.backers ?? []), ...(record.crowd?.others ?? [])].map((voter) => stored({ peerId: voter.peerId }, voter.request)),
  ],
  paid: inputOverheadPaidRequests,
  describeFlag: describeInputOverhead,
  inReport: (_finding, summary) => `input overhead check (${summary.rule}): ${describeInputOverheadSummary(summary)}`,
  inRunLine: (summary) => (summary.outcome === 'inflated' ? describeInputOverheadSummary(summary) : null),
  wellFormed: isInputOverheadRecord,
  texts: {
    name: 'the input overhead check',
    summaryMismatch: 'the summary\'s input overhead check is not the one in its evidence',
  },
  phase: 'before-questions',
  thinking: {
    needs: { seller: 'bare', reference: 'bank', crowd: 'bare' },
    why: 'it reads input counts only, the whole text\'s: no setting changes an input count, and the request may carry no thinking field',
  },
  screen: (own) => ({
    ready: (audit) => own.ready(audit.bank),
    check: (audit) => runOffClock(audit.clock, async () => {
      const probeClock = boundedProbeClock(audit.clock)
      try {
        return await own.check(audit.seller, audit.bank, probeClock)
      } finally {
        probeClock.close()
      }
    }),
  }),
  // It counts input tokens as the pre-check does, and shares its switch.
  toggle: { key: 'tokenizerPrecheck', pinned: true },
  fingerprint: inputOverheadFingerprint,
  // The input overhead check of this model's sellers (`createInputOverheadScreen`): its long text is written and
  // measured on the reference once, and its crowd is every seller of the model the buyer would audit, as for the pre-check.
  forRun: () => ({ model, sellers, inputOverheadSellers, seller, reference, limiters, report }) => createInputOverheadScreen<KbfReferenceV1>({
    model,
    sellers: inputOverheadSellers ?? sellers,
    settingsKey: screenSettingsKey,
    ...seller,
    onFailure: (summary) => report.warn(`${model}: input overhead: ${summary}`),
    onDebugFailure: (detail) => debugFailureDetail(`${model}: input overhead`, detail),
    onUnbacked: (crowd, count, includesAudited) => {
      // The audited seller's own count is in the crowd only when it was over the line: the others are the rest.
      const own = includesAudited ? 1 : 0
      const missing = Math.max(0, crowd.counts.length - crowd.measured)
      report.warn(crowd.outvoted
        ? `${model}: ${crowd.largestGroup} sellers sign about ${crowd.groupCount} input tokens for a text the reference counts as ${count}, `
          + `and only ${crowd.agree} sign about the reference's count. The reference may not be the model they serve; such a seller is judged on the other tests.`
        : !crowd.corroborated
          ? `${model}: ${includesAudited ? 'a seller bills more input than the reference counts' : 'a seller counts like the reference'}, `
            + `but none of the model's other sellers counts like the reference (${crowd.measured - own} of ${crowd.counts.length - own} could be read). `
            + 'Nothing backs the reference; such a seller is judged on the other tests.'
          : `${model}: ${missing} of ${crowd.counts.length} asked sellers could not be read and could outvote the ${crowd.agree} backing the reference `
            + `for the long text (${count} tokens); such a seller is judged on the other tests.`)
    },
    reference: async (bank) => {
      let upstream: unknown = null
      const measured = await measureInputOverheadReference({
        ask: (contents, signal) => reference.inputTokens(bank, contents, { maxTokens: INPUT_OVERHEAD_RULE.maxTokens, signal, limiter: limiters.reference }),
        onUpstream: (value) => { upstream = value },
        onDebugFailure: (detail) => debugFailureDetail(`${model}: input overhead`, detail),
      })
      report.reference?.('input-overhead', { ...measured, upstream })
      if (measured.count === null) {
        report.warn(`${model}: the input overhead check has no reference this run (${measured.failure}); its sellers are judged on the other tests`)
      }
      return measured
    },
  }),
}

/**
 * The long-text probe's own clock: it stops the probe after the seller's idle limit (`parent.idleMs`, or the longest a
 * signed request may take) without an answer, as the audit's clock would, but aborts only the probe, never the audit,
 * so the questions are still asked. The audit's stop ends the probe at once. The probe's requests never run the audit's
 * total clock, and the check runs off it (`runOffClock`); the auditor's own waits still go to the audit's clock
 * (`offClock`). `close` clears its timer.
 */
export function boundedProbeClock(parent: SellerClock): SellerClock & { close(): void } {
  const probeController = new AbortController()
  const boundMs = parent.idleMs ?? SIGNED_REQUEST_TIMEOUT_MS
  const signal = AbortSignal.any([parent.signal, probeController.signal])
  const idle = createIdleBudgetTracker(boundMs, () => {
    probeController.abort(new ProbeIdleTimeoutError(`the seller did not answer the long text within ${boundMs}ms`))
  })
  // Once the probe is stopped its idle budget is over too: no timer is left armed.
  signal.addEventListener('abort', () => idle.close(), { once: true })
  return {
    signal,
    idleMs: boundMs,
    start: () => {
      if (signal.aborted) return signal
      idle.start()
      return signal
    },
    finish: (answered) => idle.finish(answered),
    ...(parent.offClock ? { offClock: <T>(fn: () => Promise<T>): Promise<T> => parent.offClock!(fn) } : {}),
    close: () => idle.close(),
  }
}
