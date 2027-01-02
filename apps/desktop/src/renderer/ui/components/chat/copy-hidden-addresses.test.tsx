import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatBubble } from './ChatBubble';

// The renderer tests have no DOM, so the elements React creates are recorded and their handlers called directly.
type Created = { type: unknown; props: Record<string, unknown> };
const created = vi.hoisted(() => [] as Created[]);
vi.mock('react/jsx-dev-runtime', async (original) => {
  const runtime = await original<{ jsxDEV: (type: unknown, props: Record<string, unknown>, ...rest: unknown[]) => unknown }>();
  return {
    ...runtime,
    jsxDEV: (type: unknown, props: Record<string, unknown>, ...rest: unknown[]) => {
      created.push({ type, props });
      return runtime.jsxDEV(type, props, ...rest);
    },
  };
});

const FIRST = `0x${'a1'.repeat(20)}`;
const SECOND = `0x${'b2'.repeat(20)}`;
const HIDDEN = '[address hidden]';

let clipboard = '';
beforeEach(() => {
  created.length = 0;
  clipboard = '';
  vi.stubGlobal('navigator', { clipboard: { writeText: async (text: string) => { clipboard = text; } } });
  vi.stubGlobal('window', { confirm: () => assert.fail('copying does not ask first'), setTimeout: () => 0, clearTimeout: () => {} });
});

function show(content: unknown, quietWork = false): void {
  renderToStaticMarkup(<ChatBubble message={{ role: 'assistant', content }} quietWork={quietWork} />);
}

function click(find: (props: Record<string, unknown>) => boolean, index = 0): void {
  const element = created.filter(({ type, props }) => typeof type === 'string' && find(props))[index];
  assert.ok(element, 'the element is shown');
  (element.props.onClick as (event: unknown) => void)({ stopPropagation: () => {} });
}

const reveal = (index: number) => click((props) => props.className === 'chat-wallet-redaction', index);
const copyResponse = () => click((props) => props['aria-label'] === 'Copy response');
const copyPart = (className: string) => click((props) => props.className === className);

test('a reveal survives streaming and revisiting the chat, including Studio, without crossing chats', () => {
  const renderReply = (conversationId: string, streaming = false, quietWork = false) => {
    created.length = 0;
    return renderToStaticMarkup(
      <ChatBubble conversationId={conversationId} streaming={streaming} quietWork={quietWork}
        message={{ role: 'assistant', content: `First ${FIRST} or second ${SECOND}` }} />,
    );
  };

  for (const quietWork of [false, true]) {
    const id = quietWork ? 'studio' : 'chat';
    assert.ok(!renderReply(id, true, quietWork).includes(FIRST));
    reveal(0);
    assert.ok(renderReply(id, false, quietWork).includes(FIRST));
    copyResponse();
    assert.equal(clipboard, `First ${FIRST} or second ${HIDDEN}`);

    assert.ok(!renderReply('other').includes(FIRST));
    copyResponse();
    assert.equal(clipboard, `First ${HIDDEN} or second ${HIDDEN}`);

    const later = renderToStaticMarkup(
      <ChatBubble conversationId={id} quietWork={quietWork} message={{ role: 'assistant', content: `Again ${FIRST}` }} />,
    );
    assert.ok(later.includes(FIRST));
  }
});

test('Copy response keeps an address hidden until the user reveals it', () => {
  show(`Pay ${FIRST} or ${SECOND} today`);
  copyResponse();
  assert.equal(clipboard, `Pay ${HIDDEN} or ${HIDDEN} today`);
  reveal(0);
  copyResponse();
  assert.equal(clipboard, `Pay ${FIRST} or ${HIDDEN} today`);
  reveal(1);
  copyResponse();
  assert.equal(clipboard, `Pay ${FIRST} or ${SECOND} today`);
});

