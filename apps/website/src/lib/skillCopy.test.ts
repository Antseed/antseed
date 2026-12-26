import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isSkillCopy, xSkillCopyReporter} from './skillCopy.ts';

/** A page whose X pixel arrives after `loadsAfter` retries (never: Infinity), and what it was sent. */
function page(loadsAfter: number) {
  const sent: unknown[][] = [];
  const queue: (() => void)[] = [];
  let retries = 0;
  const report = xSkillCopyReporter(
    () => (retries >= loadsAfter ? (...args) => { sent.push(args); } : undefined),
    (retry) => { queue.push(retry); },
  );
  const settle = () => { while (queue.length) { retries++; queue.shift()!(); } };
  return {sent, report, settle, retries: () => retries};
}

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

test('a copy is sent to X as the "Skill prompt copied" event, once per page load', () => {
  const p = page(0);
  p.report();
  p.report();
  assert.deepEqual(p.sent, [['event', 'tw-rec5e-roh5w', {}]]);
});

test('a copy made before the X pixel has loaded is sent once it has', () => {
  const p = page(3);
  p.report();
  assert.equal(p.sent.length, 0);
  p.settle();
  assert.equal(p.sent.length, 1);
});

test('where the X pixel never loads it stops trying and sends nothing', () => {
  const p = page(Infinity);
  p.report();
  p.settle();
  assert.equal(p.sent.length, 0);
  assert.equal(p.retries(), 39);
});
