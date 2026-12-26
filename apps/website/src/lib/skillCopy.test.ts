import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isSkillCopy} from './skillCopy.ts';

test('the setup prompt counts in every form the site shows it, other copies do not', () => {
  for (const text of [
    'Set up Antseed for me: https://antseed.com/skill.md',
    'Set up Antseed for me: https://antseed.com/skill.md?r=x1 and connect Codex',
    'gh skill install Antseed/antseed join-buyer',
  ]) assert.equal(isSkillCopy(text), true, text);
  for (const text of ['npm install -g @antseed/cli', 'https://antseed.com/get-started/', 'gh skill install Antseed/antseed antseed-videos']) {
    assert.equal(isSkillCopy(text), false, text);
  }
});
