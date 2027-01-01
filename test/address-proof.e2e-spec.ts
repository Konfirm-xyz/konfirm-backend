import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';
import { buildAddressChallenge } from '../src/auth/address-proof.service';

// Payout-address ownership proof: the merchant signs a server-issued challenge
// with the payout account's key (SEP-53 signed message), and the server records
// address_verified_at. One merchant at most can hold a verified address.

const PASSWORD = 'correct horse';

// SEP-53, computed independently of the SDK's own signMessage so the test and
// the service don't share one implementation.
function sep53Sign(kp: Keypair, message: string): string {
  const digest = createHash('sha256').update(Buffer.concat([Buffer.from('Stellar Signed Message:\n'), Buffer.from(message, 'utf8')])).digest();
  return Buffer.from(kp.sign(digest)).toString('base64');
}

async function makeApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  app.use(cookieParser());
  await app.init();
  return app;
}

async function signup(app: INestApplication, email: string, address: string, expected = 201) {
  const res = await request(app.getHttpServer())
    .post('/auth/signup')
    .send({ email, password: PASSWORD, name: 'Address Proof', stellar_base_address: address })
    .expect(expected);
  if (expected !== 201) return { res, cookie: '', id: '' };
  return { res, cookie: res.headers['set-cookie'][0].split(';')[0] as string, id: res.body.merchant.id as string };
}

async function challenge(app: INestApplication, cookie: string): Promise<string> {
  const res = await request(app.getHttpServer()).post('/merchants/me/address-challenge').set('Cookie', cookie).expect(201);
  return res.body.message;
}

function verify(app: INestApplication, cookie: string, message: string, signature: string) {
  return request(app.getHttpServer()).post('/merchants/me/address-verify').set('Cookie', cookie).send({ message, signature });
}

const stamp = Date.now();
const emails: string[] = [];
const email = (tag: string) => {
  const e = `proof-${tag}-${stamp}@example.com`;
  emails.push(e);
  return e;
};

afterAll(async () => {
  await pool.query('DELETE FROM merchants WHERE email = ANY($1)', [emails]);
  await pool.end();
});

