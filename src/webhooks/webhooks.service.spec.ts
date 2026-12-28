import { BadRequestException, NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';
import { signWebhookPayload, verifyWebhookSignature, WebhooksService } from './webhooks.service';
import { assertPublicUrl, safePost, UnsafeUrlError } from '../common/ssrf-guard';

jest.mock('../common/ssrf-guard', () => ({
  ...jest.requireActual('../common/ssrf-guard'),
  assertPublicUrl: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
  safePost: jest.fn(),
}));
const mockedPost = safePost as jest.MockedFunction<typeof safePost>;

describe('WebhooksService', () => {
  let service: WebhooksService;
  let querySpy: jest.SpyInstance;

  beforeEach(() => {
    service = new WebhooksService();
    querySpy = jest.spyOn(pool, 'query');
  });

  afterEach(() => {
    jest.restoreAllMocks();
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
    beforeEach(() => {
      const client = {
        query: jest.fn((text: string, values?: unknown[]) =>
          text.startsWith('INSERT INTO merchant_webhooks')
            ? (pool.query as unknown as (t: string, v?: unknown[]) => Promise<unknown>)(text, values)
            : Promise.resolve({ rows: [], rowCount: 0 }),
        ),
        release: jest.fn(),
      };
      jest.spyOn(pool, 'connect').mockResolvedValue(client as never);
    });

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

    it('marks delivery as delivered when the endpoint returns 200', async () => {
      mockedPost.mockReset().mockResolvedValue({ status: 200 });
      querySpy
        .mockResolvedValueOnce({ rows: [dueRow] }) // select due
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ attempts: 1 }] }) // claim
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // mark delivered

      await service.deliverDue();

      expect(mockedPost).toHaveBeenCalledTimes(1);
      const [updateSql] = querySpy.mock.calls[2];
      expect(updateSql).toContain("status = 'delivered'");
    });

    it('schedules backoff from BACKOFF_SECONDS on failure before max attempts', async () => {
      mockedPost.mockReset().mockResolvedValue({ status: 500 });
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
      mockedPost.mockReset().mockRejectedValue(new Error('network down'));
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
      mockedPost.mockReset();
      querySpy
        .mockResolvedValueOnce({ rows: [dueRow] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await service.deliverDue();

      expect(mockedPost).not.toHaveBeenCalled();
      expect(querySpy).toHaveBeenCalledTimes(2);
    });
  });
});

