import assert from 'node:assert/strict'
import test from 'node:test'
import { SseStart } from './sse-start.js'

/** What `body` gives in chunks of `size` bytes: all before its event stream, and the stream from there on. */
function read(body: Buffer, size: number): { before: Buffer; events: string | null } {
  const start = new SseStart()
  const before: Uint8Array[] = []
  for (let at = 0; at < body.length; at += size) {
    const found = start.push(body.subarray(at, at + size))
    before.push(found.before)
    if (found.events) return { before: Buffer.concat(before), events: Buffer.concat([found.events, body.subarray(at + size)]).toString() }
  }
  const last = start.flush()
  return { before: Buffer.concat([...before, last.before]), events: last.events && Buffer.from(last.events).toString() }
}

const CHAT = 'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}'

test('an event stream starts at its first event of a completion, however the body is split', () => {
  for (const [before, events] of [
    ['', `${CHAT}\n\n`], ['', `${CHAT}\r\n\r\n`], ['', `${CHAT}\r\r`], ['', `${CHAT}\n`], ['', CHAT], ['', `\ufeff${CHAT}\n\n`],
    ['\n\n', `${CHAT}\n\n`], [': ping\n\n', `${CHAT}\n\n`], ['id: 1\r\n', `${CHAT}\r\n\r\n`], ['retry: 5\n{}\n', `${CHAT}\n\n`],
    ['', 'data:[DONE]\n\n'], ['', 'data: {"error":{"message":"refused"}}\n\n'], ['', 'data: {"choices":[],"usage":{}}\n\n'],
    ['', 'event: ping\ndata: {"type":"ping"}\n\n'], ['', 'data: {"type":"message_start","message":{}}\n\n'], ['', 'event: response.created\ndata: {"type":"response.created"}\n\n'],
    // Its name says what it is, or its data takes several lines.
    ['', 'event: content_block_delta\nid: 1\ndata: {"delta":{"text":"hi"}}\n\n'], ['', 'event: error\ndata: {"message":"refused"}\n\n'], ['', 'data: {"choices":\ndata: []}\n\n'],
    // Its name alone says that it failed, whatever type its data has; also beside fields that no client reads.
    ['', 'event: error\ndata: {"type":"invalid_request_error","message":"invalid input"}\n\n'], ['', 'event: error\nx-id: 12\ndata: {"message":"invalid input"}\n\n'],
    ['', 'event: error\r\nx-a-rather-long-field-name: 12\r\n: hi\r\ndata: {"message":"invalid input"}\r\n\r\n'],
    ['', 'event: error\ntrace.id: 12\ndata: {"message":"invalid input"}\n\n'], ['', `event: error\n${'x-'.repeat(60)}id: 12\ndata: {"message":"invalid input"}\n\n`],
    // Lines that end in CRLF.
    ['', 'event: error\r\ndata: {"error":{"type":"api_error","message":"busy"}}\r\n\r\n'], ['', 'event: content_block_delta\r\nid: 1\r\ndata: {"delta":{"text":"hi"}}\r\n\r\n'],
    ['', 'event: error\r\ndata: {"message":"refused"}\r\n\r\n'], ['', 'event: ping\r\ndata: {}\r\n\r\n'], ['', 'data: {"choices":\r\ndata: []}\r\n\r\n'],
    ['event: tomorrow\r\n\r\n', `event: x\r\n${CHAT}\r\n\r\n`], [': hi\r\n\r\n', 'event: ping\rdata: {}\r\r'],
    // With no blank line after it.
    ['', 'event: content_block_delta\ndata: {"delta":{"text":"hi"}}'], ['', 'event: error\r\ndata: {"message":"refused"}\r\n'], ['', 'data: {"choices":\ndata: []}'],
    ['', 'data: {"choices":\r\ndata: []}\r\nid: 1'],
    // What only looks like an event comes first.
    ['event: tomorrow\n\n', `${CHAT}\n\n`], ['data: {"a":1}\n\n', `event: x\n${CHAT}\n\n`], ['event: tomorrow\nat noon\n', `${CHAT}\n\n`], ['data:\n\ndat\nda\n', `${CHAT}\n\n`],
  ] as const) {
    const body = Buffer.from(before + events)
    for (const size of [1, 2, 7, body.length]) {
      const found = read(body, size)
      assert.equal(found.before.toString(), before, JSON.stringify(body.toString()))
      assert.equal(found.events, events)
    }
  }
})

test('a body with no event of a completion passes on byte for byte', () => {
  for (const body of [
    Buffer.from('{\r\n  "data": "event: x",\r\n  "choices": []\r\n}'), Buffer.from('plain text\r\nwith data: in it\n\nda'), Buffer.from('event'), Buffer.from('\n \n'),
    Buffer.from([0x49, 0x44, 0x33, 0xff, 0x00, 0x0a, 0xef, 0xbb, 0x80, 0x0d, 0xc3]),
    Buffer.from('summary\nevent: tomorrow\n'), Buffer.from('event: tomorrow\ndata: at noon\n\nevent: later\r\ndata: {"a":1}\r\n\r\ndata: ['), Buffer.from('data: 1\rdata: null\r\r'),
    Buffer.from('event: tomorrow\r\ndata: at noon\r\n\r\n'), Buffer.from('event: tomorrow\r\ndata: at noon'), Buffer.from('ff0d0a646174613a20fe0d0a0d0a00', 'hex'),
    Buffer.from('ff000a646174613a20fe0d0a', 'hex'), Buffer.from('event: error\nx-id: 12\ndata: at noon\n\n'), Buffer.from('event: error\nat noon: later\ndata: {"a":1}\n\n'), Buffer.from('data: {"choices":'), Buffer.from('event: message_stop\ndata: tomorrow\n\n'),
  ]) {
    for (const size of [1, 3, body.length]) {
      const found = read(body, size)
      assert.deepEqual(found.before, body)
      assert.equal(found.events, null)
    }
  }
})

