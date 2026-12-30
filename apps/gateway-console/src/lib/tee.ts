import { formatTeeBadge, isValidTeeRequirement, maxTeeRequirement, teeTierSatisfies, type TeeRequirement, type TeeTier } from '@antseed/node/tee-status'
import type { NetworkModel, Peer, RoutingPolicy, TeeTierView } from '../api/types'

/** The TEE level a policy asks for. `requireTee` alone, as saved before the levels existed, asks for Sealed. */
export function policyTeeLevel(policy: Pick<RoutingPolicy, 'requireTee' | 'teeLevel'> | null | undefined): TeeRequirement {
  return maxTeeRequirement(isValidTeeRequirement(policy?.teeLevel) ? policy.teeLevel : 'none', policy?.requireTee === true ? 'sealed' : 'none')
}

/** This policy's own TEE level when the levels above already ask for as much, so it changes nothing; null otherwise. */
export function redundantTeeLevel(own: { requireTee?: boolean; teeLevel?: RoutingPolicy['teeLevel'] | '' }, floor: TeeRequirement): 'sealed' | 'private' | null {
  const level = policyTeeLevel({ requireTee: own.requireTee, teeLevel: own.teeLevel || undefined })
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

/** The tier a seller earns for one of its models: judged for that model when the buyer says so, else over all it routes to. */
export function serviceTier(peer: Peer, service: Peer['services'][number]): TeeTier {
  return service.teeTier ?? peer.teeTier ?? 'none'
}

/** That tier with what it rests on; both from the model's own verdict, or both from the seller's. */
export function serviceTee(peer: Peer, service: Peer['services'][number]): TeeTierView {
  return service.teeTier === undefined ? peer : service
}

/** The seller's best verdict over its models, or over the offers of `model`. */
export function peerTee(peer: Peer, model = ''): TeeTierView {
  const tier = peerTier(peer, model)
  const views: TeeTierView[] = [...(model ? [] : [peer]), ...peer.services.filter((service) => !model || service.service === model).map((service) => serviceTee(peer, service))]
  const earned = views.filter((view) => (view.teeTier ?? 'none') === tier)
  return { teeTier: tier, teeUpstreams: [...new Set(earned.flatMap((view) => view.teeUpstreams ?? []))] }
}

/** The best tier a seller earns for any of its models, or for `model`. */
export function peerTier(peer: Peer, model = ''): TeeTier {
  const services = model ? peer.services.filter((service) => service.service === model) : peer.services
  return best([...services.map((service) => serviceTier(peer, service)), ...(model ? [] : [peer.teeTier])])
}

/** The best tier any seller earns for a model, and where that tier's sellers send its prompts. */
export function modelTee(model: Pick<NetworkModel, 'offers' | 'privateTeeSellers' | 'sealedTeeSellers'>): { tier: TeeTier; upstreams: string[] } {
  const tier: TeeTier = model.privateTeeSellers > 0 ? 'private' : model.sealedTeeSellers > 0 ? 'sealed' : 'none'
  if (tier === 'none') return { tier, upstreams: [] }
  return { tier, upstreams: [...new Set(model.offers.filter((offer) => offer.teeTier === tier).flatMap((offer) => offer.teeUpstreams ?? []))] }
}

export function meetsTeeLevel(tier: TeeTier | undefined, level: TeeRequirement): boolean {
  return teeTierSatisfies(tier ?? 'none', level)
}

/** A badge's words, with the hover text that says where prompts go and on whose terms; null when no tier is earned. */
export function teeBadgeView(offer: Pick<TeeTierView, 'teeTier' | 'teeUpstreams'>): { label: string; icon: 'lock' | 'shield'; title: string; upstream: string | null } | null {
  const badge = formatTeeBadge({ tier: offer.teeTier ?? 'none', upstreamHosts: offer.teeUpstreams ?? [] })
  if (!badge.label || !badge.icon) return null
  return { label: badge.label, icon: badge.icon, title: badge.bullets.map((bullet) => `${bullet.title}: ${bullet.detail}.`).join(' '), upstream: badge.upstreamSummary }
}
