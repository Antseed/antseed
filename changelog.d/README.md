# Changelog entries

Each pull request with a user-facing change adds one file here instead of editing `CHANGELOG.md`, so two pull requests never change the same lines. The release moves the entries into `CHANGELOG.md` and deletes the files.

- **Name:** your branch with slashes as dashes, `fix/slow-images` → `changelog.d/fix-slow-images.md`. If the name is taken or says nothing (`main`, `patch-1`), pick another.
- **Content:** bullets under `### Added`, `### Changed`, `### Removed` or `### Fixed`; one file can hold several. Start each with a label, what it affects and a colon (`CLI:`, `Node and CLI:`), and say what changed for users. Two labels decide which release takes the entry: `Desktop:` alone is for a change that ships only in the desktop app, and a plugin's package name (`provider-openai:`) for a change in that plugin. Indent the lines that continue a bullet, and nested bullets, by two spaces.
- **Public:** no seller names, peer ids, wallet addresses, emails or local paths.

```markdown
### Added

- CLI: `antseed example` prints an example.

### Fixed

- Node: a dropped connection is retried once.
  - The retry keeps the same seller.
```

Check it with `node scripts/changelog.mjs check`; CI runs the same check.
