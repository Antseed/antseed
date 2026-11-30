import { randomUUID } from 'node:crypto';
import type { UpstreamAccountStatus } from '@antseed/node';
import { readJsonObject } from './bounded-read.js';

/* Runware's task API (`POST {base}/v1` with a list of tasks), shared by the Runware plugins. */

export const RUNWARE_DEFAULT_BASE_URL = 'https://api.runware.ai';
const RUNWARE_API_PATH = '/v1';
const ACCOUNT_CHECK_TIMEOUT_MS = 15_000;
/** Runware's account answer is a few fields. */
const MAX_ACCOUNT_ANSWER_BYTES = 1024 * 1024;
/** A Runware model ID (AIR): `creator:family@version`, such as `bytedance:seedream@5.0-pro` or `runware:108@1`. */
const AIR = /^[a-z0-9][a-z0-9_-]*:[a-z0-9._-]+@[a-z0-9._-]+$/i;

export interface RunwareError {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  taskUUID?: unknown;
}

/** Whether `id` is a Runware model ID (AIR), such as `runware:108@1`. */
export function isRunwareModelId(id: string): boolean {
  return AIR.test(id);
}

/** The task API URL of a Runware base URL (`https://api.runware.ai` → `https://api.runware.ai/v1`). */
export function runwareApiUrl(baseUrl: string): string {
  return `${baseUrl}${RUNWARE_API_PATH}`;
}

/** Sends tasks to Runware's task API. */
export function runwareTasks(apiUrl: string, authorization: string, tasks: Record<string, unknown>[], signal: AbortSignal): Promise<Response> {
  return fetch(apiUrl, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(tasks),
    redirect: 'error',
    signal,
  });
}

export function runwareErrors(body: Record<string, unknown> | null | undefined): RunwareError[] {
  return Array.isArray(body?.errors) ? body.errors.filter((entry): entry is RunwareError => typeof entry === 'object' && entry !== null) : [];
}

export function runwareData(body: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  return Array.isArray(body?.data) ? body.data.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null) : [];
}

/** Runware messages are capped before cleaning: the pattern looks back from each link, so a long message would take long to clean. */
const MAX_REASON_SCAN = 1_000;

/** A readable reason from a Runware error, without the account links Runware adds. */
export function runwareErrorReason(entry: RunwareError | undefined): string | undefined {
  const message = typeof entry?.message === 'string' ? entry.message.slice(0, MAX_REASON_SCAN).replace(/,?\s*(?:please\s+)?[^.,]*https?:\/\/\S+/gi, '').trim() : '';
  if (message) return message.slice(0, 500);
  return typeof entry?.code === 'string' && entry.code.trim() ? entry.code.slice(0, 500) : undefined;
}

/**
 * The seller's Runware account as an upstream account status, from a free `accountManagement` call: out of
 * credit at or below `minBalanceUsd`, so the seller stops advertising when the balance runs out.
 */
export async function readRunwareAccountStatus(apiUrl: string, authorization: string, minBalanceUsd: number): Promise<UpstreamAccountStatus> {
  try {
    const response = await runwareTasks(
      apiUrl,
      authorization,
      [{ taskType: 'accountManagement', taskUUID: randomUUID(), operation: 'getDetails' }],
      AbortSignal.timeout(ACCOUNT_CHECK_TIMEOUT_MS),
    );
    const keyRefused: UpstreamAccountStatus = { status: 'unavailable', reason: `Runware rejected the API key (HTTP ${response.status})` };
    // As soon as it arrives: a body that never comes changes nothing.
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      return keyRefused;
    }
    const body = await readJsonObject(response, MAX_ACCOUNT_ANSWER_BYTES);
    const codes = new Set(runwareErrors(body).map(entry => entry.code));
    // A 403 alone may come from an edge in front of Runware, not from Runware refusing the key.
    if (codes.has('invalidApiKey')) return keyRefused;
    if (codes.has('insufficientCredits')) return { status: 'unavailable', reason: 'Runware reports the account is out of credit', outOfCredit: true };
    const balance = runwareData(body)[0]?.balance;
    if (!response.ok || typeof balance !== 'number' || !Number.isFinite(balance)) {
      return { status: 'unknown', reason: `Runware account check returned HTTP ${response.status}` };
    }
    if (balance <= minBalanceUsd) {
      return { status: 'unavailable', reason: `Runware balance $${balance.toFixed(2)} is at or below $${minBalanceUsd}`, outOfCredit: true };
    }
    return { status: 'available', balanceUsd: balance };
  } catch (cause) {
    return { status: 'unknown', reason: `Runware account check failed: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

/** Codes that describe the seller's account, not the job: a job may still finish once the seller fixes them. */
export const RUNWARE_ACCOUNT_ERROR_CODES = new Set(['insufficientCredits', 'invalidApiKey']);
/** Codes of a temporary problem, which never end a job whatever else the answer says. */
const RATE_LIMIT_ERROR_CODES = new Set(['tooManyRequests', 'rateLimitExceeded']);
const RETRYABLE_ERROR_CODES = new Set([...RATE_LIMIT_ERROR_CODES, 'timeoutRequest', 'serviceUnavailable']);

/** A temporary Runware error code's kind: a rate limit, or another temporary problem; undefined for any other code. */
export function runwareErrorKind(code: unknown): 'rate_limited' | 'temporary' | undefined {
  if (typeof code !== 'string') return undefined;
  if (RATE_LIMIT_ERROR_CODES.has(code)) return 'rate_limited';
  return RETRYABLE_ERROR_CODES.has(code) ? 'temporary' : undefined;
}

/**
 * What the answer to a task sent (a create) says. `unclear`: Runware may have taken the task without saying so (the video
 * plugin looks it up; an image task's answer is lost).
 */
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
  // as Runware unavailable) is no refusal: Runware may have taken the job. A 403 refuses the request only with Runware's
  // own error code (an edge in front of it answers a bare one), and passes on as 400: the seller's runtime reads a 403
  // as its own account refused.
  const rejection = errors[0];
  const timedOut = status === 408 || kinds.includes('temporary');
  const ok = status >= 200 && status < 300;
  const coded = typeof rejection?.code === 'string' && rejection.code.trim() !== '';
  const refused = !timedOut && status >= 400 && status < 500 && (status !== 403 || coded);
  if (refused || (ok && rejection && !timedOut)) {
    return { outcome: 'refused', status: refused && status !== 403 ? status : 400, reason: runwareErrorReason(rejection) ?? `Runware answered HTTP ${status}` };
  }
  if (ok && !rejection && runwareData(body).some(entry => entry.taskUUID === taskUUID)) return { outcome: 'accepted' };
  // A task Runware runs is billed to the seller, so one it may have taken without saying so is unclear. An edge's bare
  // 403 or any other answer is a clear no.
  return status >= 500 || timedOut || (ok && !rejection) ? { outcome: 'unclear' } : { outcome: 'not_taken' };
}
