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
import { ChannelService } from './channel.service';

// Real Postgres (konfirm_test, see test/env.ts) and real Ed25519 signatures.
// claim() makes no RPC call, so nothing here touches the network.
describe('ChannelService.claim() (Postgres)', () => {
  const channel = new ChannelService();
  const channelIds: string[] = [];

  // Raw 32-byte public key, the form x402_channels.payer_pubkey stores (hex).
  function rawPublicKey(publicKey: KeyObject): Buffer {
    return publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  }

  async function seedChannel(payerPubkey: Buffer, deposited: bigint): Promise<bigint> {
    // Random, and far above anything a real testnet channel id would reach.
    const onchainChannelId = 9_000_000_000_000n + BigInt(Math.floor(Math.random() * 1_000_000_000));
    await pool.query(
      `INSERT INTO x402_channels (onchain_channel_id, payer_address, payee_address, asset_contract, payer_pubkey, deposited)
       VALUES ($1, 'GPAYER', 'GPAYEE', 'CASSET', $2, $3)`,
      [onchainChannelId.toString(), payerPubkey.toString('hex'), deposited.toString()],
    );
    channelIds.push(onchainChannelId.toString());
    return onchainChannelId;
  }

  afterAll(async () => {
    if (channelIds.length > 0) {
      await pool.query('DELETE FROM x402_channels WHERE onchain_channel_id = ANY($1::bigint[])', [channelIds]);
    }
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
});

// Issue #463: a confirmation-poll timeout must be reported distinctly from a
// failed transaction, and the pending state must be persisted so the keeper can
// resolve it once the transaction lands. These tests stub the RPC-facing
// helpers on the instance so they run without network access.
describe('ChannelService confirmation-poll timeout handling (#463)', () => {
  const channel = new ChannelService();
  const txHash = 'a'.repeat(64);
  const onchainChannelId = 9_100_000_000_001n;
  const pendingTxHashes: string[] = [];

  afterAll(async () => {
    if (pendingTxHashes.length > 0) {
      await pool.query('DELETE FROM x402_pending_channels WHERE tx_hash = ANY($1::text[])', [pendingTxHashes]);
    }
  });

  it('returns confirmation_timeout with the tx hash when openChannel poll times out', async () => {
    const payer = Keypair.random().publicKey();
    const payee = Keypair.random().publicKey();
    const payerPubkey = Buffer.alloc(32, 7);

    const submitSpy = jest
      .spyOn(channel as unknown as { submitFacilitatorCall: (...args: unknown[]) => Promise<unknown> }, 'submitFacilitatorCall')
      .mockResolvedValue({ success: true, hash: txHash, timedOut: true });

    try {
      const result = await channel.openChannel({
        transactionXdr: buildOpenChannelXdrForTest({ payer, payee, payerPubkey }),
      });
      expect(result).toMatchObject({
        success: false,
        errorReason: 'confirmation_timeout',
        txHash,
      });

      pendingTxHashes.push(txHash);
      const { rows } = await pool.query(
        'SELECT status, tx_hash FROM x402_pending_channels WHERE tx_hash = $1',
        [txHash],
      );
      expect(rows[0]).toEqual({ status: 'opening', tx_hash: txHash });
    } finally {
      submitSpy.mockRestore();
    }
  });

  it('returns confirmation_timeout with the tx hash when closeChannel poll times out', async () => {
    const payer = Keypair.random().publicKey();
    const payee = Keypair.random().publicKey();
    const payerPubkey = Buffer.alloc(32, 7);

    const submitSpy = jest
      .spyOn(channel as unknown as { submitFacilitatorCall: (...args: unknown[]) => Promise<unknown> }, 'submitFacilitatorCall')
      .mockResolvedValue({ success: true, hash: txHash, timedOut: true });

    try {
      const result = await channel.closeChannel({
        transactionXdr: buildCloseChannelXdrForTest({ payer, payee, payerPubkey, onchainChannelId }),
      });
      expect(result).toMatchObject({
        success: false,
        errorReason: 'confirmation_timeout',
        txHash,
      });

      const { rows } = await pool.query(
        'SELECT closing_requested_at FROM x402_channels WHERE onchain_channel_id = $1',
        [onchainChannelId.toString()],
      );
      expect(rows[0]?.closing_requested_at).toBeTruthy();
    } finally {
      submitSpy.mockRestore();
    }
  });

  it('resolves a late-confirming open into an x402_channels row', async () => {
    pendingTxHashes.push(txHash);
    await pool.query(
      `INSERT INTO x402_pending_channels (tx_hash, status, payer_address, payee_address, asset_contract, payer_pubkey, deposited)
       VALUES ($1, 'opening', 'GPAYER', 'GPAYEE', 'CASSET', $2, '1000000')
       ON CONFLICT (tx_hash) DO NOTHING`,
      [txHash, Buffer.alloc(32, 7).toString('hex')],
    );

    const getTxSpy = jest
      .spyOn(channel as unknown as { getTransaction: (...args: unknown[]) => Promise<unknown> }, 'getTransaction')
      .mockResolvedValue({ status: 'SUCCESS', ledger: 1 });
    const getInfoSpy = jest
      .spyOn(channel as unknown as { getChannelInfo: (...args: unknown[]) => Promise<unknown> }, 'getChannelInfo')
      .mockResolvedValue({ onchainChannelId, deposited: 1_000_000n });

    try {
      await channel.resolvePendingChannels();
      const { rows } = await pool.query(
        'SELECT onchain_channel_id::text FROM x402_channels WHERE onchain_channel_id = $1',
        [onchainChannelId.toString()],
      );
      expect(rows[0]?.onchain_channel_id).toBe(onchainChannelId.toString());
    } finally {
      getTxSpy.mockRestore();
      getInfoSpy.mockRestore();
    }
  });

  it('resolves a late-confirming close to status closing with closing_at', async () => {
    await pool.query(
      `INSERT INTO x402_channels (onchain_channel_id, payer_address, payee_address, asset_contract, payer_pubkey, deposited, closing_requested_at)
       VALUES ($1, 'GPAYER', 'GPAYEE', 'CASSET', $2, '1000000', NOW())
       ON CONFLICT (onchain_channel_id) DO NOTHING`,
      [onchainChannelId.toString(), Buffer.alloc(32, 7).toString('hex')],
    );

    const getTxSpy = jest
      .spyOn(channel as unknown as { getTransaction: (...args: unknown[]) => Promise<unknown> }, 'getTransaction')
      .mockResolvedValue({ status: 'SUCCESS', ledger: 1 });

    try {
      await channel.resolvePendingChannels();
      const { rows } = await pool.query(
        'SELECT status, closing_at FROM x402_channels WHERE onchain_channel_id = $1',
        [onchainChannelId.toString()],
      );
      expect(rows[0]?.status).toBe('closing');
      expect(rows[0]?.closing_at).toBeTruthy();
    } finally {
      getTxSpy.mockRestore();
    }
  });
});

function buildOpenChannelXdrForTest(args: {
  payer: string;
  payee: string;
  payerPubkey: Buffer;
}): string {
  const sourceKeypair = Keypair.random();
  const account = new Account(sourceKeypair.publicKey(), '0');
  const contract = new Contract(CHANNEL_CONTRACT_ID);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .setTimeout(60)
    .addOperation(
      contract.call(
        'open_channel',
        new Address(args.payer).toScVal(),
        new Address(args.payee).toScVal(),
        new Address(CHANNEL_CONTRACT_ID).toScVal(),
        nativeToScVal(args.payerPubkey, { type: 'bytes' }),
        nativeToScVal(1_000_000n, { type: 'i128' }),
        nativeToScVal(null),
      ),
    )
    .build();
  return tx.toXDR();
}

function buildCloseChannelXdrForTest(args: {
  payer: string;
  payee: string;
  payerPubkey: Buffer;
  onchainChannelId: bigint;
}): string {
  const sourceKeypair = Keypair.random();
  const account = new Account(sourceKeypair.publicKey(), '0');
  const contract = new Contract(CHANNEL_CONTRACT_ID);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .setTimeout(60)
    .addOperation(
      contract.call(
        'close_channel',
        nativeToScVal(args.onchainChannelId, { type: 'u64' }),
        new Address(args.payer).toScVal(),
        new Address(args.payee).toScVal(),
        nativeToScVal(args.payerPubkey, { type: 'bytes' }),
      ),
    )
    .build();
  return tx.toXDR();
}
