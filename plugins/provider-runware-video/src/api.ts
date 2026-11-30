import { createHash } from 'node:crypto';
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
const MAX_REASON_SCAN = 1_000;

export function runwareErrorReason(entry: RunwareError | undefined): string | undefined {
  // Capped before the scan: the pattern looks back from each link, so a long message would take long to clean.
  const message = typeof entry?.message === 'string' ? entry.message.slice(0, MAX_REASON_SCAN).replace(/,?\s*(?:please\s+)?[^.,]*https?:\/\/\S+/gi, '').trim() : '';
  if (message) return message.slice(0, 500);
  return typeof entry?.code === 'string' && entry.code.trim() ? entry.code.slice(0, 500) : undefined;
}

/**
 * Whether a result link is on Runware's own media hosts (`vm.runware.ai` for videos): the seller fetches nothing else a
 * Runware answer names, so an answer can't send it to a host inside its own network.
 */
export function isRunwareMediaHost(hostname: string): boolean {
  return hostname === 'runware.ai' || hostname.endsWith('.runware.ai');
}

/** From this long after a job was accepted, a poll reports it failed without asking Runware: Runware answers `processing` forever for a task it lost. */
export const JOB_DEADLINE_MS = 60 * 60_000;

const TASK_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The `request_id` a buyer gets for an accepted job: the Runware task UUID, when it was accepted (milliseconds,
 * base 36), the tag of the service it was accepted under and the tag of the Runware account that took it, each after a
 * dash. The time travels with the job, so a lost task can be ended without the seller keeping any state; the seller only
 * lets a buyer fetch the jobs it accepted for that buyer.
 */
export function jobRequestId(taskUUID: string, acceptedAt: number, service: string, account: string): string {
  return `${taskUUID}-${acceptedAt.toString(36)}-${serviceTag(service)}-${account}`;
}

/**
 * A short tag of the Runware account a provider's key belongs to, which names neither: only that account can say a job
 * it took failed, since another (after the seller switched providers or keys) may just not know the task.
 */
export function accountTag(apiKey: string): string {
  return createHash('sha256').update(`runware-account\u0000${apiKey}`).digest('hex').slice(0, 8);
}

/** A short tag of the service a job was accepted under: a retrieve is served only under that service. */
export function serviceTag(service: string): string {
  return createHash('sha256').update(service).digest('hex').slice(0, 8);
}

/** The task UUID, acceptance time, service tag and account tag of a `request_id`, or null when this plugin didn't make it. */
export function parseJobRequestId(requestId: string): { taskUUID: string; acceptedAt: number; serviceTag: string; accountTag: string } | null {
  const taskUUID = requestId.slice(0, 36);
  const rest = /^-([0-9a-z]{1,11})-([0-9a-f]{8})-([0-9a-f]{8})$/.exec(requestId.slice(36));
  if (!TASK_UUID.test(taskUUID) || !rest) return null;
  const acceptedAt = parseInt(rest[1]!, 36);
  return Number.isSafeInteger(acceptedAt) ? { taskUUID, acceptedAt, serviceTag: rest[2]!, accountTag: rest[3]! } : null;
}

/** Codes that describe the seller's account, not the job: the job may still finish once the seller fixes them. */
export const ACCOUNT_ERROR_CODES = new Set(['insufficientCredits', 'invalidApiKey']);
/** Codes of a temporary problem, which never end a job whatever else the answer says. */
const RATE_LIMIT_ERROR_CODES = new Set(['tooManyRequests', 'rateLimitExceeded']);
const RETRYABLE_ERROR_CODES = new Set([...RATE_LIMIT_ERROR_CODES, 'timeoutRequest', 'serviceUnavailable']);

/** A temporary Runware error code's kind: a rate limit, or another temporary problem; undefined for any other code. */
export function runwareErrorKind(code: unknown): 'rate_limited' | 'temporary' | undefined {
  if (typeof code !== 'string') return undefined;
  if (RATE_LIMIT_ERROR_CODES.has(code)) return 'rate_limited';
  return RETRYABLE_ERROR_CODES.has(code) ? 'temporary' : undefined;
}
/** Statuses of a status request that failed on its own: a timeout, a refused key, a rate limit. */
const TEMPORARY_STATUSES = new Set([401, 403, 408, 429]);

/** Whether a `getResponse` status alone says nothing about the job (see `classifyRunwarePoll`), so its body needn't be read. */
export function isUnavailablePollStatus(status: number): boolean {
  return TEMPORARY_STATUSES.has(status) || status >= 500;
}

/** Where a job stands by one `getResponse` answer. `unavailable` (temporary, account or unreadable) leaves it open. */
export type RunwarePoll =
  | { state: 'unavailable' }
  | { state: 'failed'; reason: string; lost: boolean }
  | { state: 'queued' }
  | { state: 'processing' }
  | { state: 'succeeded'; videoURL?: string };

/**
 * What a `getResponse` answer says about one task. Only an error that names the task with a code ends the job: FAILED
 * releases its payment channel, so a temporary, account or unreadable answer must leave it open.
 */
