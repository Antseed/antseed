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
import { isPreviewed, levelOfferOf, offerKey, offersBySeller, onlyOfferOf, type SellerOffers } from '../lib/serving-offer'
import { SellerSelection, type SellerRowExtras } from './SellerSelection'
import { ServiceHealthInfo, ServicePerformanceInfo } from './ServiceHealthInfo'
import { PanelRow, PanelSection } from './SidePanel'
import { FreeTierInfo } from './FreeTierInfo'
import { ModelCheckInfo } from './ModelCheckInfo'
import { ANTSEED_TEE_LEVEL_HEADER, effectiveTeeLevel, maxTeeRequirement, type TeeRequirement, type TeeTier } from '@antseed/node/tee-status'
import { bestTee, meetsTeeLevel, pinRefused, teeBadgeView } from '../lib/tee'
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

function priceRange(prices: ReadonlyArray<number | null>): { min: number; max: number } | null {
  const known = prices.filter((price): price is number => price !== null)
  return known.length > 0 ? { min: Math.min(...known), max: Math.max(...known) } : null
}

/** `''` routes automatically; otherwise the pinned offer's key, or in the chat, which pins a seller at a TEE level, those two. */
type Route = string

/**
 * One model: what it is, who offers it, how automatic routing picks among
 * them, and how to call it. On the Models page Pin picks the provider for the
 * API call; in the chat (`pin`) it pins the chat's seller as well, at the
 * TEE level of the offer it is beside, and the call asks for the TEE level the chat does.
 */
