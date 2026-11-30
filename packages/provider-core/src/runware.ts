import { randomUUID } from 'node:crypto';
import type { UpstreamAccountStatus } from '@antseed/node';
import { readVideoJson } from './video-download.js';

/* Runware's task API (`POST {base}/v1` with a list of tasks), shared by the Runware plugins. */

export const RUNWARE_DEFAULT_BASE_URL = 'https://api.runware.ai';
const RUNWARE_API_PATH = '/v1';
const ACCOUNT_CHECK_TIMEOUT_MS = 15_000;

export interface RunwareError {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  taskUUID?: unknown;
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
    const body = await readVideoJson(response);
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
