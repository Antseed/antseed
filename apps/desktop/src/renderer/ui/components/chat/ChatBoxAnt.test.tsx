import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatBoxAnt, happyChange, pickFace } from './ChatBoxAnt';
import { SLOW_MESSAGE } from './thinking-status';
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
  assert.equal(happyChange({ answering: false, sending: true, replyCompletionVersion: 0 }, { answering: true, sending: true, replyCompletionVersion: 0 }, false), true);
  assert.equal(happyChange({ answering: true, sending: true, replyCompletionVersion: 0 }, { answering: true, sending: true, replyCompletionVersion: 0 }, false), null);
});

test('in Studio the stream opening keeps the ant thinking, and only a finished reply makes it happy', () => {
  assert.equal(happyChange({ answering: false, sending: true, replyCompletionVersion: 3 }, { answering: true, sending: true, replyCompletionVersion: 3 }, true), null);
  // A stopped, failed or cut-off request ends without a finished reply.
  assert.equal(happyChange({ answering: true, sending: true, replyCompletionVersion: 3 }, { answering: false, sending: false, replyCompletionVersion: 3 }, true), null);
  assert.equal(happyChange({ answering: true, sending: true, replyCompletionVersion: 3 }, { answering: false, sending: false, replyCompletionVersion: 4 }, true), true);
});

test('in Studio a queued message sent as a reply finishes ends the happy face, and the ant thinks at once', () => {
  // The reply finishes and the ant looks happy...
  const finished = { answering: false, sending: false, replyCompletionVersion: 4 };
  assert.equal(happyChange({ answering: true, sending: true, replyCompletionVersion: 3 }, finished, true), true);
  // ...then the queued message goes out before the happy face is over.
  assert.equal(happyChange(finished, { answering: false, sending: true, replyCompletionVersion: 4 }, true), false);
  const next = { oops: false, happy: true, sending: true, answering: false, typing: false, thinksUntilDone: true };
  assert.equal(pickFace({ ...next, routing: false }), 'think');
  assert.equal(pickFace({ ...next, routing: true }), 'route');
  // The step shows beside the ant from the start, since it is thinking.
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} answering={false} thinksUntilDone thinkingStatus="Co-signing request cost..." />);
  assert.match(markup, /aria-live="polite">Co-signing request cost\.\.\.</);
});

test('in the main chat the worried and happy faces still come before the rest, as before', () => {
  const replying = { oops: false, happy: false, sending: true, answering: true, routing: false, typing: false, thinksUntilDone: false };
  assert.equal(pickFace({ ...replying, happy: true }), 'happy');
  assert.equal(pickFace(replying), 'idle');
  assert.equal(pickFace({ ...replying, oops: true, happy: true }), 'oops');
  assert.equal(pickFace({ ...replying, answering: false, oops: true }), 'oops');
});

test('in Studio a warning that does not stop the request leaves the ant thinking, and a failed request looks worried', () => {
  // A text-only model gets an image: the chat warns, and the prompt still goes out.
  const warned = { oops: true, happy: false, sending: true, answering: false, routing: false, typing: false, thinksUntilDone: true };
  assert.equal(pickFace(warned), 'think');
  assert.equal(pickFace({ ...warned, answering: true }), 'think');
  // A failure ends the request, so the worried face shows.
  assert.equal(pickFace({ ...warned, sending: false }), 'oops');
});

test('a real step of the request shows beside the ant and is announced while it thinks', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone thinkingStatus="Switching to Private..." />);
  assert.match(markup, new RegExp(`class="${styles.phase}" aria-hidden="true">Switching to Private\\.\\.\\.<`));
  assert.match(markup, /aria-live="polite">Switching to Private\.\.\.</);
});

test('a step is neither shown nor announced once the ant has stopped thinking', () => {
  const markup = renderToStaticMarkup(
    <ChatBoxAnt {...replying} sending={false} answering={false} thinksUntilDone thinkingStatus="Switching to Private..." />,
  );
  assert.doesNotMatch(markup, /Switching to Private/);
  assert.match(markup, /aria-live="polite"><\/span>/);
});

test('the step hides with the ant when something sits where it peeks', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone thinkingStatus="Switching to Private..." hidden />);
  assert.match(markup, new RegExp(`class="${styles.phase} ${styles.antHidden}"`));
});

test('the slow-provider note is shown and announced beside the thinking ant, and not once it rests', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone thinkingStatus={SLOW_MESSAGE} />);
  assert.match(markup, new RegExp(`class="${styles.phase}" aria-hidden="true">${SLOW_MESSAGE.replace(/\./g, '\\.')}<`));
  assert.match(markup, new RegExp(`aria-live="polite">${SLOW_MESSAGE.replace(/\./g, '\\.')}<`));
  const done = renderToStaticMarkup(<ChatBoxAnt {...replying} sending={false} answering={false} thinksUntilDone thinkingStatus={SLOW_MESSAGE} />);
  assert.doesNotMatch(done, /Still waiting/);
});

test('a status covered by the draft\'s attachments hides, while the ant stays and still announces it', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone thinkingStatus={SLOW_MESSAGE} statusCovered />);
  assert.match(markup, new RegExp(`class="${styles.phase} ${styles.antHidden}"`));
  assert.match(markup, new RegExp(`class="${styles.ant}" role="img"`));
  assert.match(markup, new RegExp(`aria-live="polite">${SLOW_MESSAGE.replace(/\./g, '\\.')}<`));
});
