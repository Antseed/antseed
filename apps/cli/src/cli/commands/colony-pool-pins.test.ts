import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const CLI_INDEX = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js')

test('with colony pool pins, every command that would use a buyer on a port refuses to run', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'antseed-pins-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const config = join(home, 'config.json')
  await writeFile(config, JSON.stringify({ buyer: { colonyPoolPins: { ['ab'.repeat(20)]: { keys: [] } } } }))

  for (const args of [
    ['gateway', 'start'],
    ['gateway', 'start', '--no-buyer'],
    ['tunnel', 'start'],
    ['tunnel', 'start', '--no-buyer'],
    ['system-proxy', 'start', '--peer', 'ab'.repeat(20)],
    ['claude'],
    ['codex', '--model', 'qwen'],
    ['opencode', '--model', 'qwen'],
    ['apps', 'connect', 'claude-code'],
    ['verifier', 'run'],
  ]) {
    const result = spawnSync(process.execPath, [CLI_INDEX, '--data-dir', home, '--config', config, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.notEqual(result.status, 0, args.join(' '))
    assert.match(`${result.stdout}${result.stderr}`, /can't run while buyer\.colonyPoolPins is set/, args.join(' '))
  }

  const connect = spawnSync(process.execPath, [CLI_INDEX, '--data-dir', home, '--config', config, 'apps', 'connect', 'claude-code', '--json'], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.notEqual(connect.status, 0)
  const report = JSON.parse(connect.stdout) as { ok: boolean; error: string }
  assert.equal(report.ok, false)
  assert.match(report.error, /colonyPoolPins/)
})
