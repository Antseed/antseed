/** Helpers for reading a buyer's video create (fal-style fields) in the video provider plugins. */

/** The first of `fields` that holds a non-empty string, such as a frame image sent under one of several names. */
export function firstVideoField(input: Record<string, unknown>, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = input[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** A create's `duration` in whole seconds: fal models take a number, `"5"` or `"5s"`. Undefined when it is missing or not a positive whole number. */
export function videoDurationSeconds(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value.trim().replace(/s$/, '')) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
