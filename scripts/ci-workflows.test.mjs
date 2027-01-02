// The rules every GitHub workflow in this repository follows, checked on the parsed files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { loadYaml } from './pr-guard.mjs';

const YAML = loadYaml();
const DIR = new URL('../.github/workflows/', import.meta.url);
const workflows = Object.fromEntries(readdirSync(DIR).filter((name) => /\.ya?ml$/.test(name))
  .map((name) => [name, YAML.parse(readFileSync(new URL(name, DIR), 'utf8'))]));

const PINNED = /^[^@\s]+@[0-9a-f]{40}$/;
const MAIN_PUSH = ["github.event_name == 'push'", "github.ref == 'refs/heads/main'"];

/** The names of the events that start a workflow; `on` is a name, a list of names or a mapping. */
function triggers({ on }) {
  if (typeof on === 'string') return [on];
  return Array.isArray(on) ? on : Object.keys(on ?? {});
}

/** What a workflow does against the rules, as messages. */
function problems(workflow) {
  const out = [];
  const events = triggers(workflow);
  if (workflow.permissions === undefined) out.push('has no top-level permissions');
  // Anyone can comment on an issue or PR, and the run gets the base repository's secrets.
  if (events.includes('issue_comment')) out.push('runs on issue_comment');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const { uses, if: condition, with: inputs } of [job, ...(job.steps ?? [])]) {
      if (!uses || uses.startsWith('./')) continue;
      const action = uses.split('@')[0];
      if (!PINNED.test(uses)) out.push(`${id}: ${uses} is not pinned to a commit`);
      if (action === 'actions/checkout' && inputs?.['persist-credentials'] !== false) out.push(`${id}: checkout leaves the token in .git/config`);
      // `||` could let another event past the two conditions.
      const mainOnly = MAIN_PUSH.every((part) => condition?.includes(part)) && !condition.includes('||');
      if (action === 'actions/cache/save' && !mainOnly) out.push(`${id}: saves a cache outside a push to main`);
      // The combined action also saves, at the end of the job.
      if (action === 'actions/cache' && events.some((event) => event.startsWith('pull_request'))) out.push(`${id}: saves a cache on a pull request`);
    }
  }
  return out;
}

test('every workflow follows the rules', () => {
  assert.ok(workflows['ci.yml'] && workflows['release-desktop.yml']);
  for (const [name, workflow] of Object.entries(workflows)) assert.deepEqual(problems(workflow), [], name);
});

test('the jobs that sign the desktop app run in the protected environment', () => {
  const { jobs } = workflows['release-desktop.yml'];
  for (const id of ['mac', 'win']) assert.equal(jobs[id].environment, 'release-signing', id);
});

test('one job saves the contracts cache', () => {
  const saving = Object.entries(workflows['ci.yml'].jobs)
    .filter(([, { steps }]) => steps.some(({ uses }) => uses?.startsWith('actions/cache/save@'))).map(([id]) => id);
  assert.deepEqual(saving, ['e2e-payment']);
});

test('a workflow against a rule is reported', () => {
  const sha = 'a'.repeat(40);
  const on = { push: null, pull_request: null };
  const step = (...steps) => ({ on, permissions: {}, jobs: { a: { steps } } });
  const save = (condition) => step({ uses: `actions/cache/save@${sha}`, if: condition });
  const main = MAIN_PUSH.join(' && ');
  for (const [workflow, expected] of [
    [{ on, jobs: {} }, ['has no top-level permissions']],
    [{ on: 'issue_comment', permissions: {}, jobs: {} }, ['runs on issue_comment']],
    [{ on: ['push', 'issue_comment'], permissions: {}, jobs: {} }, ['runs on issue_comment']],
    [step({ uses: 'owner/action@v1' }), ['a: owner/action@v1 is not pinned to a commit']],
    [{ on, permissions: {}, jobs: { a: { uses: 'owner/repo/.github/workflows/x.yml@main' } } }, ['a: owner/repo/.github/workflows/x.yml@main is not pinned to a commit']],
    [step({ uses: `actions/checkout@${sha}` }), ['a: checkout leaves the token in .git/config']],
    [step({ uses: `actions/cache@${sha}` }), ['a: saves a cache on a pull request']],
    [save(undefined), ['a: saves a cache outside a push to main']],
    [save(`${main} || always()`), ['a: saves a cache outside a push to main']],
    [save(main), []],
    [step({ run: 'true' }, { uses: './.github/actions/x' }, { uses: `actions/checkout@${sha}`, with: { 'persist-credentials': false } }), []],
  ]) assert.deepEqual(problems(workflow), expected);
});
