import { describe, expect, it } from 'vitest'
import { epochBatches, MAX_EPOCHS_PER_CLAIM } from './index'

describe('epochBatches', () => {
  it('splits epochs into claim-sized batches, in order', () => {
    const epochs = Array.from({ length: MAX_EPOCHS_PER_CLAIM * 2 + 1 }, (_, epoch) => epoch)
    const batches = epochBatches(epochs)
    expect(batches.map((batch) => batch.length)).toEqual([MAX_EPOCHS_PER_CLAIM, MAX_EPOCHS_PER_CLAIM, 1])
    expect(batches.flat()).toEqual(epochs)
  })

  it('has no batch for no epochs', () => {
    expect(epochBatches([])).toEqual([])
  })
})
