### Fixed

- Node and CLI: one slow answer no longer keeps a fast seller out of adaptive routing. A single answer now moves the first-token time recorded for a seller only a bounded step, and an old slow time fades while the seller gives no new one, so the seller gets requests again long before its record expires. A seller that is slow every time still ranks behind faster ones.
