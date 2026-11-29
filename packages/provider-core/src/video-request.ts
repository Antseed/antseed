/** Helpers for reading a buyer's video create (fal-style fields) in the video provider plugins. */

/** The first of `fields` that holds a non-empty string, such as a frame image sent under one of several names. */
export function firstVideoField(input: Record<string, unknown>, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = input[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}
