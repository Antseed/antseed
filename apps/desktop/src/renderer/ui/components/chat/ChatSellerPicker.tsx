import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, ShuffleIcon } from '@hugeicons/core-free-icons';
import type { ChatRouteCandidate, ChatRoutePreview, GatewayPrivacyMode } from '../../../types/bridge';
import { findChatModel, formatPriceRange, freeSellersOf, isFreeOffer, offerPriceLabel, retailSavingsPct, sellerImagePriceLabel } from '../../../modules/chat/models';
import { normalizeSellerId, splitPinnedModel } from '../../../../shared/pinned-model.js';
import { useDropdownDismiss } from '../../hooks/useDropdownDismiss';
import { usePrivacySwitch } from '../../../modules/app/vpr-resources';
import { selectHasFunds } from '../../../core/balance';
import { shallowEqual, useUiSelector } from '../../hooks/useUiSelector';
import styles from './ChatModelDropdown.module.scss';
import { useCatalogStale, usePrivacyMode } from '../../hooks/usePrivacyMode';
import { teeGapFromPreview, type TeeGap } from '../../../modules/chat/tee-guidance';
import { TeeCard, TeeTag, teeUpstreamText } from './TeeTag';
import { TeeGuidance } from './TeeGuidance';

type ChatSellerPickerProps = {
  onOpenChange?: (open: boolean) => void;
  /** The chat's model, `peer@model` when a seller is pinned. */
  modelId: string;
  /** The model makes images, also when the list has no entry for it to say so. */
  imageModel?: boolean;
  /** The seller that answered the open chat last: Auto asks for it again while the policy allows it. */
  lastSellerId?: string | null;
  disabled: boolean;
  /** Pins a seller, or null for Auto. */
  onChange: (peerId: string | null) => void;
  menuMaxHeight?: number;
  /** Narrow spots: the trigger says "Auto" without naming Auto's current pick. */
  compact?: boolean;
  /**
   * `container`: the menu spans the nearest positioned ancestor (Home's
   * message box) instead of hanging off the trigger.
   */
  menuAnchor?: 'trigger' | 'container';
  /** `above`: the menu opens upward, for a picker below the message box. */
  menuPlacement?: 'below' | 'above';
  /** Told when no seller of the model, or not the pinned one, meets the TEE mode that is on (null once one does), so the page can say so too. */
  onTeeGap?: (gap: TeeGap | null) => void;
  onSwitchToSealed?: () => void;
  onBrowseTeeModels?: () => void;
};

function shortId(peerId: string): string {
  return `${peerId.slice(0, 6)}…${peerId.slice(-4)}`;
}

function sellerName(candidate: { peerId: string; name: string | null }): string {
  return candidate.name ?? shortId(candidate.peerId);
}

/** A stable colour per seller, so the same seller always looks the same. Hues 30–329: red reads as an error. */
function sellerColor(peerId: string): string {
  let hash = 0;
  for (const char of peerId) hash = (hash * 31 + char.charCodeAt(0)) % 300;
  return `hsl(${hash + 30} 55% 50%)`;
}

function stats(candidate: ChatRouteCandidate): string {
  return [
    candidate.successRate !== null ? `${Math.round(candidate.successRate * 100)}% success` : null,
    candidate.firstTokenMs !== null ? `${(candidate.firstTokenMs / 1000).toFixed(1)}s first token` : null,
    candidate.tokensPerSecond !== null ? `${Math.round(candidate.tokensPerSecond)} tok/s` : null,
  ].filter(Boolean).join(' · ');
}

/**
 * The seller Auto is expected to use, by the rules a send follows: the one that answered the chat last
 * (`streaming-run.ts` asks for it again, and the buyer grants that to a healthy seller the policy allows,
 * unless the policy routes the model itself), else the policy's first.
 *
 * `modelRoute`: the policy has a route for the model, also when no seller on it is here to show for it.
 * `freeSellerIds`: for a user without funds, the sellers the catalog lists as free to everyone; null
 * with funds. The buyer then falls through to its first free seller in the policy's order. A seller
 * is expected only when the preview prices it at $0 too; null when none is known to be free.
 * `unpricedSellerIds`: the ones the buyer counts as free but the catalog doesn't (`ChatModel`). Where one
 * of them would answer, no seller is expected: naming the next would be wrong.
 */
