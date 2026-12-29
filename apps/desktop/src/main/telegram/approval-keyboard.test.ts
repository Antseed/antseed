import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolApprovalDecision, toolApprovalDecisionLabel, toolApprovalKeyboard } from './approval-keyboard.js';

test('the Telegram keyboard offers "Always allow" only for an approval that can be saved', () => {
  const saveable = toolApprovalKeyboard({ id: 'a', canAlwaysAllow: true, alwaysAllowLabel: 'Always allow git changes for this model' });
  assert.deepEqual(saveable.inline_keyboard.flat().map((button) => button.callback_data), ['apr:a1:a', 'apr:d:a', 'apr:ap:a']);
  assert.equal(saveable.inline_keyboard[1]?.[0]?.text, 'Always allow git changes for this model');

  const alwaysAsks = toolApprovalKeyboard({ id: 'b', canAlwaysAllow: false, alwaysAllowLabel: 'Always allow shell commands for this model' });
  assert.deepEqual(alwaysAsks.inline_keyboard.flat().map((button) => button.callback_data), ['apr:a1:b', 'apr:d:b']);
});

test('an "always allow" press on an approval that can\'t be saved counts and reads as once', () => {
  assert.equal(toolApprovalDecision('ap', true), 'always_allow');
  assert.equal(toolApprovalDecision('ap', false), 'allow_once');
  assert.equal(toolApprovalDecision('a1', true), 'allow_once');
  assert.equal(toolApprovalDecision('d', true), 'deny');
  assert.equal(toolApprovalDecisionLabel(toolApprovalDecision('ap', false)), 'allowed once');
  assert.equal(toolApprovalDecisionLabel(toolApprovalDecision('ap', true)), 'always allowed');
});
