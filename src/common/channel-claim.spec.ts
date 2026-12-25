import { claimPayload, verifyClaimSignature } from './channel-claim';

// This exact vector was extracted from konfirm-contracts' channel contract
// (a temporary debug print calling the real, private claim_payload directly
// with the real deployed contract address, signed with a fixed test key,
// removed after capturing this) — a real Ed25519 keypair signing a real
// claim_payload byte sequence inside the actual Soroban contract test
// environment, not hand-computed. If claimPayload's encoding ever drifts
// from what the Rust contract computes, this signature stops verifying —
// that's the whole point of pinning a real vector rather than only testing
// against payloads this same file also generated.
const REAL_VECTOR = {
  contractId: 'CCFIIEFAAYNKDABKKI2N5Z7MZDMQY7Q5BD6BMIZDE5SNKW6JCLC63GOC',
  channelId: 1n,
  nonce: 1n,
  cumulativeAmount: 1_000_000n,
  payerPubkey: Buffer.from('ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c', 'hex'),
  signature: Buffer.from(
    'cf9ae6a400b3f1a92bf08f65c143d48a76d3b434a2a66153b6bad4f11d035649d771f7590795ee4ef8764127379414959a0380ccb8107a90c411f118b6718901',
    'hex',
  ),
  expectedPayloadHex:
    '4b4f4e4649524d5f4348414e5f5631434346494945464141594e4b4441424b4b49324e355a374d5a444d5159375135424436424d495a444535534e4b57364a434c433633474f4300000000000000010000000000000001000000000000000000000000000f4240',
};

describe('claimPayload', () => {
  it('matches the exact byte layout the contract signs (real Rust-signed vector, address-bound)', () => {
    const payload = claimPayload(
      REAL_VECTOR.contractId,
      REAL_VECTOR.channelId,
      REAL_VECTOR.nonce,
      REAL_VECTOR.cumulativeAmount,
    );
    expect(payload.length).toBe(103);
    expect(payload.toString('hex')).toBe(REAL_VECTOR.expectedPayloadHex);
  });

  it('rejects a contractId of the wrong length', () => {
    expect(() => claimPayload('TOO_SHORT', REAL_VECTOR.channelId, REAL_VECTOR.nonce, REAL_VECTOR.cumulativeAmount)).toThrow();
  });
});

describe('verifyClaimSignature', () => {
  it('accepts a real signature produced by the actual Soroban contract', () => {
    expect(
      verifyClaimSignature({
        contractId: REAL_VECTOR.contractId,
        channelId: REAL_VECTOR.channelId,
        nonce: REAL_VECTOR.nonce,
        cumulativeAmount: REAL_VECTOR.cumulativeAmount,
        payerPubkey: REAL_VECTOR.payerPubkey,
        signature: REAL_VECTOR.signature,
      }),
    ).toBe(true);
  });

  it('rejects the same signature against a different amount', () => {
    expect(
      verifyClaimSignature({
        contractId: REAL_VECTOR.contractId,
        channelId: REAL_VECTOR.channelId,
        nonce: REAL_VECTOR.nonce,
        cumulativeAmount: REAL_VECTOR.cumulativeAmount + 1n,
        payerPubkey: REAL_VECTOR.payerPubkey,
        signature: REAL_VECTOR.signature,
      }),
    ).toBe(false);
  });

  it('rejects the same signature against a different nonce', () => {
    expect(
      verifyClaimSignature({
        contractId: REAL_VECTOR.contractId,
        channelId: REAL_VECTOR.channelId,
        nonce: REAL_VECTOR.nonce + 1n,
        cumulativeAmount: REAL_VECTOR.cumulativeAmount,
        payerPubkey: REAL_VECTOR.payerPubkey,
        signature: REAL_VECTOR.signature,
      }),
    ).toBe(false);
  });

  it('rejects the same signature against a different channel id', () => {
    expect(
      verifyClaimSignature({
        contractId: REAL_VECTOR.contractId,
        channelId: REAL_VECTOR.channelId + 1n,
        nonce: REAL_VECTOR.nonce,
        cumulativeAmount: REAL_VECTOR.cumulativeAmount,
        payerPubkey: REAL_VECTOR.payerPubkey,
        signature: REAL_VECTOR.signature,
      }),
    ).toBe(false);
  });

  it('rejects the same signature replayed against a different contract deployment (the whole point of binding the address)', () => {
    expect(
      verifyClaimSignature({
        contractId: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
        channelId: REAL_VECTOR.channelId,
        nonce: REAL_VECTOR.nonce,
        cumulativeAmount: REAL_VECTOR.cumulativeAmount,
        payerPubkey: REAL_VECTOR.payerPubkey,
        signature: REAL_VECTOR.signature,
      }),
    ).toBe(false);
  });

  it('rejects a well-formed signature under the wrong public key', () => {
    const wrongKey = Buffer.from(REAL_VECTOR.payerPubkey);
    wrongKey[0] ^= 0xff;
    expect(
      verifyClaimSignature({
        contractId: REAL_VECTOR.contractId,
        channelId: REAL_VECTOR.channelId,
        nonce: REAL_VECTOR.nonce,
        cumulativeAmount: REAL_VECTOR.cumulativeAmount,
        payerPubkey: wrongKey,
        signature: REAL_VECTOR.signature,
      }),
    ).toBe(false);
  });
});
