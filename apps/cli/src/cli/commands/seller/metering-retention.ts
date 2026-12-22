import type { MeteringRetentionFailure } from '@antseed/node'

/** What the seller is told about `seller.meteringRetentionDays`: that it runs, or why records past it are still there. */
export function meteringRetentionLine(retentionDays: number, failure: MeteringRetentionFailure | null): string {
  if (!failure) return `metering records: kept ${retentionDays} day(s), except open sessions and channels`
  const detail = failure.error.replace(/\s+/g, ' ').slice(0, 300)
  switch (failure.reason) {
    case 'metering-store':
      return `metering retention is set but not running: the metering store could not be opened (${detail})`
    case 'channel-store':
      return `metering retention is set but not running: the local payment channel store could not be opened, so all metering records are kept (${detail})`
    case 'channel-history':
      return `metering retention kept paid records older than ${retentionDays} day(s): the local payment channel store does not go back that far (${detail})`
    case 'prune':
      return `metering retention could not delete records older than ${retentionDays} day(s), so they are kept; it tries again in a day (${detail})`
  }
}
