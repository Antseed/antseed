/** Helpers for the video provider plugins: their shared config checks and reading a buyer's video create (fal-style fields). */
import { isSecureUpstreamUrl, providerBaseUrl } from './config-utils.js';

/** The names the video plugins import (`providerBaseUrl`, `providerServices`). */
export { providerBaseUrl as videoProviderBaseUrl, providerServices as videoProviderServices } from './config-utils.js';

/**
 * Whether `value` is a base URL a video provider can start on (`providerBaseUrl`) and safely send its key and buyer
 * media to (`isSecureUpstreamUrl`).
 */
export function isSecureVideoBaseUrl(value: string): boolean {
  try {
    return isSecureUpstreamUrl(providerBaseUrl(value, '', 'base URL'));
  } catch {
    return false;
  }
}

/** The first of `fields` that holds a non-empty string, such as a frame image sent under one of several names. */
export function firstVideoField(input: Record<string, unknown>, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = input[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** The non-empty strings of a list field, such as reference image URLs; anything else in it is dropped. */
export function videoUrlList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((url): url is string => typeof url === 'string' && url.length > 0) : [];
}

/** fal's names for a create's first frame, in order of precedence, and its last frame. */
const FIRST_FRAME_FIELDS = ['start_image_url', 'image_url'] as const;
const LAST_FRAME_FIELDS = ['end_image_url'] as const;
/** Every field `videoFrames` reads a frame from. */
export const VIDEO_FRAME_FIELDS: readonly string[] = [...FIRST_FRAME_FIELDS, ...LAST_FRAME_FIELDS];

/** A create's first and last frame images, by fal's names. */
export function videoFrames(input: Record<string, unknown>): { first?: string; last?: string } {
  const first = firstVideoField(input, FIRST_FRAME_FIELDS);
  const last = firstVideoField(input, LAST_FRAME_FIELDS);
  return { ...(first ? { first } : {}), ...(last ? { last } : {}) };
}
