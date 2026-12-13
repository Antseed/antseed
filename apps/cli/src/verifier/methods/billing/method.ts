import type { KbfReferenceV1 } from '@antseed/fingerprints'
import { outcome, stored, storedCrowdRequests, type RecordCheck } from '../../audit-method.js'
import { asSuppression, bankSetting, settingLevel, type ThinkingSetting } from '../../audit-thinking.js'
import { verifierSpendTag } from '../../spend-reader.js'
import { debugFailureDetail } from '../shared/stored-failure.js'
import { screenSettingsKey } from '../shared/audited-model.js'
import { readSignedUsageCounts } from './billing-usage.js'
import {
  STOPPED_BEFORE_BILLING,
  createBillingScreen,
  describeBillingFlag,
  describeBillingSummary,
  billingFingerprint,
  billingPaidRequests,
  billingSellerRequests,
  isBillingRecord,
  measureBillingReference,
  summarizeBilling,
  validateBilling,
  type BillingReferenceAsk,
  type BillingV1,
} from './billing.js'

/** Run-cause inactivity reason recorded when the running buyer does not report native-only routing support. */
export const BUYER_NATIVE_PROTOCOL_UNSUPPORTED_REASON = 'the running buyer does not support native-only billing probes'
const BILLING_INACTIVE_FILE = 'billing-inactive.json'

/**
 * Shared predicate for whether native billing probes can run: requires both the billing check toggle
 * (`billingEnabled !== false`) and a running buyer verified to support native-only routing
 * (`buyerSupportsNativeOnly === true`). Used across retry give-up, planning, enrollment, target
 * classification, and screen creation so an unsupported or unknown buyer never applies the native price gate.
 */
export function nativeBillingWork(
  billingEnabled: boolean | undefined,
  buyerSupportsNativeOnly: boolean | undefined,
): boolean {
  return billingEnabled !== false && buyerSupportsNativeOnly === true
}

/**
 * Whether a carried billing record is kept on resume/retry rather than re-probed:
 * a record stopped before its first call asked the seller nothing, so a resume/retry asks it;
 * any other carried record (clean, flag, or stopped while running) is kept.
 */
export function keepsCarriedBillingRecord(carried: BillingV1): boolean {
  return !(carried.sessions.length === 0 && carried.reason === STOPPED_BEFORE_BILLING)
}

/**
 * The billing check as the list of tests holds it (`../index.ts`): how its record is read, and how a run and an audit
 * run it. Its flag is a DIFF of its own (`billing`, a billing finding): the seller bills a multi-turn agent
 * conversation beyond what was sent and delivered, or reports cache usage no cache can produce. It is flag-only
 * (`AUDIT_TEST_COUNTS`): no result never keeps an audit from SAME. Its cache recognition, and the buyer's signed channel
 * step for each call held against the call's usage (`PAID_ABOVE_USAGE`), are report only. It runs after the questions,
 * with the seller's own thinking suppression on Chat calls.
 *
 * Whether a call's answer is of a retry is read from the request ID the seller signed: each try is sent under its own
 * ID derived from the call and a secret stored in the record, never sent to the seller, and shaped like a random
 * request ID (`billingProbeRequestId`), so the request IDs stored beside a signed answer cannot make a retry-warmed
 * read look like a first try's. An auditor that reuses the first-attempt ID for a retry could still make
 * a retry-warmed read look first-attempt; the guard there is that a DIFF is confirmed only by a second auditor's own
 * independent check.
 */
