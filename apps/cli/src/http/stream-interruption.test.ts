import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import test from 'node:test'
import { abortResponseAfterWrites } from './stream-interruption.js'

test('a response is aborted also when its client has stopped reading', async () => {
  let started!: (res: ServerResponse) => void
  const response = new Promise<ServerResponse>((resolve) => { started = resolve })
  const server = createServer((_req, res) => started(res)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const client = connect((server.address() as AddressInfo).port, '127.0.0.1', () => client.write('GET / HTTP/1.1\r\nhost: localhost\r\n\r\n'))
  client.pause()
  client.on('error', () => {})
  try {
    const res = await response
    res.writeHead(200)
    // More than the buffers of both sockets hold.
    res.write(Buffer.alloc(32 * 1024 * 1024))
    const closed = once(res, 'close').then(() => 'closed')
    abortResponseAfterWrites(res, 50)
    const deadline = new Promise((resolve) => { setTimeout(resolve, 2_000, 'still open') })
    assert.equal(await Promise.race([closed, deadline]), 'closed')
  } finally {
    client.destroy()
    server.closeAllConnections()
    server.close()
  }
})
