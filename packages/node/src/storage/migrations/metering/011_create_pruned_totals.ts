import type { Migration } from '../../migrate.js';

/**
 * What retention pruning has deleted so far, in one row and naming no buyer,
 * so all-time totals can be told from the records that are left.
 */
export const migration: Migration = {
  version: 11,
  name: 'create_pruned_totals',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pruned_totals (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        requests INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        receipt_revenue_cents REAL NOT NULL,
        sessions INTEGER NOT NULL,
        max_event_rowid INTEGER NOT NULL,
        max_receipt_rowid INTEGER NOT NULL
      );
    `);
  },
};
