import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';

// Admin roles are enforced from the database on every request, and every
// route that changes money, merchants or safeguards is superadmin-only.
describe('admin role authorization (e2e)', () => {
  let app: INestApplication;
  const stamp = Date.now();
  const supportEmail = `authz-support-${stamp}@example.com`;
  const superEmail = `authz-super-${stamp}@example.com`;
  const password = 'an-authz-test-password-0';
  const UUID = '00000000-0000-4000-8000-000000000000';
  let supportCookie: string;
  let superCookie: string;
  const http = () => request(app.getHttpServer());
  const login = async (email: string) =>
    (await http().post('/admin/auth/login').send({ email, password }).expect(200)).headers['set-cookie'][0].split(';')[0];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();
    const hash = await bcrypt.hash(password, 4);
    await pool.query('INSERT INTO admins (email, password_hash, name, role) VALUES ($1, $2, $3, $4), ($5, $2, $6, $7)', [
      supportEmail, hash, 'Support', 'support', superEmail, 'Super', 'superadmin',
    ]);
    supportCookie = await login(supportEmail);
    superCookie = await login(superEmail);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM admin_actions WHERE admin_id IN (SELECT id FROM admins WHERE email = ANY($1))', [[supportEmail, superEmail]]);
    await pool.query('DELETE FROM admins WHERE email = ANY($1)', [[supportEmail, superEmail]]);
    await app.close();
  });

  it('mints the stored role into the session, not superadmin', () => {
    const claims = jwt.decode(decodeURIComponent(supportCookie.split('=')[1])) as { role?: string };
    expect(claims.role).toBe('support');
  });

  const mutating: Array<[string, string, Record<string, unknown>?]> = [
    ['post', `/admin/merchants/${UUID}/password-reset`, {}],
    ['patch', `/admin/merchants/${UUID}/status`, { status: 'suspended' }],
    ['patch', `/admin/merchants/${UUID}/tier`, { tier: 'pro' }],
    ['patch', `/admin/merchants/${UUID}/fee-bps`, { fee_bps: 0 }],
    ['patch', `/admin/merchants/${UUID}/profile`, { name: 'x' }],
    ['delete', `/admin/merchants/${UUID}/team/members/${UUID}`, {}],
    ['delete', `/admin/merchants/${UUID}/team/invites/${UUID}`, {}],
    ['post', '/admin/reconciler/rewind', { merchant_id: UUID, cursor: '1' }],
    ['post', '/admin/blockchain/channel/allowlist-tokens', { tokens: [] }],
    ['patch', `/admin/bazaar-listings/${UUID}/status`, { status: 'hidden' }],
    ['patch', '/admin/facilitator/cap', { cap_usdc: 1000000 }],
  ];

  it.each(mutating)('refuses a support admin: %s %s', async (method, path, body) => {
    await (http() as unknown as Record<string, (p: string) => request.Test>)[method](path)
      .set('Cookie', supportCookie)
      .send(body ?? {})
      .expect(403);
  });

  it('still lets a support admin read merchants, payments and activity', async () => {
    await http().get('/admin/merchants').set('Cookie', supportCookie).expect(200);
    await http().get('/admin/payments').set('Cookie', supportCookie).expect(200);
    await http().get('/admin/auth/me').set('Cookie', supportCookie).expect(200);
  });

  it('applies a demotion on the very next request, without a new login', async () => {
    await http().get('/admin/facilitator/status').set('Cookie', superCookie).expect(200);
    await pool.query(`UPDATE admins SET role = 'support' WHERE email = $1`, [superEmail]);
    try {
      await http().get('/admin/facilitator/status').set('Cookie', superCookie).expect(403);
    } finally {
      await pool.query(`UPDATE admins SET role = 'superadmin' WHERE email = $1`, [superEmail]);
    }
  });
});
