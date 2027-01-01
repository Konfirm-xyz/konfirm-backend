import { ForbiddenException } from '@nestjs/common';
import { AddressProofService } from './address-proof.service';

// The payout address is an account-owner setting: a staff session is refused
// before any lookup happens.
describe('AddressProofService owner-only', () => {
  const staff = { id: '00000000-0000-0000-0000-000000000001', email: 's@example.com', name: 'S', stellar_base_address: null, member_id: 'm1', role: 'staff' as const };
  const service = new AddressProofService();

  it('refuses a staff session on challenge', async () => {
    await expect(service.challenge(staff)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a staff session on verify', async () => {
    await expect(service.verify(staff, 'x', 'y')).rejects.toBeInstanceOf(ForbiddenException);
  });
});
