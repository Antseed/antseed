import { componentMatchesAttributes, type UnitBillingComponentV1, type UnitBillingUnitV1 } from '@antseed/protocol/billing';
import { nativeVideoAttributes, nativeVideoFacts, referenceVideoAttributesPriceProblem, type NativeVideoFacts, type NativeVideoPricedOptions } from './native-video.js';
import { detectRequestServiceApiProtocol } from './detect.js';
import { extractSpeechRequestFacts, parseJsonObject } from './utils.js';
import { isAudioSpeechProtocol, type SerializedHttpRequest } from './types.js';

/** What the price of a speech or video request depends on beside its service, to read once however many sellers it is priced for. */
export type UnitPriceFacts = { characters: number } | { video: NativeVideoFacts };

/** The facts of a speech or video request, or null when it is neither or can't be read: then it can't be billed by any seller. */
export function unitPriceFacts(request: SerializedHttpRequest): UnitPriceFacts | null {
  try {
    const video = nativeVideoFacts(request);
    if (video) return { video };
    // Other requests can have a text `input` too, as Responses ones do.
    if (!isAudioSpeechProtocol(detectRequestServiceApiProtocol(request))) return null;
    const speech = extractSpeechRequestFacts(parseJsonObject(request.body));
    return speech && { characters: speech.characters };
  } catch {
    return null;
  }
}

/**
 * What a speech or video request costs in USD at a service's unit prices, matched as billing matches them. Null when
 * they don't cover it, such as a length or resolution without a price: a buyer then can't send it. Nor when a create
 * sends reference videos they have no price for, which the seller refuses. A video retrieve is free to send.
 */
export function unitRequestUsd(
  facts: UnitPriceFacts,
  service: string,
  components: readonly Pick<UnitBillingComponentV1, 'unit' | 'priceUsd' | 'match'>[],
  options?: NativeVideoPricedOptions,
): number | null {
  const video = 'video' in facts ? facts.video : null;
  if (video && video.action !== 'create') return 0;
  const units: Partial<Record<UnitBillingUnitV1, number>> = 'video' in facts
    ? { video_generations: 1, video_seconds: facts.video.duration ?? 0 }
    : { input_characters: facts.characters };
  const attributes = video ? nativeVideoAttributes(service, video, options) : { model: service };
  if (video && referenceVideoAttributesPriceProblem(attributes, components)) return null;
  const unmatched = new Set(components.map((component) => component.unit));
  let usd = 0;
  for (const component of components) {
    const count = units[component.unit];
    if (!count || !(component.priceUsd >= 0)) return null;
    if (!componentMatchesAttributes(component, attributes)) continue;
    unmatched.delete(component.unit);
    usd += count * component.priceUsd;
  }
  return unmatched.size === 0 ? usd : null;
}