test('an event stream starts as soon as its first event says what it is, before the blank line after it', () => {
  for (const event of ['event: content_block_delta\ndata: {"delta":{"text":"hi"}}\n', 'event: error\r\ndata: {"message":"refused"}\r\n', 'data: {"choices":\ndata: []}\n', 'data: {"choices":\r\ndata: []}\r']) {
    const { before, events } = new SseStart().push(Buffer.from(event))
    assert.equal(before.length, 0)
    assert.equal(events && Buffer.from(events).toString(), event)
  }
})

test('an event with very many lines is read in time, and as a whole at the blank line after it', () => {
  const lines = 'data: 1,\n'.repeat(300_000)
  assert.equal(read(Buffer.from(`${lines}\n`), 65_536).events, null)
  const event = `data: {"choices":[\n${lines}data: 1]}\n\n`
  assert.equal(read(Buffer.from(event), 65_536).events, event)
  assert.equal(read(Buffer.from(event.trimEnd()), 65_536).events, event.trimEnd())
})

test('only what may still be an event waits, up to a limit', () => {
  const passes = (text: string): string => Buffer.from(new SseStart().push(Buffer.from(text)).before).toString()
  assert.equal(passes('{"id":'), '{"id":')
  assert.equal(passes('text\nda'), 'text\n')
  assert.equal(passes('text\nevent: tomorrow\n'), 'text\n')
  assert.equal(passes('event: tomorrow\nat noon\nmore'), 'event: tomorrow\nat noon\nmore')
  const start = new SseStart()
  const half = Buffer.from(`data: ${'x'.repeat(3 * 1024 * 1024)}`)
  assert.equal(start.push(half).before.length, 0)
  assert.equal(start.push(half).before.length, 2 * half.length)
  assert.equal(start.skippedEvent, true)
  // What follows it in the same event passes too, and an event after its blank line is found again.
  const more = `more\n${CHAT}\nmore`
  assert.equal(Buffer.from(start.push(Buffer.from(more)).before).toString(), more)
  const rest = start.push(Buffer.from(`\n\n${CHAT}\n\n`))
  assert.equal(Buffer.from(rest.before).toString(), '\n\n')
  assert.equal(rest.events && Buffer.from(rest.events).toString(), `${CHAT}\n\n`)
})

test('after an event that is too long to keep, a stream is found at the next one, however the body is split', () => {
  const long = `data: {"choices":[{"index":0,"delta":{"content":"${'x'.repeat(4 * 1024 * 1024 + 65_536)}"}}]}`
  for (const lineBreak of ['\n', '\r\n', '\r']) {
    const before = `${long}${lineBreak}${lineBreak}`
    const events = `${CHAT}${lineBreak}${lineBreak}`
    for (const size of [65_536, 65_537, long.length]) {
      const found = read(Buffer.from(before + events), size)
      assert.equal(found.before.toString() === before, true, `${JSON.stringify(lineBreak)}, ${size}`)
      assert.equal(found.events, events)
    }
    // The end of its line comes in the same chunk: it is the first event itself.
    const whole = read(Buffer.from(before + events), before.length)
    assert.equal(whole.before.length, 0)
    assert.equal(whole.events === before + events, true)
    // A chunk ends at each place within the line breaks.
    for (let cut = long.length; cut <= before.length; cut += 1) {
      const start = new SseStart()
      const body = Buffer.from(before + events)
      const pieces = [body.subarray(0, long.length - 1), body.subarray(long.length - 1, cut), body.subarray(cut)].filter((piece) => piece.length > 0).map((piece) => start.push(piece))
      assert.equal(Buffer.concat(pieces.map((piece) => piece.before)).toString() === before, true, `${JSON.stringify(lineBreak)}, ${cut}`)
      assert.equal(Buffer.from(pieces.at(-1)?.events ?? '').toString(), events)
    }
  }
  // Apps stop reading at a `[DONE]` of any length, so the stream is found there.
  for (const done of [`data: [DONE]${' '.repeat(5 * 1024 * 1024)}`, `id: 1\ndata: ${' '.repeat(5 * 1024 * 1024)}[DONE]`, `event: x\r\ndata:\r\ndata: [DONE]\r\ndata: ${'x'.repeat(5 * 1024 * 1024)}`]) {
    const from = done.startsWith('id') ? 6 : 0
    for (const size of [65_536, 65_537]) {
      const found = read(Buffer.from(`${done}\n\n${CHAT}\n\n`), size)
      assert.equal(found.before.length, from)
      assert.equal(found.events === `${done.slice(from)}\n\n${CHAT}\n\n`, true)
    }
  }
  // Blanks with no `[DONE]` after them pass on unchanged, also when there are too many to keep.
  for (const blanks of [5, 17]) {
    const body = Buffer.from(`data: ${' '.repeat(blanks * 1024 * 1024)}tomorrow\r\n\r\nand then`)
    const found = read(body, 65_536)
    assert.equal(found.before.equals(body), true)
    assert.equal(found.events, null)
  }
  const text = Buffer.from(`event: ${'x'.repeat(5 * 1024 * 1024)}\n\nevent: tomorrow\n\n`)
  const passed = read(text, 65_536)
  assert.equal(passed.before.equals(text), true)
  assert.equal(passed.events, null)
})
