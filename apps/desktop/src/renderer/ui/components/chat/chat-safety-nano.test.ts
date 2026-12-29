import assert from 'node:assert/strict';
import { test } from 'vitest';
import { findSensitiveChatArtifacts } from './chat-safety';

// Made up: the checksum is wrong.
const BODY = `3${'a1b4c5d6e7'.repeat(6).slice(1)}`;

const found = (text: string) => findSensitiveChatArtifacts(text).map((artifact) => artifact.value);

test('the account in a Nano address is found', () => {
  for (const text of [
    `Pay nano_${BODY} today`,
    `Pay xrb_${BODY}.`,
    `Pay nano-${BODY}`,
    `nano:nano_${BODY}?amount=1`,
    `https://x.example/account/nano_${BODY}`,
    `Pay nano_${BODY.slice(0, 9)}\u200B${BODY.slice(9)}`,
  ]) assert.deepEqual(found(text), [BODY], text);
  assert.deepEqual(found(`NANO_${BODY.toUpperCase()}`), [BODY.toUpperCase()]);
});

test('other text with nano_ in it is left alone', () => {
  for (const text of [
    'nano_seconds and xrb_total',
    `nano_${BODY.slice(1)}`, // too short
    `nano_${BODY}a`, // too long
    `nano_4${BODY.slice(1)}`, // an account starts with 1 or 3
    ...['0', '2', 'l', 'v'].map((char) => `nano_${BODY.slice(1)}${char}`), // not in Nano's alphabet
    ...['0', '2', 'l', 'v'].map((char) => `nano_3${char}${BODY.slice(2)}`),
  ]) assert.deepEqual(found(text), [], text);
});
