import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {parse} from '@babel/parser';
import type * as t from '@babel/types';
import {walk} from '../../lib/cssOrder/sources.ts';

const HERE = import.meta.dirname;
const tsx = (file: string) => parse(fs.readFileSync(file, 'utf8'), {sourceType: 'module', plugins: ['typescript', 'jsx']});
const nameOf = (el: t.JSXElement) => (el.openingElement.name as t.JSXIdentifier).name;
const attr = (el: t.JSXElement, name: string) =>
  el.openingElement.attributes.find((a): a is t.JSXAttribute => a.type === 'JSXAttribute' && a.name.name === name);

/** The `<FirstScreen>` in Top.tsx. */
function firstScreen(): {screen: t.JSXElement} {
  const ast = tsx(path.join(HERE, 'Top.tsx'));
  let screen: t.JSXElement | undefined;
  walk(ast, (n) => { if (n.type === 'JSXElement' && nameOf(n) === 'FirstScreen') screen = n; });
  assert.ok(screen, 'Top renders a FirstScreen');
  return {screen};
}

const elementsIn = (node: t.Node) => {
  const found: t.JSXElement[] = [];
  walk(node, (n) => { if (n.type === 'JSXElement') found.push(n); });
  return found;
};

// The website's tests run in plain Node with no DOM, so this reads the sources; the browser checks in the PR measure the page.
test('the Colony first screen has two actions, the waitlist and the Telegram group with its icon, and no "How it works" button', () => {
  const {screen} = firstScreen();

  const actions = attr(screen, 'actions');
  assert.ok(actions?.value, 'FirstScreen gets actions');
  const buttons = elementsIn(actions.value).filter((el) => ['Button', 'TelegramButton'].includes(nameOf(el)));
  assert.equal(buttons.length, 2, 'two buttons, so they hold one row on a desktop');
  assert.ok(buttons.some((b) => nameOf(b) === 'TelegramButton'), 'the Telegram button is the shared TelegramButton');

  // TelegramButton: the label, with the social links' Telegram mark in Telegram's colours
  const ast = tsx(path.join(HERE, 'TelegramButton.tsx'));
  const button = elementsIn(ast).find((el) => nameOf(el) === 'Button');
  assert.ok(button, 'TelegramButton renders a Button');
  assert.equal(button.children.map((c) => (c.type === 'JSXText' ? c.value : '')).join('').trim(), 'Join the local AI Telegram group');
  const icon = attr(button, 'icon')?.value;
  const mark = icon && elementsIn(icon).find((el) => nameOf(el) === 'TelegramIcon');
  assert.ok(mark && attr(mark, 'brand'), 'the icon is TelegramIcon in its brand colours');
  const source = ast.program.body.find((s): s is t.ImportDeclaration => s.type === 'ImportDeclaration'
    && s.specifiers.some((x) => x.local.name === 'TelegramIcon'))?.source.value;
  assert.equal(source, '../../parts/SocialLinks', 'the icon is the social links\' Telegram mark');

  // no action to #how: the How it works section is two sections down the page, after "Where this goes" and "Find your place"
  assert.ok(!elementsIn(screen).some((el) => attr(el, 'href')?.value?.type === 'StringLiteral'
    && (attr(el, 'href')!.value as t.StringLiteral).value === '#how'), 'no "How it works" action on the first screen');
});

test('every "Join the local AI Telegram group" button on the Colony page is the shared TelegramButton', () => {
  const files = (fs.readdirSync(HERE, {recursive: true}) as string[]).filter((f) => f.endsWith('.tsx') && f !== 'TelegramButton.tsx');
  const inline = files.filter((f) => fs.readFileSync(path.join(HERE, f), 'utf8').includes('Join the local AI Telegram group'));
  assert.deepEqual(inline, [], 'no other file writes the button itself');
  for (const f of ['Top.tsx', 'ColonyPathCard.tsx', 'Join.tsx']) {
    assert.ok(elementsIn(tsx(path.join(HERE, f))).some((el) => nameOf(el) === 'TelegramButton'), `${f} shows TelegramButton`);
  }
});
