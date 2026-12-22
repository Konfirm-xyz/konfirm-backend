import * as Sentry from '@sentry/node';
import type { ErrorEvent } from '@sentry/node';
import { redactTokenFromUrl } from './pino-serializers';
import type { Breadcrumb, ErrorEvent } from '@sentry/node';

// Mirrors @sentry/core's `Context` type (not re-exported by @sentry/node):
// a single named context entry on an event, e.g. event.contexts.response.
type Context = Record<string, unknown>;

type RequestData = NonNullable<ErrorEvent['request']>;

const REDACTED = '[Redacted]';

// Token-bearing routes (e.g. `/auth/confirm-email?token=`) put secrets in the
// query string, so URLs are sent to Sentry without it.
function stripQuery(url: string): string {
  const i = url.indexOf('?');
  return i === -1 ? url : url.slice(0, i);
}

// Keeps parameter names for debugging but drops every value.
function redactQuery(query: RequestData['query_string']): RequestData['query_string'] {
  if (typeof query === 'string') {
    return query.replace(/=[^&]*/g, `=${REDACTED}`);
  }
  if (Array.isArray(query)) {
    return query.map((entry) => (Array.isArray(entry) ? [entry[0], REDACTED] : entry)) as RequestData['query_string'];
  }
  if (query && typeof query === 'object') {
    return Object.fromEntries(Object.keys(query).map((key) => [key, REDACTED]));
  }
  return query;
}

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'set-cookie']);

function scrubRequest(request: RequestData): RequestData {
  const scrubbed: RequestData = { ...request };
  if (scrubbed.url) {
    scrubbed.url = stripQuery(scrubbed.url);
  }
  if (scrubbed.query_string !== undefined) {
    scrubbed.query_string = redactQuery(scrubbed.query_string);
  }
  delete scrubbed.cookies;
  if (scrubbed.headers) {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(scrubbed.headers)) {
      if (!SENSITIVE_HEADERS.has(key.toLowerCase())) {
        headers[key] = value;
      }
    }
    scrubbed.headers = headers;
  }
  return scrubbed;
}

// Keys that are safe/standard on a serialized Error and should survive the
// scrubber. Anything else attached to an Error's own enumerable properties
// (e.g. `Object.assign(err, { requestBody })`) is treated as potentially
// sensitive and stripped before the event leaves the process.
const ALLOWED_ERROR_KEYS = new Set([
  'name',
  'message',
  'stack',
  'cause',
  'code',
  'status',
  'statusCode',
]);

function scrubRecord(
  record: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!record) return record;
  const scrubbed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (ALLOWED_ERROR_KEYS.has(key)) {
      scrubbed[key] = value;
    }
  }
  return scrubbed;
}

// Defense-in-depth: strip unknown/non-standard keys from the event's extra and
// contexts so a future `Object.assign(err, { body })` on a path reaching the
// global exception filter can't leak unredacted data to Sentry.
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.extra) {
    event.extra = scrubRecord(event.extra);
  }
  if (event.contexts) {
    const contexts: Record<string, Context | undefined> = {};
    for (const [name, value] of Object.entries(event.contexts)) {
      if (value && typeof value === 'object') {
        contexts[name] = scrubRecord(value as Record<string, unknown>);
      } else {
        contexts[name] = value as Context | undefined;
      }
    }
    event.contexts = contexts;
  }
  if (event.request) {
    delete event.request.query_string;
    if (typeof event.request.url === 'string') {
      event.request.url = redactTokenFromUrl(event.request.url);
    }
    if (event.request.headers) {
      const headers = { ...event.request.headers };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'x-anchor-token') {
          headers[key] = '[redacted]';
        }
      }
      event.request.headers = headers;
    }
    event.request = scrubRequest(event.request);
  }
  return event;
}

function parseTracesSampleRate(raw: string | undefined): number {
  const parsed = Number(raw ?? 0);
  if (Number.isNaN(parsed)) return 0;
  return Math.min(1, Math.max(0, parsed));
// HTTP and navigation breadcrumbs carry full URLs (with token query params).
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  const isWebCrumb =
    breadcrumb.type === 'http' ||
    breadcrumb.type === 'navigation' ||
    breadcrumb.category === 'http' ||
    breadcrumb.category === 'navigation';
  const data = breadcrumb.data;
  if (!isWebCrumb || !data) return breadcrumb;
  for (const key of ['url', 'from', 'to']) {
    if (typeof data[key] === 'string') {
      data[key] = stripQuery(data[key]);
    }
  }
  return breadcrumb;
}

export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;

  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV,
    tracesSampleRate: parseTracesSampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE),
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
}

export function captureException(exception: unknown, context?: { tags?: Record<string, string> }): void {
  // Convention: never attach extra properties to an Error you don't want in
  // Sentry. The Node SDK serializes an Error's own enumerable properties as
  // extra context; `beforeSend` scrubs unknown keys as a safety net, but the
  // primary defense is not attaching sensitive data in the first place.
  Sentry.captureException(exception, context);
}

// For operational alerts that aren't exceptions (a stalled reconciler, a
// halted spend guard): they must reach Sentry as an event, not only a log line.
export function captureMessage(message: string, level: 'error' | 'warning' = 'error'): void {
  Sentry.captureMessage(message, level);
}

// Gives a queued event a chance to send before a deliberate exit. Resolves
// immediately when Sentry isn't configured.
export async function flushSentry(timeoutMs: number): Promise<void> {
  if (process.env.SENTRY_DSN) {
    await Sentry.flush(timeoutMs);
  }
}
