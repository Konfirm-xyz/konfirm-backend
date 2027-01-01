import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthGuard } from './auth.guard';
import { AddressProofController } from './address-proof.controller';
import { AddressProofService } from './address-proof.service';
import { TeamService } from './team.service';
import { MAILER, mailerFromEnv } from '../mail/mailer';

@Module({
  controllers: [AuthController, AddressProofController],
  providers: [AuthService, AuthGuard, TeamService, AddressProofService, { provide: MAILER, useFactory: () => mailerFromEnv() }],
  exports: [AuthService, AuthGuard, TeamService],
})
export class AuthModule {}
