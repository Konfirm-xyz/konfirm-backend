import { Keypair } from '@stellar/stellar-sdk';
import type { ExactStellarScheme } from '@x402/stellar/exact/facilitator';
import { pool } from '../db/pool';
import { isAllowedOnChain } from '../common/onchain-compliance';
import { withFacilitatorSubmissionLock } from '../common/facilitator-signer';
import { NETWORK_CAIP2, X402_USDC_ADDRESS } from '../common/stellar-network';
import { X402Service } from './x402.service';
import type { Network, PaymentPayload, PaymentRequirements } from './x402.types';

// The on-chain compliance call and the facilitator submission lock are the
// two external seams. Everything else — the blocklist table, the settlement
// upsert — is real Postgres (project rule: no DB mocks). The Stellar scheme
// is replaced by a fake assigned to service['scheme'], so nothing here
// touches the network or signs anything.
jest.mock('../common/onchain-compliance', () => ({ isAllowedOnChain: jest.fn() }));
jest.mock('../common/facilitator-signer', () => ({
  getFacilitatorSigner: jest.fn(),
  withFacilitatorSubmissionLock: jest.fn((fn: () => Promise<unknown>) => fn()),
}));

const PAY_TO = Keypair.random().publicKey();

function requirements(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: 'exact',
    network: NETWORK_CAIP2 as Network,
    asset: X402_USDC_ADDRESS,
    amount: '10000',
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    extra: {},
    ...overrides,
  };
}

// `tag` makes each payload's idempotency key unique to the test that built it.
function payloadFor(tag: string): PaymentPayload {
  return { x402Version: 2, accepted: requirements(), payload: { tag } };
}

function fakeScheme() {
  return {
    verify: jest.fn(),
    settle: jest.fn(),
    getExtra: jest.fn(() => ({})),
  };
}