describe('WebhooksService lifecycle of pending deliveries', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockPoolClient(options: {
    existing?: { url: string; enabled: boolean };
    upsertResult?: { url: string; enabled: boolean };
    deleteRowCount?: number;
  }) {
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      query: jest.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values });
        if (text.includes('SELECT url, enabled FROM merchant_webhooks')) {
          return { rows: options.existing ? [options.existing] : [] };
        }
        if (text.includes('INSERT INTO merchant_webhooks')) {
          return {
            rows: [
              {
                id: 'wh-1',
                merchant_id: values?.[0],
                url: options.upsertResult?.url ?? values?.[1],
                secret: values?.[2],
                enabled: options.upsertResult?.enabled ?? (values?.[3] ?? true),
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            ],
          };
        }
        if (text.includes('DELETE FROM merchant_webhooks')) {
          return { rowCount: options.deleteRowCount ?? 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect').mockResolvedValue(client as never);
    return { client, queries };
  }

  it('marks pending deliveries failed when disabling via upsert', async () => {
    const { queries } = mockPoolClient({
      existing: { url: 'https://example.com/hook', enabled: true },
      upsertResult: { url: 'https://example.com/hook', enabled: false },
    });

    const service = new WebhooksService();
    await service.upsert('merchant-1', { url: 'https://example.com/hook', enabled: false });

    const failQuery = queries.find((q) => q.text.includes('UPDATE webhook_deliveries'));
    expect(failQuery).toBeDefined();
    expect(failQuery?.text).toContain("status = 'failed'");
    expect(failQuery?.text).toContain("last_error = 'endpoint disabled'");
    expect(failQuery?.values).toEqual(['merchant-1']);
    expect(queries.some((q) => q.text === 'COMMIT')).toBe(true);
  });

  it('marks pending deliveries failed when the endpoint URL changes', async () => {
    const { queries } = mockPoolClient({
      existing: { url: 'https://old.example.com/hook', enabled: true },
      upsertResult: { url: 'https://new.example.com/hook', enabled: true },
    });

    const service = new WebhooksService();
    await service.upsert('merchant-1', { url: 'https://new.example.com/hook', enabled: true });

    const failQuery = queries.find((q) => q.text.includes('UPDATE webhook_deliveries'));
    expect(failQuery).toBeDefined();
    expect(failQuery?.values).toEqual(['merchant-1']);
  });

  it('does not fail deliveries when re-enabling the same URL', async () => {
    const { queries } = mockPoolClient({
      existing: { url: 'https://example.com/hook', enabled: false },
      upsertResult: { url: 'https://example.com/hook', enabled: true },
    });

    const service = new WebhooksService();
    await service.upsert('merchant-1', { url: 'https://example.com/hook', enabled: true });

    const failQuery = queries.find((q) => q.text.includes('UPDATE webhook_deliveries'));
    expect(failQuery).toBeUndefined();
  });

  it('marks pending deliveries failed when removing the endpoint', async () => {
    const { queries } = mockPoolClient({ deleteRowCount: 1 });

    const service = new WebhooksService();
    await service.remove('merchant-1');

    const failQuery = queries.find((q) => q.text.includes('UPDATE webhook_deliveries'));
    expect(failQuery).toBeDefined();
    expect(failQuery?.text).toContain("status = 'failed'");
    expect(failQuery?.text).toContain("last_error = 'endpoint disabled'");
    expect(failQuery?.values).toEqual(['merchant-1']);
    expect(queries.some((q) => q.text === 'COMMIT')).toBe(true);
  });

  it('rolls back and throws NotFoundException when removing a nonexistent endpoint', async () => {
    const { queries } = mockPoolClient({ deleteRowCount: 0 });

    const service = new WebhooksService();
    await expect(service.remove('merchant-1')).rejects.toThrow(NotFoundException);

    expect(queries.some((q) => q.text === 'ROLLBACK')).toBe(true);
    expect(queries.some((q) => q.text.includes('UPDATE webhook_deliveries'))).toBe(false);
  });
});

describe('WebhooksService outbound address safety', () => {
  const mockedAssert = assertPublicUrl as jest.MockedFunction<typeof assertPublicUrl>;
  afterEach(() => jest.restoreAllMocks());

  it('refuses to save a url whose host is not public, without touching the DB', async () => {
    mockedAssert.mockRejectedValueOnce(new UnsafeUrlError('url must be a public https endpoint'));
    const connect = jest.spyOn(pool, 'connect');
    await expect(new WebhooksService().upsert('m-1', { url: 'https://internal.example/' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it('treats a redirect response as a failed delivery (not delivered)', async () => {
    mockedPost.mockReset().mockResolvedValue({ status: 302 });
    const querySpy = jest
      .spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ id: 'd', merchant_id: 'm', event: 'payment.paid', payload: {}, attempts: 0, url: 'https://e.example/', secret: 's' }] } as never)
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ attempts: 1 }] } as never)
      .mockResolvedValueOnce({ rowCount: 1, rows: [] } as never);
    await new WebhooksService().deliverDue();
    const [sql, params] = querySpy.mock.calls[2] as unknown as [string, unknown[]];
    expect(sql).not.toContain("'delivered'");
    expect(params[1]).toBe('pending');
    expect(String(params[2])).toContain('302');
  });

  it('records a refused address at delivery time as a failure', async () => {
    mockedPost.mockReset().mockRejectedValue(new UnsafeUrlError('url must be a public https endpoint'));
    const querySpy = jest
      .spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ id: 'd', merchant_id: 'm', event: 'payment.paid', payload: {}, attempts: 0, url: 'https://e.example/', secret: 's' }] } as never)
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ attempts: 1 }] } as never)
      .mockResolvedValueOnce({ rowCount: 1, rows: [] } as never);
    await new WebhooksService().deliverDue();
    const [, params] = querySpy.mock.calls[2] as unknown as [string, unknown[]];
    expect(String(params[2])).toContain('public');
  });
});
