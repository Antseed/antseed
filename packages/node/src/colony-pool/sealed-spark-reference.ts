import type { PlatformReference } from './platform-attestation.js';

/** What a sealed DGX Spark must show: a good boot, and which TPM chips are Sparks. */
export interface SealedSparkReference extends PlatformReference {
  /**
   * The TPMs of the machines this reference is for: the SHA-256 of each one's
   * endorsement certificate (DER), lowercase hex (`platformChipId`). Without
   * it the quote of any TPM from the same maker, in any computer, would pass.
   */
  chips: readonly string[];
}

/**
 * A list of references someone configured, read from JSON; `source` names where
 * it came from in the error. Anything but such a list is refused whole.
 */
export function parseSealedSparkReferences(json: string, source: string): SealedSparkReference[] {
  const list: unknown = JSON.parse(json);
  const valid = (entry: unknown): boolean => {
    const { chips, bootPcrs, files, dataPaths } = (entry ?? {}) as Partial<SealedSparkReference>;
    return Array.isArray(chips) && chips.length > 0 && chips.every((chip) => typeof chip === 'string' && /^[0-9a-f]{64}$/.test(chip))
      && typeof bootPcrs === 'object' && bootPcrs !== null && Array.isArray(files) && Array.isArray(dataPaths);
  };
  if (!Array.isArray(list) || !list.every(valid)) {
    throw new Error(`${source} must be a JSON list of {chips, bootPcrs, files, dataPaths}, chips being SHA-256 endorsement certificate digests`);
  }
  return list as SealedSparkReference[];
}