test('the copy buttons of inline code, a code block and a quote follow the same rule', () => {
  for (const [className, content, copied] of [
    ['chat-inline-code-copy-btn', `Use \`${FIRST}\``, FIRST],
    ['chat-code-copy-btn', `\`\`\`sh\nsend ${FIRST}\n\`\`\``, `send ${FIRST}`],
    ['chat-blockquote-copy-btn', `> send to*${FIRST}*`, `send to${FIRST}`],
  ] as const) {
    created.length = 0;
    show(content);
    copyPart(className);
    assert.equal(clipboard, copied.replace(FIRST, HIDDEN), className);
    reveal(0);
    copyPart(className);
    assert.equal(clipboard, copied, className);
  }
});

test('Copy response hides an address that only the markdown sets apart from its neighbours', () => {
  for (const [before, after] of [['_', '_'], ['', 'https://example.com'], ['', 'www.example.com']]) {
    created.length = 0;
    show(`Send to ${before}${FIRST}${after}`);
    copyResponse();
    assert.equal(clipboard, `Send to ${before}${HIDDEN}${after}`);
    reveal(0);
    copyResponse();
    assert.equal(clipboard, `Send to ${before}${FIRST}${after}`);
  }
});

test('Copy response hides an address in one place when the same text is shown in another', () => {
  const glued = `${FIRST}https`;
  const link = `${glued}://example.com`;
  for (const [reply, copied] of [
    [`Send to ${link}, see \`${link}\``, `Send to ${HIDDEN}https://example.com, see \`${link}\``],
    [`See \`${glued}\`, send to ${link}`, `See \`${glued}\`, send to ${HIDDEN}https://example.com`],
    [`\`wallet_${FIRST}\` is ${FIRST}`, `\`wallet_${FIRST}\` is ${HIDDEN}`],
    [`> - ${link}\n>\n>   \`\`\`sh\n>   a\n>   ${glued}\n>   \`\`\``, `> - ${HIDDEN}https://example.com\n>\n>   \`\`\`sh\n>   a\n>   ${glued}\n>   \`\`\``],
    // A link's URL and a table cell must not be taken for the text after them.
    [`[a](https://x.example/${FIRST}/https) ${link} \`${glued}\``, `[a](https://x.example/${HIDDEN}/https) ${HIDDEN}https://example.com \`${glued}\``],
    [`| a | b |\n| - | - |\n| \`x \\| send ${FIRST}\` | a |`, `| a | b |\n| - | - |\n| \`x \\| send ${HIDDEN}\` | a |`],
    [`- [x] a | b\n| - | - |\n| [x] a | ${FIRST} |`, `- [x] a | b\n| - | - |\n| [x] a | ${HIDDEN} |`],
    [`| a |\n| - |\n| \`x\\|${glued}\` |\n\nx|${link}`, `| a |\n| - |\n| \`x\\|${glued}\` |\n\nx|${HIDDEN}https://example.com`],
    // Markdown drops these from what it shows, or shows them as another piece.
    [`[r]: https://x.example/${FIRST}\n\n[0x][r]`, `[r]: https://x.example/${HIDDEN}\n\n[0x][r]`],
    [`| a |\n| - |\n| b | ${FIRST} |\n\n0x`, `| a |\n| - |\n| b | ${HIDDEN} |\n\n0x`],
    [`Pay ${FIRST} [](https://x.example/wallet_${FIRST})`, `Pay ${HIDDEN} [](https://x.example/wallet_${HIDDEN})`],
    [`    \`\`\`\n    wallet_${FIRST}\n\n${FIRST}`, `    \`\`\`\n    wallet_${FIRST}\n\n${HIDDEN}`],
  ] as const) {
    created.length = 0;
    show(reply);
    copyResponse();
    assert.equal(clipboard, copied);
  }
});

test('Copy response keeps a longer value that the screen shows when markdown changes the text before it', () => {
  const calldata = `\`${FIRST}${'0'.repeat(24)}\``;
  for (const reply of [
    `| a |\n| - |\n| x \\| y |\n\nPay ${FIRST}\n\n${calldata}`,
    `| a |\n| - |\n| x \\| ${FIRST} |\n\n${calldata}`,
    `[a\\]b](https://x.example/) wallet_${FIRST}\n\nPay ${FIRST}`,
  ]) {
    created.length = 0;
    show(reply);
    copyResponse();
    assert.equal(clipboard, reply.replace(new RegExp(`(Pay |\\\\\\| )${FIRST}`), `$1${HIDDEN}`));
  }
  created.length = 0;
  const url = `[a\\]b](https://x.example/${FIRST}/a]b)`;
  show(`${url}\n\n${calldata}`);
  copyResponse();
  assert.equal(clipboard, `${url.replace(FIRST, HIDDEN)}\n\n${calldata}`);
});

