import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../../index.js', import.meta.url))

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** The status of a keyless request: 401 when its Host was accepted, 403 when not, null when nothing listens. */
function hostStatus(port: number, host: string): Promise<number | null> {
  return new Promise((resolve) => {
    get({ host: '127.0.0.1', port, path: '/v1/models', headers: { host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? null)
    }).on('error', () => resolve(null))
  })
}

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** Runs the built CLI with its own HOME and no buyer. */
function startCli(home: string, args: string[], env: Record<string, string> = {}): ChildProcess {
  return spawn(process.execPath, [CLI, '--data-dir', join(home, 'data'), '--config', join(home, 'config.json'), ...args, '--no-buyer', '--buyer-port', '1'], {
    stdio: 'ignore',
    env: { PATH: process.env['PATH'] ?? '', HOME: home, DO_NOT_TRACK: '1', ANTSEED_X402_FACILITATOR_URL: 'off', ...env },
  })
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGTERM')
  const force = setTimeout(() => child.kill('SIGKILL'), 10_000)
  await exited
  clearTimeout(force)
}

test('gateway start --public-url answers that hostname and no other', { skip: process.platform === 'win32' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'antseed-allowed-hosts-'))
  const port = await freePort()
  const child = startCli(home, ['gateway', 'start', '--port', String(port), '--public-url', 'https://gateway.example.com'])
  try {
    await until(async () => await hostStatus(port, 'localhost') === 401, 'the gateway')
    assert.equal(await hostStatus(port, 'gateway.example.com'), 401)
    assert.equal(await hostStatus(port, 'evil.example'), 403)
  } finally {
    await stop(child)
    rmSync(home, { recursive: true, force: true })
  }
})

test('tunnel start answers the hostname ngrok reports once it is known, and its configured one', { skip: process.platform === 'win32' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'antseed-allowed-hosts-'))
  const port = await freePort()
  const publish = join(home, 'publish')
  const ngrok = join(home, 'ngrok')
  // Stands in for ngrok: reports its URL once the file exists, and ends on its own if the test dies.
  writeFileSync(ngrok, `#!/bin/sh
i=0
while [ ! -f '${publish}' ] && [ $i -lt 120 ]; do i=$((i+1)); sleep 0.1; done
echo '{"msg":"started tunnel","url":"https://random.example.dev"}'
exec sleep 30
`, { mode: 0o755 })
  const child = startCli(home, ['tunnel', 'start', '--provider', 'ngrok', '--gateway-port', String(port)], {
    NGROK_AUTHTOKEN: 'test', ANTSEED_NGROK_BIN: ngrok, ANTSEED_GATEWAY_PUBLIC_URL: 'https://console.example.com',
  })
  try {
    await until(async () => await hostStatus(port, 'localhost') === 401, 'the gateway')
    assert.equal(await hostStatus(port, 'console.example.com'), 401)
    assert.equal(await hostStatus(port, 'random.example.dev'), 403)
    writeFileSync(publish, '')
    await until(() => existsSync(join(home, 'data', 'tunnel', 'tunnel.state.json')), 'the tunnel')
    assert.equal(await hostStatus(port, 'random.example.dev'), 401)
    assert.equal(await hostStatus(port, 'console.example.com'), 401)
    assert.equal(await hostStatus(port, 'evil.example'), 403)
  } finally {
    await stop(child)
    rmSync(home, { recursive: true, force: true })
  }
})
