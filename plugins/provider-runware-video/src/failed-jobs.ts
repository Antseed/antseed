import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readDurableJsonRecord, readJsonRecordStrict, writeJsonFileAtomic } from '@antseed/provider-core';
import { JOB_DEADLINE_MS } from './api.js';

/** The folder of failed jobs in the seller's data directory: one file per job, named by its task UUID. */
export const FAILED_JOBS_DIR = 'runware-video-failed-jobs';
/**
 * How long after its job was accepted a record is kept: a day past the deadline. FAILED closed the job's channel, so a
 * seller clock set back after it, which would put the job before its deadline again, must still find the record.
 */
export const FAILED_JOB_RETENTION_MS = JOB_DEADLINE_MS + 24 * 60 * 60_000;
/** How often saving a failure also removes the records past retention: each pass reads every record. */
const PRUNE_INTERVAL_MS = 60 * 60_000;

export interface FailedJob {
  acceptedAt: number;
  reason: string;
}

/**
 * The jobs reported failed, by Runware or at their deadline. FAILED closes a job's payment channel, so a later retrieve
 * answers the same and never delivers a video that could no longer be paid for. Each failure is its own file in the
 * seller's data directory, written once and synced, so the providers and seller processes sharing that directory never
 * overwrite one another's; without a data directory, they are kept in memory only. A record past
 * `FAILED_JOB_RETENTION_MS` is removed when the store opens, and when a failure is saved at most once an hour.
 */
export interface FailedJobStore {
  /** A job's failure, if it has one; `unreadable` when its record can't be read, and then the job may not be polled. */
  lookup(taskUUID: string): FailedJob | undefined | 'unreadable';
  /**
   * Records a failure. A failure only counts once it is saved: forgotten after a restart, it would let a later retrieve
   * deliver the video after FAILED closed its channel. False when it could not be saved, and then nothing is kept, unless
   * `keepUnsaved` (a failure reported either way): then this provider remembers it, and saves it with the next failure
   * it can save. One already past `FAILED_JOB_RETENTION_MS` is not kept: its deadline ends it from the request ID alone.
   */
  record(taskUUID: string, job: FailedJob, options?: { keepUnsaved?: boolean }): boolean;
}

export function failedJobStore(dataDir: string | undefined): FailedJobStore {
  const dir = dataDir ? join(dataDir, FAILED_JOBS_DIR) : undefined;
  /** Without a data directory, every failure; with one, the failures reported though they couldn't be saved. */
  const memory = new Map<string, FailedJob>();
  /** Jobs whose unreadable record was logged already. */
  const warned = new Set<string>();
  const fileOf = (taskUUID: string) => `${taskUUID}.json`;
  const save = (folder: string, taskUUID: string, job: FailedJob): boolean => {
    try {
      writeJsonFileAtomic(folder, fileOf(taskUUID), job);
      return true;
    } catch (err) {
      console.warn(`[runware-video] Could not save a failed job: ${message(err)}`);
      return false;
    }
  };
  /** Removes the records past retention; one that can't be read is left for a later pass. */
  const prune = (folder: string) => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const job = failedJob(readJsonRecordStrict(folder, name));
        if (job && expired(job)) rmSync(join(folder, name), { force: true });
      } catch {
        // Left for a later pass.
      }
    }
  };
  let prunedAt = Date.now();
  if (dir) prune(dir);
  return {
    lookup(taskUUID) {
      const remembered = memory.get(taskUUID);
      if (remembered || !dir) return remembered;
      try {
        const stored = readDurableJsonRecord(dir, fileOf(taskUUID));
        if (stored === undefined) return undefined;
        return failedJob(stored) ?? 'unreadable';
      } catch (err) {
        if (!warned.has(taskUUID)) console.warn(`[runware-video] Could not read the record of job ${taskUUID}; it is not polled until it can be: ${message(err)}`);
        warned.add(taskUUID);
        return 'unreadable';
      }
    },
    record(taskUUID, job, options) {
      if (expired(job)) return true;
      if (!dir) {
        memory.set(taskUUID, job);
        return true;
      }
      for (const [id, unsaved] of memory) {
        if (expired(unsaved) || save(dir, id, unsaved)) memory.delete(id);
      }
      if (save(dir, taskUUID, job)) {
        if (Date.now() - prunedAt >= PRUNE_INTERVAL_MS) {
          prunedAt = Date.now();
          prune(dir);
        }
        return true;
      }
      if (options?.keepUnsaved) memory.set(taskUUID, job);
      return false;
    },
  };
}

/** A saved record's failure, or undefined when it holds none. */
function failedJob(stored: Record<string, unknown> | undefined): FailedJob | undefined {
  return typeof stored?.acceptedAt === 'number' && typeof stored.reason === 'string' ? { acceptedAt: stored.acceptedAt, reason: stored.reason } : undefined;
}

function expired(job: Pick<FailedJob, 'acceptedAt'>): boolean {
  return Date.now() - job.acceptedAt > FAILED_JOB_RETENTION_MS;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
