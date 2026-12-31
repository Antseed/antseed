import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeKeyScope, readKeyScope } from './key-scope.js'

test('a key scope is the same for one key, and only read when made with the same secret', () => {
  const [secret, other] = ['a'.repeat(64), 'b'.repeat(64)]
  const value = encodeKeyScope(secret, 'key-1')
  const scope = readKeyScope(secret, value)
  assert.ok(scope)
  assert.equal(value.includes('key-1'), false, 'it does not say which key')
  assert.equal(readKeyScope(secret, encodeKeyScope(secret, 'key-1')), scope)
  assert.notEqual(readKeyScope(secret, encodeKeyScope(secret, 'key-2')), scope)
  const forged = [encodeKeyScope(other, 'key-1'), scope, `${scope}.`, `x${value}`, `${value}0`, `${value}.`, `${value}.extra`, `.${value}`, `key-1.${value.split('.')[1]}`, '.', '']
  for (const sent of forged) assert.equal(readKeyScope(secret, sent), null, sent)
})
