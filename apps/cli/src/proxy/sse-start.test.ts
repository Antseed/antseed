import assert from 'node:assert/strict'
import test from 'node:test'
import { SseStart } from './sse-start.js'

/** What `body` gives in chunks of `size` bytes: all before its event stream, and the first piece of that. */
function read(body: Buffer, size: number): { before: Buffer; events: string | null } {
  const start = new SseStart()
  const before: Uint8Array[] = []
  for (let at = 0; at < body.length; at += size) {
    const found = start.push(body.subarray(at, at + size))
    before.push(found.before)
    if (found.events) return { before: Buffer.concat(before), events: Buffer.concat([found.events, body.subarray(at + size)]).toString() }
  }
  return { before: Buffer.concat([...before, start.flush()]), events: null }
}

test('an event stream starts at its first line with a data or event field, however the body is split', () => {
  const events = 'data: {"a":1}\n\n'
  for (const [before, rest] of [
    ['', events], ['', `event: x\n${events}`], ['', 'data:[DONE]\n\n'], ['', `\ufeff${events}`],
    ['\n\n', events], [': ping\n\n', events], ['id: 1\r\n', events], ['\r', events], ['dat\nda', '\ndata: x\n\n'], ['retry: 5\n{}\n', events],
  ] as const) {
    const body = Buffer.from(before + rest)
    for (const size of [1, 2, 7, body.length]) {
      const found = read(body, size)
      assert.equal(found.before.toString() + found.events, body.toString(), JSON.stringify(body.toString()))
      assert.match(found.events ?? '', /^\ufeff?(?:data|event):/)
    }
  }
})

test('a body that is no event stream passes on byte for byte', () => {
  for (const body of [
    Buffer.from('{\r\n  "data": "event: x",\r\n  "choices": []\r\n}'), Buffer.from('plain text\r\nwith data: in it\n\nda'), Buffer.from('event'), Buffer.from('\n \n'),
    Buffer.from([0x49, 0x44, 0x33, 0xff, 0x00, 0x0a, 0xef, 0xbb, 0x80, 0x0d, 0xc3]),
  ]) {
    for (const size of [1, 3, body.length]) {
      const found = read(body, size)
      assert.deepEqual(found.before, body)
      assert.equal(found.events, null)
    }
  }
  // Only the start of a line that may become a field waits.
  assert.equal(Buffer.from(new SseStart().push(Buffer.from('{"id":')).before).toString(), '{"id":')
  assert.equal(Buffer.from(new SseStart().push(Buffer.from('text\nda')).before).toString(), 'text\n')
})
