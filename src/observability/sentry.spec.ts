import type { Breadcrumb, ErrorEvent } from '@sentry/node';
import { scrubBreadcrumb, scrubEvent } from './sentry';

function event(overrides: Partial<ErrorEvent> = {}): ErrorEvent {
  return { event_id: 'test', type: undefined, ...overrides } as ErrorEvent;
}

describe('scrubEvent', () => {
  it('passes through allowed extra keys unchanged', () => {
    const result = scrubEvent(
      event({ extra: { message: 'timeout', code: 'ETIMEDOUT', name: 'Error', stack: 'Error\n  at …' } }),
    );
    expect(result.extra).toEqual({
      message: 'timeout',
      code: 'ETIMEDOUT',
      name: 'Error',
      stack: 'Error\n  at …',
    });
  });

  it('strips unknown keys from extra', () => {
    const result = scrubEvent(
      event({ extra: { message: 'err', requestBody: '{"password":"s3cr3t"}', userId: 42 } }),
    );
    expect(result.extra).toEqual({ message: 'err' });
    expect(result.extra).not.toHaveProperty('requestBody');
    expect(result.extra).not.toHaveProperty('userId');
  });

  it('scrubs unknown keys from every context entry', () => {
    const result = scrubEvent(
      event({
        contexts: {
          response: { status: 500, body: '{"password":"s3cr3t"}' },
        },
      }),
    );
    expect(result.contexts?.['response']).toEqual({ status: 500 });
    expect(result.contexts?.['response']).not.toHaveProperty('body');
  });

  it('leaves contexts without unknown keys untouched', () => {
    const result = scrubEvent(
      event({
        contexts: {
          os: { name: 'Linux', code: 'x86_64' },
        },
      }),
    );
    expect(result.contexts?.['os']).toEqual({ name: 'Linux', code: 'x86_64' });
  });

  it('handles undefined extra and contexts gracefully', () => {
    const result = scrubEvent(event());
    expect(result.extra).toBeUndefined();
    expect(result.contexts).toBeUndefined();
  });

  it('strips the query string from request.url and redacts query values', () => {
    const result = scrubEvent(
      event({
        request: {
          url: 'https://api.example.com/auth/confirm-email?token=eyJhbGciOi.secret&ref=abc',
          query_string: 'token=eyJhbGciOi.secret&ref=abc',
          method: 'GET',
        },
      }),
    );
    expect(result.request?.url).toBe('https://api.example.com/auth/confirm-email');
    // query_string is dropped outright (stricter than redacting values).
    expect(result.request?.query_string).toBeUndefined();
    expect(result.request?.method).toBe('GET');
    expect(JSON.stringify(result.request)).not.toContain('eyJhbGciOi');
  });

  it('drops object-form query_string', () => {
    const result = scrubEvent(
      event({
        request: {
          url: 'https://api.example.com/withdrawals/status',
          query_string: { token: 'secret' },
        },
      }),
    );
    expect(result.request?.query_string).toBeUndefined();
  });

  it('drops cookies and authorization/cookie headers from request', () => {
    const result = scrubEvent(
      event({
        request: {
          url: 'https://api.example.com/deposits/status',
          cookies: { session: 'abc' },
          headers: {
            Authorization: 'Bearer abc',
            cookie: 'session=abc',
            'user-agent': 'jest',
          },
        },
      }),
    );
    expect(result.request).not.toHaveProperty('cookies');
    expect(result.request?.headers).toEqual({ 'user-agent': 'jest' });
  });

  it('leaves events without a request untouched', () => {
    const result = scrubEvent(event());
    expect(result.request).toBeUndefined();
  });
});

describe('scrubBreadcrumb', () => {
  it('strips the query string from http breadcrumb URLs', () => {
    const result = scrubBreadcrumb({
      type: 'http',
      category: 'http',
      data: { url: 'https://api.example.com/withdrawals/status?token=secret', status_code: 500 },
    } as Breadcrumb);
    expect(result.data).toEqual({ url: 'https://api.example.com/withdrawals/status', status_code: 500 });
  });

  it('strips query strings from navigation breadcrumb from/to', () => {
    const result = scrubBreadcrumb({
      category: 'navigation',
      data: { from: '/a?token=one', to: '/b?token=two' },
    } as Breadcrumb);
    expect(result.data).toEqual({ from: '/a', to: '/b' });
  });

  it('leaves non-HTTP breadcrumbs untouched', () => {
    const crumb = {
      category: 'ui.click',
      message: 'button?token=kept',
      data: { url: 'https://x.test/?token=kept' },
    } as Breadcrumb;
    expect(scrubBreadcrumb(crumb).data).toEqual({ url: 'https://x.test/?token=kept' });
  });
});

describe('scrubEvent anchor token handling', () => {
  it('strips event.request.query_string and redacts token in event.request.url', () => {
    const result = scrubEvent(
      event({
        request: {
          url: 'https://api.konfirm.xyz/withdrawals/status?token=secret-jwt&id=tx-1',
          query_string: 'token=secret-jwt&id=tx-1',
          headers: { 'x-anchor-token': 'secret-jwt', 'content-type': 'application/json' },
        },
      }),
    );

    expect(result.request?.query_string).toBeUndefined();
    expect(result.request?.url).toBe('https://api.konfirm.xyz/withdrawals/status');
    expect(result.request?.url).not.toContain('secret-jwt');
    expect(result.request?.headers?.['x-anchor-token']).toBe('[redacted]');
    expect(result.request?.headers?.['content-type']).toBe('application/json');
  });
});
