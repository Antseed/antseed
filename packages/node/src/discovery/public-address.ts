import net from "node:net";

export const MAX_PUBLIC_ADDRESS_LENGTH = 255;

export interface ParsedPublicAddress {
  host: string;
  port: number;
}

export function unwrapBracketedHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (net.isIP(inner) === 6) return inner;
  }
  return trimmed;
}

export function parsePublicAddress(value: string): ParsedPublicAddress | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PUBLIC_ADDRESS_LENGTH) {
    return null;
  }

  let host: string;
  let portText: string;
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    if (closeBracket <= 1 || trimmed[closeBracket + 1] !== ":") {
      return null;
    }
    host = trimmed.slice(1, closeBracket).trim();
    portText = trimmed.slice(closeBracket + 2);
    if (net.isIP(host) !== 6) {
      return null;
    }
  } else {
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon <= 0 || lastColon === trimmed.length - 1) {
      return null;
    }
    host = trimmed.slice(0, lastColon).trim();
    portText = trimmed.slice(lastColon + 1);
    // Preserve legacy unbracketed IPv6 host:port when the prefix before the last colon is valid IPv6.
    if (host.includes(":") && net.isIP(host) !== 6) {
      return null;
    }
  }

  if (!/^\d+$/.test(portText)) {
    return null;
  }

  const port = Number(portText);
  if (host.length === 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return { host, port };
}

export function formatPublicAddress(host: string, port: number): string {
  const bare = unwrapBracketedHost(host);
  return net.isIP(bare) === 6 ? `[${bare}]:${port}` : `${bare}:${port}`;
}
