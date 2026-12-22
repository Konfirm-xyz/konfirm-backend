import { NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';
import { signWebhookPayload, verifyWebhookSignature, WebhooksService } from './webhooks.service';

describe('WebhooksService', () => {
  let service: WebhooksService;
  let querySpy: jest.SpyInstance;
  const originalFetch = global.fetch;

  beforeEach(() => {
    service = new WebhooksService();
    querySpy = jest.spyOn(pool, 'query');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
  });

  describe('verifyWebhookSignature', () => {
    const secret = 'a'.repeat(64);
    const body = JSON.stringify({ event: 'payment.paid', payment_id: 'p1' });

    it('accepts a valid signature within tolerance', () => {
      const now = Math.floor(Date.now() / 1000);
      const sig = signWebhookPayload(secret, now, body);
      expect(verifyWebhookSignature(secret, `t=${now},v1=${sig}`, body)).toBe(true);
    });

    it('rejects a wrong secret', () => {
      const now = Math.floor(Date.now() / 1000);
      const sig = signWebhookPayload(secret, now, body);
      expect(verifyWebhookSignature('b'.repeat(64), `t=${now},v1=${sig}`, body)).toBe(false);
    });

    it('rejects a tampered body', () => {
      const now = Math.floor(Date.now() / 1000);
      const sig = signWebhookPayload(secret, now, body);
      expect(verifyWebhookSignature(secret, `t=${now},v1=${sig}`, body + ' ')).toBe(false);
    });

    it('rejects an expired timestamp', () => {
      const old = Math.floor(Date.now() / 1000) - 600;
      const sig = signWebhookPayload(secret, old, body);
      expect(verifyWebhookSignature(secret, `t=${old},v1=${sig}`, body, 300)).toBe(false);
    });

    it('rejects malformed headers (missing v1, non-hex) without throwing', () => {
      const now = Math.floor(Date.now() / 1000);
      expect(verifyWebhookSignature(secret, `t=${now}`, body)).toBe(false);
      expect(verifyWebhookSignature(secret, `t=${now},v1=zzzz`, body)).toBe(false);
      expect(verifyWebhookSignature(secret, 'garbage', body)).toBe(false);
    });

    it('rejects length mismatch without throwing', () => {
      const now = Math.floor(Date.now() / 1000);
      expect(verifyWebhookSignature(secret, `t=${now},v1=deadbeef`, body)).toBe(false);
    });
  });

  describe('upsert & rotateSecret', () => {
    it('generates and returns a secret on first configure (insert)', async () => {
      querySpy.mockResolvedValueOnce({
        rows: [
          {
            id: 'wh-1',
            merchant_id: 'm-1',
            url: 'https://example.com/hook',
            secret: 'generated-secret',
            enabled: true,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            inserted: true,
          },
        ],
      });

      const res = await service.upsert('m-1', { url: 'https://example.com/hook' });

      expect(res.secret).toBe('generated-secret');
      const [sql, params] = querySpy.mock.calls[0];
      expect(sql).toContain('COALESCE($3, merchant_webhooks.secret)');
      expect(sql).toContain('COALESCE($5, merchant_webhooks.enabled)');
      expect(params[2]).toBeNull(); // explicitOrRotatedSecret
      expect(typeof params[3]).toBe('string'); // insertSecret
      expect(params[4]).toBeNull(); // enabled omitted -> null
    });

    it('keeps existing secret and enabled on partial update and omits secret from response', async () => {
      querySpy.mockResolvedValueOnce({
        rows: [
          {
            id: 'wh-1',
            merchant_id: 'm-1',
            url: 'https://example.com/new-hook',
            secret: 'existing-secret',
            enabled: false,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-02T00:00:00Z',
            inserted: false,
          },
        ],
      });

      const res = await service.upsert('m-1', { url: 'https://example.com/new-hook' });

      expect(res).not.toHaveProperty('secret');
      expect(res.enabled).toBe(false);
      const [, params] = querySpy.mock.calls[0];
      expect(params[2]).toBeNull();
      expect(params[4]).toBeNull();
    });

    it('passes explicit enabled=false without rotating secret', async () => {
      querySpy.mockResolvedValueOnce({
        rows: [
          {
            id: 'wh-1',
            merchant_id: 'm-1',
            url: 'https://example.com/hook',
            secret: 'existing-secret',
            enabled: false,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-02T00:00:00Z',
            inserted: false,
          },
        ],
      });

      const res = await service.upsert('m-1', { url: 'https://example.com/hook', enabled: false });

      expect(res).not.toHaveProperty('secret');
      expect(res.enabled).toBe(false);
      const [, params] = querySpy.mock.calls[0];
      expect(params[2]).toBeNull();
      expect(params[4]).toBe(false);
    });

    it('rotates and returns a new secret when rotate_secret=true', async () => {
      querySpy.mockResolvedValueOnce({
        rows: [
          {
            id: 'wh-1',
            merchant_id: 'm-1',
            url: 'https://example.com/hook',
            secret: 'new-rotated-secret',
            enabled: true,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-02T00:00:00Z',
            inserted: false,
          },
        ],
      });

      const res = await service.upsert('m-1', { url: 'https://example.com/hook', rotate_secret: true });

      expect(res.secret).toBe('new-rotated-secret');
      const [, params] = querySpy.mock.calls[0];
      expect(typeof params[2]).toBe('string');
    });

    it('rotateSecret updates and returns the new secret or throws NotFoundException', async () => {
      querySpy.mockResolvedValueOnce({
        rows: [{ id: 'wh-1', merchant_id: 'm-1', url: 'https://example.com/hook', secret: 'rotated', enabled: true }],
      });
      const res = await service.rotateSecret('m-1');
      expect(res.secret).toBe('rotated');

      querySpy.mockResolvedValueOnce({ rows: [] });
      await expect(service.rotateSecret('m-missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('enqueuePaymentEvent', () => {
    it('does nothing for unmapped status', async () => {
      await service.enqueuePaymentEvent('p-1', 'voided');
      expect(querySpy).not.toHaveBeenCalled();
    });

    it('does nothing when merchant has no enabled webhook', async () => {
      querySpy.mockResolvedValueOnce({ rows: [] });
      await service.enqueuePaymentEvent('p-1', 'paid');
      expect(querySpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('deliverDue', () => {
    const dueRow = {
      id: 'del-1',
      merchant_id: 'm-1',
      event: 'payment.paid',
      payload: { event: 'payment.paid' },
      attempts: 0,
      url: 'https://example.com/hook',
      secret: 's'.repeat(64),
    };

    it('marks delivery as delivered when fetch returns 200', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 }) as unknown as typeof fetch;
      querySpy
        .mockResolvedValueOnce({ rows: [dueRow] }) // select due
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ attempts: 1 }] }) // claim
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // mark delivered

      await service.deliverDue();

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [updateSql] = querySpy.mock.calls[2];
      expect(updateSql).toContain("status = 'delivered'");
    });

    it('schedules backoff from BACKOFF_SECONDS on failure before max attempts', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 }) as unknown as typeof fetch;
      querySpy
        .mockResolvedValueOnce({ rows: [dueRow] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ attempts: 2 }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });

      await service.deliverDue();

      const [updateSql, params] = querySpy.mock.calls[2];
      expect(updateSql).toContain('SET status = $2');
      expect(params[1]).toBe('pending');
      expect(params[3]).toBe(120); // BACKOFF_SECONDS[1]
    });

    it('marks delivery as failed on the 5th failure', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as unknown as typeof fetch;
      querySpy
        .mockResolvedValueOnce({ rows: [{ ...dueRow, attempts: 4 }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ attempts: 5 }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });

      await service.deliverDue();

      const [, params] = querySpy.mock.calls[2];
      expect(params[1]).toBe('failed');
      expect(params[3]).toBe(3600);
    });

    it('skips row when claim returns rowCount 0', async () => {
      global.fetch = jest.fn() as unknown as typeof fetch;
      querySpy
        .mockResolvedValueOnce({ rows: [dueRow] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await service.deliverDue();

      expect(global.fetch).not.toHaveBeenCalled();
      expect(querySpy).toHaveBeenCalledTimes(2);
    });
  });
});
