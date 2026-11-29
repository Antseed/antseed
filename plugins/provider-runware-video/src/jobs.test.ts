import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JOB_DEADLINE_MS, JOB_RETENTION_MS, RunwareJobs } from './jobs.js';

const dir = () => mkdtempSync(join(tmpdir(), 'runware-jobs-'));
const confirmAll = vi.fn(async (media: string[]) => new Set(media));
const confirmNone = vi.fn(async () => new Set<string>());

describe('RunwareJobs', () => {
  it('remembers accepted jobs and their inputs across a restart', () => {
    const data = dir();
    new RunwareJobs(data, confirmNone).accept('task-1', ['a', 'b']);
    expect(new RunwareJobs(data, confirmNone).get('task-1')).toMatchObject({ media: ['a', 'b'], ended: false });
  });

  it('deletes a job\'s inputs when it ends, and keeps the ones not confirmed for the next sweep', async () => {
    const data = dir();
    const jobs = new RunwareJobs(data, vi.fn(async () => new Set(['a'])));
    jobs.accept('task-1', ['a', 'b']);
    await jobs.end('task-1');
    expect(jobs.get('task-1')).toMatchObject({ media: ['b'], ended: true });
    const restarted = new RunwareJobs(data, confirmAll);
    await restarted.sweep();
    expect(restarted.get('task-1')?.media).toEqual([]);
  });

  it('keeps inputs when the delete itself fails', async () => {
    const jobs = new RunwareJobs(undefined, vi.fn(async () => { throw new Error('down'); }));
    jobs.accept('task-1', ['a']);
    await jobs.end('task-1');
    expect(jobs.get('task-1')?.media).toEqual(['a']);
  });

  it('deletes the inputs of a job abandoned past the deadline, and leaves a running one alone', async () => {
    let now = 1_000_000;
    const deleteMedia = vi.fn(async (media: string[]) => new Set(media));
    const jobs = new RunwareJobs(undefined, deleteMedia, () => now);
    jobs.accept('task-1', ['a']);
    await jobs.sweep();
    expect(deleteMedia).not.toHaveBeenCalled();
    now += JOB_DEADLINE_MS + 1;
    expect(jobs.expired(jobs.get('task-1')!)).toBe(true);
    await jobs.sweep();
    expect(deleteMedia).toHaveBeenCalledWith(['a']);
    expect(jobs.get('task-1')?.media).toEqual([]);
  });

  it('forgets a job only after its retention and once nothing is left to delete', async () => {
    let now = 1_000_000;
    const jobs = new RunwareJobs(undefined, confirmNone, () => now);
    jobs.accept('kept', ['a']);
    jobs.accept('done', []);
    now += JOB_RETENTION_MS + 1;
    await jobs.sweep();
    expect(jobs.get('done')).toBeUndefined();
    expect(jobs.get('kept')).toBeDefined();
  });

  it('deletes the inputs of a create that never became a job, and retries them later', async () => {
    const data = dir();
    const jobs = new RunwareJobs(data, confirmNone);
    await jobs.discard(['a']);
    const restarted = new RunwareJobs(data, confirmAll);
    await restarted.sweep();
    expect(confirmAll).toHaveBeenCalledWith(['a']);
  });
});