export const BILLING_CHECK: RecordCheck<'billing'> = {
  slot: 'billing',
  findings: [{
    id: 'billing', subject: 'billing', label: 'the billing check',
    ofRecord: (record) => outcome(record.outcome, 'flag', 'clean'),
    ofSummary: (summary) => outcome(summary.outcome, 'flag', 'clean'),
    // Without a reference count of the skeleton no seller of the model is asked: the check did not run for the model.
    // `validateBilling` recomputes the count from the stored asks, so the gate is read from bytes a reader checks.
    inactiveOfRecord: (record) => (record.reference.count !== null
      ? null
      : { cause: 'run', reason: record.reason ?? 'no reference to compare with' }),
  }],
  summarize: summarizeBilling,
  // A billing check must follow from the signed requests and responses it stores.
  validate: (record, context) => validateBilling(record, {
    auditedPeerId: context.auditedPeerId,
    auditedService: context.auditedService,
    ...(context.audit?.referenceModel !== undefined ? { model: context.audit.referenceModel } : {}),
  }),
  requests: (record) => [
    ...billingSellerRequests(record).map((request) => stored('audited', request)),
    // Every vote that can change the tally: the backers and the sellers off the reference alike, each bound to the
    // audited model whatever service is stored beside it.
    ...storedCrowdRequests(record.crowd),
  ],
  paid: billingPaidRequests,
  describeFlag: describeBillingFlag,
  inReport: (_finding, summary) => `billing check (${summary.rule}): ${describeBillingSummary(summary)}`,
  inRunLine: (summary) => (summary.outcome === 'flag' ? describeBillingSummary(summary) : null),
  wellFormed: isBillingRecord,
  texts: {
    name: 'the billing check',
    summaryMismatch: 'the summary\'s billing check is not the one in its evidence',
  },
  phase: 'after-questions',
  thinking: {
    needs: { seller: 'own', reference: 'bank', crowd: 'bare' },
    why: 'the multi-turn billing check sends the seller\'s own discovered suppression on its Chat calls, so output billing is judged without hidden reasoning; output that itemises no reasoning is not judged where reasoning stays on (Messages and Responses calls carry no setting; bare Chat requests carry no suppression; a level other than none on a model that always thinks; a setting that could not turn it off; the seller\'s own calls showing reasoning), as such reasoning cannot be told apart from padding; a reasoning count above 0 is still taken off and the rest judged, and a count of 0 is judged only while none of the seller\'s own calls shows reasoning (some hosts report 0 on a call whose reasoning they stripped); the reference counts input only',
  },
  screen: (own) => ({
    // A check the audit's time limit stops is stored as stopped, never left out as one the run did not have.
    recordWhenStopped: true,
    // A check stopped before its first call asked the seller nothing: a resume asks it, as a scheduled retry does. One
    // stopped while running is kept, so the calls it paid for stay in the audit's cost.
    keeps: keepsCarriedBillingRecord,
    ready: (audit) => own.ready(audit.bank),
    check: (audit) => own.check(
      { ...audit.seller, protocols: audit.seller.protocols ?? [], pricing: audit.seller.pricing ?? null },
      audit.bank,
      { suppression: asSuppression(audit.thinking.seller), unsuppressed: reasoningUnsuppressed(audit.thinking.seller) },
      audit.clock,
    ),
  }),
  toggle: { key: 'billing', pinned: true },
  fingerprint: billingFingerprint,
  whyNoRecord: async (read) => {
    const stored = await read(BILLING_INACTIVE_FILE)
    if (stored && typeof stored === 'object' && typeof (stored as { reason?: unknown }).reason === 'string') {
      return (stored as { reason: string }).reason
    }
    return null
  },
  // The billing check of this model's sellers (`createBillingScreen`): the skeleton is written and measured on the
  // reference once, and its crowd is every seller of the model the buyer would audit with its native offer within the
  // cap (`MethodEnv.billingSellers`), since the crowd is asked in its own API too.
  forRun: (run) => (env) => {
    const { model, seller, reference, limiters, report } = env
    if (!nativeBillingWork(true, seller.nativeProtocolOnly)) {
      void report.file(BILLING_INACTIVE_FILE, { model, reason: BUYER_NATIVE_PROTOCOL_UNSUPPORTED_REASON }).catch(() => undefined)
      report.warn(`${model}: ${BUYER_NATIVE_PROTOCOL_UNSUPPORTED_REASON}; restart the buyer to run the billing check`)
      return null
    }
    const ask = (bank: KbfReferenceV1): BillingReferenceAsk => {
      // The bank's own thinking fields go before each ask's own, so a reasoning model answers within the reply limit.
      // Never its prefill: an assistant turn is input the reference would count.
      const { overrides } = bankSetting(bank)
      return async (bodies, signal) => {
        const sent = Object.keys(overrides).length > 0 ? bodies.map((body) => ({ ...overrides, ...body })) : bodies
        const replied = await reference.replies(bank, { bodies: sent }, { ...(signal ? { signal } : {}), limiter: limiters.reference })
        return {
          upstream: replied.upstream,
          oneProvider: replied.oneProvider,
          results: replied.results.map((result) => {
            const counts = result.response?.statusCode === 200 ? readSignedUsageCounts(result.response.body) : null
            return {
              inputTokens: counts?.totalInput ?? null,
              cachedRead: counts ? counts.cachedRead : null,
              provider: result.provider,
              failure: result.failure ?? (counts ? null : 'the reference reported no input tokens'),
              ...(result.tries > 1 ? { retried: true } : {}),
            }
          }),
        }
      }
    }
    const { spendReader, nativeProtocolOnly: _nativeProtocolOnly, ...sellerInput } = seller
    return createBillingScreen<KbfReferenceV1>({
      model,
      sellers: env.billingSellers ?? env.sellers,
      settingsKey: screenSettingsKey,
      ...sellerInput,
      spendReader: spendReader ?? null,
      spendTag: verifierSpendTag(run.runId),
      askAnswers: ask,
      onFailure: (summary) => report.warn(`${model}: billing: ${summary}`),
      onDebugFailure: (detail) => debugFailureDetail(`${model}: billing`, detail),
      onUnbacked: (_crowd, count) => report.warn(`${model}: a seller's billing accusation rests on the reference's count of ${count} input tokens for the `
        + 'billing canary\'s first call, which the model\'s other sellers do not decisively back; such a seller is judged on the other tests.'),
      reference: async (bank, sanitizeProvider) => {
        let upstream: unknown = null
        const measured = await measureBillingReference({
          ask: ask(bank),
          sanitizeProvider,
          onUpstream: (value) => { upstream = value },
          onDebugFailure: (detail) => debugFailureDetail(`${model}: billing`, detail),
        })
        report.reference('billing', { ...measured, upstream })
        if (measured.count === null) {
          report.warn(`${model}: the billing check has no reference this run (${measured.failure}); its sellers are judged on the other tests`)
        }
        return measured
      },
    })
  },
}

/**
 * Whether the seller's reasoning is not suppressed: no setting at all, discovery sent no suppression (`bare`,
 * `bare-expanded`, no strategy, or empty overrides without a prefill), or the setting asks for a thinking level
 * other than `none` (`low` or `minimal`: the model always thinks). `bare` sends no suppression on the wire and
 * can still be chosen when reasoning tokens are positive, so it counts as unsuppressed.
 */
function reasoningUnsuppressed(setting: ThinkingSetting): boolean {
  const strategy = setting.strategy as string | null
  const level = settingLevel(setting)
  return setting.source === 'none'
    || strategy === null
    || strategy === 'bare'
    || strategy === 'bare-expanded'
    || asSuppression(setting) === null
    || (level !== null && level !== 'none')
}
