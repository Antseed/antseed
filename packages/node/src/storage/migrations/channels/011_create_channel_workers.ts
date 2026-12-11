import type { Migration } from '../../migrate.js';

/**
 * Colony-pool workers whose answers on a channel reached its buyer: the only
 * new workers a later auth on the channel may credit. Kept on disk so a seller
 * that restarts still knows them.
 */
export const migration: Migration = {
  version: 11,
  name: 'create_channel_workers',
  up: (db) => {
    db.exec(
      'CREATE TABLE IF NOT EXISTS payment_channel_workers (session_id TEXT NOT NULL, worker TEXT NOT NULL, PRIMARY KEY (session_id, worker))',
    );
  },
};
