import { rpc } from '@stellar/stellar-sdk';
import { classifyAfterExpiry, resolveAfterExpiry } from './sweep-outcome';

const MAX_TIME = 1_800_000_000;
const S = rpc.Api.GetTransactionStatus;

function res(status: rpc.Api.GetTransactionStatus, latest: number, oldest = MAX_TIME - 3_600) {
  return { status, txHash: 'h', latestLedger: 1, latestLedgerCloseTime: latest, oldestLedger: 1, oldestLedgerCloseTime: oldest } as rpc.Api.GetTransactionResponse;
}

describe('classifyAfterExpiry', () => {
  it('SUCCESS means the transfer landed', () => {
    expect(classifyAfterExpiry(res(S.SUCCESS, MAX_TIME + 20), MAX_TIME)).toBe('landed');
  });
  it('FAILED means nothing moved', () => {
    expect(classifyAfterExpiry(res(S.FAILED, MAX_TIME + 20), MAX_TIME)).toBe('not_applied');
  });
  it('NOT_FOUND once the RPC has closed a ledger past maxTime means it can never land', () => {
    expect(classifyAfterExpiry(res(S.NOT_FOUND, MAX_TIME + 1), MAX_TIME)).toBe('not_applied');
  });
  it('NOT_FOUND from an RPC not yet past maxTime is unknown', () => {
    expect(classifyAfterExpiry(res(S.NOT_FOUND, MAX_TIME), MAX_TIME)).toBe('unknown');
  });
  it('NOT_FOUND from an RPC whose history does not cover the validity window is unknown', () => {
    expect(classifyAfterExpiry(res(S.NOT_FOUND, MAX_TIME + 20, MAX_TIME - 30), MAX_TIME)).toBe('unknown');
  });
});

describe('resolveAfterExpiry', () => {
  const sleep = jest.fn(async () => undefined);
  beforeEach(() => sleep.mockClear());

  it('waits until maxTime + margin before asking', async () => {
    const server = { getTransaction: jest.fn().mockResolvedValue(res(S.NOT_FOUND, MAX_TIME + 11)) };
    const outcome = await resolveAfterExpiry(server, 'h', MAX_TIME, { nowMs: () => (MAX_TIME - 50) * 1000, sleep });
    expect(outcome).toBe('not_applied');
    expect(sleep).toHaveBeenCalledWith(60_000);
  });

  it('retries an unreachable RPC, then gives up as unknown', async () => {
    const server = { getTransaction: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(resolveAfterExpiry(server, 'h', MAX_TIME, { nowMs: () => (MAX_TIME + 100) * 1000, sleep })).resolves.toBe('unknown');
    expect(server.getTransaction).toHaveBeenCalledTimes(3);
  });

  it('returns landed as soon as SUCCESS is seen', async () => {
    const server = {
      getTransaction: jest.fn().mockRejectedValueOnce(new Error('blip')).mockResolvedValue(res(S.SUCCESS, MAX_TIME + 20)),
    };
    await expect(resolveAfterExpiry(server, 'h', MAX_TIME, { nowMs: () => (MAX_TIME + 100) * 1000, sleep })).resolves.toBe('landed');
  });

  it('is unknown without a usable time bound', async () => {
    const server = { getTransaction: jest.fn() };
    await expect(resolveAfterExpiry(server, 'h', 0, { sleep })).resolves.toBe('unknown');
    expect(server.getTransaction).not.toHaveBeenCalled();
  });
});
