### Fixed

- cli: `antseed verifier run` no longer audits and pays for a seller again after a run was stopped halfway. A restart reused a stopped run's answers only when that run had finished none of its models; now it reuses them for every model the run left unfinished.
