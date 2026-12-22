import assert from 'node:assert/strict';
import test from 'node:test';
import { splitTelegramMessage } from './bot-api.js';
import { markdownToTelegramHtml } from './markdown.js';

const codeLines = Array.from({ length: 30 }, (_, i) => `    step(${String(i)})`);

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

  const html = parts.map(markdownToTelegramHtml);
  const code = html.flatMap((part) => [...part.matchAll(/<pre><code class="language-python">([\s\S]*?)<\/code><\/pre>/g)].map((match) => match[1]));
  assert.equal(code.join('\n'), ['def main():', ...codeLines].join('\n'));
  assert.ok(html.at(-1)!.endsWith('</code></pre>\n\nRun it with <b>python3</b>.'));
});

test('a split next to a fence leaves no empty code block', () => {
  // The closing fence starts the second message.
  const closing = splitTelegramMessage(`\`\`\`sh\n${'x'.repeat(92)}\n\`\`\`\n\nThen restart.`, 100);
  assert.deepEqual(closing, [`\`\`\`sh\n${'x'.repeat(92)}`, 'Then restart.']);
  // The opening fence would end the first message.
  const opening = splitTelegramMessage(`${'x'.repeat(90)}\n\`\`\`sh\nls\n${'y'.repeat(20)}\n\`\`\``, 97);
  assert.deepEqual(opening, ['x'.repeat(90), `\`\`\`sh\nls\n${'y'.repeat(20)}\n\`\`\``]);
});

test('a line of code longer than a message is still split', () => {
  const parts = splitTelegramMessage(`\`\`\`\n${'z'.repeat(500)}\n\`\`\``, 100);
  assert.ok(parts.every((part) => part.length <= 100));
  assert.equal(parts.map((part) => part.replace(/[^z]/g, '')).join(''), 'z'.repeat(500));
});
