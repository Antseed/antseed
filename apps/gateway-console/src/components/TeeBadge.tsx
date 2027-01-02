import { formatTeeBadge, teeProofRows } from '@antseed/node/tee-status'
import { SealIcon, VerificationCard } from '@antseed/ui'
import type { TeeTierView } from '../api/types'
import { teeBadgeView } from '../lib/tee'
import { Badge, Mono } from './ui'

type Tee = Pick<TeeTierView, 'teeTier' | 'teeUpstreams'>

/**
 * Private (TEE) or Sealed (TEE), by what the seller's attestation earned.
 * Nothing for a seller that only advertises a TEE, or that runs in one but
 * sends prompts to an upstream nobody approved.
 */
export function TeeBadge({ tee, showUpstream = false }: { tee: Tee; showUpstream?: boolean }) {
  const view = teeBadgeView(tee)
  if (!view) return null
  return (
    <>
      <Badge title={view.title} aria-label={`${view.label}. ${view.title}`}><SealIcon kind={view.icon} />{view.label}</Badge>
      {showUpstream && view.upstream && <span className="gc-muted">{view.upstream}</span>}
    </>
  )
}

/** What was checked about one seller, in three lines, with the technical proof folded away. `expected`: automatic routing's likely pick, not a pinned one. */
export function TeeCard({ tee, seller, name, expected = false }: { tee: TeeTierView; seller: string; name: string; expected?: boolean }) {
  const tier = tee.teeTier ?? 'none'
  const upstreamHosts = tee.teeUpstreams ?? []
  const badge = formatTeeBadge({ tier, upstreamHosts })
  if (!badge.headline || !badge.icon) return null
  return (
    <VerificationCard
      icon={badge.icon}
      headline={badge.headline}
      subtitle={`${expected ? 'Automatic routing’s expected seller, not pinned: ' : ''}${name} · ${badge.subtitle}`}
      points={badge.bullets}
      proof={[
        ...teeProofRows({ tier, platform: tee.teePlatform, upstreamHosts, disclosures: tee.teeDisclosures }),
        { label: 'Seller', value: <Mono>{seller}</Mono> },
      ]}
    />
  )
}
