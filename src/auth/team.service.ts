import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { pool } from '../db/pool';
import { resolveSessionSecret } from '../common/secrets';
import { MAILER, Mailer } from '../mail/mailer';
import { normalizeEmail, MerchantClaims } from './auth.service';
import { LoginAttempts } from '../common/login-attempts';

const JWT_SECRET = resolveSessionSecret('JWT_SECRET', 'dev-only-insecure-secret-change-me');
const TOKEN_TTL = '30d';
const INVITE_TTL_HOURS = 48;

// Only a SHA-256 of the invite token is stored, same pattern as
// password_reset_tokens — a database read can't be turned into a working link.
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Compared against when a member email has no account, so a login for an
// unknown email takes as long as one for a real member.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', 10);

@Injectable()
export class TeamService {
  private readonly logger = new Logger(TeamService.name);
  private readonly memberLoginAttempts = new LoginAttempts();

  constructor(@Inject(MAILER) private readonly mailer: Mailer) {}

  // Send an invite to an email address on behalf of a member (who must be
  // an owner — only owners can invite). Creates the invite row and emails
  // a link with the raw token. If an open invite for the same (merchant, email)
  // already exists, it is invalidated first so the recipient only ever has
  // one live link.
  async invite(
    invitedByMemberId: string,
    merchantId: string,
    email: string,
    role: 'owner' | 'staff' = 'staff',
  ): Promise<void> {
    email = normalizeEmail(email);

    // Verify the inviting party is an owner.
    const { rows: inviterRows } = await pool.query(
      `SELECT role FROM merchant_members WHERE id = $1 AND merchant_id = $2`,
      [invitedByMemberId, merchantId],
    );
    if (!inviterRows[0]) throw new ForbiddenException('member not found');
    if (inviterRows[0].role !== 'owner') {
      throw new ForbiddenException('only owners can invite team members');
    }

    // Reject a self-invite: the target email must not match the merchant's own
    // direct-login email, which is never stored in merchant_members itself.
    const { rows: merchantRows } = await pool.query(
      `SELECT email FROM merchants WHERE id = $1`,
      [merchantId],
    );
    if (merchantRows[0]?.email && merchantRows[0].email.toLowerCase() === email.toLowerCase()) {
      throw new ConflictException('cannot invite your own account email');
    }

    // Reject if the email is already an active member.
    const { rows: existingMember } = await pool.query(
      `SELECT id FROM merchant_members WHERE merchant_id = $1 AND email = $2`,
      [merchantId, email],
    );
    if (existingMember.length > 0) {
      throw new ConflictException('this email is already a team member');
    }

    // Invalidate any pending invite for this (merchant, email) so the
    // recipient only has one live link at a time.
    await pool.query(
      `UPDATE member_invites SET accepted_at = NOW()
       WHERE merchant_id = $1 AND email = $2 AND accepted_at IS NULL AND expires_at > NOW()`,
      [merchantId, email],
    );

    const rawToken = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO member_invites (merchant_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + ($6 * INTERVAL '1 hour'))`,
      [merchantId, email, role, sha256(rawToken), invitedByMemberId, INVITE_TTL_HOURS],
    );

    const appUrl = process.env.APP_URL ?? 'http://localhost:3000';
    const { rows: merchantNameRows } = await pool.query('SELECT name FROM merchants WHERE id = $1', [merchantId]);
    const merchantName = merchantNameRows[0]?.name ?? 'your team';

    try {
      await this.mailer.send({
        to: email,
        subject: `You've been invited to join ${merchantName} on Konfirm`,
        text:
          `You've been invited to join ${merchantName} as a ${role}.\n\n` +
          `Accept the invitation here:\n\n${appUrl}/team/invite/accept?token=${rawToken}\n\n` +
          `This link expires in ${INVITE_TTL_HOURS} hours and can only be used once. ` +
          `If you weren't expecting this, you can ignore this email.`,
      });
    } catch (err) {
      this.logger.error(`team invite email failed for ${email}: ${err instanceof Error ? err.message : String(err)}`);
      // Log and continue — the invite row already exists; the sender can
      // resend. Failing the whole request here would silently drop the
      // already-inserted row and leave the invite table inconsistent.
    }
  }

  // Accept an invite by raw token. Sets the member's password during accept
  // (they're receiving this as a new account), writes the merchant_members row,
  // and issues a session JWT. The invite is consumed atomically.
  async acceptInvite(
    rawToken: string,
    name: string,
    password: string,
  ): Promise<{ token: string; member: Omit<MerchantClaims, 'sv'> }> {
    const { rows } = await pool.query(
      `UPDATE member_invites SET accepted_at = NOW()
       WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > NOW()
       RETURNING id, merchant_id, email, role, invited_by`,
      [sha256(rawToken)],
    );
    if (rows.length === 0) {
      throw new BadRequestException('this invite link is invalid or has expired — ask for a new one');
    }
    const invite = rows[0];

    // Guard against a race where the email was added by another path between
    // the invite being sent and now.
    const { rows: existing } = await pool.query(
      `SELECT id FROM merchant_members WHERE merchant_id = $1 AND email = $2`,
      [invite.merchant_id, invite.email],
    );
    if (existing.length > 0) {
      throw new ConflictException('a member with this email already exists on this account');
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const { rows: memberRows } = await pool.query(
      `INSERT INTO merchant_members (merchant_id, email, password_hash, name, role, invited_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, merchant_id, email, name, role, session_version`,
      [invite.merchant_id, invite.email, passwordHash, name, invite.role, invite.invited_by],
    );
    const m = memberRows[0];

    // The JWT carries merchant_id as `id` so every downstream guard/service
    // that filters by req.merchant.id continues to work without changes.
    const claims: MerchantClaims = {
      id: m.merchant_id,
      email: m.email,
      name: m.name,
      stellar_base_address: null,
      member_id: m.id,
      role: m.role,
    };
    const token = this.issueToken(claims, m.session_version);
    const { sv: _sv, ...member } = { ...claims, sv: m.session_version };
    return { token, member };
  }

  // Team-member login — searches merchant_members by email (across all
  // merchants, since an email is unique per-merchant but a person could
  // theoretically be staff for multiple accounts). Returns the member's
  // session JWT with merchant_id embedded as `id`.
  async memberLogin(
    email: string,
    password: string,
  ): Promise<{ token: string; member: Omit<MerchantClaims, 'sv'> }> {
    email = normalizeEmail(email);
    const account = `member:${email}`;
    this.memberLoginAttempts.assertNotLocked(account);

    const { rows } = await pool.query(
      `SELECT mm.id, mm.merchant_id, mm.email, mm.name, mm.role,
              mm.password_hash, mm.session_version,
              m.status AS merchant_status, m.stellar_base_address
       FROM merchant_members mm
       JOIN merchants m ON m.id = mm.merchant_id
       WHERE mm.email = $1`,
      [email],
    );

    const invalid = () => new UnauthorizedException('invalid email or password');
    if (rows.length === 0) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      this.memberLoginAttempts.recordFailure(account);
      throw invalid();
    }

    const member = rows[0];
    const ok = await bcrypt.compare(password, member.password_hash);
    if (!ok) {
      this.memberLoginAttempts.recordFailure(account);
      throw invalid();
    }

    this.memberLoginAttempts.recordSuccess(account);

    const claims: MerchantClaims = {
      id: member.merchant_id,
      email: member.email,
      name: member.name,
      stellar_base_address: member.stellar_base_address ?? null,
      member_id: member.id,
      role: member.role,
    };
    const token = this.issueToken(claims, member.session_version);
    const { sv: _sv, ...publicMember } = { ...claims, sv: member.session_version };
    return { token, member: publicMember };
  }

  private issueToken(claims: MerchantClaims, sessionVersion: number): string {
    return jwt.sign({ ...claims, sv: sessionVersion }, JWT_SECRET, { expiresIn: TOKEN_TTL });
  }
}
