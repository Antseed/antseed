/** What a release contains, read from the git history. `git` runs a git command and returns its output, trimmed. */

const BUMP_TITLE = /^chore(\((desktop|release)\))?: Bump /i;

/**
 * The commit that set the version before this one in a package.json: what changed after it is what the release ships. A
 * bump that merged main after setting its version, as some did before the publish skill had them start over, already
 * shipped a few of those changes.
 */
export const previousBump = (git, packageJson) => git('log', '-2', '--format=%H', '-G"version": ', '--', packageJson).split('\n')[1];

/** The newest commit of main in this build. A release is built from its bump branch, so HEAD need not be on main. */
function newestOfMain(git) {
  const later = git('rev-list', '--first-parent', 'origin/main', '--not', 'HEAD');
  return later ? `${later.split('\n').at(-1)}^1` : 'origin/main';
}

/** Pull requests merged into main since `since` that this build has, newest first, without version bumps. */
export function mergedPulls(git, since) {
  const pulls = [];
  if (!since) return pulls;
  for (const line of git('log', '--merges', '--first-parent', '--format=%H%x09%s%x09%b', `${since}..${newestOfMain(git)}`).split('\n')) {
    const [commit, subject, title] = line.split('\t');
    const match = /^Merge pull request #(\d+) from /.exec(subject ?? '');
    if (match && title && !BUMP_TITLE.test(title)) pulls.push({ number: Number(match[1]), title: title.trim(), commit });
  }
  return pulls;
}
