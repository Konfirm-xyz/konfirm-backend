import { Logger } from '@nestjs/common';
import { captureException } from './sentry';
import { runCronJob } from './cron-job';

jest.mock('./sentry', () => ({ captureException: jest.fn() }));

describe('runCronJob', () => {
  let logger: Logger;

  beforeEach(() => {
    jest.clearAllMocks();
    logger = new Logger('test');
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  it('returns the job result and reports nothing on success', async () => {
    await expect(runCronJob('job', logger, async () => 42)).resolves.toBe(42);
    expect(captureException).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('swallows a thrown error, logs it, and reports it to Sentry tagged with the job name', async () => {
    const err = new Error('rpc down');
    await expect(
      runCronJob('fee-settlement-sweep', logger, async () => {
        throw err;
      }),
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith('fee-settlement-sweep failed: rpc down');
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(err, { tags: { cron: 'fee-settlement-sweep' } });
  });

  it('reports non-Error rejections without throwing', async () => {
    await expect(
      runCronJob('job', logger, async () => {
        throw 'boom';
      }),
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith('job failed: boom');
    expect(captureException).toHaveBeenCalledWith('boom', { tags: { cron: 'job' } });
  });
});
