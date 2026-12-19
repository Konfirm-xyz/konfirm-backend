import { BadRequestException } from '@nestjs/common';
import { FeesController } from './fees.controller';

describe('FeesController settlement :id validation', () => {
  const thirtySixDashes = '-'.repeat(36);
  const validUuid = '11111111-2222-4333-8444-555555555555';
  const mockFees = {
    submitSigned: jest.fn().mockResolvedValue({ ok: true }),
    disputeSettlement: jest.fn().mockResolvedValue({ ok: true }),
  };
  const controller = new FeesController(mockFees as never);
  const req = { merchant: { id: 'merchant-1' } } as never;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects 36-dash non-UUID on submit with 400 BadRequestException', () => {
    expect(() => controller.submit(req, thirtySixDashes, { signed_xdr: 'A'.repeat(25) })).toThrow(
      BadRequestException,
    );
    expect(mockFees.submitSigned).not.toHaveBeenCalled();
  });

  it('rejects 36-dash non-UUID on dispute with 400 BadRequestException', () => {
    expect(() => controller.dispute(req, thirtySixDashes)).toThrow(BadRequestException);
    expect(mockFees.disputeSettlement).not.toHaveBeenCalled();
  });

  it('forwards valid UUIDs on submit and dispute', async () => {
    await controller.submit(req, validUuid, { signed_xdr: 'A'.repeat(25) });
    expect(mockFees.submitSigned).toHaveBeenCalledWith('merchant-1', validUuid, 'A'.repeat(25));

    await controller.dispute(req, validUuid);
    expect(mockFees.disputeSettlement).toHaveBeenCalledWith('merchant-1', validUuid);
  });
});
