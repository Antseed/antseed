import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'

const shutdown = new URL('./shutdown.js', import.meta.url).href

/** A process whose clean shutdown takes 2 s, sent each signal `at` ms after its shutdown begins (the first one starts it). */
async function run(options: string, signals: Array<{ signal: NodeJS.Signals; at: number }>): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { setupShutdownHandler } = await import(${JSON.stringify(shutdown)})
    setInterval(() => {}, 1_000)
    setupShutdownHandler(async () => {
      console.log('stopping')
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      console.log('clean')
    }, ${options})
    console.log('ready')
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const seen = (text: string) => new Promise<void>((resolve) => {
    const check = () => { if (output.includes(text)) resolve() }
    child.stdout.on('data', check)
    check()
  })
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve))
  await seen('ready')
  const [first, ...rest] = signals
  child.kill(first!.signal)
  await seen('stopping')
  for (const { signal, at } of rest) setTimeout(() => child.kill(signal), at)
  return { code: await exited, output }
}

const STOPS = `{ onInterruptAgain: () => console.log('stopped now') }`

describe('setupShutdownHandler', { concurrency: true }, () => {
  it('stops at once on a second Ctrl-C when the command allows it', async () => {
    const { code, output } = await run(STOPS, [{ signal: 'SIGINT', at: 0 }, { signal: 'SIGINT', at: 1_200 }])
    assert.equal(code, 130)
    assert.match(output, /stopped now/)
    assert.doesNotMatch(output, /clean/)
  })

  it('takes one Ctrl-C that arrives twice, as npm, npx and pnpm pass it on, for one', async () => {
    const { code, output } = await run(STOPS, [{ signal: 'SIGINT', at: 0 }, { signal: 'SIGINT', at: 0 }, { signal: 'SIGINT', at: 300 }])
    assert.equal(code, 0)
    assert.match(output, /clean/)
  })

  it('never cuts a shutdown short on SIGTERM', async () => {
    const { code, output } = await run(STOPS, [{ signal: 'SIGTERM', at: 0 }, { signal: 'SIGTERM', at: 1_200 }])
    assert.equal(code, 0)
    assert.match(output, /clean/)
  })

  it('ignores a second Ctrl-C for the commands that do not ask for it', async () => {
    const { code, output } = await run('{}', [{ signal: 'SIGINT', at: 0 }, { signal: 'SIGINT', at: 1_200 }])
    assert.equal(code, 0)
    assert.match(output, /clean/)
  })
})
