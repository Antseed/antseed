import assert from 'node:assert/strict'
import type * as http from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { readBody } from './request-http.js'

test('a body is whole again however short its chunks are, which do not pile up', async (t) => {
  const body = Buffer.from(Array.from({ length: 3000 }, (_, index) => index))
  const inChunksOf = (length: number) => Object.assign(Readable.from(Array.from({ length: Math.ceil(body.length / length) }, (_, index) => body.subarray(index * length, (index + 1) * length))), { headers: {} }) as unknown as http.IncomingMessage
  const { mock } = t.mock.method(Buffer, 'concat')
  for (const length of [1, 2000]) {
    assert.deepEqual(await readBody(inChunksOf(length), 3000), body)
    assert.equal(await readBody(inChunksOf(length), 2999), null)
  }
  assert.ok(mock.calls.every(({ arguments: [chunks] }) => chunks.length <= 1024))
})
