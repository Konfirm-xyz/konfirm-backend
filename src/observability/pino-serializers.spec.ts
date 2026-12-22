import { redactTokenFromUrl, serializeReq } from './pino-serializers';

describe('redactTokenFromUrl', () => {
  it('redacts token= when it is the first query parameter', () => {
    expect(redactTokenFromUrl('/withdrawals/status?token=secret-jwt&id=tx-1')).toBe(
      '/withdrawals/status?token=[redacted]&id=tx-1',
    );
  });

  it('redacts token= when it follows another query parameter', () => {
    expect(redactTokenFromUrl('/deposits/status?id=tx-1&token=secret-jwt')).toBe(
      '/deposits/status?id=tx-1&token=[redacted]',
    );
  });

  it('leaves URLs without token= unchanged', () => {
    expect(redactTokenFromUrl('/withdrawals/status?id=tx-1')).toBe('/withdrawals/status?id=tx-1');
  });
});

describe('serializeReq', () => {
  it('strips token= from serialized req.url and req.query', () => {
    const serialized = serializeReq({
      method: 'GET',
      originalUrl: '/withdrawals/status?token=eyJhbGciOiJIUzI1NiJ9.payload.sig&id=abc',
      query: { token: 'eyJhbGciOiJIUzI1NiJ9.payload.sig', id: 'abc' },
      headers: {},
    } as never);

    expect(serialized.url).toBe('/withdrawals/status?token=[redacted]&id=abc');
    expect(serialized.url).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(serialized.query).toEqual({ token: '[redacted]', id: 'abc' });
  });

  it('strips token= from req.url when originalUrl is not set', () => {
    const serialized = serializeReq({
      method: 'GET',
      url: '/deposits/status?id=abc&token=secret-jwt',
      headers: {},
    } as never);

    expect(serialized.url).toBe('/deposits/status?id=abc&token=[redacted]');
    expect(serialized.url).not.toContain('secret-jwt');
  });
});
