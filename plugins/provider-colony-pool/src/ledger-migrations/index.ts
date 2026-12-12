import type { Migration } from '@antseed/node';
import { migration as m001 } from './001_create_tables.js';

/** The worker ledger's schema, applied in order by runMigrations. */
export const ledgerMigrations: Migration[] = [m001];
