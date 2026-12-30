import assert from 'node:assert/strict'
import test from 'node:test'
import { StreamEndHold } from './stream-end-hold.js'

const chatFrame = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const namedFrame = (event: { type: string } & Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`

test('a held stream passes its text on at once, and its end when released', () => {
  const answers = [
    ['openai-chat-completions', chatFrame({ content: 'half' }), `${chatFrame({}, 'stop')}data: {"choices":[],"usage":{"completion_tokens":1}}\n\ndata: [DONE]\n\n`],
    ['anthropic-messages', namedFrame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'half' } }), namedFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + namedFrame({ type: 'message_stop' })],
    ['openai-responses', namedFrame({ type: 'response.output_text.delta', delta: 'half' }), namedFrame({ type: 'response.completed', response: { status: 'completed', output: [] } })],
  ] as const
  for (const [protocol, half, end] of answers) {
    for (const lineBreak of ['\n', '\r\n', '\r']) {
      const body = (half + end).replaceAll('\n', lineBreak)
      for (const size of [1, 7, body.length]) {
        const label = `${protocol}, ${JSON.stringify(lineBreak)}, ${size} bytes at a time`
        const feed = () => {
          const hold = new StreamEndHold(protocol)
          let passed = ''
          for (let at = 0; at < body.length; at += size) passed += hold.push(Buffer.from(body.slice(at, at + size)))
          assert.equal(passed, half, label)
          return hold
        }
        assert.equal(feed().release(), end, label)
        const failed = feed()
        assert.match(failed.fail({ code: 'c', message: 'it failed' }), /it failed/, label)
        assert.equal(failed.release(), '', label)
      }
    }
  }
  const hold = new StreamEndHold('openai-chat-completions')
  const quoting = `${chatFrame({ content: 'data: [DONE]' })}: keepalive\n\n`
  assert.equal(hold.push(Buffer.from(`${quoting}data: {"cut`)), quoting)
  assert.equal(hold.release(), 'data: {"cut')
})

test('a held stream starts at the first event any client takes for the end', () => {
  const text = chatFrame({ content: 'x' })
  for (const [label, end] of [
    ['the second choice stops first', 'data: {"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":null},{"index":1,"delta":{},"finish_reason":"stop"}]}\n\n'],
    ['[DONE], whatever the protocol', 'data: [DONE]\n\n'],
    ['[DONE] on a line of its own', 'data: {"choices":[]}\ndata: [DONE]\n\n'],
    ['a stop on a line of its own', `${chatFrame({ content: 'x' }).trimEnd()}\n${chatFrame({}, 'stop')}`],
    ['the name of a last event whose data is broken', 'event: response.completed\ndata: {\n\n'],
  ] as const) {
    const hold = new StreamEndHold('openai-responses')
    assert.equal(hold.push(Buffer.from(text + end + text)), text, label)
    assert.equal(hold.release(), end + text, label)
  }
})

test('a held stream tells one failure and nothing after it', () => {
  const done = 'data: [DONE]\n\n'
  const completed = namedFrame({ type: 'response.completed', response: { status: 'completed' } })
  const failed = namedFrame({ type: 'response.failed', response: { status: 'failed' } })
  const named = 'event: error\ndata: {"type":"error","error":{"message":"upstream failed"}}\n\n'
  const late = { code: 'c', message: 'later' }
  for (const [label, protocol, body, passed] of [
    ['failed after [DONE]', 'openai-responses', done + failed, failed],
    ['failed after the last event', 'openai-responses', completed + failed, failed],
    ['failed, then completed', 'openai-responses', failed + completed, failed],
    ['failed twice', 'openai-responses', failed + failed, failed],
    ['an error, then [DONE]', 'openai-chat-completions', named + done, named],
    ['an error, then more text', 'openai-chat-completions', named + chatFrame({ content: 'x' }), named],
  ] as const) {
    const hold = new StreamEndHold(protocol)
    assert.equal(hold.push(Buffer.from(body)), passed, label)
    assert.equal(hold.fail(late), '', label)
    assert.equal(hold.release(), '', label)
  }
  // The SDK skips an unnamed Messages error, and a Chat one with no `error` in its data: the client gets one it reads.
  assert.match(new StreamEndHold('anthropic-messages').push(Buffer.from('data: {"error":{"message":"x"}}\n\n')), /^event: error\ndata: \{"type":"error","error":\{/)
  assert.match(new StreamEndHold('openai-chat-completions').push(Buffer.from('event: error\ndata: {"message":"x"}\n\n')), /^data: \{"error":\{/)
})

test('a held stream keeps a bounded part of it, and no comments after its end', () => {
  const kib64 = 64 * 1024
  const end = 'data: [DONE]\n\n'
  for (const lineEnd of ['\n\n', '\n', '']) {
    const hold = new StreamEndHold('openai-responses')
    let passed = hold.push(Buffer.from(end))
    for (let i = 0; i < 512; i += 1) passed += hold.push(Buffer.from(`${i === 0 || lineEnd ? ':' : ''}${'x'.repeat(kib64)}${lineEnd}`))
    assert.equal(passed, '')
    assert.ok(hold.release().length < end.length + 2 * kib64, JSON.stringify(lineEnd))
    assert.equal(hold.overflowed, false)
  }
  for (const [label, first, more] of [
    ['many events after the end', end, `data: {"usage":"${'x'.repeat(kib64)}"}\n\n`],
    ['one event after the end that never closes', `${end}data: `, 'x'.repeat(kib64)],
    ['one event that never closes', 'data: ', 'x'.repeat(kib64)],
  ] as const) {
    const hold = new StreamEndHold('openai-responses')
    let passed = hold.push(Buffer.from(first))
    for (let i = 0; i < 512; i += 1) passed += hold.push(Buffer.from(more))
    assert.equal(hold.overflowed, true, label)
    assert.equal(passed.split('event: error\n').length - 1, 1, label)
    assert.ok(passed.length < 1_000, label)
    assert.equal(hold.release(), '', label)
  }
})

test('a held stream replaces a failure its client cannot read, and keeps one it can', () => {
  const own = {
    'openai-chat-completions': /^data: \{"error":\{"message":"The seller did not finish the answer"[^\n]*\n\n$/,
    'anthropic-messages': /^event: error\ndata: \{"type":"error","error":\{"type":"api_error","message":"The seller did not finish the answer"[^\n]*\n\n$/,
    'openai-responses': /^event: error\ndata: \{"type":"error","code":"upstream_stream_interrupted"[^\n]*\n\n$/,
  } as const
  for (const protocol of Object.keys(own) as Array<keyof typeof own>) {
    // What a seller sends when its upstream breaks off is plain text.
    for (const data of ['Upstream request timed out after 120000ms', 'terminated', '', '"terminated"', '{"message":"x"}', '{"error":']) {
      const hold = new StreamEndHold(protocol)
      assert.match(hold.push(Buffer.from(`event: error\ndata: ${data}\n\n`)), own[protocol], `${protocol}: ${data}`)
      assert.equal(hold.fail({ code: 'c', message: 'later' }), '', 'told once')
    }
    const readable = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"upstream refused"}}\n\n'
    assert.equal(new StreamEndHold(protocol).push(Buffer.from(readable)), readable, protocol)
  }
})
