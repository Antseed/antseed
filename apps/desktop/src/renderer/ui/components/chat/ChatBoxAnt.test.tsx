import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatBoxAnt } from './ChatBoxAnt';

/** The file name of the face on show, from the one image without the hidden class. */
function shownFace(markup: string): string | undefined {
  const shown = [...markup.matchAll(/<img src="([^"]+)" alt="" class="([^"]+)"/g)]
    .filter(([, , className]) => className.trim().split(/\s+/).length > 1);
  assert.equal(shown.length, 1, 'exactly one face is shown');
  return shown[0][1].split('/').pop()?.replace(/\.png.*$/, '');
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

test('a real step of the request is announced while the ant thinks', () => {
  const markup = renderToStaticMarkup(<ChatBoxAnt {...replying} thinksUntilDone step="Switching to Private" />);
  assert.match(markup, /aria-live="polite">Switching to Private\.\.\.</);
});

test('a step is not announced once the ant has stopped thinking', () => {
  const markup = renderToStaticMarkup(
    <ChatBoxAnt {...replying} sending={false} answering={false} thinksUntilDone step="Switching to Private" />,
  );
  assert.match(markup, /aria-live="polite"><\/span>/);
});
