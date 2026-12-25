import { activityQuerySchema } from '../admin.schemas';

describe('activityQuerySchema', () => {
  it('rejects a non-UUID admin_id', () => {
    expect(activityQuerySchema.safeParse({ admin_id: 'abc' }).success).toBe(false);
  });

  it('rejects a malformed from/to date', () => {
    expect(activityQuerySchema.safeParse({ from: 'yesterday' }).success).toBe(false);
    expect(activityQuerySchema.safeParse({ to: 'nope' }).success).toBe(false);
  });

  it('accepts valid filters', () => {
    const r = activityQuerySchema.safeParse({
      admin_id: '11111111-2222-4333-8444-555555555555',
      from: '2026-01-01T00:00:00Z',
    });
    expect(r.success).toBe(true);
  });

  it('accepts an empty query', () => {
    expect(activityQuerySchema.safeParse({}).success).toBe(true);
  });
});
