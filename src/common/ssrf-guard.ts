import { lookup as dnsLookup, LookupAddress } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isDevOrTest } from './runtime-env';

// Outbound requests to merchant-supplied URLs (webhooks) must never reach the
// platform's own network: loopback, private ranges, link-local (cloud
// metadata), CGNAT, ULA, multicast, or reserved space. The check runs inside
// the socket's DNS lookup, so the address that was checked is the address the
// socket connects to — a hostname can't resolve to a public IP at validation
// time and a private one at connect time.

const blocked = new BlockList();
// IPv4
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
// IPv6
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Local receivers are allowed only while developing or testing. */
export function allowLocalWebhooks(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDevOrTest(env);
}

function ipv4FromMapped(address: string): string | null {
  // ::ffff:a.b.c.d and ::ffff:XXXX:XXXX (and the deprecated ::a.b.c.d form)
  const lower = address.toLowerCase();
  const dotted = lower.match(/^(?:0*:)*(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted && lower.includes(':')) return dotted[1];
  const hex = lower.match(/^(?:0*:)*ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return null;
}

/** True when `address` (a literal IP) is not publicly routable. */
export function isBlockedAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').split('%')[0];
  const family = isIP(bare);
  if (family === 0) return true; // not an IP: refuse rather than guess
  if (family === 4) return blocked.check(bare, 'ipv4');
  const mapped = ipv4FromMapped(bare);
  if (mapped) return isIP(mapped) !== 4 || blocked.check(mapped, 'ipv4');
  return blocked.check(bare, 'ipv6');
}

function isLoopback(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  if (bare === '::1') return true;
  const v4 = isIP(bare) === 4 ? bare : ipv4FromMapped(bare);
  return !!v4 && v4.startsWith('127.');
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

const defaultResolve: LookupFn = (hostname) =>
  new Promise((resolve, reject) =>
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => (err ? reject(err) : resolve(addresses))),
  );

/**
 * Checks scheme and host syntax only (no DNS). Used by request validation.
 * https everywhere; http only for a localhost receiver in development/test.
 */
export function checkWebhookUrlSyntax(value: string, env: NodeJS.ProcessEnv = process.env): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'url is not valid';
  }
  if (parsed.username || parsed.password) return 'url must not contain credentials';
  const local = LOCAL_HOSTNAMES.has(parsed.hostname);
  if (local) {
    if (!allowLocalWebhooks(env)) return 'url must be a public https endpoint';
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? null : 'url must be https';
  }
  if (parsed.protocol !== 'https:') return 'url must be https (http is allowed only for localhost in development)';
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isBlockedAddress(host)) return 'url must be a public https endpoint';
  return null;
}

/**
 * Resolves the URL's host and refuses it if any resolved address is not
 * public. Returns the addresses checked. Used at configure time to give the
 * merchant an early, clear error; delivery re-checks at connect time.
 */
export async function assertPublicUrl(
  value: string,
  opts: { env?: NodeJS.ProcessEnv; resolve?: LookupFn } = {},
): Promise<LookupAddress[]> {
  const env = opts.env ?? process.env;
  const syntax = checkWebhookUrlSyntax(value, env);
  if (syntax) throw new UnsafeUrlError(syntax);
  const parsed = new URL(value);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  let addresses: LookupAddress[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    try {
      addresses = await (opts.resolve ?? defaultResolve)(host);
    } catch {
      throw new UnsafeUrlError('url host does not resolve');
    }
  }
  if (addresses.length === 0) throw new UnsafeUrlError('url host does not resolve');
  const localOk = allowLocalWebhooks(env) && LOCAL_HOSTNAMES.has(parsed.hostname);
  for (const a of addresses) {
    if (!isBlockedAddress(a.address)) continue;
    if (localOk && isLoopback(a.address)) continue;
    throw new UnsafeUrlError('url must be a public https endpoint');
  }
  return addresses;
}

export interface SafePostResult {
  status: number;
}

/**
 * POSTs `body` to `url` with the address pinned to one that passed
 * assertPublicUrl. Redirects are never followed (a 3xx is returned as-is and
 * callers treat it as a failure), so a public endpoint can't bounce the
 * request to an internal one.
 */
export async function safePost(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  opts: { env?: NodeJS.ProcessEnv; resolve?: LookupFn } = {},
): Promise<SafePostResult> {
  const addresses = await assertPublicUrl(url, opts);
  const pinned = addresses[0];
  const parsed = new URL(url);
  const transport = parsed.protocol === 'https:' ? https : http;

  return new Promise<SafePostResult>((resolve, reject) => {
    const req = transport.request(
      parsed,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body).toString() },
        timeout: timeoutMs,
        // Connect to the checked address; TLS SNI/cert validation still use
        // the URL's hostname.
        lookup: ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (options?.all) cb(null, [pinned]);
          else cb(null, pinned.address, pinned.family);
        }) as unknown as typeof dnsLookup,
      },
      (res) => {
        res.resume(); // drain; the body is not used
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end(body);
  });
}
