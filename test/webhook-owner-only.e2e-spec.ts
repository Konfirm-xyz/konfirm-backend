import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';
import { MAILER, Mailer, OutgoingMail } from '../src/mail/mailer';

// Webhook configuration decides where payment data and the signing secret
// are sent: only the account owner may read or change it.
describe('webhook configuration is owner-only (e2e)', () => {
  let app: INestApplication;
  const sent: OutgoingMail[] = [];
  const capture: Mailer = { send: async (mail) => void sent.push(mail) };
  const stamp = Date.now();
  const ownerEmail = `wh-owner-${stamp}@example.com`;
  const ownerPassword = 'owner-passphrase-1';
  const stellar = 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB';
  let ownerCookie: string;
  let ownerMemberCookie: string;
  let staffCookie: string;
  let merchantId: string;

  const cookieOf = (res: request.Response): string => {
    const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
    if (!raw) throw new Error('no session cookie set');
    return raw[0].split(';')[0];
  };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(MAILER).useValue(capture).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();

    const signup = await http()
      .post('/auth/signup')
      .send({ email: ownerEmail, password: ownerPassword, name: 'WH Owner', stellar_base_address: stellar })
      .expect(201);
    ownerCookie = cookieOf(signup);
    const boot = await http()
      .post('/auth/team/bootstrap-owner')
      .set('Cookie', ownerCookie)
      .send({ current_password: ownerPassword, password: 'owner-member-pass' })
      .expect(200);
    ownerMemberCookie = cookieOf(boot);
    await http().post('/auth/team/invite').set('Cookie', ownerMemberCookie).send({ email: `wh-staff-${stamp}@example.com`, role: 'staff' }).expect(200);
    const token = sent[sent.length - 1].text.match(/token=([A-Za-z0-9_-]+)/)![1];
    const accept = await http().post('/auth/team/invite/accept').send({ token, name: 'Staff', password: 'staff-passphrase' }).expect(200);
    staffCookie = cookieOf(accept);
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM merchants WHERE email = $1', [ownerEmail]);
    merchantId = rows[0].id;
    // Seed a config directly so the staff checks have something to target.
    await pool.query(
      `INSERT INTO merchant_webhooks (merchant_id, url, secret, enabled) VALUES ($1, 'https://example.com/hook', $2, true)`,
      [merchantId, 'x'.repeat(64)],
    );
  });

  afterAll(async () => {
    await pool.query('DELETE FROM merchants WHERE email = $1', [ownerEmail]);
    await app.close();
  });

  it('refuses every webhook route for a staff session and changes nothing', async () => {
    await http().get('/webhooks').set('Cookie', staffCookie).expect(403);
    await http().post('/webhooks').set('Cookie', staffCookie).send({ url: 'https://attacker.example/h' }).expect(403);
    await http().post('/webhooks/rotate-secret').set('Cookie', staffCookie).expect(403);
    await http().delete('/webhooks').set('Cookie', staffCookie).expect(403);
    const { rows } = await pool.query('SELECT url, secret FROM merchant_webhooks WHERE merchant_id = $1', [merchantId]);
    expect(rows).toEqual([{ url: 'https://example.com/hook', secret: 'x'.repeat(64) }]);
  });

  it('lets the owner (direct and owner-member session) read the config', async () => {
    await http().get('/webhooks').set('Cookie', ownerCookie).expect(200);
    await http().get('/webhooks').set('Cookie', ownerMemberCookie).expect(200);
  });

  it('rejects private, metadata and plain-http targets for the owner', async () => {
    for (const url of ['https://169.254.169.254/latest/meta-data', 'https://10.0.0.1/h', 'https://[::ffff:127.0.0.1]/h', 'http://example.com/h']) {
      await http().post('/webhooks').set('Cookie', ownerCookie).send({ url }).expect(400);
    }
  });
});
