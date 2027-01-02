import assert from 'node:assert/strict'
import test from 'node:test'
import type { ServiceApiProtocol } from '@antseed/api-adapter'
import { StreamEndHold } from './stream-end-hold.js'

const CHAT = 'openai-chat-completions'
const MESSAGES = 'anthropic-messages'
const RESPONSES = 'openai-responses'
const text = 'data: {"choices":[{"index":0,"delta":{"content":"caf\u00e9"},"finish_reason":null}]}\n\n'

/** What passes of `body`, cut into pieces of `size` bytes, before the stream has ended, and what was held. */
function run(api: ServiceApiProtocol | null, body: Uint8Array, size: number) {
  const hold = new StreamEndHold(api)
  const passed: Uint8Array[] = []
  for (let i = 0; i < body.length; i += size) passed.push(hold.push(body.subarray(i, i + size)))
  return { passed: Buffer.concat(passed), held: Buffer.from(hold.release()) }
}

test('holds the last frame of the client\'s API and all after it, byte for byte, however the stream is cut', () => {
  const cases: Array<[label: string, api: ServiceApiProtocol | null, passes: string, held: string]> = [
    ['Chat', CHAT, text, 'data: [DONE]\n\n'],
    ['Chat, no space and padding', CHAT, text, 'data:  [DONE] \n\n'],
    ['Chat, no blank line after it', CHAT, text, 'data: [DONE]'],
    ['Chat, more text after it', CHAT, text, `data: [DONE]\n\n${text}data: [DONE]\n\n`],
    ['completions', 'openai-completions', text, 'data: [DONE]\n\n'],
    ['one object per line', CHAT, text.trimEnd() + '\n' + text.trimEnd() + '\n', 'data: [DONE]\n'],
    ['comments', CHAT, `: open\n${text}: keepalive\n\n`, 'data: [DONE]\n\n: late\n\n'],
    ['Messages, by name', MESSAGES, 'event: ping\ndata: {"type":"ping"}\n\n', 'event: message_stop\ndata: {}\n\n'],
    ['Messages, by type', MESSAGES, 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n', 'data: {"type":"message_stop"}\n\n'],
    ['Messages, name after the data', MESSAGES, 'data: {}\n', 'event: message_stop\n\n'],
    ['Messages, [DONE] is not its last frame', MESSAGES, `data: [DONE]\n\n${text}`, 'event: message_stop\ndata: {"type":"message_stop"}\n\n'],
    ['Responses', RESPONSES, 'data: [DONE]\n\nevent: message_stop\ndata: {}\n\n', 'event: response.completed\ndata: {"type":"response.completed"}\n\ndata: [DONE]\n\n'],
    ['Responses, incomplete, over several lines', RESPONSES, 'data: {"type":"response.created"}\n\n', 'data: {\ndata: "type":"response.incomplete"\ndata: }\n\n'],
    ['Responses, a failure is no end to hold', RESPONSES, 'event: response.failed\ndata: {"type":"response.failed"}\n\n', ''],
    ['text that only mentions an end', RESPONSES, 'data: {"type":"response.output_text.delta","delta":"[DONE] message_stop response.completed"}\n\n', ''],
    ['Responses, its type with an escape', RESPONSES, 'data: {"type":"response.output_text.delta","delta":"\\u0063af\\u00e9"}\n\n', 'data: {"type":"response.\\u0063ompleted"}\n\n'],
    ['Responses, incomplete, its type all escapes', RESPONSES, text, `data: {"t\\u0079pe":"${[...'response.incomplete'].map((c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join('')}"}\n\n`],
    ['Messages, its type with an escape', MESSAGES, text, 'data: {"type":"message\\u005Fstop"}\n\n'],
    ['a byte order mark first', CHAT, '', '\ufeffdata: [DONE]\n\n'],
    ['a byte order mark first, Messages', MESSAGES, '', '\ufeffevent: message_stop\ndata: {}\n\n'],
    ['a byte order mark before a comment and text', CHAT, `\ufeff: open\n${text}`, 'data: [DONE]\n\n'],
    ['only the first of two byte order marks is skipped, and none later', CHAT, '\ufeff\ufeffdata: [DONE]\n\n\ufeffdata: [DONE]\n\n', 'data: [DONE]\n\n'],
    ['another API', null, 'event: image_generation.partial_image\ndata: {"b64_json":"AAAA"}\n\n', 'data: [DONE]\n\n'],
  ]
  for (const [label, api, passes, held] of cases) {
    for (const eol of ['\n', '\r\n', '\r']) {
      const [expectedPass, expectedHeld] = [passes, held].map((part) => Buffer.from(part.replaceAll('\n', eol)))
      for (const size of [1, 2, 7, 1 << 20]) {
        const got = run(api, Buffer.concat([expectedPass!, expectedHeld!]), size)
        assert.equal(got.passed.toString(), expectedPass!.toString(), `${label}, ${JSON.stringify(eol)}, ${size}`)
        assert.equal(got.held.toString(), expectedHeld!.toString(), `${label}, ${JSON.stringify(eol)}, ${size}`)
      }
    }
  }
})

test('passes an event on as soon as it is whole, also bytes that are no text', () => {
  const hold = new StreamEndHold(CHAT)
  assert.equal(Buffer.from(hold.push(Buffer.from(text + text.slice(0, 20)))).toString(), text)
  assert.equal(Buffer.from(hold.push(Buffer.from(text.slice(20)))).toString(), text)
  assert.equal(Buffer.from(hold.push(Buffer.from(': keepalive\n'))).toString(), ': keepalive\n')
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x0a])
  assert.deepEqual(Buffer.from(hold.push(binary)), binary)
})

