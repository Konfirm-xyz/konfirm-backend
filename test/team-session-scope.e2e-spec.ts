import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';
import { MAILER, Mailer, OutgoingMail } from '../src/mail/mailer';

// Team-member sessions must stay member sessions: no route may hand a staff
// member a direct-owner cookie, and team access must end when it is revoked.
describe('team member session scope (e2e)', () => {
  let app: INestApplication;
  const sent: OutgoingMail[] = [];
  const capture: Mailer = { send: async (mail) => void sent.push(mail) };
  const stamp = Date.now();
  const ownerEmail = `scope-owner-${stamp}@example.com`;
  const staffEmail = `scope-staff-${stamp}@example.com`;
  const ownerPassword = 'owner-passphrase-1';
  const stellar = 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB';
  let ownerCookie: string;
  let ownerMemberCookie: string;
  let staffCookie: string;
  let staffMemberId: string;

  const cookieOf = (res: request.Response): string => {
    const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
    if (!raw) throw new Error('no session cookie set');
    return raw[0].split(';')[0];
  };
  const claimsOf = (cookie: string) => jwt.decode(decodeURIComponent(cookie.split('=')[1])) as Record<string, unknown>;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MAILER)
      .useValue(capture)
      .compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();

    const signup = await http()
      .post('/auth/signup')
      .send({ email: ownerEmail, password: ownerPassword, name: 'Scope Owner', stellar_base_address: stellar })
      .expect(201);
    ownerCookie = cookieOf(signup);

    const boot = await http()
      .post('/auth/team/bootstrap-owner')
      .set('Cookie', ownerCookie)
      .send({ current_password: ownerPassword, password: 'owner-member-pass' })
      .expect(200);
    ownerMemberCookie = cookieOf(boot);

    await http().post('/auth/team/invite').set('Cookie', ownerMemberCookie).send({ email: staffEmail, role: 'staff' }).expect(200);
    const token = sent[sent.length - 1].text.match(/token=([A-Za-z0-9_-]+)/)![1];
    const accept = await http()
      .post('/auth/team/invite/accept')
      .send({ token, name: 'Staff', password: 'staff-passphrase' })
      .expect(200);
    staffCookie = cookieOf(accept);
    staffMemberId = String(claimsOf(staffCookie).member_id);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM merchants WHERE email = $1', [ownerEmail]);
    // app.close() ends the shared pool (PoolShutdownService).
    await app.close();
  });

  it('refuses PATCH /auth/me for a staff session and sets no cookie', async () => {
    const res = await http().patch('/auth/me').set('Cookie', staffCookie).send({ name: 'Renamed by staff' }).expect(403);
    expect(res.headers['set-cookie']).toBeUndefined();
    const { rows } = await pool.query('SELECT name FROM merchants WHERE email = $1', [ownerEmail]);
    expect(rows[0].name).toBe('Scope Owner');
  });

  it('refuses payout-address and email changes for a staff session', async () => {
    await http()
      .patch('/auth/me/stellar-address')
      .set('Cookie', staffCookie)
      .send({ stellar_base_address: stellar, current_password: ownerPassword })
      .expect(403);
    await http()
      .post('/auth/me/request-email-change')
      .set('Cookie', staffCookie)
      .send({ email: `x-${stamp}@example.com`, current_password: ownerPassword })
      .expect(403);
  });

  it('keeps an owner-role member session a member session after PATCH /auth/me', async () => {
    const res = await http().patch('/auth/me').set('Cookie', ownerMemberCookie).send({ name: 'Scope Owner 2' }).expect(200);
    const claims = claimsOf(cookieOf(res));
    expect(claims.member_id).toBe(claimsOf(ownerMemberCookie).member_id);
    expect(claims.role).toBe('owner');
    ownerMemberCookie = cookieOf(res);
    await http().get('/auth/me').set('Cookie', ownerMemberCookie).expect(200);
  });

  it('bootstrap-owner without the right current password is 400 and creates nothing', async () => {
    const other = `scope-other-${stamp}@example.com`;
    const signup = await http()
      .post('/auth/signup')
      .send({ email: other, password: ownerPassword, name: 'Other', stellar_base_address: stellar })
      .expect(201);
    const c = cookieOf(signup);
    try {
      await http().post('/auth/team/bootstrap-owner').set('Cookie', c).send({ current_password: 'wrong-password', password: 'whatever-123' }).expect(400);
      await http().post('/auth/team/bootstrap-owner').set('Cookie', c).send({ password: 'whatever-123' }).expect((r) => expect([400, 422]).toContain(r.status));
      const { rows } = await pool.query(
        'SELECT 1 FROM merchant_members mm JOIN merchants m ON m.id = mm.merchant_id WHERE m.email = $1',
        [other],
      );
      expect(rows).toHaveLength(0);
    } finally {
      await pool.query('DELETE FROM merchants WHERE email = $1', [other]);
    }
  });

  it('ends a removed staff member\'s session', async () => {
    await http().get('/auth/me').set('Cookie', staffCookie).expect(200);
    await http().delete(`/auth/team/members/${staffMemberId}`).set('Cookie', ownerMemberCookie).expect((r) => expect(r.status).toBeLessThan(300));
    await http().get('/auth/me').set('Cookie', staffCookie).expect(401);
  });

  it('an owner password change ends every team-member session', async () => {
    await http().get('/auth/me').set('Cookie', ownerMemberCookie).expect(200);
    await http()
      .post('/auth/change-password')
      .set('Cookie', ownerCookie)
      .send({ current_password: ownerPassword, new_password: 'owner-passphrase-2' })
      .expect((r) => expect(r.status).toBeLessThan(300));
    await http().get('/auth/me').set('Cookie', ownerMemberCookie).expect(401);
  });
});