export function classifyRunwarePoll(status: number, body: Record<string, unknown> | null, taskUUID: string): RunwarePoll {
  // A timed-out, refused, rate-limited or failing status request says nothing about the job.
  if (isUnavailablePollStatus(status)) return { state: 'unavailable' };
  // A temporary or account error anywhere in the answer says nothing final about the job, even beside a task's error.
  const errors = runwareErrors(body);
  if (errors.some(entry => (typeof entry.code === 'string' && ACCOUNT_ERROR_CODES.has(entry.code)) || runwareErrorKind(entry.code) !== undefined)) {
    return { state: 'unavailable' };
  }
  // A failed task is an error that names it with `status: "error"` and a code (Runware's documented failure).
  const failure = errors.find(entry => entry.taskUUID === taskUUID && entry.status === 'error' && typeof entry.code === 'string' && entry.code.trim() !== '');
  if (failure) {
    // A task Runware doesn't know may be one another account took; one it reports failed, its own.
    const lost = /not.?found/i.test(failure.code as string);
    return { state: 'failed', reason: lost ? 'Runware no longer has this job' : runwareErrorReason(failure) ?? 'Runware reports the job failed', lost };
  }
  // Any other error, or an answer that is not a list of entries, is unreadable.
  const rawData = body?.data;
  if (errors.length > 0 || !Array.isArray(rawData) || rawData.some(entry => typeof entry !== 'object' || entry === null)) return { state: 'unavailable' };
  // Only a well-formed answer says where the job is: no entries yet, or this task's entry with its status.
  const entries = rawData as Record<string, unknown>[];
  const result = entries.find(entry => entry.taskUUID === taskUUID);
  if (status < 200 || status >= 300 || (entries.length > 0 && typeof result?.status !== 'string')) return { state: 'unavailable' };
  if (!result) return { state: 'queued' };
  if (result.status === 'processing') return { state: 'processing' };
  if (result.status !== 'success') return { state: 'unavailable' };
  return { state: 'succeeded', ...(typeof result.videoURL === 'string' && result.videoURL.startsWith('https://') ? { videoURL: result.videoURL } : {}) };
}

/** What a create's answer says. `unclear`: Runware may have taken the task without saying so, so it is looked up. */
export type RunwareCreateAnswer =
  | { outcome: 'accepted' | 'key_refused' | 'out_of_credit' | 'rate_limited' | 'unclear' | 'not_taken' }
  | { outcome: 'refused'; status: number; reason: string };

/** What a create's HTTP status alone says, before its body is read: a rate limit, or the seller's key refused. */
export function runwareCreateStatus(status: number): 'rate_limited' | 'key_refused' | undefined {
  if (status === 429) return 'rate_limited';
  return status === 401 ? 'key_refused' : undefined;
}

/** What a create's answer says about its task (`taskUUID`). */
export function classifyRunwareCreate(status: number, body: Record<string, unknown> | null, taskUUID: string): RunwareCreateAnswer {
  const byStatus = runwareCreateStatus(status);
  if (byStatus) return { outcome: byStatus };
  const errors = runwareErrors(body);
  // The account's codes, at any status (Runware may answer a refused key 400 or even 200) and in any entry.
  if (errors.some(entry => entry.code === 'invalidApiKey')) return { outcome: 'key_refused' };
  if (errors.some(entry => entry.code === 'insufficientCredits')) return { outcome: 'out_of_credit' };
  // A rate limit in the answer's body, whatever its status, is one too.
  const kinds = errors.map(entry => runwareErrorKind(entry.code));
  if (kinds.includes('rate_limited')) return { outcome: 'rate_limited' };
  // A refusal of the request (a 4xx other than the seller's own key), also one Runware answers 2xx, passes on with its
  // reason. A timeout (HTTP 408, which a proxy between may answer after passing the create on, or a temporary code such
  // as Runware unavailable) is no refusal: Runware may have taken the job.
  const rejection = errors[0];
  const timedOut = status === 408 || kinds.includes('temporary');
  const ok = status >= 200 && status < 300;
  const refused = !timedOut && status >= 400 && status < 500 && status !== 403;
  if (refused || (ok && rejection && !timedOut)) {
    return { outcome: 'refused', status: refused ? status : 400, reason: runwareErrorReason(rejection) ?? `Runware answered HTTP ${status}` };
  }
  if (ok && !rejection && runwareData(body).some(entry => entry.taskUUID === taskUUID)) return { outcome: 'accepted' };
  // A job Runware runs is billed to the seller, so one it may have taken without saying so is looked up. An edge's bare
  // 403 or any other answer is a clear no.
  return status >= 500 || timedOut || (ok && !rejection) ? { outcome: 'unclear' } : { outcome: 'not_taken' };
}

/** How often, how far apart and how long a create with a lost answer is looked up: Runware may still be registering the task. */
export const TASK_LOOKUP_ATTEMPTS = 3;
export const TASK_LOOKUP_DELAY_MS = 2_000;
export const TASK_LOOKUP_TIMEOUT_MS = 5_000;
const TASK_LOOKUP_RESERVE_MS = TASK_LOOKUP_ATTEMPTS * TASK_LOOKUP_TIMEOUT_MS + (TASK_LOOKUP_ATTEMPTS - 1) * TASK_LOOKUP_DELAY_MS;

/**
 * A create's whole time with Runware, its submit and any lookups. The buyer waits 5 minutes for the answer and its
 * upload to the seller may take up to 2 of them (the chunked upload's timeout), so a job Runware took is handed back
 * with time to spare.
 */
export const CREATE_BUDGET_MS = 5 * 60_000 - 2 * 60_000 - 10_000;

/** Time allowed to send a create of `bodyBytes`, leaving room in the create's budget to look it up. */
export function createSubmitTimeoutMs(bodyBytes: number): number {
  return Math.min(videoSubmitTimeoutMs(bodyBytes), CREATE_BUDGET_MS - TASK_LOOKUP_RESERVE_MS);
}