export function expectedAutoSeller(
  candidates: readonly ChatRouteCandidate[],
  { lastSellerId, freeSellerIds, unpricedSellerIds = [], modelRoute = false }: { lastSellerId?: string | null | undefined; freeSellerIds: readonly string[] | null; unpricedSellerIds?: readonly string[] | undefined; modelRoute?: boolean | undefined },
): ChatRouteCandidate | null {
  const eligible = candidates.filter((candidate) => candidate.eligible);
  const listedIn = (ids: readonly string[], candidate: ChatRouteCandidate) => ids.includes(normalizeSellerId(candidate.peerId));
  const usable = freeSellerIds
    ? eligible.filter((candidate) => isFreeOffer(candidate) && (listedIn(freeSellerIds, candidate) || listedIn(unpricedSellerIds, candidate)))
    : eligible;
  const last = lastSellerId
    ? usable.find((candidate) => normalizeSellerId(candidate.peerId) === normalizeSellerId(lastSellerId))
    : undefined;
  const pick = last && !modelRoute && !last.failing && !last.coolingDown && !eligible.some((candidate) => candidate.routeChain)
    ? last
    : usable[0];
  return pick && (!freeSellerIds || listedIn(freeSellerIds, pick)) ? pick : null;
}

/** The line under Auto. */
export function autoSummary(
  preview: ChatRoutePreview | null,
  autoPick: ChatRouteCandidate | null,
  lastSellerId: string | null | undefined,
): string {
  if (!autoPick) {
    return preview && !preview.candidates.some((candidate) => candidate.eligible)
      ? 'No seller passes your routing policy for this model right now.'
      : 'Your gateway\'s routing policy picks the seller.';
  }
  if (lastSellerId && normalizeSellerId(autoPick.peerId) === normalizeSellerId(lastSellerId)) {
    return `Stays with ${sellerName(autoPick)}, which answered last, while your routing policy allows it`;
  }
  const sortLabel = preview?.sort ? SORT_LABELS[preview.sort] ?? preview.sort : null;
  return `Your gateway's routing policy picks${sortLabel ? ` the ${sortLabel}` : ''} — now ${sellerName(autoPick)}`;
}

const SORT_LABELS: Record<string, string> = {
  'expected-cost': 'lowest expected cost of a good answer',
  price: 'cheapest seller',
  balanced: 'best mix of price, trust and speed',
  trust: 'most trusted seller',
  speed: 'fastest seller',
  latency: 'fastest first token',
};

/**
 * Which seller serves the chat's model: Auto (the gateway's routing policy
 * picks, as for any app using the key) or one seller pinned. Only sellers the
 * key's policy allows can be pinned — the route preview says which, and the
 * gateway refuses any other pin.
 */
