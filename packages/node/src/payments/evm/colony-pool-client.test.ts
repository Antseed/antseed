import { describe, expect, it } from 'vitest';
import { epochBatches, MAX_EPOCHS_PER_CLAIM } from './colony-pool-client.js';

describe('epochBatches', () => {
  it('splits epochs into batches of the pool’s MAX_EPOCHS_PER_CLAIM, in order', () => {
    const epochs = Array.from({ length: MAX_EPOCHS_PER_CLAIM + 3 }, (_, epoch) => epoch);
    expect(epochBatches(epochs).map((batch) => batch.length)).toEqual([MAX_EPOCHS_PER_CLAIM, 3]);
    expect(epochBatches(epochs).flat()).toEqual(epochs);
    expect(epochBatches([])).toEqual([]);
  });
});
