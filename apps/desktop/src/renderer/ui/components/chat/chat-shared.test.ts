import assert from 'node:assert/strict';
import { test } from 'vitest';
import { hasAnswerContent } from './chat-shared';

const reply = (content: unknown) => ({ role: 'assistant', content });
const showMedia = { type: 'tool_use', name: 'show_media', status: 'success', details: { mediaAttachment: { attachmentId: 'abc', mimeType: 'video/mp4' } } };

test('a reply is an answer when it has words or media it made', () => {
  assert.equal(hasAnswerContent(reply('Done.')), true);
  assert.equal(hasAnswerContent(reply([{ type: 'thinking', thinking: 'Plan' }, { type: 'text', text: 'Done.' }])), true);
  assert.equal(hasAnswerContent(reply([{ type: 'tool_use', name: 'bash', status: 'success' }, showMedia])), true);
  assert.equal(hasAnswerContent(reply([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }])), true);
});

test('reasoning, blank words and the agent\'s ordinary tool work are not an answer', () => {
  assert.equal(hasAnswerContent(reply('   ')), false);
  assert.equal(hasAnswerContent(reply([{ type: 'thinking', thinking: 'Plan' }])), false);
  assert.equal(hasAnswerContent(reply([{ type: 'text', text: '  ' }])), false);
  // A finished tool Studio's chat hides, then only reasoning.
  assert.equal(hasAnswerContent(reply([{ type: 'tool_use', name: 'bash', status: 'success' }, { type: 'thinking', thinking: 'Next' }])), false);
  // A media tool that failed shows nothing.
  assert.equal(hasAnswerContent(reply([{ ...showMedia, status: 'error', is_error: true }])), false);
});
