# Changelog entries

Each pull request with a user-facing change adds one file here instead of editing `CHANGELOG.md`, so two pull requests never change the same lines. A release moves its entries into `CHANGELOG.md`, tags each with its pull request and author, and deletes the files it emptied. Don't write the tag yourself.

- **Name:** your branch with slashes as dashes, `fix/slow-images` → `changelog.d/fix-slow-images.md`. If the name is taken or says nothing (`main`, `patch-1`), pick another.
- **Content:** bullets under `### Added`, `### Changed`, `### Removed` or `### Fixed`; one file can hold several. Start each with a label, what it affects and a colon (`CLI:`, `Node and CLI:`), and say what changed for users. Indent the lines that continue a bullet, and nested bullets, by two spaces.
- **Label:** it also decides which release takes the entry.
  - `Desktop:` alone: the desktop release. Use it for a change that ships only in the desktop app.
  - A package, by its name with or without `@antseed/` (`provider-openai:`, `relay:`), or `CLI` or `Node`: the npm release that publishes it. With several (`relay and payments:`), the first release that publishes one of them. Among other words, write a one-word name in full: `Operators (@antseed/relay):`.
  - Anything else: the next CLI release.
- **Public:** no seller names, peer ids, wallet addresses, emails or local paths.

```markdown
### Added

- CLI: `antseed example` prints an example.

### Fixed

- Node: a dropped connection is retried once.
  - The retry keeps the same seller.
```

Check it with `node scripts/changelog.mjs check`; CI runs the same check.
