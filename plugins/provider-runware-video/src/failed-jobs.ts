import { statSync } from 'node:fs';
import { join } from 'node:path';
import { readDurableJsonRecord, readJsonRecordStrict, writeJsonFileAtomic } from '@antseed/provider-core';
import { JOB_DEADLINE_MS } from './api.js';

export const FAILED_JOBS_FILE = 'runware-video-failed-jobs.json';
/**
 * How long after its job was accepted a record is kept: a day past the deadline. FAILED closed the job's channel, so a
 * seller clock set back after it, which would put the job before its deadline again, must still find the record.
 */
export const FAILED_JOB_RETENTION_MS = JOB_DEADLINE_MS + 24 * 60 * 60_000;

export interface FailedJob {
  acceptedAt: number;
  reason: string;
}

/**
 * The jobs reported failed, by Runware or at their deadline. FAILED closes a job's payment channel, so a later retrieve
 * answers the same and never delivers a video that could no longer be paid for. Kept in the seller's data directory,
 * which every Runware provider of the seller shares, so a restart keeps them; without one, in memory only. A record past
 * `FAILED_JOB_RETENTION_MS` is removed when the file is next read or written.
 */
export interface FailedJobStore {
  /** A job's failure, if it has one; `unreadable` while the saved file can't be read, when no job may be polled. */
  lookup(taskUUID: string): FailedJob | undefined | 'unreadable';
  /**
   * Records a failure. A failure only counts once it is saved: forgotten after a restart, it would let a later retrieve
   * deliver the video after FAILED closed its channel. False when it could not be saved, and then nothing is kept, unless
   * `keepUnsaved` (a failure reported either way): then this provider remembers it, and saves it with the next failure
   * it can save.
   */
  record(taskUUID: string, job: FailedJob, options?: { keepUnsaved?: boolean }): boolean;
}

export function failedJobStore(dataDir: string | undefined): FailedJobStore {
  let unreadableWarned = false;
  /** The saved file as it was when last read (time, size, inode): another provider's save changes it. */
  let readVersion: string | undefined;
  const fileVersion = (): string => {
    try {
      const { mtimeMs, size, ino } = statSync(join(dataDir!, FAILED_JOBS_FILE));
      return `${mtimeMs}:${size}:${ino}`;
    } catch {
      return 'none';
    }
  };
  /** The saved failures, or null while the file can't be read (read again at the next lookup). */
  const load = (): Map<string, FailedJob> | null => {
    if (!dataDir) return new Map();
    const version = fileVersion();
    try {
      // Read as on disk: a failure another write made visible counts once it is durable, as FAILED needs.
      const stored = readDurableJsonRecord(dataDir, FAILED_JOBS_FILE);
      const jobs = current(stored);
      unreadableWarned = false;
      readVersion = version;
      if (Object.keys(stored).length > jobs.size) save(jobs);
      return jobs;
    } catch (err) {
      if (!unreadableWarned) console.warn(`[runware-video] Could not read ${FAILED_JOBS_FILE}; jobs before their deadline are not polled until it can be read: ${message(err)}`);
      unreadableWarned = true;
      return null;
    }
  };
  /** Saves `jobs` merged with those the file holds, so one provider never drops another's; an unreadable file is kept. */
  const save = (jobs: Map<string, FailedJob>): boolean => {
    if (!dataDir) return true;
    try {
      const merged = new Map([...current(readJsonRecordStrict(dataDir, FAILED_JOBS_FILE)), ...jobs]);
      writeJsonFileAtomic(dataDir, FAILED_JOBS_FILE, Object.fromEntries(merged));
      return true;
    } catch (err) {
      console.warn(`[runware-video] Could not save failed jobs: ${message(err)}`);
      return false;
    }
  };
  let jobs = load();
  /** Failures reported though they could not be saved, until a save takes them. */
  const unsaved = new Map<string, FailedJob>();
  return {
    lookup(taskUUID) {
      const remembered = unsaved.get(taskUUID);
      if (remembered) return remembered;
      // Read again once another provider sharing the file saved to it. If it can't be, the failures already read still
      // count, but any other job may be one the change recorded failed, so it isn't polled.
      if (!jobs) jobs = load();
      else if (dataDir && fileVersion() !== readVersion) {
        const fresh = load();
        if (!fresh) return jobs.get(taskUUID) ?? 'unreadable';
        jobs = fresh;
      }
      return jobs ? jobs.get(taskUUID) : 'unreadable';
    },
    record(taskUUID, job, options) {
      for (const [id, saved] of unsaved) if (expired(saved)) unsaved.delete(id);
      jobs ??= load();
      if (jobs) {
        for (const [id, saved] of jobs) if (expired(saved)) jobs.delete(id);
        const added = new Map([...unsaved, [taskUUID, job]]);
        for (const [id, failed] of added) jobs.set(id, failed);
        if (save(jobs)) {
          unsaved.clear();
          return true;
        }
        for (const id of added.keys()) jobs.delete(id);
      }
      if (options?.keepUnsaved) unsaved.set(taskUUID, job);
      return false;
    },
  };
}

/** The failures in `stored` (a saved file's contents) still kept. */
function current(stored: Record<string, unknown>): Map<string, FailedJob> {
  const jobs = new Map<string, FailedJob>();
  for (const [taskUUID, job] of Object.entries(stored as Record<string, { acceptedAt?: unknown; reason?: unknown }>)) {
    if (typeof job?.acceptedAt === 'number' && typeof job.reason === 'string' && !expired({ acceptedAt: job.acceptedAt })) {
      jobs.set(taskUUID, { acceptedAt: job.acceptedAt, reason: job.reason });
    }
  }
  return jobs;
}

function expired(job: Pick<FailedJob, 'acceptedAt'>): boolean {
  return Date.now() - job.acceptedAt > FAILED_JOB_RETENTION_MS;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
