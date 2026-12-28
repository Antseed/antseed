import type { Migration } from '../../migrate.js';
import { migration as m001 } from './001_create_tables.js';
import { migration as m002 } from './002_add_auth_sig_columns.js';
import { migration as m003 } from './003_create_service_totals.js';
import { migration as m004 } from './004_add_channel_kind.js';
import { migration as m005 } from './005_add_output_images.js';
import { migration as m006 } from './006_add_video_payments.js';
import { migration as m007 } from './007_add_input_characters.js';
import { migration as m008 } from './008_add_buyer_status_index.js';
import { migration as m009 } from './009_create_ended_channel_notices.js';
import { migration as m010 } from './010_add_ended_notice_retry_columns.js';
import { migration as m011 } from './011_create_channel_workers.js';
import { migration as m012 } from './012_add_ended_notice_pool.js';
import { migration as m013 } from './013_create_inference_receipts.js';

export const channelMigrations: Migration[] = [m001, m002, m003, m004, m005, m006, m007, m008, m009, m010, m011, m012, m013];
