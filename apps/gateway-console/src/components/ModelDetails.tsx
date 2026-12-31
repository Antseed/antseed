import { useState } from 'react'
import { Button } from '@antseed/ui'
import type { NetworkModel, NetworkModelOffer, RoutePreview } from '../api/types'
import { formatPriceRange, formatTokens, shortId } from '../lib/format'
import { CAPABILITY_LABELS, MODEL_TYPE_LABELS, openlyFree, priceSummary } from '../lib/models'
import { modelCheckTitle, offerTrustLabel } from '../lib/model-check'
import { panelPath } from '../lib/nav'
import { modelCallFormat, pinnedModelId } from '../lib/snippets'
import { ApiCall } from './ApiCall'
import { previewListsSellers } from '../lib/selection'
import { offerKey, offersBySeller, onlyOfferOf } from '../lib/serving-offer'
import { SellerSelection, type SellerRowExtras } from './SellerSelection'
import { ServiceHealthInfo, ServicePerformanceInfo } from './ServiceHealthInfo'
import { PanelRow, PanelSection } from './SidePanel'
import { FreeTierInfo } from './FreeTierInfo'
import { ModelCheckInfo } from './ModelCheckInfo'
import { ANTSEED_TEE_LEVEL_HEADER, effectiveTeeLevel, maxTeeRequirement } from '@antseed/node/tee-status'
import { meetsTeeLevel, modelTee, teeBadgeView } from '../lib/tee'
import { TeeBadge, TeeCard } from './TeeBadge'
import { Badge, CopyButton, DetailList, Mono, PageLink, SelectField } from './ui'
import { VerificationLinks } from './VerificationLinks'

export function score(value: number | null): string {
  return value === null ? '—' : String(Math.round(value))
}

export function context(value: number | null): string {
  return value === null ? '—' : formatTokens(value)
}

function offerName(offer: NetworkModelOffer): string {
  return offer.displayName ?? shortId(offer.peerId, 8, 4)
}

/** An offer's service name, with its TEE level where the seller has the same service at another. */
function serviceLabel(offer: NetworkModelOffer, siblings: readonly NetworkModelOffer[]): string {
  const level = siblings.some((other) => other !== offer && other.serviceId === offer.serviceId) ? teeBadgeView(offer)?.label : undefined
  return level ? `${offer.serviceId} · ${level}` : offer.serviceId
}

/** `''` routes automatically; otherwise the pinned offer's key, or in the chat, which pins a seller, its peer id. */
type Route = string

/**
 * One model: what it is, who offers it, how automatic routing picks among
 * them, and how to call it. On the Models page Pin picks the provider for the
 * API call; in the chat (`pin`) it pins the chat's seller as well.
 */
