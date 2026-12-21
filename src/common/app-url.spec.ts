import { buildAppUrl } from './app-url';

describe('buildAppUrl', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it('throws in production when APP_URL is unset', () => {
    process.env = { ...originalEnv, NODE_ENV: 'production' };
    delete process.env.APP_URL;
    expect(() => buildAppUrl()).toThrow(/APP_URL must be set in production/);
  });

  it('returns APP_URL in production when set', () => {
    process.env = { ...originalEnv, NODE_ENV: 'production', APP_URL: 'https://app.example.com' };
    expect(buildAppUrl()).toBe('https://app.example.com');
  });

  it('falls back to localhost in development when APP_URL is unset', () => {
    process.env = { ...originalEnv, NODE_ENV: 'development' };
    delete process.env.APP_URL;
    expect(buildAppUrl()).toBe('http://localhost:3000');
  });
});
