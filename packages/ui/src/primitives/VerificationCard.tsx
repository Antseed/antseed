import type { ReactNode } from 'react';
import { Disclosure } from './Disclosure';

export type SealIconKind = 'lock' | 'shield';

/** A lock or a shield, in the text's own colour: which level of protection a badge names. */
export function SealIcon({ kind, size = 12, className }: { kind: SealIconKind; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === 'lock' ? (
        <>
          <rect x="3" y="7" width="10" height="7" rx="1.75" />
          <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" />
        </>
      ) : (
        <path d="M8 1.75l5 1.75v4c0 3.1-2.1 5.6-5 6.75-2.9-1.15-5-3.65-5-6.75v-4l5-1.75z" />
      )}
    </svg>
  );
}

export interface VerificationCardProps {
  icon: SealIconKind;
  headline: ReactNode;
  subtitle?: ReactNode;
  /** What was checked, and what was not: a few words and one plain sentence each. */
  points: ReadonlyArray<{ title: string; detail: ReactNode }>;
  /** The evidence behind it, folded away until asked for. */
  proof?: ReadonlyArray<{ label: string; value: ReactNode }>;
  className?: string;
}

/** What an attestation check proved about a seller, in plain words, with the technical proof one click away. */
export function VerificationCard({ icon, headline, subtitle, points, proof, className }: VerificationCardProps) {
  return (
    <div className={['as-verification', className].filter(Boolean).join(' ')}>
      <div className="as-verification__head">
        <SealIcon kind={icon} size={16} className="as-verification__icon" />
        <div className="as-verification__titles">
          <strong className="as-verification__headline">{headline}</strong>
          {subtitle ? <span className="as-verification__subtitle">{subtitle}</span> : null}
        </div>
      </div>
      <ul className="as-verification__points">
        {points.map((point) => (
          <li key={point.title}><b>{point.title}</b> · {point.detail}</li>
        ))}
      </ul>
      {proof && proof.length > 0 ? (
        <Disclosure title="View technical proof" className="as-verification__proof">
          <dl className="as-verification__rows">
            {proof.map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        </Disclosure>
      ) : null}
    </div>
  );
}
