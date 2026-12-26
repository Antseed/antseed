import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergedPulls, previousBump } from './release-history.mjs';

/** A repository whose main has version 0.1.0, with helpers that act like GitHub. */
function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'release-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
  const git = (...args) => execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (file, text) => {
    writeFileSync(join(cwd, file), text);
    git('add', '-A');
    git('commit', '-qm', `edit ${file}`);
  };
  const merge = (branch, number, title) => {
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', branch, '-m', `Merge pull request #${number} from someone/${branch}`, '-m', title);
    git('update-ref', 'refs/remotes/origin/main', 'main');
  };
  git('init', '-q', '-b', 'main');
  commit('package.json', '{ "version": "0.1.0" }\n');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  return {
    git,
    merge,
    bump: (version) => commit('package.json', `{ "version": "${version}" }\n`),
    pull: (number) => {
      git('checkout', '-q', '-b', `pr-${number}`, 'main');
      commit(`${number}.txt`, 'change\n');
      merge(`pr-${number}`, number, `fix: change ${number}`);
    },
    // The commands of the publish skill, step 5.
    startOver: (branch) => {
      git('checkout', '-q', branch);
      git('merge', '-q', '-s', 'ours', '--no-commit', 'origin/main');
      git('read-tree', '-u', '--reset', 'origin/main');
      git('commit', '-qm', 'chore: start over from main');
    },
    pulls: () => mergedPulls(git, previousBump(git, 'package.json')).map(({ number }) => number),
  };
}

test('each release lists the pull requests it has, once, when some merge while its bump is open', (t) => {
  const { git, merge, bump, pull, startOver, pulls } = repository(t);
  pull(1);
  git('checkout', '-q', '-b', 'bump-1', 'main');
  bump('0.1.1');
  pull(2);
  startOver('bump-1');
  bump('0.1.1');
  pull(3);
  merge('bump-1', 4, 'chore: Bump versions');
  git('checkout', '-q', 'bump-1');
  assert.deepEqual(pulls(), [2, 1]);

  pull(5);
  git('checkout', '-q', '-b', 'bump-2', 'main');
  bump('0.1.2');
  pull(6);
  merge('bump-2', 7, 'chore: Bump versions');
  assert.deepEqual(pulls(), [6, 5, 3]);
  git('checkout', '-q', 'bump-2');
  assert.deepEqual(pulls(), [5, 3]);
});

test('a build from main lists everything merged since the previous bump, whatever other merges are called', (t) => {
  const { git, merge, bump, pull, pulls } = repository(t);
  git('checkout', '-q', '-b', 'bump-1', 'main');
  bump('0.1.1');
  merge('bump-1', 1, 'chore: Bump versions');
  pull(2);
  git('checkout', '-q', '-b', 'side', 'main~1');
  git('commit', '-q', '--allow-empty', '-m', 'side');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', 'side', '-m', "Merge branch 'main' into side");
  pull(3);
  git('checkout', '-q', '-b', 'bump-2', 'main');
  bump('0.1.2');
  merge('bump-2', 4, 'chore(release): Bump npm package versions');
  assert.deepEqual(pulls(), [3, 2]);
});
