import { ConflictException } from '@nestjs/common';
import { pool } from '../db/pool';
import { submitListingSchema } from './bazaar.controller';
import { BazaarService, normalizeListingUrl } from './bazaar.service';

describe('normalizeListingUrl', () => {
  it.each([
    ['https://api.example.com/x402', 'https://api.example.com/x402'],
    ['https://API.Example.COM/x402', 'https://api.example.com/x402'],
    ['https://api.example.com/x402/', 'https://api.example.com/x402'],
    ['https://api.example.com/x402///', 'https://api.example.com/x402'],
    ['https://api.example.com:443/x402', 'https://api.example.com/x402'],
    ['https://api.example.com/x402#readme', 'https://api.example.com/x402'],
    ['https://API.example.com:443/x402/#section', 'https://api.example.com/x402'],
    ['https://api.example.com', 'https://api.example.com/'],
    ['https://api.example.com/', 'https://api.example.com/'],
    ['https://api.example.com/x402/?a=1#top', 'https://api.example.com/x402?a=1'],
  ])('normalizes %s -> %s', (input, expected) => {
    expect(normalizeListingUrl(input)).toBe(expected);
  });

  it('normalizes equivalent URLs in submitListingSchema', () => {
    const parsed = submitListingSchema.parse({
      kind: 'resource',
      url: 'https://API.example.com:443/x402/#frag',
      description: 'Test resource',
    });
    expect(parsed.url).toBe('https://api.example.com/x402');
  });
});

describe('BazaarService.submit', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('locks, checks duplicates, and inserts using the normalized URL', async () => {
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values });
        if (text.includes('COUNT(*)')) {
          return { rows: [{ pending: 0, last_day: 0, same_url_pending: 0, same_url_approved: 0 }] };
        }
        if (text.includes('INSERT INTO bazaar_listings')) {
          return { rows: [{ id: '1', kind: 'resource', status: 'pending', created_at: '2026-01-01T00:00:00Z' }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect').mockResolvedValue(client as never);

    const service = new BazaarService();
    await service.submit({
      kind: 'resource',
      url: 'https://API.example.com:443/x402/#frag',
      description: 'Test resource',
    });

    const lockCall = queries.find((q) => q.text.includes('pg_advisory_xact_lock'));
    expect(lockCall?.values).toEqual(['bazaar-listing:https://api.example.com/x402']);

    const countCall = queries.find((q) => q.text.includes('COUNT(*)'));
    expect(countCall?.values).toEqual(['https://api.example.com/x402']);

    const insertCall = queries.find((q) => q.text.includes('INSERT INTO bazaar_listings'));
    expect(insertCall?.values?.[2]).toBe('https://api.example.com/x402');
  });

  it('rejects duplicate equivalent URLs when already approved or pending', async () => {
    const client = {
      query: jest.fn(async (text: string) => {
        if (text.includes('COUNT(*)')) {
          return { rows: [{ pending: 1, last_day: 1, same_url_pending: 0, same_url_approved: 1 }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect').mockResolvedValue(client as never);

    const service = new BazaarService();
    await expect(
      service.submit({
        kind: 'resource',
        url: 'https://api.example.com/x402/',
        description: 'Duplicate resource',
      }),
    ).rejects.toThrow(ConflictException);
  });
});

describe('rehost (legacy facilitator host → PUBLIC_API_URL)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { rehost, LEGACY_API_ORIGIN } = require('./bazaar.service');

  it('swaps the legacy origin for PUBLIC_API_URL, keeping the path', () => {
    expect(rehost(`${LEGACY_API_ORIGIN}/x402/verify`, 'https://api.example.com')).toBe('https://api.example.com/x402/verify');
    expect(rehost(`${LEGACY_API_ORIGIN}/x402/settle`, 'https://api.example.com/')).toBe('https://api.example.com/x402/settle');
  });

  it('leaves the URL alone when PUBLIC_API_URL is unset, blank, not https, or has a path', () => {
    for (const v of [undefined, '', '   ', 'http://api.example.com', 'https://api.example.com/sub', 'javascript:alert(1)']) {
      expect(rehost(`${LEGACY_API_ORIGIN}/x402/verify`, v)).toBe(`${LEGACY_API_ORIGIN}/x402/verify`);
    }
  });

  it('never rewrites third-party listings or look-alike hosts', () => {
    expect(rehost('https://other.example/x402/verify', 'https://api.example.com')).toBe('https://other.example/x402/verify');
    expect(rehost(`${LEGACY_API_ORIGIN}.evil.example/x402`, 'https://api.example.com')).toBe(`${LEGACY_API_ORIGIN}.evil.example/x402`);
  });
});
