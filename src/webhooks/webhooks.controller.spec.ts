import { webhookUrlSchema } from './webhooks.controller';

describe('webhookUrlSchema', () => {
  it('accepts https URLs', () => {
    expect(webhookUrlSchema.safeParse('https://merchant.example.com/webhooks').success).toBe(true);
  });

  it('accepts http only for localhost / 127.0.0.1 / [::1]', () => {
    expect(webhookUrlSchema.safeParse('http://localhost:3000/hook').success).toBe(true);
    expect(webhookUrlSchema.safeParse('http://127.0.0.1:8080/hook').success).toBe(true);
    expect(webhookUrlSchema.safeParse('http://[::1]:8080/hook').success).toBe(true);
  });

  it('rejects non-localhost http URLs and invalid URLs', () => {
    expect(webhookUrlSchema.safeParse('http://merchant.example.com/hook').success).toBe(false);
    expect(webhookUrlSchema.safeParse('ftp://merchant.example.com/hook').success).toBe(false);
    expect(webhookUrlSchema.safeParse('not-a-url').success).toBe(false);
  });
});
