import type { ProviderRequestRefusal, SerializedHttpRequest } from '@antseed/node';
import { nativeVideoAttributes, nativeVideoFacts } from '@antseed/api-adapter';
import { aspectRatioOf, audioOf } from './translate.js';

/** A unit price as the create checks read it: what it costs and the options it applies to. */
interface PriceComponent {
  priceUsd: number;
  match?: Partial<Record<string, string>>;
}

/**
 * The options a create must name where its price depends on them: left out, the plugin or Runware picks them (the model's
 * resolution, a 16:9 size, Kling's sound), and that choice would match no price. Each with its billing match key, the
 * create field that names it, and the concrete value the create names, read as the task is built (`auto` names no size).
 */
const PRICED_OPTIONS = [
  { key: 'resolution', field: 'resolution', label: 'resolution', named: (body: Record<string, unknown>) => typeof body.resolution === 'string' ? body.resolution : undefined },
  { key: 'aspect_ratio', field: 'aspect_ratio', label: 'aspect ratio', named: aspectRatioOf },
  { key: 'audio', field: 'generate_audio', label: 'audio', named: audioOf },
] as const;

/** A service's pricing as the create checks read it, worked out once from its components. */
export interface CreatePricing {
  /** The matches of the reference-video prices above zero: Runware always bills a reference video's seconds. */
  paidReference: readonly Partial<Record<string, string>>[];
  /** The matches of the components that price by one of the options a create must name. */
  optionMatches: readonly Partial<Record<string, string>>[];
}

export function createPricing(components: readonly PriceComponent[]): CreatePricing {
  return {
    paidReference: components.filter(component => component.match?.reference_video === 'true' && component.priceUsd > 0).map(component => component.match ?? {}),
    optionMatches: components.map(component => component.match ?? {}).filter(match => PRICED_OPTIONS.some(option => match[option.key] !== undefined)),
  };
}

/**
 * Why a create can't go upstream at the service's price, or null. Runware bills reference videos, edits and extensions
 * on the input's seconds too, so they need a `reference_video: "true"` price. An option the price depends on must be
 * named: one does where a component prices by it and fits everything else billing reads from the create, its model
 * included (a ratio priced only at 4k is no concern at 720p). A create naming `auto` is billed as `auto`, so it is served
 * where such a component prices `auto` itself.
 */
export function createPriceProblem(pricing: CreatePricing, request: SerializedHttpRequest, service: string, body: Record<string, unknown>): ProviderRequestRefusal | null {
  // What billing reads from the create, worked out once for both checks.
  let billed: Partial<Record<string, string>>;
  try {
    const facts = nativeVideoFacts(request, body);
    if (!facts) return null;
    billed = nativeVideoAttributes(service, facts, undefined);
  } catch (err) {
    // A field billing can't read (an audio choice that isn't true or false, say) would be refused at payment anyway.
    return { statusCode: 422, code: 'invalid_video_request', message: err instanceof Error ? err.message : String(err) };
  }
  // As billing matches a price: every option it names applies to the create (a surcharge for 720p doesn't cover 480p).
  if (billed.reference_video === 'true' && !pricing.paidReference.some(match => Object.entries(match).every(([key, value]) => billed[key] === value))) {
    return { statusCode: 400, code: 'unsupported_video_input', message: 'This service does not take reference videos at these options' };
  }
  for (const option of PRICED_OPTIONS) {
    if (option.named(body) !== undefined) continue;
    const deciding = pricing.optionMatches.filter(match => match[option.key] !== undefined
      && Object.entries(match).every(([key, value]) => key === option.key || billed[key] === undefined || billed[key] === value));
    if (deciding.length > 0 && !deciding.some(match => match[option.key] === billed[option.key])) {
      return { statusCode: 422, code: 'invalid_video_request', message: `${option.field} is required: this service is priced by ${option.label}` };
    }
  }
  return null;
}
