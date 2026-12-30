// Reading a fail point journal from disk, for everyone who does: the node's preload, the supervisor and tb.cli.
import { readFileSync } from 'node:fs';
import { failpointJournalPath, parseJournal } from './failpoints.mjs';

/** The entries of the journal next to a spec file; none when nothing was journaled yet. */
export function readJournal(specPath) {
  try { return parseJournal(readFileSync(failpointJournalPath(specPath), 'utf8')); } catch { return []; }
}
