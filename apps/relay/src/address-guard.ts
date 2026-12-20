/**
 * Guards the bridge against dialing internal networks using the shared
 * `@antseed/node/discovery` address policy (IPv4/IPv6 blocked ranges,
 * hostname denylist, and connect-time DNS validation). Operator-configured
 * static sellers skip the guard so local/e2e setups keep working.
 */
export {
  BlockedAddressError,
  createGuardedLookup,
  guardedLookup,
  isBlockedHost,
  isForbiddenIp,
  selectDialLookup,
  type DialAddressLookup,
} from '@antseed/node/discovery';
