### Fixed

- CLI: a plugin with native modules, such as the `colony-pool` provider, loads after `antseed config seller add-provider` and after a plugin update. Plugins install with `--ignore-scripts`, so `better-sqlite3` and `node-datachannel` in the plugins folder had no compiled binding and `antseed seller start` failed with `Could not locate the bindings file`. The CLI now runs the install script of those two modules, and no other package, when the plugin's copy has no binding, and an existing install is repaired the next time the seller starts.
