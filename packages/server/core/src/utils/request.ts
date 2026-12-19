import type { ServerUserConfig } from '../types/config';

// `@modern-js/runtime` reads the same request with these functions when it
// renders the page, so the server uses the same implementation.
export {
  getHost,
  getPathname,
  parseCookie,
  parseQuery,
  type Query,
} from '@modern-js/runtime-utils/universal/request';

const DEFAULT_REDACTED_HEADERS = [
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-proxy-auth',
];

export function getHeadersForErrorLog(
  request: Request,
  logger?: ServerUserConfig['logger'],
): Record<string, string> {
  const redacted = new Set(DEFAULT_REDACTED_HEADERS);
  if (typeof logger === 'object' && Array.isArray(logger?.redactHeaders)) {
    for (const name of logger.redactHeaders) {
      if (typeof name === 'string') {
        redacted.add(name.toLowerCase());
      }
    }
  }

  const headersData: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    if (!redacted.has(key.toLowerCase())) {
      headersData[key] = value;
    }
  });

  return headersData;
}
