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
  for (const [label, end, broken = false, ahead = ''] of [
    ['a finish reason', chatFrame({}, 'stop')],
    ['[DONE], whatever the protocol', 'data: [DONE]\n\n'],
    ['[DONE] on a line of its own', 'data: {"choices":[]}\ndata: [DONE]\n\n', false, 'data: {"choices":[]}\n'],
    ['[DONE] with more after it, at which SDKs stop', 'data: [DONE]\ndata: garbage\n\n'],
    ['a stop on a line of its own', `${chatFrame({ content: 'x' }).trimEnd()}\n${chatFrame({}, 'stop')}`, false, `${chatFrame({ content: 'x' }).trimEnd()}\n`],
    ['the name of a last event whose data is broken', 'event: response.completed\ndata: {\n\n', true],
  ] as const) {
    const hold = new StreamEndHold('openai-responses', { failsOnBroken: false })
    // A line before it that is one object passes on by itself.
    assert.equal(hold.push(Buffer.from(text + end + text)), text + ahead, label)
    assert.equal(hold.release(), end.slice(ahead.length) + text, label)
    // The SDKs throw on data that is no JSON: such an event fails a stream whose client asked for the hold.
    const strict = new StreamEndHold('openai-responses')
    assert.equal(strict.push(Buffer.from(text + end + text)).startsWith(`${text}event: error\n`), broken, label)
    assert.equal(strict.broken, broken, label)
  }
})

test('a data line that is one object passes on or waits by itself, and what ends its event stays with it', () => {
  const line = (index: number, content: string, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index, delta: { content }, finish_reason: finish }] })}\n`
  for (const size of [1, 10_000]) {
    const push = (hold: StreamEndHold, text: string): string => {
      let out = ''
      for (let at = 0; at < text.length; at += size) out += hold.push(Buffer.from(text.slice(at, at + size)))
      return out
    }
    for (const tail of ['', 'id: 5\n', 'data: \n']) {
      const hold = new StreamEndHold('openai-chat-completions')
      const go = line(1, 'b') + tail + '\n'
      const stop = line(0, '', 'stop') + tail + '\n'
      assert.equal(push(hold, go + stop + go), go + go, JSON.stringify(tail))
      assert.equal(hold.release(), stop)
    }
    const lines = new StreamEndHold('openai-chat-completions', { failsOnBroken: false })
    assert.equal(push(lines, line(0, 'a') + line(1, 'b') + line(0, '', 'stop') + line(1, 'c')), line(0, 'a') + line(1, 'b') + line(1, 'c'))
    // The error is an event of its own.
    assert.match(lines.fail({ code: 'c', message: 'it failed' }), /^\ndata: \{"error":.*\}\n\n$/)
    // At the end of the stream, a client that asked for the hold gets whole events; for any other the lines stay as they are.
    const [a, b] = [line(0, 'a'), line(0, 'b', 'stop')]
    for (const [end, released] of [
      [b, `${b}\n`], [b.trimEnd(), `${b}\n`], [`${b}data: [DONE]\n`, `${b}\ndata: [DONE]`], [`${b}id: 5`, `${b}\nid: 5`],
    ] as const) {
      const last = new StreamEndHold('openai-chat-completions')
      assert.equal(push(last, a + end) + last.release(), `${a}\n${released}`, JSON.stringify(end))
      const plain = new StreamEndHold('openai-chat-completions', { failsOnBroken: false })
      assert.equal(push(plain, a + end) + plain.release(), a + end.replace('[DONE]\n', '[DONE]'), JSON.stringify(end))
    }
    const cut = new StreamEndHold('openai-chat-completions')
    assert.equal(push(cut, `${a}\ndata: {"cut`) + cut.release(), `${a}\ndata: {"cut`, 'no whole object')
    // A Messages event without a type may still get its name.
    const named = 'data: {}\nevent: message_stop\n\n'
    const messages = new StreamEndHold('anthropic-messages')
    assert.equal(push(messages, named), '')
    assert.equal(messages.release(), named)
    // An event over several lines is one event.
    const pretty = 'data: {"choices":[\ndata: {"index":0,"delta":{"content":"a"}}\ndata: ]}\n\n'
    assert.equal(push(new StreamEndHold('openai-chat-completions'), pretty), pretty)
  }
})

test('a chat answer with several choices goes on while the end of one is held', () => {
  const choice = (index: number, content: string, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index, delta: { content }, finish_reason: finish }] })}\n\n`
  const hold = new StreamEndHold('openai-chat-completions')
  const push = (text: string): string => hold.push(Buffer.from(text))
  assert.equal(push(choice(0, 'a') + choice(1, 'b')), choice(0, 'a') + choice(1, 'b'))
  assert.equal(push(choice(1, '', 'stop') + choice(0, 'c')), choice(0, 'c'))
  // More of the choice that ended, and all after the last end, waits.
  assert.equal(push(choice(1, 'late') + choice(0, 'd') + choice(0, '', 'stop') + 'data: [DONE]\n\n' + choice(2, 'e')), choice(0, 'd'))
  assert.equal(hold.release(), choice(1, '', 'stop') + choice(1, 'late') + choice(0, '', 'stop') + 'data: [DONE]\n\n' + choice(2, 'e'))
})

