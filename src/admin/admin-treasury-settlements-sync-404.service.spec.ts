import { BadRequestException, NotFoundException } from '@nestjs/common';
import { rpc } from '@stellar/stellar-sdk';
import { AdminTreasurySettlementsService } from './admin-treasury-settlements.service';

jest.mock('../db/pool', () => ({ pool: { query: jest.fn() } }));

// Unit-level (mocked RPC, not a live run) check for #452.
describe('AdminTreasurySettlementsService.registerOrResync simulation errors (#452)', () => {
  const service = new AdminTreasurySettlementsService();

  function mockSimulation(error: string) {
    jest.spyOn(rpc.Server.prototype, 'getAccount').mockResolvedValue({
      accountId: () => 'G',
      sequenceNumber: () => '1',
      incrementSequenceNumber: () => undefined,
    } as never);
    jest.spyOn(rpc.Server.prototype, 'simulateTransaction').mockResolvedValue({ error } as never);
    jest.spyOn(rpc.Api, 'isSimulationSuccess').mockReturnValue(false);
    jest.spyOn(rpc.Api, 'isSimulationError').mockReturnValue(true);
  }

  afterEach(() => jest.restoreAllMocks());

  it('maps a NotFound simulation failure to 404', async () => {
    mockSimulation('HostError: Error(Contract, #3) NotFound');
    await expect(service.registerOrResync(999999n)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps other simulation failures to 400 with detail', async () => {
    mockSimulation('some other failure');
    await expect(service.registerOrResync(1n)).rejects.toBeInstanceOf(BadRequestException);
  });
});
