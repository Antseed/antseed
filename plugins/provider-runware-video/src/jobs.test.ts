import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JOB_DEADLINE_MS, JOB_RETENTION_MS, MAX_JOBS, RunwareJobs, jobsFileName, runwareAccountId } from './jobs.js';

const dir = () => mkdtempSync(join(tmpdir(), 'runware-jobs-'));
const ACCOUNT = runwareAccountId('https://api.runware.ai', 'key');
const confirmAll = () => vi.fn(async (media: string[]) => new Set(media));
const confirmNone = () => vi.fn(async () => new Set<string>());

describe('RunwareJobs', () => {
  it('remembers accepted jobs and their inputs across a restart', () => {
    const data = dir();
    new RunwareJobs(data, ACCOUNT, confirmNone()).accept('task-1', ['a', 'b']);
    expect(new RunwareJobs(data, ACCOUNT, confirmNone()).get('task-1')).toMatchObject({ media: ['a', 'b'], ended: false });
  });

  it('keeps the jobs of every provider that shares an account and a data directory', async () => {
    const data = dir();
    const seedance = new RunwareJobs(data, ACCOUNT, confirmAll());
    const kling = new RunwareJobs(data, ACCOUNT, confirmAll());
    seedance.accept('seedance-job', ['a']);
    kling.accept('kling-job', ['b']);
    await kling.end('kling-job');
    expect(kling.get('seedance-job')).toMatchObject({ media: ['a'] });
    const restarted = new RunwareJobs(data, ACCOUNT, confirmAll());
    expect(restarted.get('seedance-job')).toMatchObject({ media: ['a'], ended: false });
    expect(restarted.get('kling-job')).toMatchObject({ media: [], ended: true });
  });

  it('keeps each Runware account in its own file, named without the key', () => {
    const data = dir();
    const other = runwareAccountId('https://api.runware.ai', 'other-key');
    new RunwareJobs(data, ACCOUNT, confirmNone()).accept('task-1', []);
    new RunwareJobs(data, other, confirmNone()).accept('task-2', []);
    expect(readdirSync(data).sort()).toEqual([jobsFileName(ACCOUNT), jobsFileName(other)].sort());
    expect(readdirSync(data).join()).not.toContain('key');
    expect(new RunwareJobs(data, other, confirmNone()).get('task-1')).toBeUndefined();
  });

  it('deletes a job\'s inputs when it ends, and keeps the ones not confirmed for the next sweep', async () => {
    const data = dir();
    const jobs = new RunwareJobs(data, ACCOUNT, vi.fn(async () => new Set(['a'])));
    jobs.accept('task-1', ['a', 'b']);
    await jobs.end('task-1');
    expect(jobs.get('task-1')).toMatchObject({ media: ['b'], ended: true });
    const restarted = new RunwareJobs(data, ACCOUNT, confirmAll());
    await restarted.sweep();
    expect(restarted.get('task-1')?.media).toEqual([]);
  });

  it('keeps inputs when the delete itself fails', async () => {
    const jobs = new RunwareJobs(undefined, ACCOUNT, vi.fn(async () => { throw new Error('down'); }));
    jobs.accept('task-1', ['a']);
    await jobs.end('task-1');
    expect(jobs.get('task-1')?.media).toEqual(['a']);
  });

  it('deletes the inputs of a job abandoned past the deadline, and leaves a running one alone', async () => {
    let now = 1_000_000;
    const deleteMedia = confirmAll();
    const jobs = new RunwareJobs(undefined, ACCOUNT, deleteMedia, () => now);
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
    const jobs = new RunwareJobs(undefined, ACCOUNT, confirmNone(), () => now);
    jobs.accept('kept', ['a']);
    jobs.accept('done', []);
    await jobs.end('done');
    now += JOB_RETENTION_MS + 1;
    await jobs.sweep();
    expect(jobs.get('done')).toBeUndefined();
    expect(jobs.get('kept')).toBeDefined();
  });

  it('at the cap, forgets only finished jobs with nothing left to delete, and is full when none are', async () => {
    let now = 1_000_000;
    const jobs = new RunwareJobs(undefined, ACCOUNT, confirmNone(), () => now);
    for (let i = 0; i < MAX_JOBS; i++) jobs.accept(`live-${i}`, i % 2 ? ['m'] : []);
    expect(jobs.full()).toBe(true);
    expect(jobs.get('live-0')).toBeDefined();
    await jobs.end('live-0');
    expect(jobs.full()).toBe(false);
    expect(jobs.get('live-0')).toBeUndefined();
    expect(jobs.get('live-1')).toBeDefined();
    now += 1;
    jobs.accept('next', []);
    expect(jobs.full()).toBe(true);
  });

  it('deletes the inputs of a create that never became a job, and retries them later', async () => {
    const data = dir();
    await new RunwareJobs(data, ACCOUNT, confirmNone()).discard(['a']);
    const deleteMedia = confirmAll();
    await new RunwareJobs(data, ACCOUNT, deleteMedia).sweep();
    expect(deleteMedia).toHaveBeenCalledWith(['a']);
  });
});
