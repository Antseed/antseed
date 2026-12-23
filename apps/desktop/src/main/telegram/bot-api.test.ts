import assert from 'node:assert/strict';
import test from 'node:test';
import { splitTelegramMessage } from './bot-api.js';
import { markdownToTelegramHtml } from './markdown.js';

const codeLines = Array.from({ length: 30 }, (_, i) => `    step(${String(i)})`);

/** The code of every block in the messages, with the line break each split replaced put back. */
const renderedCode = (parts: string[], lang: string) => parts
  .flatMap((part) => [...markdownToTelegramHtml(part).matchAll(new RegExp(`<pre><code class="language-${lang}">([\\s\\S]*?)</code></pre>`, 'g'))])
  .map((match) => match[1])
  .join('\n');

test('a short message is sent whole and prose splits on line boundaries', () => {
  assert.deepEqual(splitTelegramMessage('  \n'), []);
  assert.deepEqual(splitTelegramMessage(' hello '), ['hello']);
  assert.deepEqual(splitTelegramMessage(`${'a'.repeat(70)}\n  ${'b'.repeat(70)}`, 100), ['a'.repeat(70), 'b'.repeat(70)]);
});

test('a code block longer than one message stays code in every message', () => {
  const reply = `Here it is:\n\n\`\`\`python\ndef main():\n${codeLines.join('\n')}\n\`\`\`\n\nRun it with **python3**.`;
  const parts = splitTelegramMessage(reply, 200);
  assert.ok(parts.length > 2);
  assert.ok(parts.every((part) => part.length <= 200));

  assert.equal(renderedCode(parts, 'python'), ['def main():', ...codeLines].join('\n'));
  assert.ok(markdownToTelegramHtml(parts.at(-1)!).endsWith('</code></pre>\n\nRun it with <b>python3</b>.'));
});

test('a split next to a fence leaves no empty code block', () => {
  // The closing fence starts the second message.
  const closing = splitTelegramMessage(`\`\`\`sh\n${'x'.repeat(92)}\n\`\`\`\n\nThen restart.`, 100);
  assert.deepEqual(closing, [`\`\`\`sh\n${'x'.repeat(92)}`, 'Then restart.']);
  // The opening fence would end the first message.
  const opening = splitTelegramMessage(`${'x'.repeat(90)}\n\`\`\`sh\nls\n${'y'.repeat(20)}\n\`\`\``, 97);
  assert.deepEqual(opening, ['x'.repeat(90), `\`\`\`sh\nls\n${'y'.repeat(20)}\n\`\`\``]);
});

test('a split after an opening fence with only a blank line below it moves the block', () => {
  const code = `\n${'y'.repeat(60)}\nls`;
  const parts = splitTelegramMessage(`${'x'.repeat(80)}\n\`\`\`sh\n${code}\n\`\`\``, 100);
  assert.deepEqual(parts.map(markdownToTelegramHtml), ['x'.repeat(80), `<pre><code class="language-sh">${code}</code></pre>`]);
});

test('a split inside a multiline string keeps its trailing spaces, blank lines and indentation', () => {
  const code = Array.from({ length: 12 }, (_, i) => `text = """${String(i)}  \n\n\n    indented\t\n"""`).join('\n');
  // Each limit puts the splits in other places.
  for (let limit = 100; limit < 160; limit++) {
    const parts = splitTelegramMessage(`\`\`\`python\n${code}\n\`\`\``, limit);
    assert.ok(parts.length > 2 && parts.every((part) => part.length <= limit));
    assert.equal(renderedCode(parts, 'python'), code, `limit ${String(limit)}`);
  }
});

test('a language tag is repeated in the next message only when it is short', () => {
  const nextHeader = (lang: string) => splitTelegramMessage(`\`\`\`${lang}\n${codeLines.join('\n')}\n\`\`\``, 200)[1]!.split('\n')[0];
  assert.equal(nextHeader('c++'), '```c++');
  assert.equal(nextHeader('l'.repeat(32)), `\`\`\`${'l'.repeat(32)}`);
  assert.equal(nextHeader('l'.repeat(33)), '```');
});

test('a split never cuts an emoji in half', () => {
  for (const [open, close] of [['', ''], ['```\n', '\n```']] as const) {
    for (const offset of ['', 'a']) {
      const parts = splitTelegramMessage(`${open}${offset}${'😀'.repeat(150)}${close}`, 100);
      assert.ok(parts.length > 2 && parts.every((part) => part.length <= 100 && !/\p{Surrogate}/u.test(part)));
      assert.equal(parts.join('').match(/😀/gu)!.length, 150);
    }
  }
});

test('a line of code longer than a message is still split', () => {
  const parts = splitTelegramMessage(`\`\`\`\n${'z'.repeat(500)}\n\`\`\``, 100);
  assert.ok(parts.every((part) => part.length <= 100));
  assert.equal(parts.map((part) => part.replace(/[^z]/g, '')).join(''), 'z'.repeat(500));
});
