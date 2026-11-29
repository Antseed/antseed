import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** A job still queued or processing this long after it was accepted is reported failed: Runware answers `processing` forever for a task it lost. */
export const JOB_DEADLINE_MS = 60 * 60_000;
/** How long a finished job is remembered, so the buyer can download it again. */
export const JOB_RETENTION_MS = 24 * 60 * 60_000;
/** The most jobs remembered per Runware account; past it new creates are refused rather than forgetting work in flight. */
export const MAX_JOBS = 10_000;

/** A stable, non-secret name for a Runware account (its base URL and key), so each account keeps its own ledger. */
export function runwareAccountId(baseUrl: string, apiKey: string): string {
  return createHash('sha256').update(`${baseUrl}\n${apiKey}`).digest('hex').slice(0, 16);
}

/** The ledger file of one Runware account in the seller's data directory. */
export function jobsFileName(accountId: string): string {
  return `runware-video-jobs-${accountId}.json`;
}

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
 * One Runware account's accepted jobs and the buyer inputs each one stored upstream. Inputs are deleted once their
 * job ends, or once it passes the deadline without being fetched, and kept (and retried by `sweep`) until Runware
 * confirms the delete. Several providers on one seller can share an account and a data directory: each save merges
 * its own changes into the file instead of replacing it.
 */
export class RunwareJobs {
  private readonly jobs = new Map<string, RunwareJob>();
  private readonly changed = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly file: string | undefined;

  constructor(
    dataDir: string | undefined,
    accountId: string,
    private readonly deleteMedia: DeleteMedia,
    private readonly now: () => number = Date.now,
  ) {
    this.file = dataDir ? join(dataDir, jobsFileName(accountId)) : undefined;
    for (const [taskUUID, job] of Object.entries(this.read())) this.jobs.set(taskUUID, job);
  }

  /** A job this account accepted, including one another provider on the same account saved since. */
  get(taskUUID: string): RunwareJob | undefined {
    const known = this.jobs.get(taskUUID);
    if (known || this.removed.has(taskUUID)) return known;
    const saved = this.read()[taskUUID];
    if (saved) this.jobs.set(taskUUID, saved);
    return saved;
  }

  /** Whether a job still queued or processing has outlived the deadline. */
  expired(job: RunwareJob): boolean {
    return this.now() - job.acceptedAt > JOB_DEADLINE_MS;
  }

  /** Whether the ledger has no room for another job, after forgetting the ones it may. */
  full(): boolean {
    this.prune(MAX_JOBS - 1);
    return this.jobs.size >= MAX_JOBS;
  }

  accept(taskUUID: string, media: string[]): void {
    this.set(taskUUID, { acceptedAt: this.now(), media: [...media], ended: false });
    this.save();
  }

  /** Inputs stored for a create that never became a job (refused, or another upload failed): deleted now, retried by `sweep`. */
  async discard(media: string[]): Promise<void> {
    if (media.length === 0) return;
    const key = `discarded:${randomUUID()}`;
    this.set(key, { acceptedAt: this.now(), media: [...media], ended: true });
    this.save();
    await this.end(key);
  }

  /** The job delivered or failed: deletes its inputs. */
  async end(taskUUID: string): Promise<void> {
    const job = this.get(taskUUID);
    if (!job) return;
    if (!job.ended) {
      job.ended = true;
      this.changed.add(taskUUID);
      this.save();
    }
    await this.deleteInputs([taskUUID]);
  }

  /** Retries deletes that failed and deletes the inputs of jobs abandoned past the deadline; forgets old jobs. */
  async sweep(): Promise<void> {
    const pending = [...this.jobs].filter(([, job]) => job.media.length > 0 && (job.ended || this.expired(job))).map(([taskUUID]) => taskUUID);
    await this.deleteInputs(pending);
    this.prune();
    this.save();
  }

  private set(taskUUID: string, job: RunwareJob): void {
    this.jobs.set(taskUUID, job);
    this.removed.delete(taskUUID);
    this.changed.add(taskUUID);
  }

  private async deleteInputs(taskUUIDs: string[]): Promise<void> {
    const media = taskUUIDs.flatMap(taskUUID => this.jobs.get(taskUUID)?.media ?? []);
    if (media.length === 0) return;
    let gone: Set<string>;
    try {
      gone = await this.deleteMedia(media);
    } catch {
      return;
    }
    if (gone.size === 0) return;
    for (const taskUUID of taskUUIDs) {
      const job = this.jobs.get(taskUUID);
      if (!job) continue;
      job.media = job.media.filter(uuid => !gone.has(uuid));
      this.changed.add(taskUUID);
    }
    this.save();
  }

  /**
   * Forgets only jobs that are over (ended or past the deadline) with nothing left to delete: old ones, then the
   * oldest while more than `limit` are kept.
   */
  private prune(limit = MAX_JOBS): void {
    const now = this.now();
    const done = [...this.jobs]
      .filter(([, job]) => job.media.length === 0 && (job.ended || this.expired(job)))
      .sort(([, a], [, b]) => a.acceptedAt - b.acceptedAt);
    let excess = this.jobs.size - limit;
    for (const [taskUUID, job] of done) {
      if (now - job.acceptedAt <= JOB_RETENTION_MS && excess <= 0) continue;
      this.jobs.delete(taskUUID);
      this.changed.delete(taskUUID);
      this.removed.add(taskUUID);
      excess -= 1;
    }
  }

  private read(): Record<string, RunwareJob> {
    if (!this.file) return {};
    try {
      const stored = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Partial<RunwareJob>>;
      const jobs: Record<string, RunwareJob> = {};
      for (const [taskUUID, job] of Object.entries(stored)) {
        if (typeof job?.acceptedAt !== 'number' || !Array.isArray(job.media)) continue;
        jobs[taskUUID] = { acceptedAt: job.acceptedAt, media: job.media.filter((m): m is string => typeof m === 'string'), ended: job.ended === true };
      }
      return jobs;
    } catch {
      // No saved jobs yet, or an unreadable file: start empty.
      return {};
    }
  }

  /** Writes this ledger's changes over the file as it is now, so another provider's saved jobs are kept. */
  private save(): void {
    if (!this.file) return;
    try {
      const merged = this.read();
      for (const taskUUID of this.changed) {
        const job = this.jobs.get(taskUUID);
        if (job) merged[taskUUID] = job;
      }
      for (const taskUUID of this.removed) delete merged[taskUUID];
      for (const [taskUUID, job] of Object.entries(merged)) if (!this.jobs.has(taskUUID)) this.jobs.set(taskUUID, job);
      mkdirSync(join(this.file, '..'), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(merged), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
      this.changed.clear();
      this.removed.clear();
    } catch (err) {
      console.warn(`[runware-video] Could not save jobs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
