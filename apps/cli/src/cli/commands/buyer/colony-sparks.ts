import { readFileSync } from 'node:fs'
import { parseSealedSparkReferences, type SealedSparkReference } from '@antseed/node'
import { SEALED_SPARK_BOOTS } from '@antseed/sealed-boots'

/**
 * The node options for the sealed Sparks this buyer trusts: the published boot records, then those its
 * config names. A file that can't be read or isn't a list of them stops the start.
 */
export function colonyPoolSparkOptions(buyer: { colonyPoolSealedSparksFile?: string }): { colonyPoolSealedSparks: SealedSparkReference[] } {
  const path = buyer.colonyPoolSealedSparksFile
  const configured = path === undefined ? [] : parseSealedSparkReferences(readFileSync(path, 'utf-8'), 'buyer.colonyPoolSealedSparksFile')
  return { colonyPoolSealedSparks: [...SEALED_SPARK_BOOTS, ...configured] }
}
