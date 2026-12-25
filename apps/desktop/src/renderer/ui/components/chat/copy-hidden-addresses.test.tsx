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

function show(content: unknown): void {
  renderToStaticMarkup(<ChatBubble message={{ role: 'assistant', content } as never} />);
}

function click(find: (props: Record<string, unknown>) => boolean, index = 0): void {
  const element = created.filter(({ type, props }) => typeof type === 'string' && find(props))[index];
  assert.ok(element, 'the element is shown');
  (element.props.onClick as (event: unknown) => void)({ stopPropagation: () => {} });
}

const reveal = (index: number) => click((props) => props.className === 'chat-wallet-redaction', index);
const copyResponse = () => click((props) => props['aria-label'] === 'Copy response');
const copyPart = (className: string) => click((props) => props.className === className);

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

test('Copy response reads a thinking block the way the screen does', () => {
  // The screen trims the block, so the tab does not make it a code block.
  show([{ type: 'thinking', thinking: `\t${FIRST}https://example.com` }, { type: 'text', text: 'Done' }]);
  copyResponse();
  assert.equal(clipboard, `\t${HIDDEN}https://example.com\n\nDone`);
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
