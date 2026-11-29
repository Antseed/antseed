import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The seller's accepted Runware jobs, saved in its data directory so they survive a restart. */
export const JOBS_FILE = 'runware-video-jobs.json';
/** A job still queued or processing this long after it was accepted is reported failed: Runware answers `processing` forever for a task it lost. */
export const JOB_DEADLINE_MS = 60 * 60_000;
/** How long a finished job is remembered, so the buyer can download it again. */
export const JOB_RETENTION_MS = 24 * 60 * 60_000;
/** The most jobs remembered; past it the oldest with nothing left to delete are forgotten first. */
export const MAX_JOBS = 10_000;

export interface RunwareJob {
  acceptedAt: number;
  /** Inputs stored in the seller's Runware account for this job and not yet confirmed deleted. */
  media: string[];
  /** The job delivered or failed, so its inputs can go. */
  ended: boolean;
}

/** Deletes stored inputs and returns the ones Runware confirmed gone (deleted, or already unknown to it). */
export type DeleteMedia = (mediaUUIDs: string[]) => Promise<Set<string>>;

/**
 * Accepted jobs and the buyer inputs each one stored upstream. Inputs are deleted once their job ends, or once it
 * passes the deadline without being fetched, and kept (and retried by `sweep`) until Runware confirms the delete.
 */
export class RunwareJobs {
  private readonly jobs = new Map<string, RunwareJob>();

  constructor(
    private readonly dataDir: string | undefined,
    private readonly deleteMedia: DeleteMedia,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  get(taskUUID: string): RunwareJob | undefined {
    return this.jobs.get(taskUUID);
  }

  /** Whether a job still queued or processing has outlived the deadline. */
  expired(job: RunwareJob): boolean {
    return this.now() - job.acceptedAt > JOB_DEADLINE_MS;
  }

  accept(taskUUID: string, media: string[]): void {
    this.jobs.set(taskUUID, { acceptedAt: this.now(), media: [...media], ended: false });
    this.prune();
    this.save();
  }

  /** Inputs stored for a create that never became a job (refused, or another upload failed): deleted now, retried by `sweep`. */
  async discard(media: string[]): Promise<void> {
    if (media.length === 0) return;
    const key = `discarded:${randomUUID()}`;
    this.jobs.set(key, { acceptedAt: this.now(), media: [...media], ended: true });
    this.save();
    await this.end(key);
  }

  /** The job delivered or failed: deletes its inputs. */
  async end(taskUUID: string): Promise<void> {
    const job = this.jobs.get(taskUUID);
    if (!job) return;
    if (!job.ended) {
      job.ended = true;
      this.save();
    }
    await this.deleteInputs([job]);
  }

  /** Retries deletes that failed and deletes the inputs of jobs abandoned past the deadline; forgets old jobs. */
  async sweep(): Promise<void> {
    await this.deleteInputs([...this.jobs.values()].filter(job => job.media.length > 0 && (job.ended || this.expired(job))));
    this.prune();
    this.save();
  }

  private async deleteInputs(jobs: RunwareJob[]): Promise<void> {
    const media = jobs.flatMap(job => job.media);
    if (media.length === 0) return;
    let gone: Set<string>;
    try {
      gone = await this.deleteMedia(media);
    } catch {
      return;
    }
    if (gone.size === 0) return;
    for (const job of jobs) job.media = job.media.filter(uuid => !gone.has(uuid));
    this.save();
  }

  private prune(): void {
    const now = this.now();
    for (const [taskUUID, job] of this.jobs) {
      if (job.media.length === 0 && now - job.acceptedAt > JOB_RETENTION_MS) this.jobs.delete(taskUUID);
    }
    if (this.jobs.size <= MAX_JOBS) return;
    const oldest = [...this.jobs.entries()].sort(([, a], [, b]) => Number(a.media.length > 0) - Number(b.media.length > 0) || a.acceptedAt - b.acceptedAt);
    for (const [taskUUID] of oldest.slice(0, this.jobs.size - MAX_JOBS)) this.jobs.delete(taskUUID);
  }

  private load(): void {
    if (!this.dataDir) return;
    try {
      const stored = JSON.parse(readFileSync(join(this.dataDir, JOBS_FILE), 'utf8')) as Record<string, Partial<RunwareJob>>;
      for (const [taskUUID, job] of Object.entries(stored)) {
        if (typeof job?.acceptedAt !== 'number' || !Array.isArray(job.media)) continue;
        this.jobs.set(taskUUID, { acceptedAt: job.acceptedAt, media: job.media.filter((m): m is string => typeof m === 'string'), ended: job.ended === true });
      }
    } catch {
      // No saved jobs yet, or an unreadable file: start empty.
    }
  }

  private save(): void {
    if (!this.dataDir) return;
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const file = join(this.dataDir, JOBS_FILE);
      writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(this.jobs)), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      console.warn(`[runware-video] Could not save jobs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
