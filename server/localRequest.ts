import type { IncomingHttpHeaders } from 'node:http';

const LOOPBACK_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;

export interface TrustedLocalRequestOptions {
  allowedPorts?: ReadonlyArray<number | string>;
  allowDevOrigin?: boolean;
  devPort?: number | string;
}

function parseLoopbackPort(rawHost: string): string | null {
  const trimmed = rawHost.trim();
  if (!trimmed) return null;
  if (trimmed === '::1') {
    return '80';
  }
  const match = LOOPBACK_HOST_PATTERN.exec(trimmed);
  if (!match) return null;
  const portStr = match[2] ?? '80';
  const portNum = Number(portStr);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return null;
  }
  return String(portNum);
}

/** Stop browser pages, cross-port local apps, and DNS rebinding hosts from reaching the local file API. */
export function isTrustedLocalRequest(
  headers: IncomingHttpHeaders,
  options?: TrustedLocalRequestOptions
): boolean {
  const allowDevOrigin = options?.allowDevOrigin ?? process.env.NODE_ENV !== 'production';
  const allowedPorts = new Set<string>(
    (options?.allowedPorts && options.allowedPorts.length > 0 ? options.allowedPorts : [3847]).map(
      (p) => String(p)
    )
  );
  if (allowDevOrigin) {
    allowedPorts.add(String(options?.devPort ?? 5173));
  }

  if (typeof headers.host !== 'string') {
    return false;
  }
  const hostPort = parseLoopbackPort(headers.host);
  if (!hostPort || !allowedPorts.has(hostPort)) {
    return false;
  }

  if (headers['sec-fetch-site'] === 'cross-site') {
    return false;
  }

  if (headers.origin !== undefined) {
    try {
      const origin = new URL(String(headers.origin));
      const originPort = parseLoopbackPort(origin.host);
      if (origin.protocol !== 'http:' || !originPort || !allowedPorts.has(originPort)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}
