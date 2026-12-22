import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { resolveStellarNetwork } from '../common/stellar-network';

// The /deposits routes fund any Stellar address with testnet USDC or XLM.
// They exist for local development and the testnet pilot only, so they are
// off unless STELLAR_NETWORK=testnet and ENABLE_TESTNET_FAUCET=true. When off,
// they answer 404 as if the route didn't exist, so the production API doesn't
// advertise a faucet.
@Injectable()
export class TestnetFaucetGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    if (resolveStellarNetwork() !== 'testnet' || process.env.ENABLE_TESTNET_FAUCET !== 'true') {
      throw new NotFoundException();
    }
    return true;
  }
}