test('no choice of a chat answer changes its order when one event ends a choice and carries another on', () => {
  const chunk = (...choices: Array<[index: number | string, content: string, finish?: string]>) =>
    `data: ${JSON.stringify({ choices: choices.map(([index, content, finish = null]) => ({ index, delta: { content }, finish_reason: finish })) })}\n\n`
  const first = chunk([0, 'a'], [1, 'A'])
  const mixed = chunk([0, '', 'stop'], [1, 'B'])
  const rest = chunk([1, 'C']) + chunk([1, '', 'stop']) + 'data: [DONE]\n\n'
  for (const size of [1, 10_000]) {
    const push = (hold: StreamEndHold, text: string): string => {
      let out = ''
      for (let at = 0; at < text.length; at += size) out += hold.push(Buffer.from(text.slice(at, at + size)))
      return out
    }
    const whole = new StreamEndHold('openai-chat-completions')
    // A choice of which nothing is held goes on; once an event that waits has a part of it, so does all that follows.
    assert.equal(push(whole, first + mixed + chunk([2, 'x'])), first + chunk([2, 'x']))
    assert.equal(push(whole, chunk([1, 'C'], [2, 'y']) + chunk([2, 'z']) + rest), '')
    assert.equal(whole.release(), mixed + chunk([1, 'C'], [2, 'y']) + chunk([2, 'z']) + rest)
    const failed = new StreamEndHold('openai-chat-completions', { failsOnBroken: false, tellsFailures: false })
    assert.equal(push(failed, first + mixed + chunk([1, 'C'])), first)
    assert.equal(failed.fail({ code: 'c', message: 'it failed' }), '')
    // SDKs read `1` and `"1"` as the same choice.
    for (const [index, next] of [['1', 1], [1, '1']] as const) {
      const sameChoice = new StreamEndHold('openai-chat-completions')
      const heldPart = chunk([0, '', 'stop'], [index, 'B'])
      assert.equal(push(sameChoice, first + heldPart + chunk([next, 'C']) + chunk([2, 'x'])), first + chunk([2, 'x']))
      assert.equal(sameChoice.release(), heldPart + chunk([next, 'C']))
    }
  }
})

test('a hold that tells of no failure itself passes on only what the seller says of one', () => {
  const error = 'data: {"error":{"message":"refused"}}\n\n'
  const plain = 'event: error\ndata: terminated\n\n'
  for (const [frames, passed, told] of [[error, error, true], [plain, plain, false], ['data: [DONE]\n\n', '', false]] as const) {
    const hold = new StreamEndHold('openai-chat-completions', { failsOnBroken: false, tellsFailures: false })
    assert.equal(hold.push(Buffer.from(chatFrame({ content: 'x' }) + frames)), chatFrame({ content: 'x' }) + passed)
    assert.equal(hold.fail({ code: 'c', message: 'it failed' }), '')
    assert.deepEqual([hold.failed, hold.told, hold.release()], [true, told, ''])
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
    // An error with nothing in it says nothing to any client, whatever its name.
    for (const error of ['{}', '[]', 'null', '""', '" "', '{"message":""}', '{"message":null,"code":null}']) {
      for (const name of ['', 'event: error\n']) {
        assert.match(new StreamEndHold(protocol).push(Buffer.from(`${name}data: {"error":${error}}\n\n`)), own[protocol], `${protocol}: ${name}${error}`)
      }
    }
    for (const data of ['{"type":"error"}', '{"type":"error","message":""}', '{"type":"response.failed"}', '{"type":"response.failed","response":{}}']) {
      assert.match(new StreamEndHold(protocol).push(Buffer.from(`data: ${data}\n\n`)), own[protocol], `${protocol}: ${data}`)
    }
    // Clients take a 0 for no error.
    assert.match(new StreamEndHold(protocol).push(Buffer.from('event: error\ndata: {"error":0}\n\n')), own[protocol], protocol)
    const code = 'event: error\ndata: {"error":{"code":0}}\n\n'
    assert.equal(new StreamEndHold(protocol).push(Buffer.from(code)), code, 'a number inside an error says something')
    // A seller may wrap its upstream's error.
    const nested = `event: error\ndata: {"type":"error","error":{"error":{"message":"upstream refused"}}}\n\n`
    assert.equal(new StreamEndHold(protocol).push(Buffer.from(nested)), nested)
    // The Messages SDK compares the whole name.
    const spaced = readable.replace('error\n', 'error \n')
    const passed = new StreamEndHold(protocol).push(Buffer.from(spaced))
    if (protocol === 'anthropic-messages') assert.match(passed, own[protocol])
    else assert.equal(passed, spaced)
    // `error` beside the answer is no failure when it is empty.
    const normal = 'data: {"error":null,"choices":[{"delta":{"content":"x"}}]}\n\n'
    assert.equal(new StreamEndHold(protocol).push(Buffer.from(normal)), normal)
  }
})

