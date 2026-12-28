### Fixed

- CLI and Node: a seller whose announcement is too large (131,072 signed bytes per metadata version, or 262,144 bytes as the JSON buyers download) is announced without the capabilities that `antseed seller start` fills in from the upstreams: context windows, output limits, quantization and reasoning efforts. Nothing you configured, prices included, is left out to make it fit, and versions that fit keep everything. Before, buyers got an older version, or could not find the seller at all.
- CLI and Node: the seller log says when an announcement was cut or a metadata version is too large to serve, and what to do about it, also when nothing can be announced. Before, that last case was only in the debug log. It says so once for each version, until everything fits again.
- Node: when a running seller's service list grows and the new listing is refused, buyers keep getting the last valid one. Before, they could get the new list under the old signature, and dropped the seller.
