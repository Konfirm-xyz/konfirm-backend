import { TERMINAL_WITHDRAWAL_STATUSES } from '../common/withdrawal-statuses';
import { Injectable, Logger } from '@nestjs/common';
import { pool } from '../db/pool';
import { safeSource } from './admin-notifications-safe-source';

export type AdminNotificationSeverity = 'critical' | 'warning' | 'info';

export interface AdminNotification {
  id: string;
  type:
    | 'x402_settlement_failure'
    | 'disputed_payment'
    | 'stuck_withdrawal'
    | 'blocked_address'
    | 'stale_attestation'
    | 'facilitator';
  severity: AdminNotificationSeverity;
  title: string;
  detail: string;
  link: string;
  created_at: string;
}

// The admin-visible substitute until Sentry is wired up: unions the signal
// types an operator needs to see at a glance. The facilitator spend-guard
// halt is the most severe operational state in the system (all facilitator
// signing has stopped), so it is surfaced here as a critical row rather than
// only on /admin/facilitator.
@Injectable()
export class AdminNotificationsService {
  private readonly logger = new Logger(AdminNotificationsService.name);

  async list(): Promise<AdminNotification[]> {
    const [settlementFailures, disputedPayments, stuckWithdrawals, blockedAddresses, staleAttestations, facilitatorHalt] =
      await Promise.all([
        safeSource(this.logger, 'settlementFailures', () => this.settlementFailures()),
        safeSource(this.logger, 'disputedPayments', () => this.disputedPayments()),
        safeSource(this.logger, 'stuckWithdrawals', () => this.stuckWithdrawals()),
        safeSource(this.logger, 'blockedAddresses', () => this.blockedAddresses()),
        safeSource(this.logger, 'staleAttestations', () => this.staleAttestations()),
        safeSource(this.logger, 'facilitatorHalt', () => this.facilitatorHalt()),
      ]);

    return [
      ...settlementFailures,
      ...disputedPayments,
      ...stuckWithdrawals,
      ...blockedAddresses,
      ...staleAttestations,
      ...facilitatorHalt,
    ].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }

  private async facilitatorHalt(): Promise<AdminNotification[]> {
    const [haltedAt, reason] = await Promise.all([
      pool.query<{ value: string }>("SELECT value FROM facilitator_state WHERE key = 'halted_at'"),
      pool.query<{ value: string }>("SELECT value FROM facilitator_state WHERE key = 'halt_reason'"),
    ]);
    const halted = haltedAt.rows[0];
    if (!halted) return [];
    const haltReason = reason.rows[0]?.value ?? 'unknown reason';
    return [
      {
        id: `facilitator-halt-${halted.value}`,
        type: 'facilitator',
        severity: 'critical',
        title: 'Facilitator signing is halted',
        detail: `All facilitator signing has stopped since ${halted.value}: ${haltReason}. Resume via POST /admin/facilitator/resume after review.`,
        link: '/admin/facilitator',
        created_at: halted.value,
      },
    ];
  }

  private async settlementFailures(): Promise<AdminNotification[]> {
    const { rows } = await pool.query<{
      id: string;
      payer_address: string;
      amount: string;
      created_at: string;
    }>(
      `SELECT id, payer_address, amount, created_at FROM x402_settlements WHERE status = 'failed' ORDER BY created_at DESC LIMIT 50`,
    );
    return rows.map((r) => ({
      id: `x402-settlement-failure-${r.id}`,
      type: 'x402_settlement_failure' as const,
      severity: 'critical' as const,
      title: 'x402 settlement failed',
      detail: `Settlement ${r.id} for ${r.amount} from ${r.payer_address} failed`,
      link: '/admin/settlements',
      created_at: r.created_at,
    }));
  }

  private async disputedPayments(): Promise<AdminNotification[]> {
    const { rows } = await pool.query<{ id: string; created_at: string }>(
      `SELECT id, created_at FROM payments WHERE status = 'disputed' ORDER BY created_at DESC LIMIT 50`,
    );
    return rows.map((r) => ({
      id: `disputed-payment-${r.id}`,
      type: 'disputed_payment' as const,
      severity: 'warning' as const,
      title: 'Payment disputed',
      detail: `Payment ${r.id} is disputed`,
      link: '/admin/payments',
      created_at: r.created_at,
    }));
  }

  private async stuckWithdrawals(): Promise<AdminNotification[]> {
    const { rows } = await pool.query<{ id: string; created_at: string }>(
      `SELECT id, created_at FROM withdrawal_attempts WHERE (last_status IS NULL OR last_status <> ALL($1::text[])) AND created_at < NOW() - INTERVAL '30 minutes' ORDER BY created_at DESC LIMIT 50`,
      [TERMINAL_WITHDRAWAL_STATUSES],
    );
    return rows.map((r) => ({
      id: `stuck-withdrawal-${r.id}`,
      type: 'stuck_withdrawal' as const,
      severity: 'warning' as const,
      title: 'Withdrawal stuck',
      detail: `Withdrawal ${r.id} has been pending for over 30 minutes`,
      link: '/admin/withdrawals',
      created_at: r.created_at,
    }));
  }

  private async blockedAddresses(): Promise<AdminNotification[]> {
    const { rows } = await pool.query<{ address: string; created_at: string }>(
      `SELECT stellar_address AS address, created_at FROM blocked_addresses ORDER BY created_at DESC LIMIT 50`,
    );
    return rows.map((r) => ({
      id: `blocked-address-${r.address}`,
      type: 'blocked_address' as const,
      severity: 'info' as const,
      title: 'Address blocked',
      detail: `Address ${r.address} was blocked`,
      link: '/admin/compliance',
      created_at: r.created_at,
    }));
  }

  private async staleAttestations(): Promise<AdminNotification[]> {
    const { rows } = await pool.query<{ id: string; created_at: string }>(
      `SELECT id, created_at FROM payments WHERE status = 'paid' AND attested_at IS NULL AND created_at < NOW() - INTERVAL '24 hours' ORDER BY created_at DESC LIMIT 50`,
    );
    return rows.map((r) => ({
      id: `stale-attestation-${r.id}`,
      type: 'stale_attestation' as const,
      severity: 'warning' as const,
      title: 'Attestation overdue',
      detail: `Payment ${r.id} has been paid for over 24 hours without on-chain attestation`,
      link: '/admin/payments',
      created_at: r.created_at,
    }));
  }
}