describe('X402Service verify/settle (Postgres)', () => {
  const payers: string[] = [];
  let service: X402Service;
  let scheme: ReturnType<typeof fakeScheme>;

  // A fresh, valid-looking payer per test so idempotency keys never collide.
  function newPayer(): string {
    const payer = Keypair.random().publicKey();
    payers.push(payer);
    return payer;
  }

  async function settlementRows(payer: string) {
    const { rows } = await pool.query<{ status: string; tx_hash: string | null }>(
      'SELECT status, tx_hash FROM x402_settlements WHERE payer_address = $1',
      [payer],
    );
    return rows;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    (isAllowedOnChain as jest.Mock).mockReset().mockResolvedValue(true);
    service = new X402Service();
    scheme = fakeScheme();
    service['scheme'] = scheme as unknown as ExactStellarScheme;
  });

  afterAll(async () => {
    if (payers.length > 0) {
      await pool.query('DELETE FROM x402_settlements WHERE payer_address = ANY($1::text[])', [payers]);
      await pool.query('DELETE FROM blocked_addresses WHERE stellar_address = ANY($1::text[])', [payers]);
    }
    await pool.end();
  });

  describe('v1 scope guard', () => {
    it.each([
      ['x402 version', { x402Version: 1 }, 'unsupported_x402_version'],
      ['scheme', { accepted: requirements({ scheme: 'upto' }) }, 'unsupported_scheme'],
      ['network', { accepted: requirements({ network: 'stellar:other' as Network }) }, 'unsupported_network'],
      [
        'asset',
        { accepted: requirements({ asset: `C${'A'.repeat(55)}` }) },
        'unsupported_asset',
      ],
    ])('rejects an out-of-scope %s before the scheme is called', async (_label, override, reason) => {
      const payload = { ...payloadFor(`scope-${reason}`), ...override };

      const result = await service.verify(payload.x402Version, payload, payload.accepted);

      expect(result).toEqual({ isValid: false, invalidReason: reason });
      expect(scheme.verify).not.toHaveBeenCalled();
    });
  });

  describe('compliance hold', () => {
    it('holds a payer the on-chain contract blocks, and never settles', async () => {
      const payer = newPayer();
      const payload = payloadFor('onchain-block');
      scheme.verify.mockResolvedValue({ isValid: true, payer });
      (isAllowedOnChain as jest.Mock).mockResolvedValue(false);

      const result = await service.settle(2, payload, payload.accepted);

      expect(result).toEqual({
        success: false,
        errorReason: 'compliance_blocked',
        payer,
        transaction: '',
        network: NETWORK_CAIP2,
      });
      expect(isAllowedOnChain).toHaveBeenCalledWith(payer);
      expect(scheme.settle).not.toHaveBeenCalled();
      expect(await settlementRows(payer)).toEqual([{ status: 'held', tx_hash: null }]);
    });

    it('holds a locally blocklisted payer without consulting the chain', async () => {
      const payer = newPayer();
      await pool.query('INSERT INTO blocked_addresses (stellar_address, reason) VALUES ($1, $2)', [payer, 'test']);
      const payload = payloadFor('local-block');
      scheme.verify.mockResolvedValue({ isValid: true, payer });

      const result = await service.verify(2, payload, payload.accepted);

      expect(result).toMatchObject({ isValid: false, invalidReason: 'compliance_blocked', payer });
      expect(isAllowedOnChain).not.toHaveBeenCalled();
      expect(await settlementRows(payer)).toEqual([{ status: 'held', tx_hash: null }]);
    });
  });

  describe('settle', () => {
    it('does not call scheme.settle when protocol verification fails', async () => {
      const payload = payloadFor('bad-sig');
      scheme.verify.mockResolvedValue({ isValid: false, invalidReason: 'invalid_signature', payer: newPayer() });

      const result = await service.settle(2, payload, payload.accepted);

      expect(result).toMatchObject({ success: false, errorReason: 'invalid_signature' });
      expect(scheme.settle).not.toHaveBeenCalled();
      expect(withFacilitatorSubmissionLock).not.toHaveBeenCalled();
    });

    it('records a successful settlement with its transaction hash', async () => {
      const payer = newPayer();
      const payload = payloadFor('happy');
      scheme.verify.mockResolvedValue({ isValid: true, payer });
      scheme.settle.mockResolvedValue({ success: true, payer, transaction: 'TXHASH1', network: NETWORK_CAIP2 });

      const result = await service.settle(2, payload, payload.accepted);

      expect(result).toMatchObject({ success: true, transaction: 'TXHASH1' });
      expect(withFacilitatorSubmissionLock).toHaveBeenCalledTimes(1);
      expect(scheme.settle).toHaveBeenCalledTimes(1);
      expect(await settlementRows(payer)).toEqual([{ status: 'settled', tx_hash: 'TXHASH1' }]);
    });

    it('records a failed attempt and returns settlement_error when scheme.settle throws', async () => {
      const payer = newPayer();
      const payload = payloadFor('throws');
      scheme.verify.mockResolvedValue({ isValid: true, payer });
      scheme.settle.mockRejectedValue(new Error('rpc unavailable'));

      const result = await service.settle(2, payload, payload.accepted);

      expect(result).toEqual({
        success: false,
        errorReason: 'settlement_error',
        payer,
        transaction: '',
        network: NETWORK_CAIP2,
      });
      expect(await settlementRows(payer)).toEqual([{ status: 'failed', tx_hash: null }]);
    });

    it('does not overwrite a settled row with a later failed attempt', async () => {
      const payer = newPayer();
      const payload = payloadFor('replay');
      scheme.verify.mockResolvedValue({ isValid: true, payer });

      scheme.settle.mockResolvedValueOnce({ success: true, payer, transaction: 'ORIGINAL', network: NETWORK_CAIP2 });
      await service.settle(2, payload, payload.accepted);

      scheme.settle.mockResolvedValueOnce({ success: false, payer, errorReason: 'duplicate', transaction: '', network: NETWORK_CAIP2 });
      await service.settle(2, payload, payload.accepted);

      expect(await settlementRows(payer)).toEqual([{ status: 'settled', tx_hash: 'ORIGINAL' }]);
    });
  });
});
