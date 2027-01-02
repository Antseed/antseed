import { readFileSync } from 'node:fs'
import { parseSealedSparkReferences, type SealedSparkReference } from '@antseed/node'

/** The node options for the sealed Sparks this buyer's config names. A file that can't be read or isn't a list of them stops the start. */
export function colonyPoolSparkOptions(buyer: { colonyPoolSealedSparksFile?: string }): { colonyPoolSealedSparks?: SealedSparkReference[] } {
  const path = buyer.colonyPoolSealedSparksFile
  if (path === undefined) return {}
  return { colonyPoolSealedSparks: parseSealedSparkReferences(readFileSync(path, 'utf-8'), 'buyer.colonyPoolSealedSparksFile') }
}
