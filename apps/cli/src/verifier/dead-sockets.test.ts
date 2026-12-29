import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Socket, type AddressInfo } from 'node:net'
import test from 'node:test'
import { closeDeadSockets } from './dead-sockets.js'

test('a connection that died while the computer slept fails its request, not the process', async (t) => {
  const server = createServer((_request, response) => { response.end('ok') }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const prototype = Socket.prototype as unknown as { setTypeOfService: (tos: number) => Socket }
  const original = prototype.setTypeOfService
  t.after(() => { prototype.setTypeOfService = original })
  let dead = true
  prototype.setTypeOfService = function (this: Socket) {
    if (dead) throw Object.assign(new Error('setTypeOfService EINVAL'), { code: 'EINVAL', syscall: 'setTypeOfService' })
    return this
  }
  closeDeadSockets()
  await assert.rejects(fetch(url), (error: Error) => (error.cause as { code?: string } | undefined)?.code === 'EINVAL')
  dead = false
  assert.equal(await (await fetch(url)).text(), 'ok')
})