export function ModelDetails({ model, preview, previewLoading, pin }: {
  model: NetworkModel
  preview: RoutePreview | undefined
  previewLoading: boolean
  pin?: { peerId: string | null; teeLevel: TeeRequirement; onChange: (peerId: string | null, teeLevel?: TeeTier) => void }
}) {
  const [localRoute, setLocalRoute] = useState<Route>('')
  const routeOf = (offer: NetworkModelOffer): Route => (pin ? `${offer.peerId.toLowerCase()}:${offer.teeTier ?? 'none'}` : offerKey(offer))
  const policyLevel = effectiveTeeLevel(preview?.policy)
  const allowed = (offer: NetworkModelOffer) => meetsTeeLevel(offer.teeTier, policyLevel)
  // The offers a call can reach: one below the policy's level never answers, so it sets no price and can't be pinned.
  const policyOffers = model.offers.filter(allowed)
  const sellerOffers = offersBySeller(model.offers)
  const offersFrom = (peerId: string) => sellerOffers.get(peerId.toLowerCase()) ?? []
  const candidates = new Map(preview?.candidates.map((candidate) => [candidate.peerId.toLowerCase(), candidate]))
  const candidateOf = (peerId: string | undefined) => (peerId ? candidates.get(peerId.toLowerCase()) : undefined)
  /** A seller not checked yet has no level: routing checks it on the connection, so its word counts there. */
  const mayMeet = (offer: NetworkModelOffer) => allowed(offer) || (offer.teeTier === undefined && candidateOf(offer.peerId) !== undefined)
  const sellerAllowed = (peerId: string) => offersFrom(peerId).some(mayMeet)
  const pinAllowed = (offer: NetworkModelOffer) => mayMeet(offer) && !pinRefused(preview, offer.peerId)
  /** On the Models page, where a pin only picks the provider of the call below, one that meets the level can always be. */
  const pinnable = (offer: NetworkModelOffer) => (!pin && allowed(offer)) || pinAllowed(offer)
  /** What of a seller's can be pinned: each offer, or in the chat, which names no service, one for each TEE level it has. */
  const pinsOf = (offers: readonly NetworkModelOffer[]) => (pin ? offers.filter((offer, index) => offers.findIndex((other) => routeOf(other) === routeOf(offer)) === index) : offers)
  const pinnedOffers = pin?.peerId ? offersFrom(pin.peerId) : []
  // A chat's pin is the seller's first offer at the level asked for, as in its seller menu.
  const pinned = pin ? pinnedOffers.find((offer) => meetsTeeLevel(offer.teeTier, maxTeeRequirement(pin.teeLevel, policyLevel))) ?? pinnedOffers[0] ?? null
    : model.offers.find((offer) => pinnable(offer) && routeOf(offer) === localRoute) ?? null
  const modelRefused = preview?.modelAllowed === false
  /** Sellers the preview speaks of none of the listed offers for: the list is behind, its prices and proofs too. */
  const outdatedSellers = new Set([...candidates].filter(([peerId, candidate]) => !offersFrom(peerId).some((offer) => isPreviewed(offer, candidate))).map(([peerId]) => peerId))
  const outdated = (peerId: string | undefined) => peerId !== undefined && outdatedSellers.has(peerId.toLowerCase())
  // A chat's pin names no service, so a seller with several for the model leaves this null unless the policy's level settles it.
  // So does one routing leaves out, or would send to another offer than the one listed: neither its price nor its proof is sure then.
  const servedBy = (peerId: string | undefined) => {
    const candidate = candidateOf(peerId)
    if (modelRefused || (candidate && !candidate.eligible)) return null
    const offer = policyLevel === 'none' ? onlyOfferOf(model.offers, peerId) : levelOfferOf(policyOffers, peerId)
    return offer && candidate && !isPreviewed(offer, candidate) ? null : offer
  }
  const pinnedOffer = pin ? servedBy(pinned?.peerId) : pinned
  const route = pinned ? routeOf(pinned) : ''
  const setRoute = (next: Route) => {
    if (!pin) return setLocalRoute(next)
    const offer = model.offers.find((entry) => routeOf(entry) === next)
    return offer ? pin.onChange(offer.peerId.toLowerCase(), offer.teeTier) : pin.onChange(null)
  }
  // The seller a request goes to: the pinned one, else the first in routing order.
  const autoPeer = preview?.candidates.find((candidate) => candidate.eligible && candidate.rank === 1)?.peerId
  // A chat pinned to a seller that dropped the model isn't served by Auto's pick.
  const onPin = Boolean(pinned || pin?.peerId)
  // The pinned offer as far as its price and proof are sure; the call below names it either way.
  const quoted = pinnedOffer && !modelRefused && !outdated(pinnedOffer.peerId) ? pinnedOffer : null
  const servingOffer = onPin ? quoted : servedBy(autoPeer)
  const leftOut = pin && pinned ? candidateOf(pinned.peerId)?.eligible === false : false
  // On Auto nothing is on offer while routing leaves out every seller, and pinned nothing while it leaves out that one.
  // Nor is anything while the policy refuses the model, or the list is behind on the seller a request goes to.
  const nothing = modelRefused || leftOut || outdated(onPin ? pinned?.peerId : autoPeer)
    || (!onPin && preview && previewListsSellers(preview) && !preview.candidates.some((candidate) => candidate.eligible))
  const reachable = nothing ? [] : policyOffers.filter((offer) => (onPin ? pin?.peerId?.toLowerCase() === offer.peerId.toLowerCase() : !outdated(offer.peerId)))
  // On Auto the best tier any seller earns; pinned, only what that one offer earned, and nothing while it is unclear which one serves.
  const best = bestTee(reachable)
  const routeTee = onPin ? quoted : best
  /** The preview's level is the policy's, or the higher one this chat has to keep. */
  const levelAsked = pin && pin.teeLevel !== 'none' ? 'your routing policy or this chat asks for' : 'your routing policy asks for'
  // Pinning a seller names no provider of it, and another may serve the same service at a lower level: the
  // call asks for the level the pinned offer is shown with, and for the policy's or the chat's own if that is higher.
  const askedLevel = maxTeeRequirement(pin?.teeLevel ?? 'none', policyLevel)
  const callLevel = maxTeeRequirement(pinnedOffer?.teeTier ?? 'none', askedLevel)
  // The chat asks for a level only with an offer picked in its seller menu, and Auto picks under the policy alone.
  const optional = routeTee && !meetsTeeLevel(pin ? askedLevel : callLevel, routeTee.teeTier ?? 'none') ? teeBadgeView(routeTee) : null
  // Free and the prices are the pinned offer's own too, or those of the pinned seller while it is open which one serves.
  const pricedOffers = quoted ? [quoted] : reachable
  const routeFree = onPin ? Boolean(quoted && openlyFree(quoted)) : reachable.some(openlyFree)
  const freeBelowTier = !onPin && routeFree && best.teeTier !== 'none' && !policyOffers.some((offer) => openlyFree(offer) && meetsTeeLevel(offer.teeTier, best.teeTier))
  const inputRange = priceRange(pricedOffers.map((offer) => offer.inputUsdPerMillion))
  const outputRange = priceRange(pricedOffers.map((offer) => offer.outputUsdPerMillion))
  // Where cached input is the only charge it is shown too, and the zeroes beside it don't read "Free".
  const cachedRange = (inputRange?.max ?? 0) === 0 && (outputRange?.max ?? 0) === 0 ? priceRange(pricedOffers.map((offer) => offer.cachedInputUsdPerMillion ?? 0)) : null
  const cachedOnly = (cachedRange?.max ?? 0) > 0
  const priceRow = (range: { min: number; max: number } | null): string => (range?.max === 0 && (cachedOnly || !routeFree) ? '$0' : formatPriceRange(range))
  const callModel = pinned ? pinnedModelId(pinned.peerId, pinnedOffer?.serviceId ?? model.id) : model.id
  // A pin made before the policy asked for more stays, to be taken off.
  const callable = pin ? [...sellerOffers.values()].flatMap(pinsOf).filter((offer) => pinnable(offer) || route === routeOf(offer)) : model.offers.filter(pinnable)
  const refusedPin = pin && pinned && !sellerAllowed(pinned.peerId) ? pinned : null
  const format = modelCallFormat(model.type, pinnedOffer)
  const perImage = model.offers.some((offer) => offer.usdPerImage !== null)
  const latencyOf = (peerId: string) => offersFrom(peerId)[0]?.firstTokenMsP50 ?? null
  /** A seller's offers with each one's own price, checks and TEE badge, and copy and Pin, for its row; several are kept apart, one line each. */
  const offerExtras = (offers: SellerOffers): SellerRowExtras => {
    const [first] = offers
    const several = offers.length > 1
    const pins = pinsOf(offers)
    const apart = pins.length > 1
    // As at the top: no price, Free or TEE level from a list the preview contradicts, or for a model the policy refuses.
    const unsure = modelRefused || outdated(first.peerId)
    const facts = (offer: NetworkModelOffer) => <>
        {several && <Mono>{offer.serviceId}</Mono>}
        {unsure ? <span>Price —</span> : offer.free && offer.freeTier ? <FreeTierInfo program={offer.freeTier} agentId={offer.agentId} align="center" /> : <span>{priceSummary(offer)}</span>}
        {!unsure && !offer.free && offer.freeTier && <FreeTierInfo program={offer.freeTier} agentId={offer.agentId} priced align="center" />}
        <span title={offer.modelCheck?.verdict === 'diff' ? modelCheckTitle(offer.modelCheck) : undefined}>{offerTrustLabel(offer.trustScore, offer.modelCheck)}</span>
        {!several && offer.serviceId !== model.id && <Mono>{offer.serviceId}</Mono>}
        <ModelCheckInfo check={offer.modelCheck} />
        <ServicePerformanceInfo performance={offer.performance} />
      </>
    const tagged = (offer: NetworkModelOffer) => !unsure && ((offer.teeTier ?? 'none') !== 'none' || offer.free || offer.freeTier)
    const badges = (offer: NetworkModelOffer) => !unsure && <>
        <TeeBadge tee={offer} showUpstream />
        {offer.freeTier?.base.stakersOnly
          ? <Badge tone="success">Free for stakers</Badge>
          : (offer.free || offer.freeTier) && <Badge tone="success">{offer.free ? 'Free' : 'Free allowance'}</Badge>}
      </>
    const actions = (entry: NetworkModelOffer) => {
        const on = route === routeOf(entry)
        const barred = !on && !pinnable(entry)
        return <span className="gc-inline">
          <CopyButton iconOnly value={pinnedModelId(entry.peerId, pin && several ? model.id : entry.serviceId)} label={`Copy ${offerName(entry)}'s model id (peer@model)`} />
          <Button size="sm" variant={on ? 'outline' : 'ghost'} aria-pressed={on} disabled={barred}
            aria-label={apart ? `${on ? 'Pinned' : 'Pin'} ${serviceLabel(entry, offers)}` : undefined}
            title={barred && mayMeet(entry) ? 'Your routing policy refuses requests pinned to this provider' : barred ? `Below the level ${levelAsked}: ${teeBadgeView({ teeTier: policyLevel, teeUpstreams: [] })?.label}` : pin ? 'Send this chat to this provider' : 'Use this provider in the API call below'}
            onClick={() => setRoute(on ? '' : routeOf(entry))}>{on ? 'Pinned' : 'Pin'}</Button>
        </span>
    }
    const links = first.verificationLinks?.length ? <VerificationLinks links={first.verificationLinks} /> : undefined
    return {
      selected: offers.some((entry) => route === routeOf(entry)),
      quoted: true,
      meta: several
        ? offers.map((offer) => <div key={offerKey(offer)} className="gc-panel-row__offer" role="group" aria-label={serviceLabel(offer, offers)}>{facts(offer)}{badges(offer)}{apart && pins.includes(offer) && actions(offer)}</div>)
        : facts(first),
      badges: several ? links : (links || tagged(first)) ? <>{links}{badges(first)}</> : undefined,
      // The chat names no service, so those at one level share one Pin. `false`: the row has its Pins above, and no other.
      actions: !apart && actions(first),
    }
  }
  const offerRow = (peerId: string): SellerRowExtras => {
    const offers = sellerOffers.get(peerId.toLowerCase())
    return offers ? offerExtras(offers) : {}
  }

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
            ['Input $/M', priceRow(inputRange)] as [string, string],
            ['Output $/M', priceRow(outputRange)] as [string, string],
            ...(cachedOnly ? [['Cached input $/M', formatPriceRange(cachedRange)] as [string, string]] : []),
          ]),
        ]} />
        {servingOffer && <TeeCard tee={servingOffer} seller={servingOffer.peerId} name={offerName(servingOffer)} expected={!pinned} />}
        {refusedPin && <p className="gc-fineprint">{offerName(refusedPin)} has no offer at the level {levelAsked}: requests pinned to it are refused.</p>}
        {!refusedPin && leftOut && <p className="gc-fineprint">Automatic routing leaves out {offerName(pinned!)}: {candidateOf(pinned!.peerId)?.reasons[0] ?? 'not eligible'}. Requests pinned to it {pinRefused(preview, pinned!.peerId) ? 'are' : 'may be'} refused.</p>}
        {optional && <p className="gc-fineprint">An available option, not a guarantee: your routing policy does not ask for {optional.label}.{freeBelowTier && ' No free offer has this level.'}</p>}
      </div>

      {previewListsSellers(preview) || previewLoading
        ? <SellerSelection preview={preview} loading={previewLoading} row={offerRow} latencyOf={latencyOf} pin={pin} />
        : (
          <PanelSection title={`Providers (${model.sellers})`}>
            {preview && !preview.modelAllowed && <p className="gc-fineprint">Your routing policy does not allow this model: requests for it are refused.</p>}
            {model.offers.length === 0 ? <p className="gc-fineprint">No provider offers this model right now.</p> : (
              <ul className="gc-panel-rows" aria-label="Providers offering this model">
                {[...sellerOffers].map(([peerId, offers]) => {
                  const [first] = offers
                  const extras = offerExtras(offers)
                  return <PanelRow key={peerId} selected={extras.selected}
                    title={<PageLink to={panelPath('providers', first.peerId)}>{offerName(first)}</PageLink>}
                    meta={<>{extras.meta}<ServiceHealthInfo health={first.health} /></>} badges={extras.badges} actions={extras.actions} />
                })}
              </ul>
            )}
          </PanelSection>
        )}

      <PanelSection title="API call"
        actions={model.offers.length > 0 && (
          <SelectField size="sm" aria-label="Route the call" value={route} onChange={setRoute}
            options={[{ value: '', label: 'Best provider (automatic)' }, ...callable.map((offer) => ({ value: routeOf(offer), label: pinsOf(offersFrom(offer.peerId)).length > 1 ? `${offerName(offer)} · ${serviceLabel(offer, offersFrom(offer.peerId))}` : offerName(offer) }))]} />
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
