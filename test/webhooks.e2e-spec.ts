import { INestApplication } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { pool } from '../src/db/pool';
import { MAILER } from '../src/mail/mailer';
import { AdminPaymentsService } from '../src/admin/admin-payments.service';
import { WebhooksModule } from '../src/webhooks/webhooks.module';
import { WebhooksService } from '../src/webhooks/webhooks.service';
import { WebhookDeliverySweeperService } from '../src/webhooks/webhook-delivery-sweeper.service';
import { safePost } from '../src/common/ssrf-guard';

jest.mock('../src/common/ssrf-guard', () => ({
  ...jest.requireActual('../src/common/ssrf-guard'),
  assertPublicUrl: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
  safePost: jest.fn(),
}));
const mockedPost = safePost as jest.MockedFunction<typeof safePost>;

describe('Webhooks end-to-end delivery producer (real Postgres)', () => {
  let app: INestApplication;
  let webhooks: WebhooksService;
  let sweeper: WebhookDeliverySweeperService;
  let adminPayments: AdminPaymentsService;

  const stamp = Date.now();
  let merchantId: string;
  const paymentIds: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot(), WebhooksModule],
      providers: [
        AdminPaymentsService,
        { provide: MAILER, useValue: { send: jest.fn() } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    webhooks = app.get(WebhooksService);
    sweeper = app.get(WebhookDeliverySweeperService);
    adminPayments = app.get(AdminPaymentsService);

    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO merchants (email, name, stellar_base_address, password_hash)
       VALUES ($1, $2, $3, 'hash')
       RETURNING id`,
      [`webhooks-e2e-${stamp}@example.com`, 'Webhooks E2E', 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB'],
    );
    merchantId = rows[0].id;

    await webhooks.upsert(merchantId, { url: 'https://example.com/webhook-e2e' });
  });

  afterEach(async () => {
    if (merchantId) {
      await pool.query('DELETE FROM webhook_deliveries WHERE merchant_id = $1', [merchantId]);
    }
    if (paymentIds.length > 0) {
      await pool.query('DELETE FROM payments WHERE id = ANY($1::uuid[])', [paymentIds]);
      paymentIds.length = 0;
    }
  });

  afterAll(async () => {
    if (merchantId) {
      await pool.query('DELETE FROM merchant_webhooks WHERE merchant_id = $1', [merchantId]);
      await pool.query('DELETE FROM merchants WHERE id = $1', [merchantId]);
    }
    if (app) await app.close();
    await pool.end();
  });

  async function insertPayment(status: 'paid' | 'held' = 'paid'): Promise<string> {
    const muxedId = Math.floor(Math.random() * 1e12);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO payments
         (merchant_id, muxed_id, muxed_address, payer_address, asset_code,
          amount_usdc, fee_usdc, net_usdc, channel, status, paging_token, tx_hash, ledger_sequence)
       VALUES ($1, $2, 'MBOB', 'GPAYER', 'USDC', '10.0', '0.1', '9.9', 'hosted_checkout', $3, $4, $5, 1)
       RETURNING id`,
      [merchantId, muxedId, status, `pt-${Date.now()}-${muxedId}`, `tx-${muxedId}`],
    );
    paymentIds.push(rows[0].id);
    return rows[0].id;
  }

  it('enqueues and delivers a reconciler-written paid payment without duplicates on re-run', async () => {
    const paymentId = await insertPayment('paid');
    mockedPost.mockReset().mockResolvedValue({ status: 200 });

    await sweeper.sweep();
    await webhooks.enqueuePendingPaymentEvents();

    const { rows } = await pool.query<{ event: string; status: string }>(
      'SELECT event, status FROM webhook_deliveries WHERE payment_id = $1',
      [paymentId],
    );
    expect(rows).toEqual([{ event: 'payment.paid', status: 'delivered' }]);
    expect(mockedPost).toHaveBeenCalledTimes(1);
  });

  it('enqueues exactly one delivery on admin status change to held/disputed', async () => {
    const paymentId = await insertPayment('paid');
    // Pretend the initial paid event was already handled so we isolate the admin change.
    await pool.query(`UPDATE payments SET webhook_enqueued_status = 'paid' WHERE id = $1`, [paymentId]);

    await adminPayments.setStatus(paymentId, 'held');
    await adminPayments.setStatus(paymentId, 'disputed');

    const { rows } = await pool.query<{ event: string }>(
      'SELECT event FROM webhook_deliveries WHERE payment_id = $1 ORDER BY created_at ASC',
      [paymentId],
    );
    expect(rows).toEqual([{ event: 'payment.held' }, { event: 'payment.disputed' }]);
  });
});
