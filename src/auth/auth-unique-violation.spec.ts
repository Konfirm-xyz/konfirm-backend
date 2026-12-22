import { ConflictException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { pool } from '../db/pool';

describe('AuthService unique-violation mapping (#439)', () => {
  const uniqueViolation = Object.assign(new Error('duplicate key'), { code: '23505' });
  const auth = new AuthService({ send: async () => undefined } as any);

  afterEach(() => jest.restoreAllMocks());

  it('signup maps a 23505 on INSERT to ConflictException', async () => {
    jest.spyOn(auth as any, 'generateUniqueReferralCode').mockResolvedValue('CODE1234');
    jest.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('INSERT INTO merchants')) throw uniqueViolation;
      return { rows: [] };
    }) as any);
    await expect(auth.signup('Race@Example.com', 'correct-horse-battery', 'Shop', 'GABC')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('confirmEmailChange maps a 23505 on UPDATE to ConflictException', async () => {
    jest.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('UPDATE email_change_tokens')) return { rows: [{ merchant_id: 'm1', pending_email: 'new@example.com' }] };
      if (sql.includes('UPDATE merchants')) throw uniqueViolation;
      if (sql.includes('SELECT email FROM merchants')) return { rows: [{ email: 'old@example.com' }] };
      return { rows: [] };
    }) as any);
    await expect(auth.confirmEmailChange('tok')).rejects.toBeInstanceOf(ConflictException);
  });

  it('rethrows other database errors unchanged', async () => {
    const boom = Object.assign(new Error('boom'), { code: '08006' });
    jest.spyOn(auth as any, 'generateUniqueReferralCode').mockResolvedValue('CODE1234');
    jest.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('INSERT INTO merchants')) throw boom;
      return { rows: [] };
    }) as any);
    await expect(auth.signup('a@example.com', 'correct-horse-battery', 'Shop', 'GABC')).rejects.toBe(boom);
  });
});
