import { createLinkSchema } from './links.controller';

describe('createLinkSchema', () => {
  it('rejects max_uses above Postgres INT range (2_147_483_647)', () => {
    expect(createLinkSchema.safeParse({ amount_usdc: '1', max_uses: 2_147_483_648 }).success).toBe(false);
    expect(createLinkSchema.safeParse({ amount_usdc: '1', max_uses: 3_000_000_000 }).success).toBe(false);
  });

  it('rejects expires_at in the past', () => {
    const res = createLinkSchema.safeParse({
      amount_usdc: '1',
      expires_at: '2000-01-01T00:00:00Z',
    });
    expect(res.success).toBe(false);
  });

  it('accepts valid max_uses up to 2_147_483_647 and future expires_at', () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const res = createLinkSchema.safeParse({
      amount_usdc: '1',
      max_uses: 2_147_483_647,
      expires_at: future,
    });
    expect(res.success).toBe(true);
  });
});