describe('address ownership proof: challenge and verify (e2e)', () => {
  let app: INestApplication;
  const owner = Keypair.random();
  const stranger = Keypair.random();
  let m: { cookie: string; id: string };

  beforeAll(async () => {
    app = await makeApp();
    m = await signup(app, email('happy'), owner.publicKey());
  });
  afterAll(async () => app.close());

  it('refuses both endpoints without a session', async () => {
    await request(app.getHttpServer()).post('/merchants/me/address-challenge').expect(401);
    await request(app.getHttpServer()).post('/merchants/me/address-verify').send({ message: 'x', signature: 'x' }).expect(401);
  });

  it('issues a readable challenge bound to the merchant and current address', async () => {
    const message = await challenge(app, m.cookie);
    const lines = message.split('\n');
    expect(lines[0]).toBe('Konfirm address verification');
    expect(lines[1]).toBe(`merchant: ${m.id}`);
    expect(lines[2]).toBe(`address: ${owner.publicKey()}`);
    expect(lines[3]).toMatch(/^expires: \d{4}-\d\d-\d\dT/);
    const expires = Date.parse(lines[3].slice('expires: '.length));
    expect(expires - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(expires - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(lines[4]).toMatch(/^nonce: [0-9a-f]{64}$/);
  });

  it('reports the address as unverified before proof', async () => {
    const me = await request(app.getHttpServer()).get('/auth/me').set('Cookie', m.cookie).expect(200);
    expect(me.body.merchant.address_verified).toBe(false);
  });

  it('rejects a signature that is not valid', async () => {
    const message = await challenge(app, m.cookie);
    await verify(app, m.cookie, message, Buffer.alloc(64, 7).toString('base64')).expect(400);
    await verify(app, m.cookie, message, 'not base64 at all!!').expect(400);
  });

  it('rejects a signature from a different key', async () => {
    const message = await challenge(app, m.cookie);
    await verify(app, m.cookie, message, sep53Sign(stranger, message)).expect(400);
  });

  it('rejects a challenge whose nonce was altered', async () => {
    const message = await challenge(app, m.cookie);
    const tampered = message.replace(/nonce: ([0-9a-f])/, (_s, c: string) => `nonce: ${c === '0' ? '1' : '0'}`);
    expect(tampered).not.toBe(message);
    await verify(app, m.cookie, tampered, sep53Sign(owner, tampered)).expect(400);
  });

  it('rejects a challenge whose fields were edited', async () => {
    const message = await challenge(app, m.cookie);
    const later = new Date(Date.now() + 60 * 60_000).toISOString();
    const edited = message.replace(/expires: .*/, `expires: ${later}`);
    await verify(app, m.cookie, edited, sep53Sign(owner, edited)).expect(400);
  });

  it('rejects an expired challenge', async () => {
    const message = buildAddressChallenge(m.id, owner.publicKey(), new Date(Date.now() - 1000));
    const res = await verify(app, m.cookie, message, sep53Sign(owner, message)).expect(400);
    expect(res.body.message).toMatch(/expired/);
  });

  it('verifies a correct SEP-53 signature (SDK signMessage) and is idempotent', async () => {
    const message = await challenge(app, m.cookie);
    const signature = Buffer.from(owner.signMessage(message)).toString('base64');
    const first = await verify(app, m.cookie, message, signature).expect(200);
    expect(first.body.address_verified).toBe(true);
    const at = first.body.address_verified_at;
    expect(typeof at).toBe('string');

    const second = await verify(app, m.cookie, message, signature).expect(200);
    expect(second.body.address_verified_at).toBe(at);

    const me = await request(app.getHttpServer()).get('/auth/me').set('Cookie', m.cookie).expect(200);
    expect(me.body.merchant.address_verified).toBe(true);
  });

  it('refuses a challenge issued for another merchant', async () => {
    const other = await signup(app, email('other-merchant'), stranger.publicKey());
    const message = buildAddressChallenge(other.id, stranger.publicKey(), new Date(Date.now() + 60_000));
    // Signed correctly, but presented by a different merchant's session.
    await verify(app, m.cookie, message, sep53Sign(stranger, message)).expect(400);
  });
});

describe('address ownership proof: address changes and conflicts (e2e)', () => {
  let app: INestApplication;
  const addrX = Keypair.random();
  const addrY = Keypair.random();
  const addrZ = Keypair.random();

  beforeAll(async () => {
    app = await makeApp();
  });
  afterAll(async () => app.close());

  it('rejects a proof when the address changed after the challenge, and a change clears verification', async () => {
    const m = await signup(app, email('change'), addrY.publicKey());
    const stale = await challenge(app, m.cookie);
    await request(app.getHttpServer())
      .patch('/auth/me/stellar-address')
      .set('Cookie', m.cookie)
      .send({ current_password: PASSWORD, stellar_base_address: addrZ.publicKey() })
      .expect(200)
      .then((res) => {
        m.cookie = res.headers['set-cookie'][0].split(';')[0];
      });
    await verify(app, m.cookie, stale, sep53Sign(addrY, stale)).expect(409);

    // Verify the new address, then change it: the verification is cleared.
    const fresh = await challenge(app, m.cookie);
    await verify(app, m.cookie, fresh, sep53Sign(addrZ, fresh)).expect(200);
    const res = await request(app.getHttpServer())
      .patch('/auth/me/stellar-address')
      .set('Cookie', m.cookie)
      .send({ current_password: PASSWORD, stellar_base_address: Keypair.random().publicKey() })
      .expect(200);
    m.cookie = res.headers['set-cookie'][0].split(';')[0];
    const me = await request(app.getHttpServer()).get('/auth/me').set('Cookie', m.cookie).expect(200);
    expect(me.body.merchant.address_verified).toBe(false);
    const { rows } = await pool.query('SELECT address_verified_at FROM merchants WHERE id = $1', [m.id]);
    expect(rows[0].address_verified_at).toBeNull();
  });

  it('keeps unverified duplicates allowed, and blocks the address once another account verified it', async () => {
    const first = await signup(app, email('x-first'), addrX.publicKey());
    // A second, unverified account at the same address is still allowed.
    const dup = await signup(app, email('x-dup'), addrX.publicKey());
    expect(dup.res.status).toBe(201);

    const message = await challenge(app, first.cookie);
    await verify(app, first.cookie, message, sep53Sign(addrX, message)).expect(200);

    // The duplicate cannot also verify it.
    const dupMessage = await challenge(app, dup.cookie);
    const conflict = await verify(app, dup.cookie, dupMessage, sep53Sign(addrX, dupMessage)).expect(409);
    expect(conflict.body.message).toBe('this payout address is already verified by another account');

    // A new signup with it is refused.
    const refused = await signup(app, email('x-late'), addrX.publicKey(), 409);
    expect(refused.res.body.message).toBe('this payout address is already verified by another account');
    const { rows } = await pool.query('SELECT 1 FROM merchants WHERE email = $1', [`proof-x-late-${stamp}@example.com`]);
    expect(rows).toHaveLength(0);

    // Moving another account onto it is refused.
    const mover = await signup(app, email('x-mover'), Keypair.random().publicKey());
    const moved = await request(app.getHttpServer())
      .patch('/auth/me/stellar-address')
      .set('Cookie', mover.cookie)
      .send({ current_password: PASSWORD, stellar_base_address: addrX.publicKey() })
      .expect(409);
    expect(moved.body.message).toBe('this payout address is already verified by another account');

    // The verified owner re-saving its own address keeps the verification.
    const resave = await request(app.getHttpServer())
      .patch('/auth/me/stellar-address')
      .set('Cookie', first.cookie)
      .send({ current_password: PASSWORD, stellar_base_address: addrX.publicKey() })
      .expect(200);
    const cookie = resave.headers['set-cookie'][0].split(';')[0];
    const me = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie).expect(200);
    expect(me.body.merchant.address_verified).toBe(true);
  });
});
