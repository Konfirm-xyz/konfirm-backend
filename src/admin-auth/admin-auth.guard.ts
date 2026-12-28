import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { pool } from '../db/pool';
import { AdminAuthService, AdminClaims, AdminRole, isAdminRole } from './admin-auth.service';

export interface AuthedAdminRequest extends Request {
  admin: AdminClaims;
}

// A distinct cookie name from the merchant session (konfirm_session) so the
// two can never collide or be confused, even in the same browser.
const COOKIE_NAME = 'konfirm_admin_session';

// Route-level role scoping. Controllers annotate handlers or classes with
// `@AdminRoles(...)` and the guard rejects any admin whose role is not in the
// allowed set. AdminController is superadmin-only at class level (default
// deny) and opts `support` in per read-only route.
export const ADMIN_ROLES_KEY = 'admin_roles';

// The decorator the guard reads. Without it the key above is never set and
// every authenticated admin — `support` included — passes every route.
export const AdminRoles = (...roles: AdminRole[]) => SetMetadata(ADMIN_ROLES_KEY, roles);

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly adminAuth: AdminAuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedAdminRequest>();
    const token = req.cookies?.[COOKIE_NAME];
    if (!token) throw new UnauthorizedException('log in to continue');
    const claims = this.adminAuth.verifyToken(token);

    // Same session_version check as AuthGuard: logout bumps it, so a token
    // issued before logout stops working server-side, not just client-side.
    const { rows } = await pool.query('SELECT session_version, status, role FROM admins WHERE id = $1', [claims.id]);
    if (!rows[0] || rows[0].session_version !== (claims.sv ?? 0)) {
      throw new UnauthorizedException('session expired or invalid — please log in again');
    }
    // Deactivated admins (#249) are rejected here rather than only at login,
    // so an already-issued cookie stops working at the next request.
    if (rows[0].status === 'deactivated') {
      throw new UnauthorizedException('this admin account has been deactivated');
    }

    // Role is enforced from the database, not the token, so a demotion takes
    // effect on the next request. Missing/unknown role fails closed.
    const role: unknown = rows[0].role;
    if (!isAdminRole(role)) {
      throw new ForbiddenException('your admin role does not permit this action');
    }

    // Strip the internal session version so it never reaches a response body.
    const { sv: _sv, ...tokenClaims } = claims;
    const admin: AdminClaims = { ...tokenClaims, role };

    // Enforce role scoping when the handler/controller declares allowed roles.
    const allowed = this.reflector.getAllAndOverride<AdminRole[] | undefined>(ADMIN_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (allowed && allowed.length > 0 && !allowed.includes(admin.role)) {
      // 403, not 401: the session is valid, the role just isn't permitted.
      // A 401 would read to clients as "you've been logged out".
      throw new ForbiddenException('your admin role does not permit this action');
    }

    req.admin = admin;
    return true;
  }
}

export const ADMIN_SESSION_COOKIE = COOKIE_NAME;
