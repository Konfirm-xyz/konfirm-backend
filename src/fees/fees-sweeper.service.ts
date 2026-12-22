import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { FeesService } from './fees.service';
import { runCronJob } from '../observability/cron-job';

// Keeps fee settlements honest without anyone looking at them: confirms ones
// the merchant submitted by any route, and releases claims on ones that can
// never land. Failures are logged and reported to Sentry via runCronJob.
@Injectable()
export class FeesSweeperService {
  private readonly logger = new Logger(FeesSweeperService.name);

  constructor(private readonly fees: FeesService) {}

  @Cron('*/2 * * * *')
  async sweep() {
    return runCronJob('fee-settlement-sweep', this.logger, () => this.fees.sweepPending());
  }
}
