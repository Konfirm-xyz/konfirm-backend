import { stdSerializers } from 'pino-http';

const TOKEN_QUERY_RE = /([?&]token=)[^&]*/gi;

/**
 * Redact `token=` query parameter values from a request URL so an anchor JWT
 * sent during the deprecation window never lands in request logs or Sentry.
 */
export function redactTokenFromUrl(url: string): string {
  return url.replace(TOKEN_QUERY_RE, '$1[redacted]');
}

/**
 * Custom pino `req` serializer that delegates to pino-http's standard
 * serializer and strips any `token=` query parameter from `url` and `query`.
 */
export function serializeReq(req: Parameters<typeof stdSerializers.req>[0]) {
  const serialized = stdSerializers.req(req);
  if (typeof serialized.url === 'string') {
    serialized.url = redactTokenFromUrl(serialized.url);
  }
  if (serialized.query && typeof serialized.query === 'object' && 'token' in serialized.query) {
    serialized.query = { ...serialized.query, token: '[redacted]' };
  }
  return serialized;
}