test('forgets what it held when the stream failed', () => {
  const hold = new StreamEndHold(CHAT)
  assert.equal(hold.push(Buffer.from('data: [DONE]\n\ndata: {"half')).length, 0)
  hold.drop()
  const error = 'data: {"error":{"message":"The seller did not finish the answer"}}\n\n'
  assert.equal(Buffer.from(hold.push(Buffer.from(error))).toString(), error)
  assert.equal(hold.release().length, 0)
})

test('holds no more than its limit, then passes nothing until it is told of the failure', () => {
  const limit = 16 * 1024 * 1024
  const error = 'event: response.failed\ndata: {"type":"response.failed"}\n\n'
  const end = 'data: {"type":"response.completed"}\n\n'
  for (const [label, start, more] of [
    ['a tail after the last frame', end, `${text}${' '.repeat(65_536)}\n\n`],
    ['one line with no end', 'data: ', 'x'.repeat(65_536)],
    ['an event with no end', 'data: {\n', 'data: x\n'.repeat(8_192)],
  ] as const) {
    const hold = new StreamEndHold(RESPONSES)
    const kept = () => (hold as unknown as { held: string }).held.length
    assert.equal(hold.push(Buffer.from(text + start)).length, text.length + 1, label)
    const chunk = Buffer.from(more)
    for (let sent = start.length; sent + chunk.length <= limit; sent += chunk.length) {
      assert.equal(hold.push(chunk).length, 0)
      assert.equal(hold.overflowed, false, label)
    }
    for (let i = 0; i < 3; i += 1) {
      assert.equal(hold.push(chunk).length, 0)
      assert.equal(hold.overflowed, true, label)
      assert.equal(kept(), 0, label)
    }
    assert.equal(hold.push(Buffer.from('\n\n')).length, 0)
    hold.drop()
    assert.equal(Buffer.from(hold.push(Buffer.from(error))).toString(), error)
    assert.equal(hold.release().length, 0)
  }
  // What passes at once does not count, whatever its size.
  const hold = new StreamEndHold(RESPONSES)
  const large = Buffer.from(`data: ${'x'.repeat(limit)}\n\n`)
  assert.equal(hold.push(large).length, large.length)
  assert.equal(hold.overflowed, false)
})

test('reads an event of any number of lines without keeping or parsing them all', (t) => {
  const parse = t.mock.method(JSON, 'parse')
  for (const line of ['a\n', 'data: x\n', 'data: {\n', 'data: {x}\n']) {
    const body = Buffer.from(line.repeat(200_000))
    const hold = new StreamEndHold(CHAT)
    const before = parse.mock.callCount()
    for (let i = 0; i < body.length; i += 64 * 1024) hold.push(body.subarray(i, i + 64 * 1024))
    const parsed = parse.mock.callCount() - before
    assert.ok(parsed <= (line === 'data: {x}\n' ? 1_024 : 0), `${JSON.stringify(line)}: parsed ${parsed} lines`)
    const kept = (hold as unknown as { event: string[] }).event.length
    assert.ok(kept <= 1_024, `${JSON.stringify(line)}: kept ${kept} lines`)
    // The blank line ends it: all of it passes, and the next event is read as any other.
    assert.ok(Buffer.concat([hold.push(Buffer.from('\n')), hold.push(Buffer.from(text))]).equals(Buffer.concat([body, Buffer.from(`\n${text}`)])))
    assert.equal(hold.push(Buffer.from('data: [DONE]\n\n')).length, 0)
  }
})

test('holds the last frame of its API also as a large event, or after or in one of many lines', () => {
  const many = 'data: x\n'.repeat(3_000)
  const pretty = (type: string) => `${JSON.stringify({ response: { output: Array.from({ length: 3_000 }, (_, id) => ({ id })) }, type }, null, 1).replace(/^/gm, 'data: ')}\n\n`
  const large = (type: string) => `data: ${JSON.stringify({ type, response: { output: 'x'.repeat(1 << 20) } })}\n\n`
  const cases: Array<[label: string, api: ServiceApiProtocol, passes: string, held: string]> = [
    ['completed, large', RESPONSES, '', large('response.completed')],
    ['incomplete, large, with its name', RESPONSES, '', `event: response.incomplete\n${large('response.incomplete')}`],
    ['completed, in many lines', RESPONSES, '', pretty('response.completed')],
    ['incomplete, in many lines', RESPONSES, '', pretty('response.incomplete')],
    ['another event in many lines', RESPONSES, pretty('response.output_item.done'), ''],
    ['[DONE] after an event of many lines', CHAT, `${many}\n`, 'data: [DONE]\n\n'],
    ['[DONE] in an event of many lines', CHAT, '', `${many}data: [DONE]\n\n`],
    ['message_stop after an event of many lines', MESSAGES, `${many}\n`, 'event: message_stop\ndata: {"type":"message_stop"}\n\n'],
    ['message_stop as the name of an event of many lines', MESSAGES, '', `${many}event: message_stop\n\n`],
  ]
  for (const [label, api, passes, held] of cases) {
    for (const size of [1_000, 1 << 22]) {
      const got = run(api, Buffer.from(passes + held + text), size)
      assert.ok(got.passed.equals(Buffer.from(held ? passes : passes + text)), `${label}, ${size}: passed ${got.passed.length}`)
      assert.ok(got.held.equals(Buffer.from(held ? held + text : '')), `${label}, ${size}: held ${got.held.length}`)
    }
  }
})