test('an address in a link whose label has an escaped bracket is copied as the screen shows it', () => {
  const link = `[a\\]b _${FIRST}_ wallet_${FIRST}](https://x.example/)`;
  for (const [reply, copy] of [[link, copyResponse], [`> - ${link}`, () => copyPart('chat-blockquote-copy-btn')]] as const) {
    created.length = 0;
    show(reply);
    copy();
    assert.equal(clipboard, reply.replace('> ', '').replace(FIRST, HIDDEN));
  }
});

test('Copy response hides an address that only the preview of a thinking block hides', () => {
  const thinking = `First\n\n    ${FIRST}https://x.example/`;
  show([{ type: 'thinking', thinking }, { type: 'text', text: `See \`${FIRST}https\`` }]);
  assert.equal(created.filter(({ props }) => props.className === 'chat-wallet-redaction').length, 1);
  copyResponse();
  assert.equal(clipboard, `First\n\n    ${HIDDEN}https://x.example/\n\nSee \`${FIRST}https\``);
  reveal(0);
  copyResponse();
  assert.equal(clipboard, `${thinking}\n\nSee \`${FIRST}https\``);
  // An invisible character in another place of the same address does not change which place is which.
  created.length = 0;
  show([{ type: 'thinking', thinking: `Pay ${FIRST.slice(0, 9)}\uFEFF${FIRST.slice(9)}\n\n    ${FIRST}https://x.example/` }]);
  copyResponse();
  assert.equal(clipboard, `Pay ${HIDDEN}\n\n    ${HIDDEN}https://x.example/`);
});

test('the copy buttons follow each thinking block between tool calls', () => {
  const code = `a\n\n    ${FIRST}https://x.example/`;
  const tool = { type: 'tool_use', id: 't', name: 'bash', input: { command: 'ls' }, status: 'success' };
  show([
    { type: 'thinking', thinking: '' },
    { type: 'thinking', thinking: `\`${FIRST}https\`` },
    tool,
    { type: 'thinking', thinking: ' ' },
    { type: 'thinking', thinking: code },
    { type: 'text', text: `> [link](https://x.example/wallet_${FIRST})\n>\n> - [link](https://x.example/wallet_${FIRST})` },
  ]);
  copyResponse();
  assert.equal(clipboard.split(FIRST).length, 2);
  assert.ok(clipboard.startsWith(`\`${FIRST}https\``));
  copyPart('chat-blockquote-copy-btn');
  assert.ok(!clipboard.includes(FIRST));
});

test('the preview of a thinking block hides nothing else in the copy', () => {
  const long = `${FIRST}${'0'.repeat(24)}`;
  const link = `[transaction](https://x.example/tx/${long})`;
  const start = 'x'.repeat(76);
  for (const [thinking, expected, text = 'Done'] of [
    // The preview ends inside an address, and right after one in a longer word.
    [`${start} ok ${FIRST} and wallet_${FIRST}`, `${start} ok ${HIDDEN} and wallet_${FIRST}`],
    [`${start} \`${FIRST}https\``, `${start} \`${HIDDEN}https\``],
    [`a\n\n    ${start.slice(1)} ${FIRST}ftp://x.example/`, `a\n\n    ${start.slice(1)} ${HIDDEN}ftp://x.example/`],
    // It ends inside a hash, and what is left of it looks like an address.
    [`${start}x ${long}`, `${start}x ${long}`, link],
    [`${start}x ${FIRST.slice(0, 9)}\u200B${FIRST.slice(9)}_usdc`, `${start}x ${FIRST.slice(0, 9)}\u200B${FIRST.slice(9)}_usdc`],
    // It hides another address.
    [`a\n\n    ${FIRST}https://x.example/\n\nwallet_${SECOND} ${SECOND}`, `a\n\n    ${HIDDEN}https://x.example/\n\nwallet_${SECOND} ${HIDDEN}`],
    // It is cut before the end of a code block, and joins lines into the words that hide an address.
    [`\`\`\`\n${FIRST} wallet_${FIRST} ${start}\n\`\`\``, `\`\`\`\n${HIDDEN} wallet_${FIRST} ${start}\n\`\`\``],
    [`[address\nhidden] ${FIRST} wallet_${FIRST}`, `[address\nhidden] ${HIDDEN} wallet_${FIRST}`],
  ]) {
    created.length = 0;
    show([{ type: 'thinking', thinking }, { type: 'text', text }]);
    copyResponse();
    assert.equal(clipboard, `${expected}\n\n${text}`);
  }
});