test('a held stream fails at an event whose JSON is cut, before the client gets it', () => {
  const text = chatFrame({ content: 'x' })
  for (const broken of ['data: {"cut', 'data: {"choices":[{"delta":{"content":"ha', 'event: content_block_delta\ndata: {"delta":{"text":"ha', 'data: not json']) {
    for (const lineBreak of ['\n', '\r\n', '\r']) {
      const hold = new StreamEndHold('openai-chat-completions')
      const out = hold.push(Buffer.from(`${text}${broken}\n\nevent: error\ndata: terminated\n\n${text}`.replaceAll('\n', lineBreak)))
      assert.equal(out, `${text}data: {"error":{"message":"The seller did not finish the answer","type":"upstream_stream_interrupted"}}\n\n`, broken)
      assert.equal(hold.release(), '')
    }
  }
  for (const fine of ['data: 1\n\n', 'data: null\n\n', 'event: ping\ndata:\n\n', ': comment\n\n']) {
    assert.equal(new StreamEndHold('openai-chat-completions').push(Buffer.from(fine)), fine)
  }
})

test('a held stream that ends in failure passes on a last event that says so itself', () => {
  const error = { code: 'c', message: 'it failed' }
  const refused = 'data: {"error":{"message":"refused"}}'
  for (const [label, rest, out] of [
    ['whole but for its blank line', refused, `${refused}\n\n`],
    ['with its line break', `${refused}\n`, `${refused}\n\n`],
    ['cut', refused.slice(0, -3), /^data: \{"error":\{"message":"it failed"/],
    ['no error', chatFrame({ content: 'x' }).trimEnd(), /^data: \{"error":\{"message":"it failed"/],
    ['nothing', '', /^data: \{"error":\{"message":"it failed"/],
  ] as const) {
    const hold = new StreamEndHold('openai-chat-completions')
    const last = hold.push(Buffer.from(rest)) + hold.failAtEnd(error)
    if (typeof out === 'string') assert.equal(last, out, label)
    else assert.match(last, out, label)
    assert.equal(hold.failAtEnd(error), '', 'told once')
  }
})

test('a held Messages stream passes on what its client skips, and is held at its own end only', () => {
  const ping = (data: string) => `event: ping\ndata: ${data}\n\n`
  const text = namedFrame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'half' } })
  const stop = namedFrame({ type: 'message_stop' })
  for (const skipped of [ping('still here'), ping('[DONE]'), ping('{"type":"message_stop"}'), ping('{"cut'), 'data: [DONE]\n\n']) {
    const hold = new StreamEndHold('anthropic-messages')
    assert.equal(hold.push(Buffer.from(skipped + text + stop + skipped)), skipped + text, skipped)
    assert.equal(hold.failed, false, skipped)
    assert.equal(hold.release(), stop + skipped, skipped)
  }
  // A failure in a ping is the seller's: the client, which skips it there, gets one it reads.
  assert.match(new StreamEndHold('anthropic-messages').push(Buffer.from(ping('{"type":"error","error":{"message":"x"}}') + text)), /^event: error\ndata: \{"type":"error"/)
  // Elsewhere `[DONE]` ends the stream, and an event named ping is read like any other.
  for (const protocol of ['openai-chat-completions', 'openai-responses'] as const) {
    assert.equal(new StreamEndHold(protocol).push(Buffer.from('data: [DONE]\n\n' + text)), '', protocol)
    const hold = new StreamEndHold(protocol)
    assert.match(hold.push(Buffer.from(ping('still here'))), /The seller did not finish the answer/, protocol)
  }
})

test('a comment passes on at once, and never splits an event, until something is held back', () => {
  const text = chatFrame({ content: 'x' })
  const end = 'data: [DONE]\n\n'
  const cut = 'data: {"choices":\n'
  for (const [label, body, passed, held] of [
    ['on its own', ': a\n', ': a\n', ''],
    ['with a blank line after it', `: a\n\n: b\n: c\n\n${text}`, `: a\n\n: b\n: c\n\n${text}`, ''],
    ['right before an event', `: a\n${text}`, `: a\n${text}`, ''],
    ['in an event', `${cut}: a\ndata: []}\n\n${text}`, `: a\n${cut}data: []}\n\n${text}`, ''],
    ['not complete', `${text}: a`, text, ': a'],
    ['in the last event', `${text}data: [DONE]\n: a\n\n`, `${text}: a\n`, end],
    ['after the end', `${text}${end}: a\n\n: b\n${text}`, text, end + text],
    ['before the end, with its blank line after it', `: a\n${end}\n: b\n\n`, ': a\n', end],
  ] as const) {
    for (const lineBreak of ['\n', '\r\n', '\r']) {
      const bytes = body.replaceAll('\n', lineBreak)
      for (const size of [1, bytes.length]) {
        const hold = new StreamEndHold('openai-chat-completions')
        let out = ''
        for (let at = 0; at < bytes.length; at += size) out += hold.push(Buffer.from(bytes.slice(at, at + size)))
        assert.equal(out, passed, `${label}, ${JSON.stringify(lineBreak)}, ${size}`)
        assert.equal(hold.release(), held, label)
      }
    }
  }
})
