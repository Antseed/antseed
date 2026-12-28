import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import type { NostrEvent } from './nostr.js'

export interface FakeRelay {
  url: string
  /** What the relay serves. Tests change it to play a relay that lies. */
  events: unknown[]
  /** Filters of every read so far. */
  reads: Record<string, unknown>[][]
  /** Connections open right now. */
  connections(): number
  close(): Promise<void>
}

/**
 * A Nostr relay inside the test process, for the real WebSocket client. `silent` takes connections and never answers,
 * `refusing` turns posts and reads down, `filtering` applies `authors` and `limit` as a real relay does, `garbage`
 * answers with things that are no Nostr messages before the real answer.
 */
export async function startFakeRelay(mode: 'honest' | 'silent' | 'refusing' | 'filtering' | 'garbage' = 'honest'): Promise<FakeRelay> {
  const sockets = new Set<Duplex>()
  const relay: Pick<FakeRelay, 'events' | 'reads'> = { events: [], reads: [] }
  const answer = (message: unknown[], send: (text: string) => void) => {
    if (mode === 'silent') return
    if (mode === 'garbage') for (const text of ['not json', '{}', 'null', '["EVENT"]', '["OK"]', 'x'.repeat(200_000)]) send(text)
    const [type, first, ...filters] = message
    if (type === 'EVENT') {
      const event = first as NostrEvent
      if (mode !== 'refusing') relay.events.push(event)
      send(JSON.stringify(['OK', event.id, mode !== 'refusing', mode === 'refusing' ? 'blocked: no' : '']))
    } else if (type === 'REQ') {
      if (mode === 'refusing') return send(JSON.stringify(['CLOSED', first, 'auth-required: no']))
      relay.reads.push(filters as Record<string, unknown>[])
      const served = mode === 'filtering' ? filters.flatMap((filter) => matching(relay.events as NostrEvent[], filter as Filter)) : relay.events
      for (const event of served) send(JSON.stringify(['EVENT', first, event]))
      send(JSON.stringify(['EOSE', first]))
    }
  }
  const server = createServer()
  server.on('upgrade', (request, socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('end', () => socket.end())
    socket.on('close', () => sockets.delete(socket))
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let buffered = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (let frame = readFrame(buffered); frame; frame = readFrame(buffered)) {
        buffered = buffered.subarray(frame.size)
        if (frame.opcode === 8 && mode !== 'silent') socket.end(writeFrame(8, frame.payload))
        if (frame.opcode === 1) answer(JSON.parse(frame.payload.toString()) as unknown[], (text) => socket.write(writeFrame(1, Buffer.from(text))))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(relay, {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connections: () => sockets.size,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  })
}

interface Filter { authors?: string[]; limit?: number }

function matching(events: NostrEvent[], { authors, limit }: Filter): NostrEvent[] {
  return events.filter(({ pubkey }) => !authors || authors.includes(pubkey))
    .sort((left, right) => right.created_at - left.created_at).slice(0, limit)
}

/** The first whole client frame in `data` (always masked, and never split by the client), or null. */
function readFrame(data: Buffer): { opcode: number; payload: Buffer; size: number } | null {
  if (data.length < 2) return null
  let length = data[1]! & 0x7f
  let offset = 2
  if (length === 126) {
    if (data.length < 4) return null
    length = data.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (data.length < 10) return null
    length = Number(data.readBigUInt64BE(2))
    offset = 10
  }
  const size = offset + 4 + length
  if (data.length < size) return null
  const mask = data.subarray(offset, offset + 4)
  const payload = Buffer.from(data.subarray(offset + 4, size).map((byte, index) => byte ^ mask[index % 4]!))
  return { opcode: data[0]! & 0x0f, payload, size }
}

function writeFrame(opcode: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(10)
  header[0] = 0x80 | opcode
  if (payload.length < 126) {
    header[1] = payload.length
    return Buffer.concat([header.subarray(0, 2), payload])
  }
  header[1] = 127
  header.writeBigUInt64BE(BigInt(payload.length), 2)
  return Buffer.concat([header, payload])
}
