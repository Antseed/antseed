### Fixed

- CLI and Node: a seller whose announcement is too large (131,072 signed bytes per metadata version, or 262,144 bytes as the JSON buyers download) is announced without the capabilities its plugins read from the upstream at start, such as context windows and reasoning efforts. Nothing you configured, prices included, is left out to make it fit, and versions that fit keep everything. Before, buyers got an older version, or could not find the seller at all.
- CLI and Node: the seller log says when an announcement was cut or a metadata version is too large to serve, and what to do about it, also when nothing can be announced. Before, that last case was only in the debug log.
