---
name: publish
description: Release Antseed — decide which @antseed/* packages need version bumps, apply them, validate the set, cut the CHANGELOG release section, and open the bump PR (publishing happens in CI); after a CLI release, pin and publish the TEE seller image and publish the gateway image, and release the desktop app when the release changes what the desktop runs.
disable-model-invocation: true
---

# Release Antseed (npm packages, TEE image, desktop)

Decide which public `@antseed/*` packages need a release, bump their versions, and open a PR. **This skill never runs `pnpm publish`** — actual publishing happens in the `Publish npm packages` GitHub Actions workflow (`.github/workflows/npm-publish.yml`), which the user triggers manually from the Actions tab after the bump PR merges. The committed version bumps ARE the publish decision: the workflow publishes exactly the packages whose version is not on the registry yet and skips everything else.

## Prerequisites

- Working directory is the monorepo root, on a new bump branch from the current main, so everything below runs on what will ship: `git fetch origin main && git checkout -b release/npm-bump-<YYYY-MM-DD> origin/main`.
- No npm login is needed — CI publishes with the `NPM_TOKEN` repo secret.

## Workflow

### 1. Find what changed since each package's last release

For every public package, list commits touching it since its version was last bumped:

```bash
for f in $(git ls-files 'packages/*/package.json' 'plugins/*/package.json' 'apps/*/package.json'); do
  node -e "process.exit(require('./$f').private ? 1 : 0)" || continue
  p=$(dirname $f)
  bump=$(git log origin/main -1 --format=%H -G'"version": ' -- $f)
  echo "=== $p"
  git log --oneline --no-merges $bump..origin/main -- $p
done
```

Judgment call per package: test-only and docs-only commits don't warrant a release on their own (the cascade below may still force the package). Runtime behavior changes do.

### 2. Compute the bump set (direct changes + pin cascade)

pnpm resolves `workspace:*` **regular dependencies** to exact versions at publish time. If a package is republished but a public dependent that pins it is not, npm installs of the dependent keep the old version and the fix silently never ships. So the bump set is the closure:

1. Start with the packages that changed (step 1).
2. Add every public dependent that declares one of them as a regular `workspace:` dependency, recursively.
3. Peer dependencies with ranges (e.g. provider-core/router-core/ant-agent declare `@antseed/node >=0.1.0`) do NOT cascade.

Known chains: cli + payments + ants pin node; node pins protocol/buyer-core/api-adapter; web-sdk pins buyer-core/protocol; all provider plugins pin provider-core; router-local pins router-core; cli and provider-colony-pool pin sealed-boots; cli also pins ants, gateway-console, payments, api-adapter, ant-agent, provider-core, connected-apps, telemetry; connected-apps pins protocol.

**Build-time bundles (not visible to the plan script):** `@antseed/gateway-console` compiles the ants web UI into its own bundle (`apps/gateway-console/vite.config.ts` aliases `@antseed/ants-web` → `apps/ants/web/src`). Any release-worthy change under `apps/ants/web/` therefore also requires a `@antseed/gateway-console` bump (which then cascades to cli), or the gateway's Staking page keeps the old UI. Before bumping, check for other such aliases: `grep -n "path.resolve(__dirname, '../" apps/*/vite.config.ts`.

Don't compute this by hand and hope — step 4 validates it mechanically.

### 3. Bump versions

Use a patch bump by default for every package, including packages with feature changes. Only use a minor or major bump when the user explicitly requests it. Bump only the computed set:

```bash
pnpm --filter @antseed/protocol \
     --filter @antseed/node \
     --filter @antseed/cli \
  exec npm version <patch|minor|major> --no-git-tag-version
```

Sanity-check which apps are public vs private if unsure (the set occasionally changes):

```bash
for d in apps/*/; do node -e "const p=require('./$d/package.json'); console.log((p.private?'[PRIV]':'[PUB] ')+p.name+'@'+p.version)"; done
```

### 4. Validate the set

```bash
node scripts/npm-publish-plan.mjs
```

This prints local vs registry versions with a PUBLISH/skip verdict per package and **hard-fails** on:
- a to-be-published package whose exact-pin dependent has no bump (cascade violation),
- a to-be-published package that pins a dependency whose source changed since its last bump (the dependent would ship against code npm doesn't have), or
- a local version behind npm latest (a previous release never committed its bumps).

The PUBLISH rows must exactly match the intended set, exit code 0. The CI workflow runs this same script as a gate before publishing.

### 5. Cut the changelog section

Merged PRs leave their entries as files in `changelog.d/` (PRs from before that folder: under `## Unreleased` in `CHANGELOG.md`). Every release moves its own into a dated section, in the bump PR itself. Never open a bump PR without this step.

