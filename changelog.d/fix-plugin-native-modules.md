### Fixed

- CLI: a plugin with native modules, such as the `colony-pool` provider, loads again. Plugins install with `--ignore-scripts`, so `better-sqlite3` and `node-datachannel` in the plugins folder have no compiled binding and `antseed seller start` failed with `Could not locate the bindings file`. A plugin now uses the CLI's own copy of those two modules, also after a plugin update or a Node upgrade with the CLI reinstalled, and nothing is built at startup. On Node older than 22.15, or when the versions do not match, the CLI prints the command to run instead.
