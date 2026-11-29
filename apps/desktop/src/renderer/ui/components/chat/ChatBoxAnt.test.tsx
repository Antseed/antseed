import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatBoxAnt, turnsHappy } from './ChatBoxAnt';
import styles from './ChatBoxAnt.module.scss';

/** The file name of the one face on show. */
function shownFace(markup: string): string | undefined {
  const shown = (markup.match(/<img\b[^>]*>/g) ?? []).filter((tag) =>
    tag.match(/\sclass="([^"]*)"/)?.[1].split(/\s+/).includes(styles.faceShown),
  );
  assert.equal(shown.length, 1, 'exactly one face is shown');
  const src = shown[0]?.match(/\ssrc="([^"]+)"/)?.[1];
  return src?.split('/').pop()?.replace(/\.png.*$/, '');
}

const replying = { typing: false, sending: true, answering: true, error: null, privateMode: false };

test('in Studio the ant keeps thinking while the agent works after its reply starts', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone />);
  assert.equal(shownFace(markup), 'think');
  assert.match(markup, /aria-label="The Antseed ant is thinking"/);
  assert.match(markup, /aria-live="polite">Antseed is thinking</);
});

test('in the main chat the ant rests once the reply streams in, as before', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} />);
  assert.equal(shownFace(markup), 'idle');
});

test('in Studio the ant rests once the turn ends', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} sending={false} answering={false} thinksUntilDone />);
  assert.equal(shownFace(markup), 'idle');
});

test('in the main chat the reply starting makes the ant happy, as before', () => {
  assert.equal(turnsHappy({ answering: false, repliesFinished: 0 }, { answering: true, repliesFinished: 0 }, false), true);
  assert.equal(turnsHappy({ answering: true, repliesFinished: 0 }, { answering: true, repliesFinished: 0 }, false), false);
});

test('in Studio the stream opening keeps the ant thinking, and only a finished reply makes it happy', () => {
  assert.equal(turnsHappy({ answering: false, repliesFinished: 3 }, { answering: true, repliesFinished: 3 }, true), false);
  // A stopped or failed request ends the stream without a finished reply.
  assert.equal(turnsHappy({ answering: true, repliesFinished: 3 }, { answering: false, repliesFinished: 3 }, true), false);
  assert.equal(turnsHappy({ answering: true, repliesFinished: 3 }, { answering: false, repliesFinished: 4 }, true), true);
});

test('a real step of the request shows beside the ant and is announced while it thinks', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone phaseLabel="Switching to Private" />);
  assert.match(markup, new RegExp(`class="${styles.phase}" aria-hidden="true">Switching to Private\\.\\.\\.<`));
  assert.match(markup, /aria-live="polite">Switching to Private\.\.\.</);
});

test('a step is neither shown nor announced once the ant has stopped thinking', () => {
  const markup = renderToStaticMarkup(
    <ChatBoxAnt {...replying} sending={false} answering={false} thinksUntilDone phaseLabel="Switching to Private" />,
  );
  assert.doesNotMatch(markup, /Switching to Private/);
  assert.match(markup, /aria-live="polite"><\/span>/);
});

test('the step hides with the ant when something sits where it peeks', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone phaseLabel="Switching to Private" hidden />);
  assert.match(markup, new RegExp(`class="${styles.phase} ${styles.antHidden}"`));
});