export function ModelDetails({ model, preview, previewLoading, pin }: {
  model: NetworkModel
  preview: RoutePreview | undefined
  previewLoading: boolean
  pin?: { peerId: string | null; onChange: (peerId: string | null) => void }
}) {
  const [localRoute, setLocalRoute] = useState<Route>('')
  const routeOf = (offer: NetworkModelOffer): Route => (pin ? offer.peerId.toLowerCase() : offerKey(offer))
  const chosen = pin ? pin.peerId?.toLowerCase() ?? '' : localRoute
  const pinned = chosen ? model.offers.find((offer) => routeOf(offer) === chosen) ?? null : null
  // A chat's pin names no service, so a seller with several for the model leaves this null.
  const pinnedOffer = pin ? onlyOfferOf(model.offers, pinned?.peerId) : pinned
  const route = pinned ? chosen : ''
  const setRoute = (next: Route) => (pin ? pin.onChange(next || null) : setLocalRoute(next))
  // The seller a request goes to: the pinned one, else the first in routing order.
  const autoPeer = preview?.candidates.find((candidate) => candidate.eligible && candidate.rank === 1)?.peerId
  // A chat pinned to a seller that dropped the model isn't served by Auto's pick.
  const onPin = Boolean(pinned || pin?.peerId)
  const servingOffer = onPin ? pinnedOffer : onlyOfferOf(model.offers, autoPeer)
  // On Auto the best tier any seller earns; pinned, only what that one offer earned, and nothing while it is unclear which one serves.
  const best = modelTee(model)
  const routeTee = onPin ? pinnedOffer : { teeTier: best.tier, teeUpstreams: best.upstreams }
  // Pinning a seller names no provider of it, and another may serve the same service at a lower level: the
  // call asks for the level the pinned offer is shown with, and for the policy's own if that is higher.
  const policyLevel = effectiveTeeLevel(preview?.policy)
  const callLevel = maxTeeRequirement(pinnedOffer?.teeTier ?? 'none', policyLevel)
  // The chat sends no level itself, and Auto picks under the policy alone: there only the policy holds a seller to one.
  const optional = routeTee && !meetsTeeLevel(pin ? policyLevel : callLevel, routeTee.teeTier ?? 'none') ? teeBadgeView(routeTee) : null
  // Free and the prices are the pinned offer's own too; a seller with several offers says which is free in its row.
  const routeFree = onPin ? Boolean(pinnedOffer && openlyFree(pinnedOffer)) : model.free
  const freeBelowTier = !onPin && model.free && best.tier !== 'none' && !model.offers.some((offer) => openlyFree(offer) && meetsTeeLevel(offer.teeTier, best.tier))
  const priceRow = (field: 'inputUsdPerMillion' | 'outputUsdPerMillion'): string => {
    const own = pinnedOffer?.[field] ?? null
    return formatPriceRange(pinnedOffer ? own === null ? null : { min: own, max: own } : model[field])
  }
  const callModel = pinned ? pinnedModelId(pinned.peerId, pinnedOffer?.serviceId ?? model.id) : model.id
  // A chat pins a seller, not a service: one entry each.
  const listedRoutes = new Set<Route>()
  const callable = pin ? model.offers.filter((offer) => {
    const offerRoute = routeOf(offer)
    if (listedRoutes.has(offerRoute)) return false
    listedRoutes.add(offerRoute)
    return true
  }) : model.offers
  const format = modelCallFormat(model.type, pinnedOffer)
  const perImage = model.offers.some((offer) => offer.usdPerImage !== null)
  const sellerOffers = offersBySeller(model.offers)
  const offersFrom = (peerId: string) => sellerOffers.get(peerId.toLowerCase()) ?? []
  const latencyOf = (peerId: string) => offersFrom(peerId)[0]?.firstTokenMsP50 ?? null
  /** A seller's offers with each one's own price, checks and TEE badge, and copy and Pin, for its row; several are kept apart, one line each. */
  const offerExtras = (offers: NetworkModelOffer[]): SellerRowExtras => {
    const first = offers[0]
    if (!first) return {}
    const several = offers.length > 1
    const facts = (offer: NetworkModelOffer) => <>
        {several && <Mono>{offer.serviceId}</Mono>}
        {offer.free && offer.freeTier ? <FreeTierInfo program={offer.freeTier} agentId={offer.agentId} align="center" /> : <span>{priceSummary(offer)}</span>}
        {!offer.free && offer.freeTier && <FreeTierInfo program={offer.freeTier} agentId={offer.agentId} priced align="center" />}
        <span title={offer.modelCheck?.verdict === 'diff' ? modelCheckTitle(offer.modelCheck) : undefined}>{offerTrustLabel(offer.trustScore, offer.modelCheck)}</span>
        {!several && offer.serviceId !== model.id && <Mono>{offer.serviceId}</Mono>}
        <ModelCheckInfo check={offer.modelCheck} />
        <ServicePerformanceInfo performance={offer.performance} />
      </>
    const tagged = (offer: NetworkModelOffer) => (offer.teeTier ?? 'none') !== 'none' || offer.free || offer.freeTier
    const badges = (offer: NetworkModelOffer) => <>
        <TeeBadge tee={offer} showUpstream />
        {offer.freeTier?.base.stakersOnly
          ? <Badge tone="success">Free for stakers</Badge>
          : (offer.free || offer.freeTier) && <Badge tone="success">{offer.free ? 'Free' : 'Free allowance'}</Badge>}
      </>
    const actions = (entry: NetworkModelOffer) => {
        const on = route === routeOf(entry)
        return <span className="gc-inline">
          <CopyButton iconOnly value={pinnedModelId(entry.peerId, pin && several ? model.id : entry.serviceId)} label={`Copy ${offerName(entry)}'s model id (peer@model)`} />
          <Button size="sm" variant={on ? 'outline' : 'ghost'} aria-pressed={on}
            aria-label={several && !pin ? `${on ? 'Pinned' : 'Pin'} ${serviceLabel(entry, offers)}` : undefined}
            title={pin ? 'Send this chat to this provider' : 'Use this provider in the API call below'}
            onClick={() => setRoute(on ? '' : routeOf(entry))}>{on ? 'Pinned' : 'Pin'}</Button>
        </span>
    }
    const links = first.verificationLinks?.length ? <VerificationLinks links={first.verificationLinks} /> : undefined
    return {
      selected: offers.some((entry) => route === routeOf(entry)),
      meta: several
        ? offers.map((offer) => <div key={offerKey(offer)} className="gc-panel-row__offer" role="group" aria-label={serviceLabel(offer, offers)}>{facts(offer)}{badges(offer)}{!pin && actions(offer)}</div>)
        : facts(first),
      badges: several ? links : (links || tagged(first)) ? <>{links}{badges(first)}</> : undefined,
      // The chat pins the seller, so its services share one Pin.
      actions: pin || !several ? actions(first) : undefined,
    }
  }
  const offerRow = (peerId: string) => offerExtras(offersFrom(peerId))

  return (
    <>
      <div className="gc-stack gc-stack--tight">
        <span className="gc-seller__meta">
          <span className="gc-peer-id"><Mono title={model.id}>{model.id}</Mono><CopyButton iconOnly value={model.id} label="Copy model id" /></span>
          <Badge>{MODEL_TYPE_LABELS[model.type]}</Badge>
          {routeFree && <Badge tone="success">Free</Badge>}
          {routeTee && <TeeBadge tee={routeTee} />}
        </span>
        <DetailList items={[
          ['Context', context(model.contextLength)],
          ['Capabilities', model.capabilities.length
            ? <span className="gc-badges">{model.capabilities.map((capability) => <Badge key={capability}>{CAPABILITY_LABELS[capability]}</Badge>)}</span>
            : '—'],
          ['Tags', model.tags.length ? <span className="gc-badges">{model.tags.map((tag) => <Badge key={tag}>{tag}</Badge>)}</span> : '—'],
          ['Aliases', model.aliases.length ? <Mono>{model.aliases.join(', ')}</Mono> : '—'],
          ...(perImage ? [] : [
            ['Input $/M', priceRow('inputUsdPerMillion')] as [string, string],
            ['Output $/M', priceRow('outputUsdPerMillion')] as [string, string],
          ]),
        ]} />
        {servingOffer && <TeeCard tee={servingOffer} seller={servingOffer.peerId} name={offerName(servingOffer)} expected={!pinned} />}
        {optional && <p className="gc-fineprint">An available option, not a guarantee: your routing policy does not ask for {optional.label}.{freeBelowTier && ' No free offer has this level.'}</p>}
      </div>

      {previewListsSellers(preview) || previewLoading
        ? <SellerSelection preview={preview} loading={previewLoading} row={offerRow} latencyOf={latencyOf} pin={pin} />
        : (
          <PanelSection title={`Providers (${model.sellers})`}>
            {preview && !preview.modelAllowed && <p className="gc-fineprint">Your routing policy does not allow this model: requests for it are refused.</p>}
            {model.offers.length === 0 ? <p className="gc-fineprint">No provider offers this model right now.</p> : (
              <ul className="gc-panel-rows" aria-label="Providers offering this model">
                {model.offers.map((offer) => {
                  const extras = offerExtras([offer])
                  return <PanelRow key={offerKey(offer)} selected={extras.selected}
                    title={<PageLink to={panelPath('providers', offer.peerId)}>{offerName(offer)}</PageLink>}
                    meta={<>{extras.meta}<ServiceHealthInfo health={offer.health} /></>} badges={extras.badges} actions={extras.actions} />
                })}
              </ul>
            )}
          </PanelSection>
        )}

      <PanelSection title="API call"
        actions={model.offers.length > 0 && (
          <SelectField size="sm" aria-label="Route the call" value={route} onChange={setRoute}
            options={[{ value: '', label: 'Best provider (automatic)' }, ...callable.map((offer) => ({ value: routeOf(offer), label: !pin && offersFrom(offer.peerId).length > 1 ? `${offerName(offer)} · ${serviceLabel(offer, offersFrom(offer.peerId))}` : offerName(offer) }))]} />
        )}>
        <p className="gc-fineprint">
          {pinned
            ? <>Pinned to {offerName(pinned)} with <code>{shortId(callModel, 10, 12)}</code>.</>
            : <>The gateway picks the best provider for <code>{model.id}</code> under your routing policy.</>}
          {callLevel !== 'none' && <> The <code>{ANTSEED_TEE_LEVEL_HEADER}</code> header keeps the call at {teeBadgeView({ teeTier: callLevel, teeUpstreams: [] })?.label} or better; without it, a lower level may answer.</>}
        </p>
        <ApiCall id="gc-model-call" model={callModel} format={format} voice={(pinnedOffer ?? model).voices?.[0]} teeLevel={callLevel}
          unsupported={`${MODEL_TYPE_LABELS[model.type]} models are not served through the gateway's /v1 API.`} />
      </PanelSection>
    </>
  )
}