test('Copy response does not swap an address the screen shows for one in markdown it drops', () => {
  const wallet = `wallet_${FIRST}`;
  const masked = `wallet_${HIDDEN}`;
  const definition = '[r]: https://x.example/';
  for (const [reply, copied] of [
    // The screen shows the first definition of a link as text, and drops the next one with the same name.
    [`${definition}${wallet}\n\n${wallet}\n\n${FIRST}`, `${definition}${wallet}\n\n${wallet}\n\n${HIDDEN}`],
    [`${definition}\n${definition}${wallet}\n\n${wallet}\n\n${FIRST}`, `${definition}\n${definition}${masked}\n\n${masked}\n\n${HIDDEN}`],
    [`${definition}\n\n> ${definition}${wallet}\n\n${wallet}\n\n${FIRST}`, `${definition}\n\n> ${definition}${masked}\n\n${wallet}\n\n${HIDDEN}`],
    // The screen shows the dropped address nowhere.
    [`${definition}\n\n> ${definition}${wallet}\n\n${FIRST}`, `${definition}\n\n> ${definition}${masked}\n\n${HIDDEN}`],
    // It also drops a cell its table has no column for.
    [`| a |\n| - |\n| b | ${wallet} |\n| ${wallet} |\n\n${FIRST}`, `| a |\n| - |\n| b | ${masked} |\n| ${masked} |\n\n${HIDDEN}`],
  ] as const) {
    created.length = 0;
    show(reply);
    copyResponse();
    assert.equal(clipboard, copied);
  }
});

test('the copy button of a quote hides an address in a list or table when the quote hides it elsewhere', () => {
  for (const [quote, copied] of [
    [`- [link](https://x.example/wallet_${FIRST})\n\n${FIRST}`, `- [link](https://x.example/wallet_${HIDDEN})\n${HIDDEN}`],
    [`| a |\n| - |\n| b | wallet_${FIRST} |\n\n${FIRST}`, `| a |\n| - |\n| b | wallet_${HIDDEN} |\n${HIDDEN}`],
  ] as const) {
    created.length = 0;
    show(quote.replace(/^/gm, '> '));
    copyPart('chat-blockquote-copy-btn');
    assert.equal(clipboard.replace(/\n+/g, '\n'), copied.replace(/\n+/g, '\n'));
  }
});

test('the copy button of a quote hides an address the screen does not show when the reply has it elsewhere', () => {
  const definition = '[r]: https://x.example/';
  for (const [reply, copied] of [
    // A quote in the quote that shows nothing.
    [`${definition}\n\n> > ${definition}wallet_${FIRST}\n>\n> Pay ${FIRST}`, `${definition}wallet_${HIDDEN}\nPay ${HIDDEN}`],
    // Outside the quote only, also in text the screen drops.
    [`${definition}\n${definition}${FIRST}\n\n> - [link](https://x.example/wallet_${FIRST})`, `- [link](https://x.example/wallet_${HIDDEN})`],
    [`> - [link](https://x.example/wallet_${FIRST})\n\nPay ${FIRST}`, `- [link](https://x.example/wallet_${HIDDEN})`],
  ] as const) {
    created.length = 0;
    show(reply);
    copyPart('chat-blockquote-copy-btn');
    assert.equal(clipboard.replace(/\n+/g, '\n'), copied);
  }
});

