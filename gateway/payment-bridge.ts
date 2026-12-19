/** Private bridge from the public edge gateway to the private payment service. */
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { RequestInfo } from '../src/gateway.ts';

export interface PaymentBridgeOptions {
  secret: string;
  publicOrigin: string;
  base: string;
  handle: (request: Request, info: RequestInfo) => Promise<Response>;
  now?: () => number;
}

/**
 * Who a request counts against: the IPv4 address, or the /64 network of an IPv6 address, since one subscriber usually
 * holds a whole /64 and can rotate through it.
 */
export function rateKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

export function createPaymentBridge(opts: PaymentBridgeOptions) {
  if (opts.secret.length < 32) throw new Error('the payment bridge needs a secret of at least 32 characters');
  const origin = new URL(opts.publicOrigin).origin;
  const base = opts.base.replace(/\/+$/, '');
  const expected = Buffer.from(opts.secret);
  const rates = new Map<string, { start: number; count: number }>();
  const now = opts.now ?? Date.now;
  const error = (status: number) => Response.json({ error: 'payment gateway unavailable' }, { status, headers: { 'Cache-Control': 'no-store' } });

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === '/health' && req.method === 'GET') return Response.json({ service: 'fairground-payments', ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    const supplied = Buffer.from(req.headers.get('x-fairground-proxy-secret') ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return error(403);
    const path = url.pathname.slice(base.length);
    if (!url.pathname.startsWith(base + '/') || url.search || !(
      (path === '/wallet/config' && ['GET', 'OPTIONS'].includes(req.method)) ||
      (path === '/ramp/session' && ['POST', 'OPTIONS'].includes(req.method)) ||
      (/^\/ramp\/order\/[A-Za-z0-9_-]{6,128}$/.test(path) && ['GET', 'OPTIONS'].includes(req.method))
    )) return error(404);
    const ip = req.headers.get('x-fairground-client-ip') ?? '';
    if (!isIP(ip) || ip === '0.0.0.0' || ip === '::') return error(400);
    const time = now();
    for (const [key, value] of rates) if (time - value.start >= 60_000) rates.delete(key);
    const key = rateKey(ip);
    if (!rates.has(key) && rates.size >= 10_000) return error(503);
    const rate = rates.get(key) ?? { start: time, count: 0 };
    rates.set(key, rate);
    if (++rate.count > 60) return error(429);
    const headers = new Headers();
    for (const name of ['authorization', 'origin', 'content-type']) {
      const value = req.headers.get(name);
      if (value) headers.set(name, value);
    }
    // Reconstruct the original public URL so NIP-98 signatures still verify.
    // Never accept an original URL, Host, or forwarding chain supplied by a client.
    const body = req.method === 'POST' ? await req.arrayBuffer() : undefined;
    if (body && body.byteLength > 16_384) return error(413);
    return opts.handle(new Request(origin + url.pathname, { method: req.method, headers, body }), { ip });
  };
}
