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

/** Whether a step's `if` lets it run only on a push to main: both comparisons, joined by `&&` with nothing else but a
 * check that a restore step missed the cache. */
function onlyOnMainPush(condition) {
  if (typeof condition !== 'string') return false;
  const terms = condition.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1').split('&&').map((term) => term.trim().replace(/\s+/g, ' '));
  const others = terms.filter((term) => !MAIN_PUSH.includes(term));
  return MAIN_PUSH.every((term) => terms.includes(term)) && others.every((term) => /^steps\.[\w-]+\.outputs\.cache-hit != 'true'$/.test(term));
}

/** The action a step or job uses, without its ref. GitHub ignores the case of its name. */
const actionOf = ({ uses }) => uses?.split('@')[0].toLowerCase();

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
    for (const step of [job, ...(job.steps ?? [])]) {
      const { uses, if: condition, with: inputs } = step;
      if (!uses || uses.startsWith('./')) continue;
      const action = actionOf(step);
      if (!PINNED.test(uses)) out.push(`${id}: ${uses} is not pinned to a commit`);
      if (action === 'actions/checkout' && inputs?.['persist-credentials'] !== false) out.push(`${id}: checkout leaves the token in .git/config`);
      if (action === 'actions/cache/save' && !onlyOnMainPush(condition)) out.push(`${id}: saves a cache outside a push to main`);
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

test('the macOS installers are uploaded only when the build verified them', () => {
  const uploads = workflows['release-desktop.yml'].jobs.mac.steps.filter((step) => actionOf(step) === 'actions/upload-artifact');
  assert.deepEqual(uploads.map((step) => step.if), [undefined]);
});

test('one step in all workflows saves a cache: the contracts, on a push to main that missed it', () => {
  const saves = Object.entries(workflows).flatMap(([name, { jobs }]) => Object.entries(jobs)
    .flatMap(([id, { steps = [] }]) => steps.filter((step) => actionOf(step) === 'actions/cache/save').map((step) => [name, id, step.if])));
  assert.deepEqual(saves, [['ci.yml', 'e2e-payment', [...MAIN_PUSH, "steps.contracts-cache.outputs.cache-hit != 'true'"].join(' && ')]]);
});

test('the pull request checks run on the commits of the event, and no step prints whitespace errors itself', () => {
  const { steps } = workflows['ci.yml'].jobs['fast-checks'];
  const [hygiene] = steps.filter(({ run }) => run?.includes('pr-hygiene.mjs'));
  assert.equal(hygiene.run, 'node scripts/pr-hygiene.mjs --base "$BASE_SHA" --head "$HEAD_SHA" --merge "$MERGE_SHA"');
  assert.deepEqual(hygiene.env, { BASE_SHA: '${{ github.event.pull_request.base.sha }}', HEAD_SHA: '${{ github.event.pull_request.head.sha }}', MERGE_SHA: '${{ github.sha }}' });
  for (const [name, { jobs }] of Object.entries(workflows)) {
    for (const { run } of Object.values(jobs).flatMap((job) => job.steps ?? [])) assert.doesNotMatch(run ?? '', /git diff.*--check/, name);
  }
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
    ...[`${main} || always()`, `always() || ${main}`, `!(${main})`, `(${MAIN_PUSH.join(' || ')}) && true`, `${main} && github.actor != 'x'`,
      MAIN_PUSH[0], MAIN_PUSH[1], MAIN_PUSH.map((term) => `!(${term})`).join(' && '), `contains("${main}", 'push')`, true, false,
    ].map((condition) => [save(condition), ['a: saves a cache outside a push to main']]),
    [save(main), []],
    [save(`\${{ ${[...MAIN_PUSH].reverse().join('\n && ')} && steps.x-1.outputs.cache-hit != 'true' }}`), []],
    [step({ uses: `Actions/Cache/Save@${sha}` }), ['a: saves a cache outside a push to main']],
    [step({ uses: `Actions/Checkout@${sha}`, if: true }), ['a: checkout leaves the token in .git/config']],
    [step({ uses: `ACTIONS/cache@${sha}` }), ['a: saves a cache on a pull request']],
    [step({ run: 'true' }, { uses: './.github/actions/x' }, { uses: `actions/checkout@${sha}`, with: { 'persist-credentials': false } }), []],
  ]) assert.deepEqual(problems(workflow), expected);
});