test('a revealed address in markdown the screen drops does not hide another one', () => {
  const definition = `[r]: https://x.example/${FIRST}`;
  const calldata = `${SECOND}${'0'.repeat(24)}`;
  show(`${definition}\n\nPass \`${calldata}\` to \`${SECOND}\`\n\n${definition}`);
  reveal(0);
  copyResponse();
  assert.equal(clipboard, `${definition}\n\nPass \`${calldata}\` to \`${HIDDEN}\`\n\n${definition}`);
});

test('Copy response reads a thinking block the way the screen does', () => {
  // The screen trims the block, so the tab does not make it a code block.
  show([{ type: 'thinking', thinking: `\t${FIRST}https://example.com` }, { type: 'text', text: 'Done' }]);
  copyResponse();
  assert.equal(clipboard, `\t${HIDDEN}https://example.com\n\nDone`);
});

test('Copy response hides an address in thinking that Studio does not show', () => {
  const content = [{ type: 'thinking', thinking: `wallet_${FIRST}\n\n\`${FIRST}\`` }, { type: 'text', text: `Pay ${FIRST} with \`wallet_${FIRST}\`` }];
  show(content, true);
  copyResponse();
  assert.equal(clipboard, `wallet_${HIDDEN}\n\n\`${HIDDEN}\`\n\nPay ${HIDDEN} with \`wallet_${FIRST}\``);
  // Only markdown sets the address apart, and it is nowhere else in the reply.
  created.length = 0;
  show([{ type: 'thinking', thinking: `Check _${FIRST}_` }, { type: 'text', text: 'Done' }], true);
  copyResponse();
  assert.equal(clipboard, `Check _${HIDDEN}_\n\nDone`);
});

test('revealing an address does not copy a hidden one that overlaps it', () => {
  const overlapping = `ab1${'a'.repeat(39)}0x`;
  const hiddenOne = `0x${'a'.repeat(40)}`;
  const link = (address: string) => `[link](https://x.example/ab1${'a'.repeat(39)}${address})`;
  show(`${overlapping}\n\n${hiddenOne}\n\n${link(hiddenOne)}`);
  reveal(0);
  copyResponse();
  assert.equal(clipboard, `${overlapping}\n\n${HIDDEN}\n\n${link(HIDDEN)}`);
});

test('hiding an address leaves the rest of the reply as written', () => {
  const inside = `1${'x2'.repeat(16)}x`;
  const longer = `cosmos1${inside}y3y3`;
  const calldata = `${FIRST}${'0'.repeat(24)}`;
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  show(`${family} ${longer}, ${inside}, ${FIRST}, ${calldata}`);
  reveal(0);
  copyResponse();
  assert.equal(clipboard, `${family} ${longer}, ${HIDDEN}, ${HIDDEN}, ${calldata}`);
});

test('an address with invisible characters inside is copied as the screen shows it', () => {
  show(`Pay ${FIRST.slice(0, 9)}\u200B${FIRST.slice(9)}`);
  copyResponse();
  assert.equal(clipboard, `Pay ${HIDDEN}`);
  reveal(0);
  copyResponse();
  assert.equal(clipboard, `Pay ${FIRST}`);
});

test('a reply without addresses is copied exactly as it was written', () => {
  const reply = 'Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}, **bold** and `code`';
  show([{ type: 'text', text: reply }]);
  copyResponse();
  assert.equal(clipboard, reply);
});

test('a Nano address is hidden on screen and in a copy, also in code, a quote and a link', () => {
  const account = `3${'a1b4c5d6e7'.repeat(6).slice(1)}`;
  for (const reply of [
    `Pay nano_${account}`,
    `Pay nano\\_${account}`,
    `Pay \`xrb_${account}\``,
    `\`\`\`\nsend nano_${account}\n\`\`\``,
    `> Pay **nano_${account}**`,
    `See https://x.example/nano_${account}`,
    `Pay nano_${account} [here](https://x.example/nano_${account})`,
  ]) {
    created.length = 0;
    show(reply);
    assert.equal(created.filter(({ props }) => props.className === 'chat-wallet-redaction').length, 1, reply);
    copyResponse();
    assert.equal(clipboard, reply.replaceAll(account, HIDDEN));
    reveal(0);
    copyResponse();
    assert.equal(clipboard, reply);
  }
});
