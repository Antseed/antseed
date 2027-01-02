import { describe, expect, it } from 'vitest';
import { SEALED_BOOTS, SEALED_SPARK_BOOTS } from './index.js';

describe('published boot records', () => {
  it('each says its kind, and the sealed Sparks\' are offered by themselves', () => {
    expect(SEALED_BOOTS.map((boot) => boot.kind)).toEqual(['sealed-spark']);
    expect(SEALED_SPARK_BOOTS).toEqual(SEALED_BOOTS.map((boot) => boot.reference));
  });

  it('each sealed Spark record names its chips and carries a whole record', () => {
    expect(SEALED_SPARK_BOOTS.length).toBeGreaterThan(0);
    for (const { chips, bootPcrs, files, dataPaths } of SEALED_SPARK_BOOTS) {
      expect(chips.length).toBeGreaterThan(0);
      for (const chip of chips) expect(chip).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(bootPcrs).length).toBeGreaterThan(0);
      expect(files.length).toBeGreaterThan(0);
      expect(files.every((entry) => entry.length === 3 && typeof entry[2] === 'boolean')).toBe(true);
      expect(Array.isArray(dataPaths)).toBe(true);
    }
  });
});
