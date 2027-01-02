import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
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

  it('configures none of its own without the setting', () => {
    assert.deepEqual(colonyPoolSparkOptions({}), {})
  })

  it('hands the node the file\'s references', () => {
    const reference = { chips: ['ab'.repeat(32)], bootPcrs: {}, files: [], dataPaths: [] }
    assert.deepEqual(colonyPoolSparkOptions(named(JSON.stringify([reference]))), { colonyPoolSealedSparks: [reference] })
  })

  it('refuses a reference that names no chip, and a file that is not there', () => {
    assert.throws(() => colonyPoolSparkOptions(named(JSON.stringify([{ bootPcrs: {}, files: [], dataPaths: [] }]))), /must be a JSON list/)
    assert.throws(() => colonyPoolSparkOptions({ colonyPoolSealedSparksFile: join(dir, 'missing.json') }), /ENOENT/)
  })
})
