import { addColumnIfMissing, type Migration } from '../../migrate.js';

/**
 * What a call billed per request (not by tokens) charged, in USDC base units. It is kept beside the
 * signed receipt, not in it, so revenue can sum the exact charge instead of the receipt's rounded
 * cents. Token-billed receipts and older rows stay NULL.
 */
export const migration: Migration = {
  version: 11,
  name: 'add_receipt_charge',
  up: (db) => {
    addColumnIfMissing(db, 'usage_receipts', 'charge_usdc', 'INTEGER');
  },
};
