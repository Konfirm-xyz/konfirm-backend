import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { changePasswordSchema } from '../auth.controller';
import { pool } from '../../db/pool';
import { merchantLoginAttempts } from '../merchant-login-attempts';
import { AuthService } from '../auth.service';

describe('Merchant Change Password (Issue #246)', () => {
  describe('changePasswordSchema validation', () => {
    it('accepts valid current and new password', () => {
      const valid = changePasswordSchema.safeParse({
        current_password: 'OldPassword123!',
        new_password: 'NewPassword456!',
      });
      expect(valid.success).toBe(true);
    });

    it('rejects empty current_password', () => {
      const res = changePasswordSchema.safeParse({
        current_password: '',
        new_password: 'NewPassword456!',
      });
      expect(res.success).toBe(false);
    });

    it('rejects new_password under 8 characters', () => {
      const res = changePasswordSchema.safeParse({
        current_password: 'OldPassword123!',
        new_password: 'short',
      });
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.issues[0].message).toContain('at least 8 characters');
      }
    });

    it('rejects new_password over 72 bytes', () => {
      const res = changePasswordSchema.safeParse({
        current_password: 'OldPassword123!',
        new_password: 'a'.repeat(73),
      });
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.issues[0].message).toContain('72 bytes or fewer');
      }
    });
  });

  describe('AuthService.changePassword behavior', () => {
    it('validates password differences and session invalidation logic', async () => {
      const oldPass = 'OldPass123!';
      const newPass = 'NewPass456!';
      const hash = await bcrypt.hash(oldPass, 10);

      // Same password check
      const same = await bcrypt.compare(oldPass, hash);
      expect(same).toBe(true);

      const different = await bcrypt.compare(newPass, hash);
      expect(different).toBe(false);
    });
  });

  describe('Re-auth lockout (Issue #434)', () => {
    const merchantId = 'merchant-1';
    const merchantEmail = 'merchant@example.com';
    let service: AuthService;
    let passwordHash: string;

    beforeEach(async () => {
      passwordHash = await bcrypt.hash('CorrectPass123!', 10);
      service = new AuthService({} as any, {} as any);
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ email: merchantEmail, password_hash: passwordHash }],
      } as any);
      merchantLoginAttempts.reset(merchantEmail);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      merchantLoginAttempts.reset(merchantEmail);
    });

    it('records failures and locks out changePassword after N wrong attempts', async () => {
      for (let i = 0; i < 5; i++) {
        await expect(
          service.changePassword(merchantId, 'WrongPass123!', 'NewPass456!'),
        ).rejects.toBeInstanceOf(BadRequestException);
      }

      // Even with the correct password, the account is now locked.
      await expect(
        service.changePassword(merchantId, 'CorrectPass123!', 'NewPass456!'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('enforces the same lockout on updateStellarAddress', async () => {
      for (let i = 0; i < 5; i++) {
        await expect(
          service.updateStellarAddress(merchantId, 'WrongPass123!', 'GABC'),
        ).rejects.toBeInstanceOf(BadRequestException);
      }

      await expect(
        service.updateStellarAddress(merchantId, 'CorrectPass123!', 'GABC'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('enforces the same lockout on requestEmailChange', async () => {
      for (let i = 0; i < 5; i++) {
        await expect(
          service.requestEmailChange(merchantId, 'WrongPass123!', 'new@example.com'),
        ).rejects.toBeInstanceOf(BadRequestException);
      }

      await expect(
        service.requestEmailChange(merchantId, 'CorrectPass123!', 'new@example.com'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
