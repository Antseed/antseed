import { effectiveTeeLevel, formatTeeBadge, maxTeeRequirement, teeTierSatisfies, type TeeRequirement, type TeeTier } from '@antseed/node/tee-status'
import type { NetworkModel, Peer, RoutePreview, RoutingPolicy, TeeTierView } from '../api/types'

/** This policy's own TEE level when the levels above already ask for as much, so it changes nothing; null otherwise. */
export function redundantTeeLevel(own: { requireTee?: boolean; teeLevel?: RoutingPolicy['teeLevel'] | '' }, floor: TeeRequirement): 'sealed' | 'private' | null {
  const level = effectiveTeeLevel({ requireTee: own.requireTee, teeLevel: own.teeLevel || undefined })
  return level !== 'none' && teeTierSatisfies(floor, level) ? level : null
}

export const TEE_LEVEL_LABELS: Record<TeeRequirement, string> = {
  none: 'Any',
  sealed: 'Sealed (TEE) only',
  private: 'Private (TEE) only',
}

/** What each level asks of a seller, and what it leaves open. */
export const TEE_LEVEL_HELP: Record<TeeRequirement, string> = {
  none: 'Any seller may serve, in a TEE or not.',
  sealed: 'The seller runs in a verified TEE and sends prompts straight to an approved provider, which receives them in plain text under its own terms. Private (TEE) sellers qualify too.',
  private: 'The seller and the model provider behind it both run in verified TEEs. Closed models are not offered this way.',
}

const best = (tiers: ReadonlyArray<TeeTier | undefined>): TeeTier => tiers.reduce<TeeTier>((top, tier) => maxTeeRequirement(top, tier ?? 'none'), 'none')

/** Every host the verdicts of one tier send prompts to. */
const upstreamsOf = (views: readonly TeeTierView[], tier: TeeTier): string[] =>
  [...new Set(views.filter((view) => (view.teeTier ?? 'none') === tier).flatMap((view) => view.teeUpstreams ?? []))]

/** The best tier among verdicts, and every host that tier's send prompts to. */
export function bestTee(views: readonly TeeTierView[]): { teeTier: TeeTier; teeUpstreams: string[] } {
  const teeTier = best(views.map((view) => view.teeTier))
  return { teeTier, teeUpstreams: upstreamsOf(views, teeTier) }
}

/** What a seller earns for one of its models: the model's own verdict when the buyer gives one, else the seller's over all it routes to. */
export function serviceTee(peer: Peer, service: Peer['services'][number]): TeeTierView {
  return service.teeTier === undefined ? peer : service
}

/** The seller's own verdict and those of its models, or only those of its offers of `model`. */
function peerViews(peer: Peer, model: string): TeeTierView[] {
  const services = model ? peer.services.filter((service) => service.service === model) : peer.services
  return [...(model ? [] : [peer]), ...services.map((service) => serviceTee(peer, service))]
}

/** The seller's best verdict over its models, or over the offers of `model`. */
export function peerTee(peer: Peer, model = ''): TeeTierView {
  return bestTee(peerViews(peer, model))
}

/** The best tier a seller earns for any of its models, or for `model`. */
export function peerTier(peer: Peer, model = ''): TeeTier {
  return best(peerViews(peer, model).map((view) => view.teeTier))
}

/** The best tier any seller earns for a model, and where that tier's sellers send its prompts. */
export function modelTee(model: Pick<NetworkModel, 'offers' | 'privateTeeSellers' | 'sealedTeeSellers'>): { tier: TeeTier; upstreams: string[] } {
  const tier: TeeTier = model.privateTeeSellers > 0 ? 'private' : model.sealedTeeSellers > 0 ? 'sealed' : 'none'
  return { tier, upstreams: tier === 'none' ? [] : upstreamsOf(model.offers, tier) }
}

export function meetsTeeLevel(tier: TeeTier | undefined, level: TeeRequirement): boolean {
  return teeTierSatisfies(tier ?? 'none', level)
}

/**
 * A request pinned to this seller is refused: the policy rules out the model or the seller (its price, say),
 * or asks for a higher TEE level. One that only automatic routing passes over can still be pinned, and so can
 * one without a tier yet: it is checked on the connection.
 */
export function pinRefused(preview: RoutePreview | undefined, peerId: string): boolean {
  if (!preview) return false
  const candidate = preview.candidates.find((entry) => entry.peerId.toLowerCase() === peerId.toLowerCase())
  return !preview.modelAllowed || candidate?.pinRefused === true
    || (candidate?.eligible === false && candidate.teeTier !== undefined && !meetsTeeLevel(candidate.teeTier, effectiveTeeLevel(preview.policy)))
}

/** A badge's words, with the hover text that says where prompts go and on whose terms; null when no tier is earned. */
export function teeBadgeView(offer: Pick<TeeTierView, 'teeTier' | 'teeUpstreams'>): { label: string; icon: 'lock' | 'shield'; title: string; upstream: string | null } | null {
  const badge = formatTeeBadge({ tier: offer.teeTier ?? 'none', upstreamHosts: offer.teeUpstreams ?? [] })
  if (!badge.label || !badge.icon) return null
  return { label: badge.label, icon: badge.icon, title: badge.bullets.map((bullet) => `${bullet.title}: ${bullet.detail}.`).join(' '), upstream: badge.upstreamSummary }
}
