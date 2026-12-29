import type { VerificationStorage } from './storage.js';

/** The error code of a request that needs its receipt kept while the receipt database takes none. */
export const RECEIPT_STORE_FAILED = 'receipt_store_failed';

const DAMAGED = /^SQLITE_(CORRUPT|NOTADB)/;

function codeOf(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code ?? '');
}

/** Whether another process only held the database for the moment: nothing is wrong with it. */
export function isReceiptStoreBusy(error: unknown): boolean {
  return /^SQLITE_(BUSY|LOCKED)/.test(codeOf(error));
}

/** What is wrong with the buyer's receipt database and what to do. Without its path: it can end up in published evidence. */
export function describeReceiptStoreFailure(error: unknown): string {
  return `the buyer's receipt database (verification.db) does not work: ${error instanceof Error ? error.message : String(error)}. `
    + 'Check that the disk is not full and the file is writable; if it is damaged, stop the buyer, '
    + 'move verification.db, verification.db-wal and verification.db-shm out of its data directory, and start it again';
}

/** Whether the buyer can keep the receipts sellers sign for it. A failure is reported once, not once per receipt. */
export class ReceiptStoreHealth {
  private failure: { message: string; permanent: boolean } | null = null;

  constructor(private readonly warn: (message: string) => void) {}

  /** `opened: false`: there is no database until the buyer starts again. */
  fail(error: unknown, { opened }: { opened: boolean }): void {
    if (isReceiptStoreBusy(error)) return;
    if (!this.failure) this.warn(describeReceiptStoreFailure(error));
    this.failure = { message: describeReceiptStoreFailure(error), permanent: !opened || DAMAGED.test(codeOf(error)) };
  }

  /** Why receipts can't be kept now, or null. A full disk or missing permission may be over: that is tried again. */
  error(storage: Pick<VerificationStorage, 'checkWritable'> | null): string | null {
    if (!this.failure || this.failure.permanent || !storage) return this.failure?.message ?? null;
    try {
      storage.checkWritable();
      this.failure = null;
    } catch (error) {
      this.fail(error, { opened: true });
    }
    return this.failure?.message ?? null;
  }
}
