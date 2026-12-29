### Fixed

- Node: a seller now accepts a buyer's ReserveAuth, SpendingAuth and free usage signatures only in the form the contracts verify (`v` of 27 or 28 and a low `s`) on every payment path, including one-off channels, reserve batches, top-ups and channel recovery. Before, a signature the contracts would refuse could be counted as paid and never settle. A stored signature in that form no longer counts as an accepted amount after a restart.
