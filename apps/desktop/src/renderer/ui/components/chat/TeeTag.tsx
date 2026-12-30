import { SealIcon, VerificationCard } from '@antseed/ui';
import { formatTeeBadge, teeProofRows, type TeeTier } from '@antseed/node/tee-status';
import type { ChatRouteCandidate } from '../../../types/bridge';
import styles from './ChatModelDropdown.module.scss';

/** The TEE level a seller's attestation earns, as a small tag; nothing when it earns none, a genuine TEE in front of an unapproved upstream included. */
export function TeeTag({ tier, title }: { tier: TeeTier | undefined; title?: string }) {
  const badge = formatTeeBadge({ tier: tier ?? 'none', upstreamHosts: [] });
  if (!badge.label || !badge.icon) return null;
  return <span className={`${styles.tag} ${styles.tagTee}`} title={title}><SealIcon kind={badge.icon} size={10} />{badge.label}</span>;
}

/** Where a seller's attested config sends prompts ("Direct to api.anthropic.com"), or null when it earns no level. */
export function teeUpstreamText(offer: Pick<ChatRouteCandidate, 'teeTier' | 'teeUpstreams'>): string | null {
  const { label, upstreamSummary } = formatTeeBadge({ tier: offer.teeTier ?? 'none', upstreamHosts: offer.teeUpstreams ?? [] });
  return label ? upstreamSummary : null;
}

/**
 * What was checked about one seller, in three lines, with the technical proof folded away. `expected`:
 * Auto's likely seller, not a pin, so another may answer.
 */
export function TeeCard({ seller, name, expected = false }: { seller: ChatRouteCandidate; name: string; expected?: boolean }) {
  const tier = seller.teeTier ?? 'none';
  const upstreamHosts = seller.teeUpstreams ?? [];
  const badge = formatTeeBadge({ tier, upstreamHosts });
  if (!badge.headline || !badge.icon) return null;
  return (
    <VerificationCard
      icon={badge.icon}
      headline={badge.headline}
      subtitle={`${expected ? `Auto’s expected seller, not pinned: ${name}` : name} · ${badge.subtitle}`}
      points={badge.bullets}
      proof={[
        ...teeProofRows({ tier, platform: seller.teePlatform, upstreamHosts, disclosures: seller.teeDisclosures }),
        { label: 'Seller', value: seller.peerId },
      ]}
      className={styles.teeCard}
    />
  );
}
