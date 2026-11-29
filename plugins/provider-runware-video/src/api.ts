import { videoSubmitTimeoutMs } from '@antseed/provider-core';

/* Reading Runware's task API answers, the job IDs this plugin hands buyers, and how long a create may take. */

export interface RunwareError {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  taskUUID?: unknown;
}

export function runwareErrors(body: Record<string, unknown> | null | undefined): RunwareError[] {
  return Array.isArray(body?.errors) ? body.errors.filter((entry): entry is RunwareError => typeof entry === 'object' && entry !== null) : [];
}

export function runwareData(body: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  return Array.isArray(body?.data) ? body.data.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null) : [];
}

/** A readable reason from a Runware error, without the account links Runware adds. */
export function runwareErrorReason(entry: RunwareError | undefined): string | undefined {
  const message = typeof entry?.message === 'string' ? entry.message.replace(/,?\s*(?:please\s+)?[^.,]*https?:\/\/\S+/gi, '').trim() : '';
  if (message) return message.slice(0, 500);
  return typeof entry?.code === 'string' && entry.code.trim() ? entry.code.slice(0, 500) : undefined;
}

/** A job is reported failed on its first readable poll this long after it was accepted, whatever Runware says: Runware answers `processing` forever for a task it lost. */
export const JOB_DEADLINE_MS = 60 * 60_000;

const TASK_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The `request_id` a buyer gets for an accepted job: the Runware task UUID and, after a dash, when it was
 * accepted (milliseconds, base 36). The time travels with the job, so a lost task can be ended without the
 * seller keeping any state; the seller only lets a buyer fetch the jobs it accepted for that buyer.
 */
export function jobRequestId(taskUUID: string, acceptedAt: number): string {
  return `${taskUUID}-${acceptedAt.toString(36)}`;
}

/** The task UUID and acceptance time of a `request_id`, or null when it is not one this plugin made. */
export function parseJobRequestId(requestId: string): { taskUUID: string; acceptedAt: number } | null {
  const taskUUID = requestId.slice(0, 36);
  const stamp = requestId.slice(36);
  if (!TASK_UUID.test(taskUUID) || !/^-[0-9a-z]{1,11}$/.test(stamp)) return null;
  const acceptedAt = parseInt(stamp.slice(1), 36);
  return Number.isSafeInteger(acceptedAt) ? { taskUUID, acceptedAt } : null;
}

/** Codes that describe the seller's account, not the job: the job may still finish once the seller fixes them. */
export const ACCOUNT_ERROR_CODES = new Set(['insufficientCredits', 'invalidApiKey']);

/** Where a job stands by one `getResponse` answer. `unavailable` (temporary, account or unreadable) leaves it open. */
export type RunwarePoll =
  | { state: 'unavailable' }
  | { state: 'failed'; reason: string }
  | { state: 'queued' }
  | { state: 'processing' }
  | { state: 'succeeded'; videoURL?: string };

/**
 * What a `getResponse` answer says about one task. Only an error that names the task with a code ends the job: FAILED
 * releases its payment channel, so a temporary, account or unreadable answer must leave it open.
 */
export function classifyRunwarePoll(status: number, body: Record<string, unknown> | null, taskUUID: string): RunwarePoll {
  const errors = runwareErrors(body);
  const failure = errors.find(entry => entry.taskUUID === taskUUID && typeof entry.code === 'string' && entry.code.trim() !== '' && !ACCOUNT_ERROR_CODES.has(entry.code));
  const rawData = body?.data;
  if (status === 401 || status === 403 || status === 429 || status >= 500
    || (!failure && (errors.length > 0 || !Array.isArray(rawData) || rawData.some(entry => typeof entry !== 'object' || entry === null)))) {
    return { state: 'unavailable' };
  }
  if (failure) {
    const reason = /not.?found/i.test(failure.code as string) ? 'Runware no longer has this job' : runwareErrorReason(failure) ?? 'Runware reports the job failed';
    return { state: 'failed', reason };
  }
  const entries = runwareData(body);
  const result = entries.find(entry => entry.taskUUID === taskUUID);
  // Only a well-formed answer says where the job is: no entries yet, or this task's entry with its status.
  if (status < 200 || status >= 300 || (entries.length > 0 && typeof result?.status !== 'string')) return { state: 'unavailable' };
  if (!result) return { state: 'queued' };
  if (result.status === 'processing') return { state: 'processing' };
  if (result.status !== 'success') return { state: 'unavailable' };
  return { state: 'succeeded', ...(typeof result.videoURL === 'string' && result.videoURL.startsWith('https://') ? { videoURL: result.videoURL } : {}) };
}

/** How often, how far apart and how long a create with a lost answer is looked up: Runware may still be registering the task. */
export const TASK_LOOKUP_ATTEMPTS = 3;
export const TASK_LOOKUP_DELAY_MS = 2_000;
export const TASK_LOOKUP_TIMEOUT_MS = 5_000;
const TASK_LOOKUP_RESERVE_MS = TASK_LOOKUP_ATTEMPTS * TASK_LOOKUP_TIMEOUT_MS + (TASK_LOOKUP_ATTEMPTS - 1) * TASK_LOOKUP_DELAY_MS;

/**
 * A create's whole time with Runware, its submit and any lookups. The buyer waits 5 minutes for the answer, and the
 * upload to the seller takes part of that, so a job Runware took must be handed back well within it.
 */
export const CREATE_BUDGET_MS = 4 * 60_000;

/** Time allowed to send a create of `bodyBytes`, leaving room in the create's budget to look it up. */
export function createSubmitTimeoutMs(bodyBytes: number): number {
  return Math.min(videoSubmitTimeoutMs(bodyBytes), CREATE_BUDGET_MS - TASK_LOOKUP_RESERVE_MS);
}
