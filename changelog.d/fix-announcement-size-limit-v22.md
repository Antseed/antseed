### Fixed

- CLI and Node: a seller whose announcement is too large (131,072 signed bytes per metadata version, or 262,144 bytes as the JSON buyers download) is announced without the capabilities that `antseed seller start` fills in from the upstreams: context windows, output limits, quantization and reasoning efforts. Nothing you configured, prices included, is left out to make it fit, and versions that fit keep everything. Before, buyers got an older version, or could not find the seller at all.
- CLI and Node: the seller log names the affected metadata versions, and what to do about it, when one is first cut or first not served since the seller started, also when nothing can be announced. Before, that last case was only in the debug log.
- Node: when a running seller's service list grows and the new listing is refused, buyers keep getting the last valid one. Before, they could get the new list under the old signature, and dropped the seller.
