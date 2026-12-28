import assert from 'node:assert/strict';
import {test} from 'node:test';
import {agentPrompt, skillTag} from './agentPrompt.ts';

test('without a tag the prompt points at the plain skill', () => {
  assert.equal(agentPrompt(null), 'Set up Antseed for me: https://antseed.com/skill.md');
});

test('with a tag the prompt points at the tagged skill path', () => {
  assert.equal(agentPrompt('free-pie'), 'Set up Antseed for me: https://antseed.com/r/free-pie/skill.md');
});

test('the tag is the campaign, then the content', () => {
  assert.equal(skillTag('?utm_campaign=free&utm_content=pie'), 'free-pie');
  assert.equal(skillTag('?utm_campaign=free'), 'free');
  assert.equal(skillTag('?utm_source=x&utm_campaign=Free&utm_content=Pie'), 'free-pie');
});

test('no campaign, no tag', () => {
  assert.equal(skillTag(''), null);
  assert.equal(skillTag('?utm_content=pie'), null);
  assert.equal(skillTag('?utm_campaign=%2F%2F'), null);
});

test('the tag is one readable path segment', () => {
  assert.equal(skillTag('?utm_campaign=Spring Sale!&utm_content=../a/b'), 'spring-sale-a-b');
  const long = skillTag(`?utm_campaign=${'a'.repeat(30)}&utm_content=${'b'.repeat(30)}`)!;
  assert.equal(long.length, 40);
  assert.match(long, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.equal(skillTag(`?utm_campaign=${'a'.repeat(39)}&utm_content=b`), 'a'.repeat(39));
});
