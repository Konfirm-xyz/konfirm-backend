import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { pool } from '../db/pool';
import { ADDRESS_VERIFIED_ELSEWHERE, MerchantClaims, addressVerifiedByAnother, assertAccountOwner, deriveServerKey } from './auth.service';

// Payout-address ownership proof. The server issues a short-lived, stateless
// challenge naming the merchant and its current payout address, authenticated
// with an HMAC so it needs no storage. The merchant signs the exact text with
// the payout account's key as a SEP-53 signed message:
//   ed25519_sign(SHA-256("Stellar Signed Message:\n" + message))
// and the server checks that signature against the address itself.

export const CHALLENGE_TTL_MS = 10 * 60_000;
const HEADER = 'Konfirm address verification';
const SEP53_PREFIX = Buffer.from('Stellar Signed Message:\n', 'utf8');
const HMAC_PURPOSE = 'konfirm-address-challenge-v1';

// Derived once at module load from the session secret, which already fails
// closed in production when missing or weak (common/secrets.ts).
const CHALLENGE_KEY = deriveServerKey(HMAC_PURPOSE);

const CHALLENGE_RE =
  /^Konfirm address verification\nmerchant: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\naddress: (G[A-Z2-7]{55})\nexpires: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\nnonce: ([0-9a-f]{64})$/;

function challengeMac(merchantId: string, address: string, expiresIso: string): Buffer {
  return createHmac('sha256', CHALLENGE_KEY).update(`${merchantId}\n${address}\n${expiresIso}`).digest();
}

export function buildAddressChallenge(merchantId: string, address: string, expiresAt: Date): string {
  const expires = expiresAt.toISOString();
  const nonce = challengeMac(merchantId, address, expires).toString('hex');
  return `${HEADER}\nmerchant: ${merchantId}\naddress: ${address}\nexpires: ${expires}\nnonce: ${nonce}`;
}

function sep53Digest(message: string): Buffer {
  return createHash('sha256').update(Buffer.concat([SEP53_PREFIX, Buffer.from(message, 'utf8')])).digest();
}

function decodeSignature(signature: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return null;
  const bytes = Buffer.from(signature, 'base64');
  return bytes.length === 64 ? bytes : null;
}

export interface AddressVerification {
  address: string;
  address_verified: true;
  address_verified_at: string;
}

@Injectable()
export class AddressProofService {
  private readonly logger = new Logger(AddressProofService.name);

  async challenge(caller: MerchantClaims): Promise<{ message: string; address: string; expires_at: string }> {
    assertAccountOwner(caller);
    const address = await this.currentAddress(caller.id);
    if (!address) throw new BadRequestException('add a payout address first');
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
    return { message: buildAddressChallenge(caller.id, address, expiresAt), address, expires_at: expiresAt.toISOString() };
  }

  async verify(caller: MerchantClaims, message: string, signature: string): Promise<AddressVerification> {
    assertAccountOwner(caller);
    const match = CHALLENGE_RE.exec(message);
    if (!match) throw new BadRequestException('this verification request is not valid — request a new one');
    const [, merchantId, address, expires, nonce] = match;

    const expected = challengeMac(merchantId, address, expires);
    const given = Buffer.from(nonce, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new BadRequestException('this verification request is not valid — request a new one');
    }
    if (merchantId !== caller.id) {
      throw new BadRequestException('this verification request is not valid — request a new one');
    }
    if (Date.parse(expires) <= Date.now()) {
      throw new BadRequestException('this verification request has expired — request a new one');
    }

    const sig = decodeSignature(signature);
    let valid = false;
    if (sig) {
      try {
        valid = Keypair.fromPublicKey(address).verify(sep53Digest(message), sig);
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      throw new BadRequestException('the signature does not match this payout address — sign with the payout account');
    }

    const current = await this.currentAddress(caller.id);
    if (current !== address) {
      throw new ConflictException('the payout address changed since this request — request a new one');
    }
    if (await addressVerifiedByAnother(address, caller.id)) {
      throw new ConflictException(ADDRESS_VERIFIED_ELSEWHERE);
    }

    // COALESCE keeps the first verification time on a repeat. The address
    // condition makes a concurrent address change win; the unique partial
    // index (migration 065) makes a concurrent claim by another merchant fail.
    let rows: Array<{ address_verified_at: Date }>;
    try {
      ({ rows } = await pool.query(
        `UPDATE merchants SET address_verified_at = COALESCE(address_verified_at, NOW()), updated_at = NOW()
         WHERE id = $1 AND stellar_base_address = $2
         RETURNING address_verified_at`,
        [caller.id, address],
      ));
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ConflictException(ADDRESS_VERIFIED_ELSEWHERE);
      throw err;
    }
    if (!rows[0]) {
      throw new ConflictException('the payout address changed since this request — request a new one');
    }
    this.logger.log(`payout address verified for merchant ${caller.id}`);
    return { address, address_verified: true, address_verified_at: rows[0].address_verified_at.toISOString() };
  }

  private async currentAddress(merchantId: string): Promise<string | null> {
    const { rows } = await pool.query('SELECT stellar_base_address FROM merchants WHERE id = $1', [merchantId]);
    if (!rows[0]) throw new NotFoundException('merchant not found');
    return rows[0].stellar_base_address;
  }
}