```bash
node scripts/changelog.mjs cut            # npm release
node scripts/changelog.mjs cut --desktop  # desktop release, after bumping apps/desktop/package.json
```

- **npm** takes the entries whose label (`changelog.d/README.md`) names a package it publishes, and with the CLI also those that name none. They get a new section, `## <YYYY-MM-DD> — CLI <version>, Node <version>`; a release with neither of the two is named after all its packages. `### Packages` lists the versions npm doesn't have. If the changelog already lists one of them, the cut stops: finish that earlier publish first.
- **Desktop** takes the `- Desktop:` entries. They join the section of a CLI released the same day (which gets `### Desktop`, and `, Desktop <version>` in its heading). Without one, or if it has a desktop version already, they get a section of their own.

The text of the entries stays unchanged, files with nothing left are deleted, and the output lists what waits for a later release. A problem in an entry stops the cut before it changes anything.

Read the diff: `### Packages` must match the PUBLISH rows of step 4. To cut again before you commit, first undo it with `git checkout HEAD -- CHANGELOG.md changelog.d`.

**Right before merging the bump PR,** if main has moved, bring what merged meanwhile into this release. Start the bump over on the same branch, so that the version bump comes after everything the release ships (steps 1 and 4 and the release notes count from it):

```bash
git fetch origin main
git merge -s ours --no-commit origin/main   # joins main's history
git read-tree -u --reset origin/main        # and takes its files, without the old bump and cut
git commit -m "chore: start over from main"
```

Then do the bump again (steps 1 to 5, or for the desktop its version and `cut --desktop`), commit, push and wait for CI.

**After merging it,** release the bump PR's last commit, not main. The changelog was cut from that commit and CI tested it, so a PR that merged since is not in the build and waits for the next release with its entry. Tag the commit:

```bash
commit=$(gh pr view <bump PR> --json headRefOid --jq .headRefOid)
tag=npm-$(git rev-parse --short "$commit")   # desktop: tag=desktop-v<version>
git fetch origin main && git merge-base --is-ancestor "$commit" origin/main \
  && git tag "$tag" "$commit" && git push origin "$tag"   # no output: the PR is not merged yet
```

### 6. Open the bump PR

Never commit to main. On the bump branch, commit the changed `package.json` files, `CHANGELOG.md` and what the cut changed in `changelog.d/`, push, open a PR:

```bash
git add <changed package.json files> CHANGELOG.md changelog.d   # changelog.d: stages the deletions too
git commit -m "chore: bump versions for npm release"
git push -u origin release/npm-bump-<YYYY-MM-DD>
```

PR body: say the changelog section was cut, list the bumped packages grouped as "changed directly" (with a one-line reason each) vs "cascade (exact pins)", name the skipped packages, and note that the plan script validated the set. See PR #869 as a template.

### 7. Merge and publish through CI

The bump PR needs no review (AGENTS.md, Maintainers only): if main has moved, start it over first (step 5), then merge it with a merge commit once CI passes. Then, only when the user gave the go for this release, tag its last commit (step 5) and run the `Publish npm packages` workflow on that tag: `gh workflow run npm-publish.yml --ref <tag>` (with `-f dry_run=true` first to see the plan, if in doubt). The workflow installs, re-validates the plan, bakes `ANTSEED_COMPARABLE_PRICES_URL` into the release artifacts, builds, runs the full test suite, publishes with `pnpm publish`, and creates the `cli-v<version>` GitHub release with notes from `scripts/github-release-notes.mjs` (packages, pull requests, Thanks).

