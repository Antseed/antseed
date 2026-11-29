import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatBoxAnt, coveredAntLine, happyChange, pickFace } from './ChatBoxAnt';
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
  const next = { oops: false, happy: true, sending: true, waiting: true, typing: false, thinksUntilDone: true };
  assert.equal(pickFace({ ...next, routing: false }), 'think');
  assert.equal(pickFace({ ...next, routing: true }), 'route');
  // The step shows beside the ant from the start, since it is thinking.
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} answering={false} thinksUntilDone phaseLabel="Co-signing request cost" />);
  assert.match(markup, /aria-live="polite">Co-signing request cost\.\.\.</);
});

test('in the main chat the happy face still comes before the rest, as before', () => {
  assert.equal(pickFace({ oops: false, happy: true, sending: true, waiting: false, routing: false, typing: false, thinksUntilDone: false }), 'happy');
  assert.equal(pickFace({ oops: false, happy: false, sending: true, waiting: false, routing: false, typing: false, thinksUntilDone: false }), 'idle');
  assert.equal(pickFace({ oops: true, happy: true, sending: true, waiting: true, routing: false, typing: false, thinksUntilDone: true }), 'oops');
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

test('in Studio a covered ant leaves one quiet line saying the work goes on, with its real step', () => {
  const covered = { working: true, antHidden: true, awaitingApproval: false };
  assert.equal(coveredAntLine({ ...covered, phaseLabel: null }), 'Thinking...');
  assert.equal(coveredAntLine({ ...covered, phaseLabel: 'Co-signing request cost' }), 'Co-signing request cost...');
  // An approval card already says what the agent waits on.
  assert.equal(coveredAntLine({ ...covered, awaitingApproval: true, phaseLabel: null }), null);
  // Nothing to say when the ant can be seen or nothing runs.
  assert.equal(coveredAntLine({ ...covered, antHidden: false, phaseLabel: null }), null);
  assert.equal(coveredAntLine({ ...covered, working: false, phaseLabel: null }), null);
});
