import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
} from '@stellar/stellar-sdk';
import { pool } from '../db/pool';
import { claimPayload } from '../common/channel-claim';
import { concurrentCalls } from '../../test/helpers/concurrent';
import { NETWORK_PASSPHRASE, CHANNEL_CONTRACT_ID } from '../common/stellar-network';
import { isAllowedOnChain } from '../common/onchain-compliance';
import { ChannelService } from './channel.service';

// The on-chain compliance read is stubbed (allowed unless a test says
// otherwise) so these specs never make an RPC call.
jest.mock('../common/onchain-compliance', () => ({
  ...jest.requireActual('../common/onchain-compliance'),
  isAllowedOnChain: jest.fn().mockResolvedValue(true),
}));
const isAllowedOnChainMock = isAllowedOnChain as jest.MockedFunction<typeof isAllowedOnChain>;

// Real Postgres (konfirm_test, see test/env.ts) and real Ed25519 signatures.
// claim() makes no RPC call, so nothing here touches the network.
describe('ChannelService.claim() (Postgres)', () => {
  const channel = new ChannelService();
  const channelIds: string[] = [];

  // Raw 32-byte public key, the form x402_channels.payer_pubkey stores (hex).
  function rawPublicKey(publicKey: KeyObject): Buffer {
    return publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  }

  async function seedChannel(payerPubkey: Buffer, deposited: bigint, payerAddress = Keypair.random().publicKey()): Promise<bigint> {
    // Random, and far above anything a real testnet channel id would reach.
    const onchainChannelId = 9_000_000_000_000n + BigInt(Math.floor(Math.random() * 1_000_000_000));
    await pool.query(
      `INSERT INTO x402_channels (onchain_channel_id, payer_address, payee_address, asset_contract, payer_pubkey, deposited)
       VALUES ($1, $4, 'GPAYEE', 'CASSET', $2, $3)`,
      [onchainChannelId.toString(), payerPubkey.toString('hex'), deposited.toString(), payerAddress],
    );
    channelIds.push(onchainChannelId.toString());
    return onchainChannelId;
  }

  const blockedForTest: string[] = [];

  beforeEach(() => {
    isAllowedOnChainMock.mockReset().mockResolvedValue(true);
  });

  afterAll(async () => {
    if (channelIds.length > 0) {
      await pool.query('DELETE FROM x402_channels WHERE onchain_channel_id = ANY($1::bigint[])', [channelIds]);
    }
    if (blockedForTest.length > 0) {
      await pool.query('DELETE FROM blocked_addresses WHERE stellar_address = ANY($1::text[])', [blockedForTest]);
    }
  });

  function signedClaim(privateKey: KeyObject, onchainChannelId: bigint, nonce: bigint, cumulativeAmount: bigint) {
    return {
      onchainChannelId,
      nonce,
      cumulativeAmount,
      signature: sign(null, claimPayload(CHANNEL_CONTRACT_ID, onchainChannelId, nonce, cumulativeAmount), privateKey),
    };
  }

  describe('compliance re-screen', () => {
    it('refuses a claim from a payer whose G-address is blocked in Postgres', async () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const payerAddress = Keypair.random().publicKey();
      await pool.query('INSERT INTO blocked_addresses (stellar_address) VALUES ($1)', [payerAddress]);
      blockedForTest.push(payerAddress);
      const onchainChannelId = await seedChannel(rawPublicKey(publicKey), 1_000_000n, payerAddress);

      await expect(channel.claim(signedClaim(privateKey, onchainChannelId, 1n, 100n))).resolves.toEqual({
        accepted: false,
        reason: 'compliance_blocked',
      });
      const { rows } = await pool.query('SELECT pending_nonce::text FROM x402_channels WHERE onchain_channel_id = $1', [
        onchainChannelId.toString(),
      ]);
      expect(rows[0].pending_nonce).toBe('0');
    });

    it('refuses a claim when the on-chain list disallows the payer G-address', async () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const payerAddress = Keypair.random().publicKey();
      isAllowedOnChainMock.mockImplementation(async (address) => address !== payerAddress);
      const onchainChannelId = await seedChannel(rawPublicKey(publicKey), 1_000_000n, payerAddress);

      await expect(channel.claim(signedClaim(privateKey, onchainChannelId, 1n, 100n))).resolves.toEqual({
        accepted: false,
        reason: 'compliance_blocked',
      });
      expect(isAllowedOnChainMock).toHaveBeenCalledWith(payerAddress);
    });

    it('rejects a forged claim before any compliance read (no RPC for junk claims)', async () => {
      const { publicKey } = generateKeyPairSync('ed25519');
      const { privateKey: otherKey } = generateKeyPairSync('ed25519');
      const onchainChannelId = await seedChannel(rawPublicKey(publicKey), 1_000_000n);
      await expect(channel.claim(signedClaim(otherKey, onchainChannelId, 1n, 100n))).resolves.toEqual({
        accepted: false,
        reason: 'invalid_signature',
      });
      expect(isAllowedOnChainMock).not.toHaveBeenCalled();
    });

    it('accepts a claim from an allowed payer and screens the G-address, never the hex key', async () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const pubkey = rawPublicKey(publicKey);
      const payerAddress = Keypair.random().publicKey();
      // A blocked_addresses row equal to the hex key must not be what decides.
      await pool.query('INSERT INTO blocked_addresses (stellar_address) VALUES ($1)', [pubkey.toString('hex')]);
      blockedForTest.push(pubkey.toString('hex'));
      const onchainChannelId = await seedChannel(pubkey, 1_000_000n, payerAddress);
      const querySpy = jest.spyOn(pool, 'query');
      try {
        await expect(channel.claim(signedClaim(privateKey, onchainChannelId, 1n, 100n))).resolves.toEqual({
          accepted: true,
        });
        const screenCalls = querySpy.mock.calls.filter(([sql]) => String(sql).includes('blocked_addresses'));
        expect(screenCalls).toHaveLength(1);
        expect(screenCalls[0][1]).toEqual([payerAddress]);
      } finally {
        querySpy.mockRestore();
      }
      expect(isAllowedOnChainMock.mock.calls).toEqual([[payerAddress]]);
    });
  });

  it('keeps the highest claim when many valid claims race', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const onchainChannelId = await seedChannel(rawPublicKey(publicKey), 1_000_000_000n);
    const claims = Array.from({ length: 30 }, (_, index) => {
      const nonce = BigInt(index + 1);
      const cumulativeAmount = nonce * 1_000n;
      return {
        nonce,
        cumulativeAmount,
        signature: sign(null, claimPayload(CHANNEL_CONTRACT_ID, onchainChannelId, nonce, cumulativeAmount), privateKey),
      };
    });

    const results = await concurrentCalls(claims.length, (index) => channel.claim({ onchainChannelId, ...claims[index] }));

    // A claim that lost the race is reported stale, never silently accepted.
    for (const result of results) {
      expect(result.status).toBe('fulfilled');
      if (result.status === 'fulfilled' && !result.value.accepted) expect(result.value.reason).toBe('stale_claim');
    }
    // Nothing is newer than the last claim, so it can never lose.
    const last = results[results.length - 1];
    expect(last.status === 'fulfilled' && last.value.accepted).toBe(true);

    const { rows } = await pool.query(
      'SELECT pending_nonce::text, pending_amount::text, pending_signature FROM x402_channels WHERE onchain_channel_id = $1',
      [onchainChannelId.toString()],
    );
    expect(rows[0]).toEqual({
      pending_nonce: '30',
      pending_amount: '30000',
      pending_signature: claims[claims.length - 1].signature.toString('hex'),
    });
  });

  it('rejects a lower claim arriving after a higher one', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const onchainChannelId = await seedChannel(rawPublicKey(publicKey), 1_000_000n);
    const signed = (nonce: bigint, cumulativeAmount: bigint) => ({
      onchainChannelId,
      nonce,
      cumulativeAmount,
      signature: sign(null, claimPayload(CHANNEL_CONTRACT_ID, onchainChannelId, nonce, cumulativeAmount), privateKey),
    });

    await expect(channel.claim(signed(5n, 500n))).resolves.toEqual({ accepted: true });
    await expect(channel.claim(signed(4n, 400n))).resolves.toEqual({ accepted: false, reason: 'stale_claim' });
  });
});

