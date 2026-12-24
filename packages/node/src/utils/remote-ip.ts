import { isIP } from 'node:net';

/**
 * Normalize a socket remote address into a limiter key.
 * IPv4-mapped IPv6 addresses collapse to plain IPv4; IPv6 is grouped by /64 so a
 * single host cannot hop across its own prefix to reset the counter.
 */
export function normalizeRemoteIp(remoteIp: string | null | undefined): string | null {
  if (!remoteIp) return null;
  let ip = remoteIp.trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) ip = ip.slice(0, zoneIndex);
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  const version = isIP(ip);
  if (version === 4) return ip;
  if (version !== 6) return null;
  const expanded = expandIpv6(ip);
  if (!expanded) return null;
  return `${expanded.slice(0, 4).join(':')}::/64`;
}

function expandIpv6(ip: string): string[] | null {
  const [head, tail] = ip.toLowerCase().split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const isCompressed = tail !== undefined;
  const missing = 8 - headParts.length - tailParts.length;
  if (isCompressed ? missing < 0 : missing !== 0) return null;
  const zeros = isCompressed ? Array<string>(missing).fill('0') : [];
  return [...headParts, ...zeros, ...tailParts].map((part) => part.padStart(4, '0'));
}
