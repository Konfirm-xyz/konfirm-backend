import { SchedulerRegistry } from '@nestjs/schedule';
import { pool } from './pool';
import { PoolShutdownService } from './pool-shutdown.service';

jest.mock('./pool', () => ({
  pool: { totalCount: 0, idleCount: 0, end: jest.fn() },
}));

type MockPool = { totalCount: number; idleCount: number; end: jest.Mock };
const mockPool = pool as unknown as MockPool;

function registryWith(jobs: Record<string, { stop: jest.Mock }>): SchedulerRegistry {
  return { getCronJobs: () => new Map(Object.entries(jobs)) } as unknown as SchedulerRegistry;
}

describe('PoolShutdownService', () => {
  const originalTimeout = process.env.SHUTDOWN_DRAIN_TIMEOUT_MS;

  beforeEach(() => {
    mockPool.totalCount = 0;
    mockPool.idleCount = 0;
    mockPool.end.mockReset();
    mockPool.end.mockResolvedValue(undefined);
    delete process.env.SHUTDOWN_DRAIN_TIMEOUT_MS;
  });

  afterAll(() => {
    if (originalTimeout === undefined) delete process.env.SHUTDOWN_DRAIN_TIMEOUT_MS;
    else process.env.SHUTDOWN_DRAIN_TIMEOUT_MS = originalTimeout;
  });

  it('stops every registered cron job before shutdown proceeds', () => {
    const a = { stop: jest.fn() };
    const b = { stop: jest.fn() };
    const svc = new PoolShutdownService(registryWith({ sweepA: a, sweepB: b }));

    svc.beforeApplicationShutdown('SIGTERM');

    expect(a.stop).toHaveBeenCalledTimes(1);
    expect(b.stop).toHaveBeenCalledTimes(1);
    expect(mockPool.end).not.toHaveBeenCalled();
  });

  it('ends the pool immediately when no client is checked out', async () => {
    const svc = new PoolShutdownService(registryWith({}));

    await svc.onApplicationShutdown('SIGTERM');

    expect(mockPool.end).toHaveBeenCalledTimes(1);
  });

  it('waits for checked-out clients to be released before ending the pool', async () => {
    mockPool.totalCount = 2;
    mockPool.idleCount = 1; // one sweep still in flight
    const svc = new PoolShutdownService(registryWith({}));

    const shutdown = svc.onApplicationShutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    expect(mockPool.end).not.toHaveBeenCalled();

    mockPool.idleCount = 2; // sweep finishes and releases its client
    await shutdown;

    expect(mockPool.end).toHaveBeenCalledTimes(1);
  });

  it('gives up after the drain timeout and still ends the pool', async () => {
    process.env.SHUTDOWN_DRAIN_TIMEOUT_MS = '50';
    mockPool.totalCount = 1;
    mockPool.idleCount = 0; // never released
    // pool.end() only resolves once all clients are back; simulate a hang.
    mockPool.end.mockReturnValue(new Promise(() => undefined));
    const svc = new PoolShutdownService(registryWith({}));

    await svc.onApplicationShutdown('SIGTERM');

    expect(mockPool.end).toHaveBeenCalledTimes(1);
  });

  it('leaves the shared pool open on a programmatic close with no signal', async () => {
    const svc = new PoolShutdownService(registryWith({}));
    await svc.onApplicationShutdown(undefined);
    expect(mockPool.end).not.toHaveBeenCalled();
  });
});