Never run `pnpm publish` or `npm publish` yourself.

### 8. Verify after the workflow succeeds (read-only)

```bash
node scripts/npm-publish-plan.mjs        # should report 0 packages to publish
tmpdir=$(mktemp -d) && cd "$tmpdir" && npm install @antseed/cli@latest --ignore-scripts \
  && npm ls @antseed/node && cd - && rm -rf "$tmpdir"
```

Confirm exactly ONE `@antseed/node` version appears (the 0.1.139 incident check), no `workspace:` specs in published manifests, and — if the cli was released — that `node_modules/@antseed/cli/dist/generated/baked-defaults.js` contains the comparable-prices URL.

### 9. Release the TEE seller image (when `@antseed/cli` was released)

The TEE seller image (`deploy/tee-seller`) installs an exact CLI from a committed lockfile and never updates itself, so TEE sellers get a release only through a new image. After every release that includes a new `@antseed/cli`:

1. Wait until the new CLI installs from the registry: a fresh `npm install @antseed/cli@<version> --prefer-online` must succeed (the registry can serve the manifest minutes before every tarball).
2. Pin the lock to it and check it:

   ```bash
   git checkout -b feat/tee-seller-lock-<version> origin/main
   node deploy/tee-seller/update-lock.mjs <version>   # pins the CLI and the verifier it pins
   tmp=$(mktemp -d) && cp deploy/tee-seller/{package.json,package-lock.json,check-lock.mjs} "$tmp" \
     && (cd "$tmp" && npm ci --ignore-scripts && node check-lock.mjs) && rm -rf "$tmp"
   ```

3. Commit `deploy/tee-seller/package.json` and `package-lock.json`, open the PR and merge it right away, like the bump PR: it only pins published versions, and `check-lock.mjs` gates the image build.
4. Run the **Publish TEE seller image** workflow on main: `gh workflow run tee-seller-image.yml --ref main`. It builds, pushes and signs the image; its run summary shows the digest.
5. Verify the image before announcing it:
   - its build record verifies with the verifier the CLI pins: `verifyImageBuild(await imageBuildRecord(<digest>))` must list the digest (or `gh attestation verify oci://ghcr.io/antseed/tee-seller@<digest> --repo Antseed/antseed`). The package's exports don't include `dist/image-provenance.js`, so import it by file path from an install of the lock:

     ```bash
     tmp=$(mktemp -d) && cp deploy/tee-seller/{package.json,package-lock.json} "$tmp" \
       && (cd "$tmp" && npm ci --ignore-scripts && node --input-type=module -e '
         const { imageBuildRecord, verifyImageBuild } = await import("./node_modules/@antseed/antseed-verifier/dist/image-provenance.js")
         console.log(JSON.stringify(await verifyImageBuild(await imageBuildRecord(process.argv[1])), null, 2))' sha256:<digest>) \
       && rm -rf "$tmp"
     ```
   - it pulls without logging in (GHCR answers the manifest anonymously);
   - its config still exposes `6882/tcp` and `6881/udp` (Google Confidential Space opens only exposed ports).
6. Report the digest so TEE sellers can move to it (docs: "Upgrade to a new image"). No approval PR is needed: buyers accept images the workflow builds from main by their build record.

### 9b. Publish the gateway image (when `@antseed/cli` was released)

The gateway image (`deploy/gateway`) installs an exact CLI and never updates itself. The npm publish run publishes it by itself: once it creates the `cli-v<version>` release, its **Gateway image** job runs `gateway-image.yml` for that version. It waits until the CLI installs from npm, then builds. Check that job passed: if it failed, was skipped, or the run made no release (the release already existed), run the **Publish gateway image** workflow on main by hand: `gh workflow run gateway-image.yml --ref main -f version=<version>`. It builds linux/amd64 and linux/arm64, pushes `ghcr.io/antseed/gateway:<version>`, and `:latest` only when that version is npm's latest CLI (a rebuild of an older version leaves `latest` alone), and attests the build. Check that the image pulls without logging in and that `docker run --rm ghcr.io/antseed/gateway:<version> --version` prints the version.

