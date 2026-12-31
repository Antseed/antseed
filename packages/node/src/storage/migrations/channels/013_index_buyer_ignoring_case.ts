import type { Migration } from '../../migrate.js';

/**
 * A buyer's channels are looked up whatever the case of its address, which the
 * index of migration 008 cannot serve: SQLite uses an index only for the
 * collation it was built with.
 */
export const migration: Migration = {
  version: 13,
  name: 'index_buyer_ignoring_case',
  up: (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_channels_role_buyer_nocase_status
        ON payment_channels(role, buyer_evm_addr COLLATE NOCASE, status);
      DROP INDEX IF EXISTS idx_channels_role_buyer_status;
    `);
  },
};
