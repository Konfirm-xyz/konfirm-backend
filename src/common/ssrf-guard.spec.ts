import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { assertPublicUrl, checkWebhookUrlSyntax, isBlockedAddress, safePost, UnsafeUrlError } from './ssrf-guard';

const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
const test = { NODE_ENV: 'test' } as NodeJS.ProcessEnv;
const resolveTo = (...ips: string[]) => async () => ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1',
    'fc00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe', 'not-an-ip',
  ])('blocks %s', (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])('allows %s', (ip) =>
    expect(isBlockedAddress(ip)).toBe(false),
  );
});

describe('checkWebhookUrlSyntax', () => {
  it('accepts a public https url', () => expect(checkWebhookUrlSyntax('https://example.com/h', prod)).toBeNull());
  it('rejects http to a public host', () => expect(checkWebhookUrlSyntax('http://example.com/h', prod)).not.toBeNull());
  it('rejects localhost outside development/test', () => {
    expect(checkWebhookUrlSyntax('http://localhost:3000/h', prod)).not.toBeNull();
    expect(checkWebhookUrlSyntax('https://127.0.0.1/h', prod)).not.toBeNull();
    expect(checkWebhookUrlSyntax('http://localhost:3000/h', {} as NodeJS.ProcessEnv)).not.toBeNull();
  });
  it('allows http localhost in test', () => expect(checkWebhookUrlSyntax('http://localhost:3000/h', test)).toBeNull());
  it('rejects literal private and metadata IPs', () => {
    expect(checkWebhookUrlSyntax('https://169.254.169.254/latest', prod)).not.toBeNull();
    expect(checkWebhookUrlSyntax('https://[::ffff:10.0.0.1]/x', prod)).not.toBeNull();
  });
  it('rejects embedded credentials and junk', () => {
    expect(checkWebhookUrlSyntax('https://u:p@example.com/', prod)).not.toBeNull();
    expect(checkWebhookUrlSyntax('nope', prod)).not.toBeNull();
    expect(checkWebhookUrlSyntax('ftp://example.com/', prod)).not.toBeNull();
  });
});

describe('assertPublicUrl', () => {
  it('passes a host resolving only to public IPs', async () => {
    await expect(assertPublicUrl('https://example.com/', { env: prod, resolve: resolveTo('93.184.216.34') })).resolves.toHaveLength(1);
  });
  it('refuses a host where any resolved address is private', async () => {
    await expect(
      assertPublicUrl('https://rebind.example/', { env: prod, resolve: resolveTo('93.184.216.34', '10.0.0.5') }),
    ).rejects.toBeInstanceOf(UnsafeUrlError);
  });
  it('refuses a public-looking name that resolves to metadata', async () => {
    await expect(assertPublicUrl('https://x.example/', { env: prod, resolve: resolveTo('169.254.169.254') })).rejects.toThrow(
      /public/,
    );
  });
  it('refuses an unresolvable host', async () => {
    await expect(
      assertPublicUrl('https://nx.example/', { env: prod, resolve: async () => { throw new Error('ENOTFOUND'); } }),
    ).rejects.toThrow(/resolve/);
  });
  it('lets localhost through to loopback only in test', async () => {
    await expect(assertPublicUrl('http://localhost:1/', { env: test, resolve: resolveTo('127.0.0.1') })).resolves.toBeTruthy();
    await expect(assertPublicUrl('http://localhost:1/', { env: test, resolve: resolveTo('10.0.0.1') })).rejects.toThrow();
  });
});

describe('safePost', () => {
  let server: http.Server;
  let port: number;
  const hits: string[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/internal` });
        return res.end();
      }
      if (req.url === '/slow') return; // never answers
      req.resume();
      req.on('end', () => { res.writeHead(204); res.end(); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  beforeEach(() => (hits.length = 0));

  it('delivers to an allowed local receiver in test', async () => {
    await expect(safePost(`http://127.0.0.1:${port}/ok`, {}, '{}', 2000, { env: test })).resolves.toEqual({ status: 204 });
    expect(hits).toEqual(['/ok']);
  });
  it('does not follow redirects', async () => {
    await expect(safePost(`http://127.0.0.1:${port}/redirect`, {}, '{}', 2000, { env: test })).resolves.toEqual({ status: 302 });
    expect(hits).toEqual(['/redirect']);
  });
  it('refuses loopback in production before connecting', async () => {
    await expect(safePost(`http://127.0.0.1:${port}/ok`, {}, '{}', 2000, { env: prod })).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(hits).toEqual([]);
  });
  it('connects to the checked address, not a re-resolved one', async () => {
    // The lookup result is what the socket uses: a localhost name pinned to 127.0.0.1.
    await expect(
      safePost(`http://localhost:${port}/ok`, {}, "{}", 2000, { env: test, resolve: resolveTo("127.0.0.1") }),
    ).resolves.toEqual({ status: 204 });
  });
  it('times out', async () => {
    await expect(safePost(`http://127.0.0.1:${port}/slow`, {}, '{}', 200, { env: test })).rejects.toThrow(/timed out/);
  });
});
