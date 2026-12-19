import { NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';
import { WebhooksService } from './webhooks.service';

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
