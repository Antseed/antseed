import { outcome, stored, type RecordCheck } from '../../audit-method.js'
import { runSignature, signatureFingerprint, signatureLabOf, signaturePaidRequests, summarizeSignature, validateSignature } from './signature.js'

/** The signature check as the list of tests holds it (`../index.ts`): how its record is read, and how a run and an audit run it. */
export const SIGNATURE_CHECK: RecordCheck<'signature'> = {
  slot: 'signature',
  addedAfterFormat: true,
  findings: [{
    id: 'signature', subject: 'model', label: 'the signature check',
    ofRecord: (record) => outcome(record.outcome, 'flag', 'pass'),
    ofSummary: (summary) => outcome(summary.outcome, 'flag', 'pass'),
  }],
  summarize: summarizeSignature,
  validate: (record) => validateSignature(record),
  requests: (record) => record.asks.map((ask) => stored('audited', ask.request)),
  paid: signaturePaidRequests,
  describeFlag: (record) => record.reason,
  inReport: (_finding, summary) => `signature check (${summary.rule}): ${summary.reason}`,
  inRunLine: (summary) => (summary.outcome === 'flag' ? `signature check: ${summary.reason}` : null),
  texts: {
    name: 'the signature check',
    summaryMismatch: 'the summary\'s signature check is not the one in its evidence',
  },
  phase: 'after-questions',
  thinking: {
    needs: { seller: 'fixed', reference: 'fixed' },
    fixed: () => ({ source: 'fixed', strategy: null, overrides: {} }),
    why: 'the check asks the seller to think in its own request: a lab value exists only for reasoning',
  },
  screen: (own) => ({
    // A diagnostic never costs the audit its verdict: a checkpoint that can't be written is only logged.
    bestEffortCheckpoint: true,
    check: (audit) => own.check(audit.seller, audit.clock),
  }),
  toggle: { key: 'signature', pinned: true },
  fingerprint: signatureFingerprint,
  forRun: ({ labAccess, warn }) => {
    const warned = new Set<string>()
    return ({ model, seller }) => {
      const target = signatureLabOf(model)
      if (!target) return null
      const access = labAccess(target.lab)
      if (!access) {
        if (!warned.has(target.lab)) warn(target.lab === 'google'
          ? 'signature check: verifier.geminiSignature is not set up, so Gemini models are skipped'
          : `signature check: no official ${target.lab} upstream in verifier.upstreams, so it is skipped for its models`)
        warned.add(target.lab)
        return null
      }
      return {
        check: (audited, clock) => runSignature({
          ...seller, peerId: audited.peerId, service: audited.service, serviceAliases: audited.serviceAliases,
          nativeProviders: audited.nativeProviders, clock, lab: access, labModel: target.labModel,
        }),
      }
    }
  },
}
