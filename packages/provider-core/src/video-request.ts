/** Helpers for the video provider plugins: their shared config checks and reading a buyer's video create (fal-style fields). */
import { MAX_SERVICE_NAME_LENGTH } from '@antseed/node';
import { parseCsv } from './config-utils.js';

/**
 * A video provider's upstream base URL: the configured one (or `fallback`), without a trailing slash.
 * `key` names the setting in the error for anything but an HTTP(S) URL without credentials, query or fragment.
 */
export function videoProviderBaseUrl(value: string | undefined, fallback: string, key: string): string {
  const baseUrl = (value?.trim() || fallback).replace(/\/+$/, '');
  const url = new URL(baseUrl);
  // A bare `?` or `#` leaves `search` and `hash` empty, but a path appended to the URL would land after it.
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(baseUrl)) {
    throw new Error(`${key} must be an HTTP(S) URL without credentials, query, or fragment`);
  }
  return baseUrl;
}

/** Whether an upstream URL is safe to send a seller key and buyer media to: https, or plain http only to this machine. */
export function isSecureUpstreamUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
  } catch {
    return false;
  }
}

/**
 * Whether `value` is a base URL a video provider can start on (`videoProviderBaseUrl`) and safely send its key and buyer
 * media to (`isSecureUpstreamUrl`).
 */
export function isSecureVideoBaseUrl(value: string): boolean {
  try {
    return isSecureUpstreamUrl(videoProviderBaseUrl(value, '', 'base URL'));
  } catch {
    return false;
  }
}

/** A video provider's services (`ANTSEED_ALLOWED_SERVICES`): at least one, each at most `MAX_SERVICE_NAME_LENGTH` characters. */
export function videoProviderServices(value: string | undefined): string[] {
  const services = parseCsv(value);
  if (services.length === 0) throw new Error('ANTSEED_ALLOWED_SERVICES is required');
  const tooLong = services.find(service => service.length > MAX_SERVICE_NAME_LENGTH);
  if (tooLong) throw new Error(`Service ID is longer than ${MAX_SERVICE_NAME_LENGTH} characters: ${tooLong}`);
  return services;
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
