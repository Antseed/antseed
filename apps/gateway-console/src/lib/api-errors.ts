import { isApiError } from '../api/client'

/** True when an alerts error means access was rejected or the workspace is gone, not a transient refresh blip. */
export function isTerminalAlertsError(error: unknown): boolean {
  return isApiError(error) && (error.status === 401 || error.status === 403 || error.status === 404)
}
