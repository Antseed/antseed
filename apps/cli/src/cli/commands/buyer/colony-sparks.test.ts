import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { parseSealedSparkReferences, type NodeConfig } from '@antseed/node'
import { SEALED_SPARK_BOOTS } from '@antseed/sealed-boots'
import { colonyPoolSparkOptions } from './colony-sparks.js'

describe('the sealed Sparks a CLI buyer trusts', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'colony-sparks-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const named = (content: string) => {
    const path = join(dir, 'sparks.json')
    writeFileSync(path, content)
    return { colonyPoolSealedSparksFile: path }
  }

  it('hands the node the published boot records without any setting', () => {
    assert.ok(SEALED_SPARK_BOOTS.length > 0)
    assert.deepEqual(colonyPoolSparkOptions({}), { colonyPoolSealedSparks: [...SEALED_SPARK_BOOTS] })
    // The node's own parser takes what is published, and the buyer's policy names its chips.
    assert.deepEqual(parseSealedSparkReferences(JSON.stringify(SEALED_SPARK_BOOTS), 'published'), SEALED_SPARK_BOOTS)
  })

  it('lets an SDK buyer pass the published list to the node as it is', () => {
    // Checked by the compiler: the published list is read-only.
    const config: Pick<NodeConfig, 'colonyPoolSealedSparks'> = { colonyPoolSealedSparks: SEALED_SPARK_BOOTS }
    assert.equal(config.colonyPoolSealedSparks, SEALED_SPARK_BOOTS)
  })

  it('adds the file\'s references to the published ones', () => {
    const reference = { chips: ['ab'.repeat(32)], bootPcrs: {}, files: [], dataPaths: [] }
    assert.deepEqual(colonyPoolSparkOptions(named(JSON.stringify([reference]))), { colonyPoolSealedSparks: [...SEALED_SPARK_BOOTS, reference] })
  })

  it('refuses a reference that names no chip, and a file that is not there', () => {
    assert.throws(() => colonyPoolSparkOptions(named(JSON.stringify([{ bootPcrs: {}, files: [], dataPaths: [] }]))), /must be a JSON list/)
    assert.throws(() => colonyPoolSparkOptions({ colonyPoolSealedSparksFile: join(dir, 'missing.json') }), /ENOENT/)
  })
})
