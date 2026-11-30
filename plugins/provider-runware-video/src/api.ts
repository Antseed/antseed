/* The job IDs this plugin hands buyers. */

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