### 10. Release the desktop app (when the release changes what the desktop runs)

The desktop bundles the CLI from the repository and runs it only as a buyer: its buyer proxy, the gateway, connected apps and the desktop's own code. It never starts a seller. So a CLI release ships in a desktop release only when it changes something the desktop runs. Decide from the commits in step 1:

- **Release the desktop** for a change to the buyer (`packages/buyer-core` behavior, the buyer proxy and routing in `apps/cli/src/proxy`), the gateway (`apps/cli/src/gateway`), connected apps (`packages/connected-apps`), the API translation the buyer uses (`packages/api-adapter`), shared protocol code the buyer reads (`packages/protocol`), `apps/desktop` itself, or anything else the desktop bundles and calls (`@antseed/ui`, `@antseed/wallet-config`, payments).
- **Skip it** when every change is seller-side only: the seller request handler, metering and payouts in `packages/node`, provider plugins, `antseed seller ...` and `antseed config seller ...` commands, seller reporting and metrics. A new buyer-core export that only the seller calls is seller-side too. Tests, docs and build-only changes never need one.

Not sure? Read the diff of each runtime commit and ask whether the desktop calls the changed code; if it does, release. When you skip it, say so in the bump PR ("No desktop release: seller-side changes only"), and the next release that changes the desktop ships these commits with it.

1. Bump `apps/desktop/package.json` (patch) on a `chore/desktop-<version>` branch from the merged main, and cut the changelog as in step 5 (`node scripts/changelog.mjs cut --desktop`). Commit `CHANGELOG.md` and `changelog.d` with it. Open `chore(desktop): Bump to <version>` (body: the CLI it bundles and the main PRs) and merge it once CI passes, like the npm bump PR: if main has moved, start it over first (step 5).
2. Push the tag `desktop-v<version>` on the bump PR's last commit (step 5). That starts the `Release Desktop` workflow for all platforms; don't also start it by hand. It creates the draft `v<version>` with notes from `scripts/github-release-notes.mjs --desktop` (pull requests since the previous desktop bump, and Thanks for outside authors of desktop changes), builds and signs every platform, and publishes the release as latest once all of them uploaded.
3. Check the published release: not a draft, marked latest, notes present, and the assets for macOS (dmg, zip, `desktop-mac.yml` and the bridge `latest-mac.yml`), Windows (exe, `latest.yml`) and Linux (AppImage, deb, `latest-linux*.yml`). A failed platform leaves the draft unpublished: rerun the failed job, and the release publishes when it passes.

Reviewant posts each release's thank-yous on its own (step 7 for npm, here for desktop): when a release with a Thanks section is published, every credited PR gets a comment from the maintainer who merged it.

## Important notes

- The old flow (local `pnpm publish` from the `antseed-publish` worktree) is retired; CI owns publishing. If an emergency ever forces a local publish, it must be `pnpm publish` (never `npm publish`) and the version bumps must still land on main.
- Private packages (`e2e`, `@antseed/desktop`, `@antseed/website`, `@antseed/ui`) are never published; pnpm skips them automatically.
- Update this skill and the workflow's `--filter` set if a new public package appears.

## Publishable packages (for reference)

```
packages/*   @antseed/node, @antseed/protocol, @antseed/buyer-core,
             @antseed/api-adapter, @antseed/ant-agent,
             @antseed/provider-core, @antseed/router-core, @antseed/web-sdk,
             @antseed/sealed-boots
plugins/*    provider-anthropic, provider-claude-code, provider-claude-oauth,
             provider-openai, provider-openai-responses, provider-local-llm,
             provider-typesafe, provider-venice-video, provider-fal-video,
             provider-fal-image, provider-alibaba-video, provider-runware-video, provider-runware-image,
             provider-irp-router, provider-free-model-router, router-local
apps/*       @antseed/cli, @antseed/payments
             @antseed/ants, @antseed/relay, @antseed/gateway-console
```
