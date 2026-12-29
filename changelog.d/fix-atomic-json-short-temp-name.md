### Fixed

- provider-core: a JSON file a plugin saves (Codex `auth.json`, Venice video download links, Runware failed video jobs) whose name is close to the file system's 255-byte limit is written again. Its temporary file was named after it plus 17 bytes, so such a write failed with a name too long; the temporary file now has a short name of its own in the same directory.