// Covers the facilitator's open_channel validation added for PRD docs/PRD.md
// M2: the deployed contract's real signature is 6 args (payer, payee, token,
// payer_pubkey, deposit, delegated_closer), not the 5 this facilitator used
// to check for — every real open_channel call was being rejected as
// wrong_function before this fix. These tests only cover the checks that
// return before any RPC call (operation shape, arg count, delegated_closer),
// so they run in the 'fast' suite with no network and no simulateTransaction.
describe('ChannelService.openChannel() validation (no network)', () => {
  const channel = new ChannelService();
  const facilitatorAddress = Keypair.fromSecret(process.env.FACILITATOR_SECRET_KEY as string).publicKey();

  // A throwaway, unfunded source account — these paths all return before
  // the transaction would ever need to be submitted or even simulated.
  function buildOpenChannelXdr(args: {
    payer?: string;
    deposit?: bigint;
    delegatedCloser?: string | null;
    argCount?: number;
  }): string {
    const sourceKeypair = Keypair.random();
    const account = new Account(sourceKeypair.publicKey(), '0');
    const payer = args.payer ?? Keypair.random().publicKey();
    const payee = Keypair.random().publicKey();
    const payerPubkey = Buffer.alloc(32, 7);
    const fullArgs = [
      new Address(payer).toScVal(),
      new Address(payee).toScVal(),
      // Any syntactically valid contract address works here — this test
      // only exercises the facilitator's structural parsing, not a real
      // token transfer.
      new Address(CHANNEL_CONTRACT_ID).toScVal(),
      nativeToScVal(payerPubkey, { type: 'bytes' }),
      nativeToScVal(args.deposit ?? 1_000_000n, { type: 'i128' }),
      args.delegatedCloser === undefined
        ? nativeToScVal(null)
        : args.delegatedCloser === null
          ? nativeToScVal(null)
          : new Address(args.delegatedCloser).toScVal(),
    ];
    const contract = new Contract(CHANNEL_CONTRACT_ID);
    const invokeArgs = args.argCount !== undefined ? fullArgs.slice(0, args.argCount) : fullArgs;
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
      .setTimeout(60)
      .addOperation(contract.call('open_channel', ...invokeArgs))
      .build();
    return tx.toXDR();
  }

  // Blocks the payer locally in Postgres first, so the facilitator rejects
  // with 'compliance_blocked' (pure DB, no network) rather than falling
  // through to isAllowedOnChain's real RPC call — keeping these cases in
  // the 'fast', no-network suite while still proving the arg-shape and
  // delegated_closer checks before it were passed, not failed.
  async function blockAddress(address: string): Promise<void> {
    await pool.query('INSERT INTO blocked_addresses (stellar_address) VALUES ($1) ON CONFLICT DO NOTHING', [address]);
  }
  async function unblockAddress(address: string): Promise<void> {
    await pool.query('DELETE FROM blocked_addresses WHERE stellar_address = $1', [address]);
  }

  it('accepts the real 6-arg signature up to the delegated_closer check (no delegation requested)', async () => {
    const payer = Keypair.random().publicKey();
    await blockAddress(payer);
    try {
      const result = await channel.openChannel({ transactionXdr: buildOpenChannelXdr({ payer, delegatedCloser: null }) });
      expect(result).toEqual({ success: false, errorReason: 'compliance_blocked' });
    } finally {
      await unblockAddress(payer);
    }
  });

  it('rejects the old 5-arg call shape the facilitator used to require', async () => {
    const result = await channel.openChannel({ transactionXdr: buildOpenChannelXdr({ argCount: 5 }) });
    expect(result).toEqual({ success: false, errorReason: 'wrong_function' });
  });

  it('accepts delegated_closer set to this facilitator', async () => {
    const payer = Keypair.random().publicKey();
    await blockAddress(payer);
    try {
      const result = await channel.openChannel({
        transactionXdr: buildOpenChannelXdr({ payer, delegatedCloser: facilitatorAddress }),
      });
      expect(result).toEqual({ success: false, errorReason: 'compliance_blocked' });
    } finally {
      await unblockAddress(payer);
    }
  });

  it('rejects delegated_closer set to anyone other than this facilitator', async () => {
    const someoneElse = Keypair.random().publicKey();
    const result = await channel.openChannel({
      transactionXdr: buildOpenChannelXdr({ delegatedCloser: someoneElse }),
    });
    expect(result).toEqual({ success: false, errorReason: 'delegated_closer_not_facilitator' });
  });

  it('rejects the facilitator itself as payer regardless of delegated_closer', async () => {
    const result = await channel.openChannel({
      transactionXdr: buildOpenChannelXdr({ payer: facilitatorAddress, delegatedCloser: null }),
    });
    expect(result).toEqual({ success: false, errorReason: 'facilitator_is_payer' });
  });
});

