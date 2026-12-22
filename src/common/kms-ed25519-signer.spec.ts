import { Keypair, TransactionBuilder, Networks, Operation, Account, FeeBumpTransaction } from '@stellar/stellar-sdk';

// Only the KMS *client boundary* is mocked -- the public key and signature
// fed through it are produced by a real, locally-generated Ed25519
// keypair, so this proves the actual cryptographic wiring (SPKI unwrap,
// address encoding, hash-then-attach) is correct, not just that a fake
// value round-trips. Same standard channel-claim.spec.ts already holds
// itself to for crypto-correctness-critical code (test against a real
// signed vector, not a fabricated one) -- generated fresh here instead of
// a fixed baked-in vector since there's no contract-side test this needs
// to match byte-for-byte.
const send = jest.fn();
jest.mock('@aws-sdk/client-kms', () => ({
  KMSClient: jest.fn().mockImplementation(() => ({ send })),
  GetPublicKeyCommand: jest.fn().mockImplementation((input) => ({ __type: 'GetPublicKey', input })),
  SignCommand: jest.fn().mockImplementation((input) => ({ __type: 'Sign', input })),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createKmsEd25519Signer } = require('./kms-ed25519-signer');

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const NETWORK_PASSPHRASE = Networks.TESTNET;

function mockKmsFor(keypair: Keypair) {
  send.mockImplementation((command: { __type: string }) => {
    if (command.__type === 'GetPublicKey') {
      return Promise.resolve({ PublicKey: Buffer.concat([ED25519_SPKI_PREFIX, keypair.rawPublicKey()]) });
    }
    if (command.__type === 'Sign') {
      const { Message } = (command as unknown as { input: { Message: Buffer } }).input;
      return Promise.resolve({ Signature: keypair.sign(Buffer.from(Message)) });
    }
    throw new Error(`unexpected command ${command.__type}`);
  });
}

describe('createKmsEd25519Signer', () => {
  beforeEach(() => send.mockReset());

  it('derives the exact same G-address a real keypair would have, from KMS\'s public key response', async () => {
    const keypair = Keypair.random();
    mockKmsFor(keypair);

    const signer = await createKmsEd25519Signer('test-key-id');
    expect(signer.address).toBe(keypair.publicKey());
  });

  it('produces a transaction the SDK itself validates as correctly signed by that address', async () => {
    const keypair = Keypair.random();
    mockKmsFor(keypair);
    const signer = await createKmsEd25519Signer('test-key-id');

    const account = new Account(signer.address, '0');
    const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
      .setTimeout(30)
      .build();

    const { signedTxXdr, error } = await signer.signTransaction(tx.toXDR(), { networkPassphrase: NETWORK_PASSPHRASE });
    expect(error).toBeUndefined();

    // TransactionBuilder.fromXDR + checking .signatures directly proves the
    // attached DecoratedSignature really did come from this keypair/hash --
    // Transaction.addSignature() (called inside signTransaction) already
    // refused to attach it if it didn't validate, so reaching this line
    // with a populated signatures array is itself the correctness check.
    const rebuilt = TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);
    expect(rebuilt.signatures.length).toBe(1);
  });

  it('signs a fee-bump envelope and attaches a valid signature for the derived address (#464)', async () => {
    const keypair = Keypair.random();
    mockKmsFor(keypair);
    const signer = await createKmsEd25519Signer('test-key-id');

    const innerAccount = new Account(signer.address, '0');
    const innerTx = new TransactionBuilder(innerAccount, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
      .setTimeout(30)
      .build();
    innerTx.sign(keypair);

    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      keypair,
      '200',
      innerTx,
      NETWORK_PASSPHRASE,
    );

    const { signedTxXdr, error } = await signer.signTransaction(feeBump.toXDR(), {
      networkPassphrase: NETWORK_PASSPHRASE,
    });
    expect(error).toBeUndefined();
    expect(signedTxXdr).toBeDefined();

    const rebuilt = TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);
    expect(rebuilt).toBeInstanceOf(FeeBumpTransaction);
    expect(rebuilt.signatures.length).toBe(1);
    // addSignature() refuses a signature that doesn't verify for this hash/address,
    // so a populated signatures array is the correctness check (as above).
  });

  it('signs an auth-entry preimage the same way basicNodeSigner does: sign(sha256(preimage)) (#465)', async () => {
    const keypair = Keypair.random();
    mockKmsFor(keypair);
    const signer = await createKmsEd25519Signer('test-key-id');
    const preimage = Buffer.from('auth-entry-preimage-bytes');

    const { signedAuthEntry, signerAddress, error } = await signer.signAuthEntry(preimage.toString('base64'));

    expect(error).toBeUndefined();
    expect(signerAddress).toBe(keypair.publicKey());
    const digest = require('node:crypto').createHash('sha256').update(preimage).digest();
    expect(keypair.verify(digest, Buffer.from(signedAuthEntry, 'base64'))).toBe(true);
  });

  it('returns an error result rather than throwing when KMS fails during signAuthEntry', async () => {
    const keypair = Keypair.random();
    mockKmsFor(keypair);
    const signer = await createKmsEd25519Signer('test-key-id');
    send.mockRejectedValue(new Error('kms down'));

    const res = await signer.signAuthEntry(Buffer.from('x').toString('base64'));
    expect(res.error?.message).toContain('kms down');
  });

  it('fails closed with an error result, not a thrown exception, when networkPassphrase is missing', async () => {
    const keypair = Keypair.random();
    mockKmsFor(keypair);
    const signer = await createKmsEd25519Signer('test-key-id');

    const account = new Account(signer.address, '0');
    const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
      .setTimeout(30)
      .build();

    const result = await signer.signTransaction(tx.toXDR());
    expect(result.error).toBeDefined();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ __type: 'Sign' }));
  });

  it('surfaces an unreachable KMS as an error result rather than throwing out of signTransaction', async () => {
    const keypair = Keypair.random();
    mockKmsFor(keypair);
    const signer = await createKmsEd25519Signer('test-key-id');
    send.mockImplementation((command: { __type: string }) => {
      if (command.__type === 'GetPublicKey') {
        return Promise.resolve({ PublicKey: Buffer.concat([ED25519_SPKI_PREFIX, keypair.rawPublicKey()]) });
      }
      return Promise.reject(new Error('KMS unreachable'));
    });

    const account = new Account(signer.address, '0');
    const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
      .setTimeout(30)
      .build();

    const result = await signer.signTransaction(tx.toXDR(), { networkPassphrase: NETWORK_PASSPHRASE });
    expect(result.error?.message).toContain('KMS unreachable');
  });

  it('rejects a malformed public key length rather than silently deriving a wrong address', async () => {
    send.mockImplementation((command: { __type: string }) => {
      if (command.__type === 'GetPublicKey') {
        return Promise.resolve({ PublicKey: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.alloc(16)]) });
      }
      throw new Error('unexpected');
    });
    await expect(createKmsEd25519Signer('test-key-id')).rejects.toThrow('unexpected Ed25519 public key length');
  });

  it('rejects a 63-byte signature from KMS rather than silently attaching a corrupt one (#368)', async () => {
    const keypair = Keypair.random();
    send.mockImplementation((command: { __type: string }) => {
      if (command.__type === 'GetPublicKey') {
        return Promise.resolve({ PublicKey: Buffer.concat([ED25519_SPKI_PREFIX, keypair.rawPublicKey()]) });
      }
      if (command.__type === 'Sign') {
        // Return a 63-byte signature — one byte short of the required 64.
        return Promise.resolve({ Signature: keypair.sign(Buffer.alloc(32)).slice(0, 63) });
      }
      throw new Error(`unexpected command ${command.__type}`);
    });
    const signer = await createKmsEd25519Signer('test-key-id');

    const account = new Account(signer.address, '0');
    const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
      .setTimeout(30)
      .build();

    const result = await signer.signTransaction(tx.toXDR(), { networkPassphrase: NETWORK_PASSPHRASE });
    expect(result.error?.message).toMatch(/unexpected Ed25519 signature length.*63.*64/);
  });
});
