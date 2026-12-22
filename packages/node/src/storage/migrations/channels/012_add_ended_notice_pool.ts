import type { Migration } from '../../migrate.js';

/**
 * An ended-channel notice names the colony pool contract that holds what its
 * channel settled, decided when the channel ended: a seller restarted without
 * that pool's provider or configuration still settles what the pool holds.
 */
export const migration: Migration = {
  version: 12,
  name: 'add_ended_notice_pool',
  up: (db) => {
    db.exec('ALTER TABLE ended_channel_notices ADD COLUMN pool_address TEXT');
  },
};
