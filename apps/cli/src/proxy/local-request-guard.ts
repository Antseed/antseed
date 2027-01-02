// The loopback guard lives in @antseed/node so the payments portal and the
// ANTS dashboard enforce the same rules as the buyer proxy.
export {
  hostHeaderName,
  isBrowserContextHeader,
  isIpLiteralHost,
  isLocalOrigin,
  isLoopbackHost,
  nonLocalRequestReason,
} from '@antseed/node'