// closeChannel()'s validation branches — all return before any RPC call
// (simulateTransaction/sendTransaction), so no network is needed.
describe('ChannelService.closeChannel() validation (no network)', () => {
  const channel = new ChannelService();
  const facilitatorAddress = Keypair.fromSecret(process.env.FACILITATOR_SECRET_KEY as string).publicKey();
  const channelIds: string[] = [];

  async function seedChannel(payer: string, payee: string, status = 'open'): Promise<bigint> {
    const onchainChannelId = 9_000_000_000_000n + BigInt(Math.floor(Math.random() * 1_000_000_000));
    await pool.query(
      `INSERT INTO x402_channels (onchain_channel_id, payer_address, payee_address, asset_contract, payer_pubkey, deposited, status)
       VALUES ($1, $2, $3, 'CASSET', $4, '1000000', $5)`,
      [onchainChannelId.toString(), payer, payee, Buffer.alloc(32, 7).toString('hex'), status],
    );
    channelIds.push(onchainChannelId.toString());
    return onchainChannelId;
  }

  function buildCloseXdr(args: {
    caller?: string;
    channelId?: bigint;
    contractId?: string;
    functionName?: string;
    argCount?: number;
    source?: string;
    extraOp?: boolean;
  }): string {
    const account = new Account(args.source ?? Keypair.random().publicKey(), '0');
    const fullArgs = [
      new Address(args.caller ?? Keypair.random().publicKey()).toScVal(),
      nativeToScVal(args.channelId ?? 1n, { type: 'u64' }),
    ];
    const invokeArgs = args.argCount !== undefined ? fullArgs.slice(0, args.argCount) : fullArgs;
    const contract = new Contract(args.contractId ?? CHANNEL_CONTRACT_ID);
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
      .setTimeout(60)
      .addOperation(contract.call(args.functionName ?? 'initiate_close', ...invokeArgs));
    if (args.extraOp) builder.addOperation(contract.call('initiate_close', ...invokeArgs));
    return builder.build().toXDR();
  }

  afterAll(async () => {
    if (channelIds.length > 0) {
      await pool.query('DELETE FROM x402_channels WHERE onchain_channel_id = ANY($1::bigint[])', [channelIds]);
    }
  });

  it('rejects malformed XDR', async () => {
    await expect(channel.closeChannel({ transactionXdr: 'not-xdr' })).resolves.toEqual({
      success: false,
      errorReason: 'malformed_transaction',
    });
  });

  it('rejects more than one operation', async () => {
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ extraOp: true }) });
    expect(result).toEqual({ success: false, errorReason: 'wrong_operation_count' });
  });

  it('rejects a non-invokeHostFunction operation', async () => {
    const account = new Account(Keypair.random().publicKey(), '0');
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
      .setTimeout(60)
      .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
      .build();
    const result = await channel.closeChannel({ transactionXdr: tx.toXDR() });
    expect(result).toEqual({ success: false, errorReason: 'wrong_operation_type' });
  });

  it('rejects the facilitator as transaction source', async () => {
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ source: facilitatorAddress }) });
    expect(result).toEqual({ success: false, errorReason: 'unsafe_tx_source' });
  });

  it('rejects a different contract', async () => {
    const otherContract = StrKey.encodeContract(Buffer.alloc(32, 1));
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ contractId: otherContract }) });
    expect(result).toEqual({ success: false, errorReason: 'wrong_contract' });
  });

  it('rejects a function other than initiate_close', async () => {
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ functionName: 'close' }) });
    expect(result).toEqual({ success: false, errorReason: 'wrong_function' });
  });

  it('rejects initiate_close with the wrong arg count', async () => {
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ argCount: 1 }) });
    expect(result).toEqual({ success: false, errorReason: 'wrong_function' });
  });

  it('rejects an unknown channel', async () => {
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ channelId: 8_999_999_999_999n }) });
    expect(result).toEqual({ success: false, errorReason: 'channel_not_found' });
  });

  it('rejects a caller who is neither payer nor payee', async () => {
    const channelId = await seedChannel(Keypair.random().publicKey(), Keypair.random().publicKey());
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ channelId }) });
    expect(result).toEqual({ success: false, errorReason: 'caller_not_a_party' });
  });

  it('rejects a channel that is not open', async () => {
    const payer = Keypair.random().publicKey();
    const channelId = await seedChannel(payer, Keypair.random().publicKey(), 'closing');
    const result = await channel.closeChannel({ transactionXdr: buildCloseXdr({ caller: payer, channelId }) });
    expect(result).toEqual({ success: false, errorReason: 'channel_not_open' });
  });
});

// File-level, not per-describe: the pool is a shared module singleton, so
// closing it inside either describe block above would break whichever one
// runs after it.
afterAll(async () => {
  await pool.end();
});