export function ChatSellerPicker({ modelId, imageModel = false, lastSellerId, disabled, onChange, onOpenChange, menuMaxHeight, compact = false, menuAnchor = 'trigger', menuPlacement = 'below', onTeeGap, onSwitchToSealed, onBrowseTeeModels }: ChatSellerPickerProps) {
  const { modelId: listedId, peerId: pinnedPeerId } = splitPinnedModel(modelId);
  const [open, setOpen] = useState(false);
  useEffect(() => onOpenChange?.(open), [open, onOpenChange]);
  const [preview, setPreview] = useState<ChatRoutePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const requestRef = useRef(0);
  // The privacy mode changes the key's routing policy, so which sellers pass it.
  const privacyMode = usePrivacyMode();
  const hasFunds = useUiSelector(selectHasFunds);
  // What sellers charge under another mode, and which are free, says nothing about this one's.
  const catalogStale = useCatalogStale();

  // One lookup for the pricing fields; field-level comparison keeps re-renders to real changes.
  // An image model charges per image (its token prices read $0); the retail reference price gives each seller's saving.
  const { modelLabel, isImage, freeSellerId, freeSellerIds, unpricedSellerIds, stakersOnlyFreeIds, imagePrices, referencePrice } = useUiSelector((state) => {
    const model = findChatModel(state.chatModels, listedId);
    const priced = catalogStale ? undefined : model;
    return {
      modelLabel: model?.label ?? listedId,
      isImage: imageModel || model?.type === 'image',
      freeSellerId: priced?.freeSellerId ?? null,
      freeSellerIds: priced?.freeSellerIds,
      unpricedSellerIds: priced?.unpricedSellerIds,
      stakersOnlyFreeIds: priced?.stakersOnlyFreeSellerIds,
      imagePrices: priced?.imageUsdBySeller,
      referencePrice: priced?.referencePrice,
    };
  }, shallowEqual);
  const freeSellers = freeSellersOf({ freeSellerId, freeSellerIds });
  const priceTag = (offer: ChatRouteCandidate) => {
    // An image seller without a price per image charges by the token, whatever the model's others do; $0 tokens alone don't make it free.
    const label = isImage
      ? sellerImagePriceLabel(imagePrices, offer.peerId, {
        free: freeSellers,
        stakersOnly: stakersOnlyFreeIds ?? [],
      }) ?? (isFreeOffer(offer) ? null : formatPriceRange(offer))
      : offerPriceLabel(offer, stakersOnlyFreeIds?.includes(offer.peerId) ?? false);
    if (label === 'Free') return <span className={`${styles.tag} ${styles.tagFree}`}>Free</span>;
    if (label === 'Free for stakers') return <span className={styles.tag}>{label}</span>;
    const saving = isImage ? null : sellerSaving(offer, referencePrice);
    return saving ? <>{label}<span className={styles.itemSaving} title="Cheaper than the retail reference price, input and output together">{saving}</span></> : label;
  };

  const load = useCallback((force = false) => {
    if (!listedId) return;
    const request = ++requestRef.current;
    setLoading(true);
    void (window.antseedDesktop?.chatRoutePreview?.(listedId, { force }) ?? Promise.resolve({ ok: false, error: 'Unavailable' }))
      .then((result) => {
        if (request !== requestRef.current) return;
        if (result.ok && result.data) {
          setPreview(result.data);
          setError(null);
        } else {
          setError(result.error ?? 'Could not load the sellers for this model.');
        }
      })
      .catch((err: unknown) => {
        if (request === requestRef.current) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (request === requestRef.current) setLoading(false);
      });
  }, [listedId]);

  // The trigger names Auto's current pick, so the preview loads with the model. Mid-switch it could
  // only show the old policy's sellers: none are shown until the read after the switch is in.
  const { switching: privacySwitching } = usePrivacySwitch();
  const loadedFor = useRef<GatewayPrivacyMode | null>(privacySwitching ? null : privacyMode);
  useEffect(() => {
    requestRef.current += 1;
    setPreview(null);
    setError(null);
    const changed = loadedFor.current !== privacyMode;
    loadedFor.current = privacySwitching ? null : privacyMode;
    if (!privacySwitching) load(changed);
  }, [load, privacyMode, privacySwitching]);

  // A preview read mid-switch, or one a refresh failed to replace, says nothing about the mode on now.
  const teeGap = useMemo(
    () => (privacySwitching || error ? null : teeGapFromPreview(preview, privacyMode, pinnedPeerId)),
    [error, pinnedPeerId, preview, privacyMode, privacySwitching],
  );
  useEffect(() => {
    onTeeGap?.(teeGap);
    return () => onTeeGap?.(null);
  }, [onTeeGap, teeGap]);

  useDropdownDismiss(ref, open, setOpen);

  if (!listedId) return null;

  const candidates = preview?.candidates ?? [];
  const eligible = candidates.filter((candidate) => candidate.eligible);
  const excluded = candidates.filter((candidate) => !candidate.eligible);
  const autoPick = expectedAutoSeller(candidates, {
    lastSellerId,
    freeSellerIds: hasFunds ? null : freeSellers,
    unpricedSellerIds,
    modelRoute: preview?.modelRoute,
  });
  const pinned = pinnedPeerId ? candidates.find((candidate) => candidate.peerId === pinnedPeerId) ?? null : null;
  const pinnedExcluded = pinned !== null && !pinned.eligible;
  const inUse = pinnedPeerId ? pinned : autoPick;

  const triggerText = pinnedPeerId
    ? pinned ? sellerName(pinned) : shortId(pinnedPeerId)
    : autoPick && !compact ? `Auto · ${sellerName(autoPick)}` : 'Auto';

  function pick(peerId: string | null): void {
    setOpen(false);
    if (peerId !== pinnedPeerId) onChange(peerId);
  }

  return (
    <div className={`${styles.modelDropdown}${menuAnchor === 'container' ? ` ${styles.anchorContainer}` : ''}`} ref={ref}>
      <button
        type="button"
        className={`${styles.modelDropdownTrigger} ${styles.sellerTrigger}`}
        disabled={disabled}
        onClick={() => {
          if (!open && !privacySwitching) load();
          setOpen((value) => !value);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={pinnedPeerId
          ? 'Pinned: every turn goes to this seller'
          : `Auto: your gateway's routing policy picks the seller${autoPick ? ` (expected: ${sellerName(autoPick)})` : ''}`}
      >
        {pinnedPeerId
          ? <span className={styles.sellerDot} style={{ background: sellerColor(pinnedPeerId) }} aria-hidden="true" />
          : <HugeiconsIcon icon={ShuffleIcon} size={14} strokeWidth={1.8} />}
        <span className={`${styles.modelDropdownLabel} ${styles.sellerLabel}`}>{triggerText}</span>
        {pinnedExcluded && <span className={styles.sellerWarnDot} aria-label="Not allowed by your routing policy" />}
        <HugeiconsIcon icon={ArrowDown01Icon} size={14} strokeWidth={1.5} />
      </button>
      {open && (
        <div
          className={`${styles.modelDropdownMenu} ${styles.sellerMenu}${menuAnchor === 'container' ? ` ${styles.menuFullWidth}` : ''}${menuPlacement === 'above' ? ` ${styles.menuAbove}` : ''}`}
          role="listbox"
          style={menuMaxHeight ? { maxHeight: menuMaxHeight } : undefined}
        >
          {error && (
            <div className={styles.modelDropdownStatus} role="alert">
              {error}
              <button type="button" className={styles.modelDropdownRetry} onClick={() => load(true)}>Retry</button>
            </div>
          )}
          {!error && !preview && (loading || privacySwitching) && <div className={styles.modelDropdownStatus}>Loading sellers…</div>}
          {preview && !preview.modelAllowed && (
            <div className={styles.modelDropdownStatus}>Your gateway&apos;s routing policy does not allow this model.</div>
          )}

          {preview?.modelAllowed !== false && (
            <button
              type="button"
              className={`${styles.modelDropdownItem}${!pinnedPeerId ? ` ${styles.active}` : ''}`}
              role="option"
              aria-selected={!pinnedPeerId}
              onClick={() => pick(null)}
            >
              <span className={styles.itemTopRow}>
                <span className={styles.itemNameGroup}>
                  <HugeiconsIcon icon={ShuffleIcon} size={14} strokeWidth={1.8} />
                  <span className={styles.itemName}>Auto</span>
                  <span className={styles.tag}>Recommended</span>
                </span>
                {autoPick && (
                  <span className={styles.itemPrice}>
                    {priceTag(autoPick)}
                  </span>
                )}
              </span>
              <span className={styles.itemMeta}>
                {autoSummary(preview, autoPick, lastSellerId)}
              </span>
            </button>
          )}

          {teeGap && (
            <TeeGuidance
              gap={teeGap}
              model={modelLabel}
              {...(onSwitchToSealed ? { onSwitchToSealed: () => { setOpen(false); onSwitchToSealed(); } } : {})}
              {...(onBrowseTeeModels ? { onBrowse: () => { setOpen(false); onBrowseTeeModels(); } } : {})}
            />
          )}
          {inUse?.eligible && <TeeCard key={inUse.peerId} seller={inUse} name={sellerName(inUse)} expected={!pinnedPeerId} />}

          {eligible.length > 0 && <div className={styles.modelDropdownSection}>Pin a seller · {eligible.length} allowed</div>}
          {eligible.map((candidate) => {
            const active = candidate.peerId === pinnedPeerId;
            // After a failed refresh the list may predate a policy change, so
            // its sellers stay visible but can't be pinned until Retry works.
            // Auto stays available to clear a pin.
            const stale = error !== null;
            return (
              <button
                key={candidate.peerId}
                type="button"
                className={`${styles.modelDropdownItem}${active ? ` ${styles.active}` : ''}${stale ? ` ${styles.itemDisabled}` : ''}`}
                role="option"
                aria-selected={active}
                aria-disabled={stale || undefined}
                disabled={stale}
                onClick={() => pick(candidate.peerId)}
                title={stale ? 'Retry to pin a seller from the current list' : candidate.reasons.join(', ')}
              >
                <SellerHeading candidate={candidate} price={priceTag(candidate)} showFailing />
                <span className={styles.itemMeta}>
                  {stats(candidate) || 'No traffic history yet'}
                  {candidate.trustScore !== null && <span>trust {Math.round(candidate.trustScore)}</span>}
                  {teeUpstreamText(candidate) && <span>{teeUpstreamText(candidate)}</span>}
                </span>
              </button>
            );
          })}

          {excluded.length > 0 && <div className={styles.modelDropdownSection}>Not allowed by your routing policy · {excluded.length}</div>}
          {excluded.map((candidate) => (
            <div key={candidate.peerId} className={`${styles.modelDropdownItem} ${styles.itemDisabled}`} aria-disabled="true">
              <SellerHeading candidate={candidate} price={priceTag(candidate)} />
              <span className={styles.itemMeta}>{candidate.reasons[0] ?? 'Excluded by your routing policy'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A seller's saving against the model's retail reference price, as the old AI
 * VPN showed it: "save 38%", on input and output together. Null unless cheaper.
 */
export function sellerSaving(
  offer: Pick<ChatRouteCandidate, 'inputUsdPerMillion' | 'outputUsdPerMillion'>,
  referencePrice: { inputUsdPerMillion: number | null; outputUsdPerMillion: number | null } | undefined,
): string | null {
  const pct = retailSavingsPct({ inputUsdPerMillion: offer.inputUsdPerMillion, outputUsdPerMillion: offer.outputUsdPerMillion, referencePrice, free: false });
  return pct === null ? null : `save ${pct}%`;
}

/** A seller row's dot, name and price, shared by the sellers that can serve and those the policy leaves out. */
function SellerHeading({ candidate, price, showFailing = false }: { candidate: ChatRouteCandidate; price: ReactNode; showFailing?: boolean }) {
  return (
    <span className={styles.itemTopRow}>
      <span className={styles.itemNameGroup}>
        <span className={styles.sellerDot} style={{ background: sellerColor(candidate.peerId) }} aria-hidden="true" />
        <span className={styles.itemName}>{sellerName(candidate)}</span>
        <TeeTag tier={candidate.teeTier} />
        {showFailing && candidate.failing && <span className={styles.tag}>Failing</span>}
      </span>
      <span className={styles.itemPrice}>{price}</span>
    </span>
  );
}
