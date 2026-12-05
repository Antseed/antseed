import assert from 'node:assert/strict';
import { test } from 'vitest';
import { hasAnswerContent } from './chat-shared';

const reply = (content: unknown) => ({ role: 'assistant', content });
const showMedia = { type: 'tool_use', name: 'show_media', status: 'success', details: { mediaAttachment: { attachmentId: 'abc', mimeType: 'video/mp4' } } };

test('a reply is an answer when its last turn has words, or it made media', () => {
  assert.equal(hasAnswerContent(reply('Done.')), true);
  assert.equal(hasAnswerContent(reply([{ type: 'thinking', thinking: 'Plan' }, { type: 'text', text: 'Done.' }])), true);
  assert.equal(hasAnswerContent(reply([{ type: 'tool_use', name: 'bash', status: 'success' }, showMedia])), true);
  assert.equal(hasAnswerContent(reply([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }])), true);
  // One earlier turn wrote words and ran a tool; the last turn's words are the answer.
  assert.equal(hasAnswerContent(reply([{ type: 'text', text: 'I will check.' }, { type: 'tool_use', name: 'bash', status: 'success' }, { type: 'text', text: 'All tests pass.' }]), 1), true);
  // Media made in an earlier turn still counts.
  assert.equal(hasAnswerContent(reply([showMedia, { type: 'text', text: 'Here it is.' }, { type: 'thinking', thinking: 'Done' }]), 1), true);
});

test('reasoning, blank words, earlier turns\' words and the agent\'s ordinary tool work are not an answer', () => {
  assert.equal(hasAnswerContent(reply('   ')), false);
  assert.equal(hasAnswerContent(reply([{ type: 'thinking', thinking: 'Plan' }])), false);
  assert.equal(hasAnswerContent(reply([{ type: 'text', text: '  ' }])), false);
  // A finished tool Studio's chat hides, then only reasoning.
  assert.equal(hasAnswerContent(reply([{ type: 'tool_use', name: 'bash', status: 'success' }, { type: 'thinking', thinking: 'Next' }])), false);
  // An earlier turn's words, before or after its tool, narrate the work; the last turn has only reasoning.
  const narrated = [{ type: 'text', text: 'I will check.' }, { type: 'tool_use', name: 'bash', status: 'success' }, { type: 'text', text: 'Running it now.' }, { type: 'thinking', thinking: 'Hmm' }];
  assert.equal(hasAnswerContent(reply(narrated), 2), false);
  // A media tool that failed shows nothing.
  assert.equal(hasAnswerContent(reply([{ ...showMedia, status: 'error', is_error: true }])), false);
});
