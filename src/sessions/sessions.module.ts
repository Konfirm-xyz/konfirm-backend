import { Module } from '@nestjs/common';
import { SessionsController } from './sessions.controller';
import { LinkSessionCleanupService } from './link-session-cleanup.service';
import { SessionsService } from './sessions.service';

@Module({
  controllers: [SessionsController],
  providers: [SessionsService, LinkSessionCleanupService],
})
export class SessionsModule {}
