import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBody, ApiCookieAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { ZodValidationPipe } from '../zod-validation.pipe';
import { zodBody } from '../common/zod-to-openapi';
import { AuthedRequest, AuthGuard } from './auth.guard';
import { AddressProofService } from './address-proof.service';

// Same ceiling as the other authenticated account-setting routes.
const ADDRESS_PROOF_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

const verifySchema = z.object({
  message: z.string().min(1).max(1000),
  signature: z.string().min(1).max(200),
});

@ApiTags('Merchants')
@Controller('merchants')
export class AddressProofController {
  constructor(private readonly proofs: AddressProofService) {}

  @Post('me/address-challenge')
  @UseGuards(AuthGuard)
  @Throttle(ADDRESS_PROOF_THROTTLE)
  @ApiCookieAuth('merchant-session')
  @ApiOperation({
    summary: 'Get a payout-address verification message',
    description:
      'Returns a short-lived message (10 minutes) naming this merchant and its current payout address. ' +
      'Sign it with the payout account as a SEP-53 signed message and send it to POST /merchants/me/address-verify. Owner only.',
  })
  @ApiResponse({ status: 201, description: '{ message, address, expires_at }' })
  @ApiResponse({ status: 400, description: 'No payout address on the account.' })
  @ApiResponse({ status: 401, description: 'Not authenticated.' })
  @ApiResponse({ status: 403, description: 'Team staff sessions cannot verify the payout address.' })
  challenge(@Req() req: AuthedRequest) {
    return this.proofs.challenge(req.merchant);
  }

  @Post('me/address-verify')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @Throttle(ADDRESS_PROOF_THROTTLE)
  @ApiCookieAuth('merchant-session')
  @ApiOperation({
    summary: 'Verify ownership of the payout address',
    description:
      'Accepts the message from address-challenge and a base64 ed25519 signature over ' +
      'SHA-256("Stellar Signed Message:\\n" + message) by the payout account. Idempotent. Owner only.',
  })
  @ApiBody(zodBody(verifySchema, 'Address verification'))
  @ApiResponse({ status: 200, description: '{ address, address_verified: true, address_verified_at }' })
  @ApiResponse({ status: 400, description: 'Invalid or expired message, or the signature does not match the address.' })
  @ApiResponse({ status: 401, description: 'Not authenticated.' })
  @ApiResponse({ status: 403, description: 'Team staff sessions cannot verify the payout address.' })
  @ApiResponse({ status: 409, description: 'The payout address changed, or another account already verified it.' })
  verify(@Body(new ZodValidationPipe(verifySchema)) body: z.infer<typeof verifySchema>, @Req() req: AuthedRequest) {
    return this.proofs.verify(req.merchant, body.message, body.signature);
  }
}
