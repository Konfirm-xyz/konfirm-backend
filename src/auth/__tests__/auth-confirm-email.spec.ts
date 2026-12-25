import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../zod-validation.pipe';

const confirmEmailSchema = z.object({
  token: z.string().min(20).max(200),
});

describe('Confirm Email Schema and Controller Route (Issue #227)', () => {
  const pipe = new ZodValidationPipe(confirmEmailSchema);

  it('accepts valid 64-character hex token from email verification', () => {
    const validToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(pipe.transform({ token: validToken })).toEqual({ token: validToken });
  });

  it('accepts valid token between 20 and 200 characters', () => {
    const token = '12345678901234567890'; // 20 chars
    expect(pipe.transform({ token })).toEqual({ token });
  });

  it('rejects tokens shorter than 20 characters', () => {
    expect(() => pipe.transform({ token: 'short-token' })).toThrow(BadRequestException);
  });

  it('rejects tokens longer than 200 characters', () => {
    const longToken = 'a'.repeat(201);
    expect(() => pipe.transform({ token: longToken })).toThrow(BadRequestException);
  });

  it('rejects missing token field', () => {
    expect(() => pipe.transform({})).toThrow(BadRequestException);
  });

  it('rejects non-string token types', () => {
    expect(() => pipe.transform({ token: 12345678901234567890 })).toThrow(BadRequestException);
    expect(() => pipe.transform({ token: null })).toThrow(BadRequestException);
  });
});

describe('AuthService.confirmEmail idempotency (Issue #437)', () => {
  const validToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

  function createService(overrides: {
    consumeResult?: Array<{ merchant_id: string }>;
    tokenLookup?: { merchant_id: string; used_at: Date | null; expires_at: Date } | null;
    merchantStatus?: string | null;
  }) {
    const query = jest.fn(async (sql: string, params?: unknown[]) => {
      if (/UPDATE email_verification_tokens/i.test(sql) && /RETURNING/i.test(sql)) {
        return { rows: overrides.consumeResult ?? [] };
      }
      if (/SELECT/i.test(sql) && /email_verification_tokens/i.test(sql)) {
        return { rows: overrides.tokenLookup ? [overrides.tokenLookup] : [] };
      }
      if (/SELECT/i.test(sql) && /merchants/i.test(sql)) {
        return { rows: overrides.merchantStatus ? [{ status: overrides.merchantStatus }] : [] };
      }
      if (/UPDATE merchants/i.test(sql)) {
        return { rows: [] };
      }
      return { rows: [] };
    });
    const client = { query, release: jest.fn() };
    const pool = {
      query,
      connect: jest.fn(async () => client),
    };
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { AuthService } = require('../auth.service');
    const service = new AuthService(pool as never, {} as never, {} as never, {} as never);
    return { service, query, client };
  }

  it('returns { status: active } when re-submitting a used token for an already-active merchant', async () => {
    const { service } = createService({
      consumeResult: [],
      tokenLookup: {
        merchant_id: 'merchant-1',
        used_at: new Date(),
        expires_at: new Date(Date.now() + 60_000),
      },
      merchantStatus: 'active',
    });

    await expect(service.confirmEmail(validToken)).resolves.toEqual({ status: 'active' });
  });

  it('rejects an expired token with 400', async () => {
    const { service } = createService({
      consumeResult: [],
      tokenLookup: {
        merchant_id: 'merchant-1',
        used_at: null,
        expires_at: new Date(Date.now() - 60_000),
      },
      merchantStatus: 'pending',
    });

    await expect(service.confirmEmail(validToken)).rejects.toThrow(BadRequestException);
  });

  it('rejects an unknown token with 400', async () => {
    const { service } = createService({
      consumeResult: [],
      tokenLookup: null,
      merchantStatus: null,
    });

    await expect(service.confirmEmail(validToken)).rejects.toThrow(BadRequestException);
  });
});
