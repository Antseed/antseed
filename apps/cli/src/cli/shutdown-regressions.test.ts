import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'
import { Command } from 'commander'
import { registerSellerStartCommand, resolveShutdownDrainTimeoutMs } from './commands/seller/start.js'

const SHUTDOWN_DIST = new URL('../../dist/cli/shutdown.js', import.meta.url).href

function parseSellerStart(envVal: string | undefined, args: string[] = []): number {
  const key = 'ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS'
  const prev = process.env[key]
  try {
    if (envVal === undefined) delete process.env[key]
    else process.env[key] = envVal
    const seller = new Command('seller')
    seller.exitOverride()
    registerSellerStartCommand(seller)
    const start = seller.commands.find((c) => c.name() === 'start')!
    start.exitOverride()
    start.configureOutput({ writeOut: () => {}, writeErr: () => {} })
    start.parseOptions(args)
    return resolveShutdownDrainTimeoutMs(start.opts()['shutdownDrainTimeoutMs'] as number | undefined, process.env[key])
  } finally {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
}

describe('seller shutdown CLI regressions', () => {
  it('rejects out-of-range ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS and non-decimal flag literals consistently', () => {
    assert.throws(() => parseSellerStart('2147483648', []))
    assert.throws(() => parseSellerStart(undefined, ['--shutdown-drain-timeout-ms', '0x10']))
  })

  it('ends the start command with an error, before anything else, when the environment sets no valid wait', async (t) => {
    const key = 'ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS'
    const prev = process.env[key]
    process.env[key] = '0s'
    const errors: string[] = []
    t.mock.method(console, 'error', (line: string) => { errors.push(line) })
    t.mock.method(process, 'exit', (code: number) => { throw new Error(`exit ${code}`) })
    try {
      const seller = new Command('seller')
      registerSellerStartCommand(seller)
      await assert.rejects(seller.parseAsync(['start'], { from: 'user' }), /exit 1/)
    } finally {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
    assert.equal(errors.length, 1)
    assert.match(errors[0]!, /ANTSEED_SHUTDOWN_DRAIN_TIMEOUT_MS: Must be a whole number/)
  })

  it('still exits 130 on repeated SIGINT when onInterruptAgain throws', async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { setupShutdownHandler } = await import(${JSON.stringify(SHUTDOWN_DIST)})
      setInterval(() => {}, 1000)
      setupShutdownHandler(async () => {
        console.log('STARTED')
        await new Promise((r) => setTimeout(r, 2000))
      }, { onInterruptAgain: () => { throw new Error('interrupt error') } })
      console.log('READY')
    `], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const waitFor = (s: string) => new Promise<void>((resolve) => {
      const check = () => { if (out.includes(s)) resolve() }
      child.stdout.on('data', (d) => { out += d; check() })
      child.stderr.on('data', (d) => { out += d; check() })
      check()
    })
    const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
    await waitFor('READY')
    child.kill('SIGINT')
    await waitFor('STARTED')
    setTimeout(() => { try { child.kill('SIGINT') } catch {} }, 1150)
    const code = await exited
    assert.equal(code, 130)
  })
})
