import { PaymentAttestationSweeperService, attestationBackoffMs } from './payment-attestation-sweeper.service';

describe('PaymentAttestationSweeperService', () => {
  let dataSource: { query: jest.Mock };
  let attestation: { attest: jest.Mock };
  let config: { get: jest.Mock };
  let sweeper: PaymentAttestationSweeperService;

  beforeEach(() => {
    dataSource = { query: jest.fn() };
    attestation = { attest: jest.fn() };
    config = { get: jest.fn().mockReturnValue('false') };
    sweeper = new PaymentAttestationSweeperService(
      dataSource as any,
      attestation as any,
      config as any,
    );
  });

  it('clears attestation_claimed_at when recording a failure', async () => {
    dataSource.query
      .mockResolvedValueOnce([{ id: 'p1', payment_id: 'pay-1', attestation_failure_count: 0 }])
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rowCount: 1 });
    attestation.attest.mockRejectedValueOnce(new Error('rpc timeout'));

    await sweeper.doSweep();

    const failureUpdate = dataSource.query.mock.calls[2];
    expect(failureUpdate[0]).toContain('attestation_claimed_at = NULL');
    expect(failureUpdate[1][0]).toBe('p1');
    expect(failureUpdate[1][1]).toBe(1);
    expect(failureUpdate[1][3]).toBe(attestationBackoffMs(1));
  });

  it('excludes rows with a fresh claim in the sweep SELECT', async () => {
    dataSource.query.mockResolvedValueOnce([]);

    await sweeper.doSweep();

    const selectQuery = dataSource.query.mock.calls[0][0];
    expect(selectQuery).toContain(
      'attestation_claimed_at IS NULL OR attestation_claimed_at < NOW() - $1::interval',
    );
  });

  it('retries a failed row on the first sweep after next_attempt_at', async () => {
    dataSource.query
      .mockResolvedValueOnce([{ id: 'p1', payment_id: 'pay-1', attestation_failure_count: 1 }])
      .mockResolvedValueOnce({ rowCount: 1 });
    attestation.attest.mockResolvedValueOnce(undefined);

    await sweeper.doSweep();

    expect(attestation.attest).toHaveBeenCalledWith('pay-1');
    expect(dataSource.query).toHaveBeenCalledTimes(2);
  });
});
