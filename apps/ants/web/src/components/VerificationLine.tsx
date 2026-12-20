import type { PoolVerification } from '../../../src/api-types';
import { formatInt } from '../format';
import { InfoHelp } from './EarlyExitHelp';

/** "108%" for 10,800 bps; one decimal only when the multiplier is not a whole percent. */
export function formatPointsMultiplier(bps: number): string {
  return `${bps % 100 === 0 ? bps / 100 : (bps / 100).toFixed(1)}%`;
}

/** "6 verified, 1 DIFF · points 108%", or "points 80%" when only an on-chain multiplier is known. */
export function verificationSummary(verification: PoolVerification): string {
  const counts = [
    verification.sameCount > 0 ? `${formatInt(verification.sameCount)} verified` : null,
    verification.diffCount > 0 ? `${formatInt(verification.diffCount)} DIFF` : null,
  ].filter(Boolean).join(', ');
  const parts = [
    counts || null,
    verification.pointsMultiplierBps !== null ? `points ${formatPointsMultiplier(verification.pointsMultiplierBps)}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

/** Whether there is a verdict or active non-neutral multiplier worth showing. */
export function hasVerdicts(verification: PoolVerification | undefined): verification is PoolVerification {
  return !!verification && (
    verification.sameCount > 0
    || verification.diffCount > 0
    || (verification.pointsMultiplierBps !== null && verification.pointsMultiplierBps !== 10_000)
  );
}

const MODEL_EXPLANATION = 'Auditors check that this seller serves the models it lists. When the verification points policy is active, verified models add to the points its sales earn and a DIFF (the served model didn’t match) takes points away, moving the pool’s APR.';
const MODULE_EXPLANATION = 'The on-chain verification registry reports a combined points adjustment from active verification modules for this seller, which scales the points its sales earn and moves the pool’s APR. Detailed model-check verdicts are not available here.';

/**
 * The seller's verification status for a pool: a dot (amber with a DIFF or points penalty, green otherwise), one line
 * and, in full form, links to each DIFF service's audit on Antscan. Renders nothing without a verdict or an active
 * non-neutral multiplier.
 */
export function VerificationLine({ verification, compact = false }: { verification: PoolVerification | undefined; compact?: boolean }) {
  if (!hasVerdicts(verification)) return null;
  const hasCounts = verification.sameCount > 0 || verification.diffCount > 0;
  const tone = verification.diffCount > 0 || (verification.pointsMultiplierBps !== null && verification.pointsMultiplierBps < 10_000)
    ? 'amber'
    : 'green';
  const summary = verificationSummary(verification);
  const label = hasCounts ? 'Model checks' : 'Verification';
  const explanation = hasCounts ? MODEL_EXPLANATION : MODULE_EXPLANATION;
  if (compact) {
    return <span className={`verification-line verification-line--compact verification-line--${tone}`} title={`${label}: ${summary}. ${explanation}`}>
      <i className="verification-line__dot" aria-hidden="true" />{summary}
    </span>;
  }
  return <p className={`verification-line verification-line--${tone}`}>
    <i className="verification-line__dot" aria-hidden="true" />
    <span>{label}: {summary}</span>
    <InfoHelp label={hasCounts ? 'About model checks' : 'About verification'} symbol="i">
      {explanation}
      {verification.sameServices.length ? ` Verified: ${verification.sameServices.map(service => service.service).join(', ')}.` : ''}
    </InfoHelp>
    {verification.diffServices.map(service => (
      <span key={service.url} className="verification-line__diff">
        · {service.service} <a href={service.url} target="_blank" rel="noreferrer" aria-label={`View audit for ${service.service} on Antscan`}>View audit ↗</a>
      </span>
    ))}
  </p>;
}
