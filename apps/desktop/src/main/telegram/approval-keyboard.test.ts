import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseToolApprovalCallback, toolApprovalDecisionLabel, toolApprovalKeyboard } from './approval-keyboard.js';

test('the Telegram keyboard offers "Always allow" only for an approval that can be saved', () => {
  const saveable = toolApprovalKeyboard({ id: 'a', canAlwaysAllow: true, alwaysAllowLabel: 'Always allow git changes for this model' });
  assert.deepEqual(saveable.inline_keyboard.flat().map((button) => button.callback_data), ['apr:a1:a', 'apr:d:a', 'apr:ap:a']);
  assert.equal(saveable.inline_keyboard[1]?.[0]?.text, 'Always allow git changes for this model');

  const alwaysAsks = toolApprovalKeyboard({ id: 'b', canAlwaysAllow: false, alwaysAllowLabel: 'Always allow shell commands for this model' });
  assert.deepEqual(alwaysAsks.inline_keyboard.flat().map((button) => button.callback_data), ['apr:a1:b', 'apr:d:b']);
});

test('each keyboard button decodes to its approval and decision', () => {
  const keyboard = toolApprovalKeyboard({ id: 'x-1', canAlwaysAllow: true, alwaysAllowLabel: '' });
  const decisions = keyboard.inline_keyboard.flat().map((button) => parseToolApprovalCallback(button.callback_data, () => true));
  assert.deepEqual(decisions, [
    { approvalId: 'x-1', decision: 'allow_once' },
    { approvalId: 'x-1', decision: 'deny' },
    { approvalId: 'x-1', decision: 'always_allow' },
  ]);
  assert.equal(parseToolApprovalCallback('mdl:1:2', () => true), null);
  assert.equal(parseToolApprovalCallback('apr:zz:x-1', () => true), null);
  assert.equal(parseToolApprovalCallback(undefined, () => true), null);
});

test('an "always allow" press on an approval that can\'t be saved counts and reads as once', () => {
  const press = parseToolApprovalCallback('apr:ap:y', () => false);
  assert.deepEqual(press, { approvalId: 'y', decision: 'allow_once' });
  assert.equal(toolApprovalDecisionLabel(press?.decision ?? 'deny'), 'allowed once');
  assert.equal(toolApprovalDecisionLabel('always_allow'), 'always allowed');
});
