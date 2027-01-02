import type { Migration } from '../../migrate.js';

/**
 * Inference receipts a seller issued on a channel (see
 * payments/seller-receipt-ledger.ts): what the worker signed and its
 * signature. Kept on disk because the proof of any one receipt needs every
 * receipt of its channel that the buyer signed in.
 *
 * A channel's anchor is the buyer's SpendingAuth that signed its first
 * `receipt_count` receipts in (the channel row keeps only the latest one,
 * which may carry another root), with the frontier of that tree, so that a
 * restart reads the receipts numbered above it and no others.
 */
export const migration: Migration = {
  version: 13,
  name: 'create_inference_receipts',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS inference_receipts (
        session_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        worker TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_hash TEXT NOT NULL,
        cost TEXT NOT NULL,
        cumulative_amount TEXT NOT NULL,
        served_at INTEGER NOT NULL,
        signature TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, idx)
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS inference_receipt_anchors (
        session_id TEXT PRIMARY KEY,
        receipt_count INTEGER NOT NULL,
        cumulative_amount TEXT NOT NULL,
        metadata TEXT NOT NULL,
        buyer_signature TEXT NOT NULL,
        frontier TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  },
};
