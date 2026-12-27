/**
 * A podcast gateway: standard RSS feeds for Fairground shows, and downloads with host-read ads stitched in.
 *
 * It is one stateless request handler (a web `Request` in, a `Response` out) that reads signed events from relays,
 * so it runs on any edge or serverless platform, or next to a relay. It never stores audio. A download with no ads
 * redirects to the creator's own file; one with ads streams byte ranges of the episode and the reads in order, with
 * the HEAD and Range support Apple Podcasts requires. Feeds are a view of signed events, so a show can move to another
 * gateway, and a listener's app can always check what it was given against the creator's signatures.
 */
import { decode, npubEncode } from 'nostr-tools/nip19';
import type { Filter } from 'nostr-tools/filter';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import type { AdBreak, Placement, Spot } from './ads.ts';
import { KIND } from './kinds.ts';
import { canJoin } from './mp3.ts';
import { currentEpisodes, parseShow, renderRss, showAddress, type Episode, type Show } from './podcast.ts';
import { verifyAuthHeader } from './httpauth.ts';
import { membersFrom } from './network.ts';
import { createRamp, sellOrderProblem, type RampOptions } from './ramp.ts';
import type { ListSourceOptions } from './lawful.ts';

// Loaded on first use: an edge function must start within a few tens of milliseconds, and most requests are feeds.
const ads = () => import('./ads.ts');
const pq = () => import('./pq.ts');
const lawful = () => import('./lawful.ts');
import { assess } from './safety.ts';

export interface GatewayOptions {
  relays: string[];
  /** The path the gateway is served under, e.g. `/fairground`. */
  base: string;
  /** The Fairground app, for show and episode links in feeds. */
  appUrl: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  now?: () => number;
  /** How long relay answers are reused, in seconds. */
  cacheSeconds?: number;
  /** Extra headers on feeds, e.g. a CDN's cache instructions. */
  feedHeaders?: Record<string, string>;
  /** Accounts this gateway won't serve, e.g. after a takedown notice. */
  blocked?: string[];
  /**
   * A signed blocklist (lawful.ts) that adds to `blocked` and changes without a redeploy: its `account` entries work
   * like `blocked`, and its `event` and `coordinate` entries take down a show or an episode (by event id, or by author and
   * identifier, which survive an edit). Off unless set. While it is set and no list is in force, requests it governs
   * are refused (`whenUnavailable: 'refuse'`, the default) and `/health` shows `blocklist: null`.
   */
  blocklist?: ListSourceOptions;
  /** Buying and selling through Meld (ramp.ts). Off unless approved routes and credentials are configured. */
  ramp?: RampOptions;
  /** Browser origins permitted to use wallet services; defaults to the app's origin. */
  walletOrigins?: string[];
  /**
   * Stitched bytes one creator key, across all its shows, may stream through this gateway instance per day (default
   * `STITCH_LIMITS.dailyBytesPerCreator`). Past it, downloads redirect to the creator's own file without reads.
   */
  dailyStitchBytes?: number;
}

/** What the platform knows about a request that the Request itself doesn't carry. */
export interface RequestInfo {
  ip?: string;
}

/** Queries relays over WebSocket and returns the validly signed events, until each relay finishes or time runs out. */
export async function queryRelays(relays: string[], filter: Filter, WS: typeof WebSocket = WebSocket, timeout = 4000): Promise<Event[]> {
  const found = new Map<string, Event>();
  await Promise.all(relays.map((url) => new Promise<void>((resolve) => {
    let ws: WebSocket;
    const sub = Math.random().toString(36).slice(2, 10);
    const finish = () => {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Already closed.
      }
      resolve();
    };
    const timer = setTimeout(finish, timeout);
    try {
      ws = new WS(url);
    } catch {
      clearTimeout(timer);
      resolve();
      return;
    }
    ws.onopen = () => ws.send(JSON.stringify(['REQ', sub, filter]));
    ws.onerror = finish;
    ws.onclose = finish;
    ws.onmessage = (msg) => {
      let data: unknown;
      try {
        data = JSON.parse(String(msg.data));
      } catch {
        return;
      }
      if (!Array.isArray(data) || data[1] !== sub) return;
      if (data[0] === 'EOSE' || data[0] === 'CLOSED') finish();
      else if (data[0] === 'EVENT' && !found.has(data[2]?.id) && verifyEvent(data[2])) found.set(data[2].id, data[2]);
    };
  })));
  return [...found.values()];
}

interface ShowData {
  show: Show;
  episodes: Episode[];
  placements: Placement[];
  acceptances: Event[];
  approvals: Event[];
  bindings: Event[];
}

/** A byte range of one file: [start, end). */
export interface Segment {
  url: string;
  start: number;
  end: number;
}

/**
 * What stitching may fetch and stream. The gateway fetches files named in anyone's signed events, so it takes only what
 * the feature needs: MP3 byte ranges of a bounded size, from public HTTPS hosts, through at most a few redirects.
 */
export const STITCH_LIMITS = {
  /** The largest episode stitched: four hours of MP3 at 256 kbps is about 460 MB. */
  episodeBytes: 500_000_000,
  /** The largest read: two minutes at 320 kbps is under 5 MB. */
  readBytes: 10_000_000,
  /** Reads spliced into one download, across all breaks. */
  reads: 12,
  /**
   * A host that ignores Range sends a file from its first byte. At most this much is read and thrown away to reach the
   * part needed; a read that starts further in is skipped, and an episode part that does fails the download.
   */
  discardBytes: 10_000_000,
  redirects: 3,
  /** Stitched bytes one creator key may stream through one gateway instance per day, unless `dailyStitchBytes` says otherwise. */
  dailyBytesPerCreator: 10_000_000_000,
};

function publicIPv4(a: number[]): boolean {
  const [x, y] = a;
  return !(x === 0 || x === 10 || x === 127 || x >= 224 || (x === 100 && y >= 64 && y < 128) || (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y < 32) || (x === 192 && y === 168) || (x === 192 && y === 0 && a[2] === 0) || (x === 198 && (y === 18 || y === 19)));
}

/**
 * Whether the gateway may fetch a URL: HTTPS on the default port, no credentials, and a public host. Loopback, private,
 * link-local, carrier-grade NAT and multicast addresses, single-label names and local suffixes are refused. A public
 * name that resolves to a private address can't be caught here (edge platforms have no DNS lookup); a self-hosted
 * gateway should also block private destinations in its firewall.
 */
export function publicHttpsUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[')) {
    // Global unicast only (2000::/3), without the documentation, 6to4 and NAT64 ranges that can hide other addresses.
    const first = parseInt(host.slice(1).split(':')[0] || '0', 16);
    return first >= 0x2000 && first < 0x4000 && !/^\[(2001:db8|2002):/.test(host);
  }
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) return publicIPv4(v4.slice(1).map(Number));
  return host.includes('.') && !/(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|home\.arpa)$/.test(host);
}

/** Fetches a public HTTPS URL, checking every redirect hop the same way. */
async function fetchPublic(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  for (let hop = 0; ; hop++) {
    if (!publicHttpsUrl(url)) throw new Error('upstream is not a public HTTPS address');
    const res = await fetchImpl(url, { ...init, redirect: 'manual' });
    if (res.status < 300 || res.status > 399) return res;
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get('Location');
    if (!location || hop >= STITCH_LIMITS.redirects) throw new Error('upstream redirects too many times');
    url = new URL(location, url).toString();
  }
}

/**
 * The parts of a stitched download: the episode's ID3 tag, pre-rolls, the episode split at its mid-roll marks with
 * the reads between, and post-rolls. The episode's Xing/Info frame is left out, so players measure the real length.
 * Reads whose frames can't be joined to the episode's (another sample rate, say), that aren't on a public HTTPS host
 * or that pass `STITCH_LIMITS` are skipped. Undefined when nothing would be inserted.
 */
export function stitchPlan(episode: Episode, breaks: AdBreak[]): Segment[] | undefined {
  const m = episode.mp3;
  const url = episode.audio.url;
  if (!m || !publicHttpsUrl(url) || m.audioEnd > STITCH_LIMITS.episodeBytes || (episode.audio.size && m.audioEnd > episode.audio.size)) return undefined;
  const segments: Segment[] = [];
  let inserted = 0;
  const fits = (s: NonNullable<Spot['mp3']>) =>
    s.audioStart >= 0 && s.audioStart <= STITCH_LIMITS.discardBytes && s.audioEnd - s.audioStart <= STITCH_LIMITS.readBytes;
  const reads = (b: AdBreak) => b.ads.map((a) => a.spot.mp3 && canJoin(a.spot.mp3, m) && fits(a.spot.mp3) && publicHttpsUrl(a.spot.url)
    ? { url: a.spot.url, start: a.spot.mp3.audioStart, end: a.spot.mp3.audioEnd } : undefined)
    .filter((s): s is Segment => !!s)
    .slice(0, STITCH_LIMITS.reads - inserted);
  const add = (s: Segment[]) => {
    segments.push(...s);
    inserted += s.length;
  };
  if (m.id3End > 0) segments.push({ url, start: 0, end: m.id3End });
  for (const b of breaks.filter((b) => b.slot === 'pre')) add(reads(b));
  let cursor = m.audioStart;
  for (const b of breaks.filter((b) => b.slot === 'mid').sort((x, y) => x.at - y.at)) {
    if (b.byteOffset === undefined || b.byteOffset <= cursor || b.byteOffset >= m.audioEnd) continue;
    const s = reads(b);
    if (!s.length) continue;
    segments.push({ url, start: cursor, end: b.byteOffset });
    add(s);
    cursor = b.byteOffset;
  }
  segments.push({ url, start: cursor, end: m.audioEnd });
  for (const b of breaks.filter((b) => b.slot === 'post')) add(reads(b));
  return inserted ? segments : undefined;
}

/** A single `Range: bytes=…` request against a file of `size` bytes, as an inclusive [first, last]. */
export function parseRange(header: string | null, size: number): [number, number] | 'unsatisfiable' | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? '').split(',')[0].trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  let first: number;
  let last: number;
  if (!m[1]) {
    first = Math.max(0, size - Number(m[2]));
    last = size - 1;
  } else {
    first = Number(m[1]);
    last = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  return first > last || first >= size ? 'unsatisfiable' : [first, last];
}

/** Streams bytes [first, last] of the segments joined end to end, fetching only the ranges needed. */
export function streamSegments(segments: Segment[], first: number, last: number, fetchImpl: typeof fetch): ReadableStream<Uint8Array> {
  const parts: Segment[] = [];
  let offset = 0;
  for (const s of segments) {
    const len = s.end - s.start;
    const from = Math.max(first, offset);
    const to = Math.min(last + 1, offset + len);
    if (from < to) parts.push({ url: s.url, start: s.start + (from - offset), end: s.start + (to - offset) });
    offset += len;
  }
  let i = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let skip = 0;
  let remaining = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (!reader) {
          if (i >= parts.length) return controller.close();
          const p = parts[i++];
          const res = await fetchPublic(p.url, { headers: { Range: `bytes=${p.start}-${p.end - 1}` } }, fetchImpl);
          if (res.status !== 206 && res.status !== 200) return controller.error(new Error(`upstream returned ${res.status}`));
          const type = (res.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
          if (!type.startsWith('audio/') && type !== 'application/octet-stream') {
            await res.body?.cancel().catch(() => undefined);
            return controller.error(new Error(`upstream sent ${type || 'no content type'}, not audio`));
          }
          // A server that ignores Range sends the whole file; skip to the part needed, if it isn't too far in.
          skip = res.status === 200 ? p.start : 0;
          if (skip > STITCH_LIMITS.discardBytes) {
            await res.body?.cancel().catch(() => undefined);
            return controller.error(new Error('upstream ignores Range, and the part needed starts too far into the file'));
          }
          remaining = p.end - p.start;
          reader = res.body!.getReader();
        }
        const { done, value } = await reader.read();
        if (done) {
          reader = undefined;
          if (remaining > 0) return controller.error(new Error('upstream file ended early'));
          continue;
        }
        let chunk = value;
        if (skip) {
          const n = Math.min(skip, chunk.length);
          chunk = chunk.subarray(n);
          skip -= n;
        }
        if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
        remaining -= chunk.length;
        if (remaining === 0) {
          await reader.cancel().catch(() => undefined);
          reader = undefined;
        }
        if (chunk.length) return controller.enqueue(chunk);
      }
    },
    async cancel() {
      await reader?.cancel().catch(() => undefined);
    },
  });
}

/** Passes a stream through and calls `onEnd` once, with the bytes passed, when it finishes, fails or is cancelled. */
function metered(source: ReadableStream<Uint8Array>, onEnd: (bytes: number) => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let sent = 0;
  let ended = false;
  const end = () => {
    if (!ended) onEnd(sent);
    ended = true;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          end();
          return controller.close();
        }
        sent += value.length;
        controller.enqueue(value);
      } catch (e) {
        end();
        controller.error(e);
      }
    },
    async cancel(reason) {
      end();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

async function etagOf(segments: Segment[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(segments)));
  return `"${[...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('')}"`;
}

const extensionOf = (type: string) => (/mpeg|mp3/.test(type) ? 'mp3' : /mp4|m4a|aac/.test(type) ? 'm4a' : 'audio');

export function createGateway(opts: GatewayOptions): (req: Request, info?: RequestInfo) => Promise<Response> {
  const base = opts.base.replace(/\/+$/, '');
  const fetchImpl = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const WS = opts.WebSocket ?? WebSocket;
  const clock = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const ttl = (opts.cacheSeconds ?? 120) * 1000;
  const cache = new Map<string, { at: number; data: Promise<ShowData | undefined> }>();
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag' };
  const q = (filter: Filter) => queryRelays(opts.relays, filter, WS);

  async function load(creator: string, slug: string): Promise<ShowData | undefined> {
    const address = showAddress(creator, slug);
    const [shows, episodeEvents, placementEvents, binding] = await Promise.all([
      q({ kinds: [KIND.show], authors: [creator], '#d': [slug] }),
      q({ kinds: [54], authors: [creator], '#a': [address], limit: 1000 }),
      q({ kinds: [KIND.placement], authors: [creator], limit: 500 }),
      q({ kinds: [KIND.pqBinding], authors: [creator] }),
    ]);
    // Only Fairground accounts, and never anything the app would block outright.
    if (!membersFrom(binding).has(creator)) return undefined;
    const show = shows.map(parseShow).filter((s): s is Show => !!s).sort((a, b) => b.event.created_at - a.event.created_at)[0];
    if (!show || assess(show.event).block) return undefined;
    const episodes = currentEpisodes(episodeEvents.filter((e) => !assess(e).block), address);
    // Podcast apps require an accurate explicit flag.
    if (!show.explicit && [show.event, ...episodes.map((e) => e.event)].some((e) => { const v = assess(e); return !v.block && v.hide === 'sexual'; })) show.explicit = true;
    const placements = placementEvents.length ? placementEvents.map((await ads()).parsePlacement).filter((p): p is Placement => !!p) : [];
    const [acceptances, approvals, bindings] = placements.length
      ? await Promise.all([
        q({ ids: [...new Set(placements.map((p) => p.acceptanceId))] }),
        q({ kinds: [KIND.approval], '#e': placements.map((p) => p.event.id) }),
        q({ kinds: [KIND.pqBinding], authors: [...new Set(placements.map((p) => p.advertiser))] }),
      ])
      : [[], [], []];
    // The creator's binding too: a read plays only when its whole deal checks out (isLive).
    return { show, episodes, placements, acceptances, approvals, bindings: [...bindings, ...binding] };
  }

  function cached(creator: string, slug: string): Promise<ShowData | undefined> {
    const key = `${creator}:${slug}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.data;
    const data = load(creator, slug).catch(() => undefined);
    cache.set(key, { at: Date.now(), data });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return data;
  }

  const budget = opts.dailyStitchBytes ?? STITCH_LIMITS.dailyBytesPerCreator;
  const streamed = new Map<string, { day: number; bytes: number }>();
  /** Counts bytes against a creator key's daily budget; false, counting nothing, when they don't fit. */
  function spend(creator: string, bytes: number): boolean {
    const day = Math.floor(clock() / 86400);
    const used = streamed.get(creator)?.day === day ? streamed.get(creator)!.bytes : 0;
    if (used + bytes > budget) return false;
    streamed.set(creator, { day, bytes: used + bytes });
    if (streamed.size > 10_000) streamed.delete(streamed.keys().next().value!);
    return true;
  }
  /** Gives back bytes counted for a download that ended before streaming them all. */
  function refund(creator: string, bytes: number) {
    const entry = streamed.get(creator);
    if (entry?.day === Math.floor(clock() / 86400)) entry.bytes = Math.max(0, entry.bytes - bytes);
  }

  let health: { at: number; relays: Promise<{ relay: string; ok: boolean; ms: number }[]> } | undefined;

  const notFound = (what: string) => new Response(`${what} not found\n`, { status: 404, headers: { ...cors, 'Content-Type': 'text/plain' } });
  const ramp = opts.ramp && createRamp({ fetch: fetchImpl, ...opts.ramp });
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });

  const listSource = opts.blocklist && lawful().then((m) => m.createListSource({ fetch: fetchImpl, now: clock, ...opts.blocklist! }));
  /**
   * Whether an account, event or coordinate is taken down: in `blocked`, or listed to block or hide in the signed
   * blocklist. Undefined when a blocklist is configured, none is in force, and the gateway is set to refuse then.
   */
  async function takedowns(): Promise<((kind: 'account' | 'event' | 'coordinate', value: string) => boolean) | undefined> {
    const source = await listSource;
    const current = await source?.ready();
    if (source && !current) {
      source.unavailable();
      if (source.refusesWithoutList) return undefined;
    }
    return (kind, value) => {
      if (kind === 'account' && opts.blocked?.includes(value)) return true;
      const entry = current?.find(kind, value, ['block', 'hide']);
      if (entry) source!.acted(entry);
      return !!entry;
    };
  }
  const BLOCKLIST_DOWN = "this gateway can't check its blocklist right now";

  /** The Fairground member who signed this request, or an error response. */
  async function member(req: Request, body = ''): Promise<string | Response> {
    const auth = verifyAuthHeader(req.headers.get('Authorization'), req.url, req.method, body);
    if ('error' in auth) return reply({ error: auth.error }, 401);
    if (!membersFrom(await q({ kinds: [KIND.pqBinding], authors: [auth.pubkey] })).has(auth.pubkey)) return reply({ error: 'not a Fairground account' }, 403);
    const takenDown = await takedowns();
    if (!takenDown) return reply({ error: BLOCKLIST_DOWN }, 503);
    if (takenDown('account', auth.pubkey)) return reply({ error: "this account can't use this gateway" }, 403);
    return auth.pubkey;
  }

  /** The built-in wallet's services: buying and selling through Meld. Buying can be on without selling. */
  async function money(req: Request, path: string, info: RequestInfo): Promise<Response | undefined> {
    if (path === '/wallet/config' && req.method === 'GET') return reply({ ramp: !!ramp, ...(opts.ramp && ramp ? { provider: 'meld', environment: opts.ramp.environment, sell: ramp.canSell } : {}) });
    if (path === '/ramp/session' && req.method === 'POST') {
      if (!ramp) return reply({ error: 'buying and selling aren’t set up on this gateway yet' }, 503);
      const body = await req.text();
      const who = await member(req, body);
      if (who instanceof Response) return who;
      let p: { side?: string; walletAddress?: string; amount?: number; redirectURL?: string; asset?: string; countryCode?: string; subdivision?: string; receive?: number };
      try { p = JSON.parse(body || '{}'); } catch { return reply({ error: 'bad request' }, 400); }
      if (!p || typeof p !== 'object') return reply({ error: 'bad request' }, 400);
      if ((p.asset !== undefined && p.asset !== 'ALGO' && p.asset !== 'USDC') || !/^[A-Z]{2}$/.test(p.countryCode ?? '') || (p.subdivision !== undefined && !/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(p.subdivision)) || (p.side !== 'BUY' && p.side !== 'SELL') || !/^[A-Z2-7]{58}$/.test(p.walletAddress ?? '') || !/^(https:\/\/|http:\/\/localhost[:/])/.test(p.redirectURL ?? '')) return reply({ error: 'bad request' }, 400);
      let redirect: URL;
      try { redirect = new URL(p.redirectURL!); } catch { return reply({ error: 'bad return URL' }, 400); }
      const app = new URL(opts.appUrl);
      if (redirect.origin !== app.origin || redirect.pathname !== app.pathname) return reply({ error: 'return to this app only' }, 400);
      if (!info.ip || info.ip === '0.0.0.0') return reply({ error: 'the gateway could not determine your IP address' }, 503);
      if (typeof p.amount !== 'number' || !Number.isFinite(p.amount) || p.amount <= 0 || p.amount > 1_000_000) return reply({ error: 'enter a valid amount' }, 400);
      if (p.receive !== undefined && (p.side !== 'BUY' || typeof p.receive !== 'number' || !Number.isFinite(p.receive) || p.receive <= 0 || p.receive > 1e9)) return reply({ error: 'bad request' }, 400);
      if (p.side === 'SELL' && !ramp.canSell) return reply({ error: 'cashing out isn’t set up on this gateway yet' }, 503);
      const amount = p.amount;
      try {
        const session = await ramp.session({
          side: p.side, walletAddress: p.walletAddress!, customer: who, redirectURL: p.redirectURL!, userIp: info.ip,
          asset: p.side === 'BUY' ? 'ALGO' : 'USDC', amount, countryCode: p.countryCode!, subdivision: p.subdivision, receive: p.receive,
        });
        return reply(session);
      } catch (e) {
        return reply({ error: (e as Error).message }, 502);
      }
    }
    const order = /^\/ramp\/order\/([A-Za-z0-9_-]{6,128})$/.exec(path);
    if (order && req.method === 'GET') {
      if (!ramp) return reply({ error: 'buying and selling aren’t set up on this gateway yet' }, 503);
      const who = await member(req);
      if (who instanceof Response) return who;
      try {
        const o = await ramp.order(order[1]);
        if (o.customer !== who) return reply({ error: 'that order belongs to someone else' }, 403);
        if (o.side === 'SELL' && o.provider !== ramp.sellProvider) return reply({ error: 'cash-out supplier changed' }, 409);
        return reply({ order: o, problem: o.side === 'SELL' ? sellOrderProblem(o, who) ?? null : null });
      } catch (e) {
        return reply({ error: (e as Error).message }, 502);
      }
    }
    return undefined;
  }

  return async function handle(req: Request, info: RequestInfo = {}): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : url.pathname;
    if (path.startsWith('/wallet/') || path.startsWith('/ramp/')) {
      const allowed = opts.walletOrigins ?? [new URL(opts.appUrl).origin];
      const origin = req.headers.get('Origin');
      // Native/server clients can omit Origin; signed member authentication still applies.
      if (origin && !allowed.includes(origin)) return Response.json({ error: 'origin not allowed' }, { status: 403, headers: { 'Cache-Control': 'no-store', Vary: 'Origin' } });
      const response = req.method === 'OPTIONS'
        ? new Response(null, { status: 204, headers: { 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST' } })
        : (await money(req, path, info)) ?? notFound('page');
      response.headers.set('Access-Control-Allow-Origin', origin ?? allowed[0]);
      response.headers.set('Vary', 'Origin');
      response.headers.set('Cache-Control', 'no-store');
      return response;
    }
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Headers': 'Range, Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, HEAD, POST' } });
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed\n', { status: 405, headers: cors });
    if (path === '/health') {
      // Anyone can ask, so one answer serves everyone for half a minute.
      if (!health || Date.now() - health.at >= 30_000) {
        health = { at: Date.now(), relays: Promise.all(opts.relays.map(async (relay) => {
          const started = Date.now();
          const found = await queryRelays([relay], { kinds: [KIND.pqBinding], limit: 1 }, WS, 3000);
          return { relay, ok: found.length > 0, ms: Date.now() - started };
        })) };
      }
      const relays = await health.relays;
      const blocklist = listSource && { blocklist: (await (await listSource).ready())?.list.version ?? null };
      return Response.json({ gateway: 'fairground', relays, ...blocklist }, { status: relays.some((r) => r.ok) ? 200 : 503, headers: { ...cors, 'Cache-Control': 'no-store' } });
    }
    const route = /^\/podcast\/(npub1[02-9ac-hj-np-z]+)\/([A-Za-z0-9_-]{1,64})(?:\.xml|\/([^/]{1,200})\.(mp3|m4a|audio))$/.exec(path);
    if (!route) return notFound('page');
    let creator: string;
    try {
      const decoded = decode(route[1]);
      if (decoded.type !== 'npub') return notFound('show');
      creator = decoded.data;
    } catch {
      return notFound('show');
    }
    const slug = route[2];
    const takenDown = await takedowns();
    if (!takenDown) return new Response(`${BLOCKLIST_DOWN}\n`, { status: 503, headers: { ...cors, 'Content-Type': 'text/plain', 'Retry-After': '60' } });
    if (takenDown('account', creator)) return notFound('show');
    const data = await cached(creator, slug);
    if (!data || takenDown('event', data.show.event.id) || takenDown('coordinate', data.show.address)) return notFound('show');
    const episodes = data.episodes.filter((e) => !takenDown('event', e.event.id) && !takenDown('coordinate', `54:${creator}:${e.guid}`));
    const origin = `${url.protocol}//${url.host}`;
    const showPath = `${origin}${base}/podcast/${npubEncode(creator)}/${slug}`;

    if (!route[3]) {
      const xml = renderRss(data.show, episodes, {
        feedUrl: `${showPath}.xml`,
        enclosureUrl: (e) => `${showPath}/${encodeURIComponent(e.guid)}.${extensionOf(e.audio.type)}`,
        pageUrl: (e) => (e ? `${opts.appUrl}#/media/${e.event.id}` : `${opts.appUrl}#/show/${npubEncode(creator)}/${slug}`),
        generatedAt: clock(),
      });
      return new Response(req.method === 'HEAD' ? null : xml, {
        headers: { ...cors, 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...opts.feedHeaders },
      });
    }

    let guid: string;
    try {
      guid = decodeURIComponent(route[3]);
    } catch {
      return notFound('episode');
    }
    const episode = episodes.find((e) => e.guid === guid);
    if (!episode) return notFound('episode');
    // A taken-down advertiser's reads aren't stitched in, nor a taken-down placement.
    const placements = data.placements.filter((p) => !takenDown('account', p.advertiser) && !takenDown('event', p.event.id));
    const breaks = !placements.length ? [] : (await ads()).breaksFor(
      { creator, kind: 'audio', show: data.show.address, duration: episode.audio.duration, marks: episode.breaks ?? [] },
      placements,
      { now: clock(), acceptances: data.acceptances, approvals: data.approvals, pqKeyOf: (await pq()).keyLookup(data.bindings) },
    );
    const segments = stitchPlan(episode, breaks);
    const plain = (cache = 'public, max-age=300') => new Response(null, { status: 302, headers: { ...cors, Location: episode.audio.url, 'Cache-Control': cache } });
    if (!segments) return plain();
    const size = segments.reduce((n, s) => n + s.end - s.start, 0);
    const etag = await etagOf(segments);
    const headers: Record<string, string> = {
      ...cors,
      'Content-Type': 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Cache-Control': 'private, max-age=0',
      'X-Fairground-Ads': String(breaks.reduce((n, b) => n + b.ads.length, 0)),
    };
    const ifRange = req.headers.get('If-Range');
    const range = ifRange && ifRange !== etag ? undefined : parseRange(req.headers.get('Range'), size);
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    const [first, last] = range ?? [0, size - 1];
    const status = range ? 206 : 200;
    if (range) headers['Content-Range'] = `bytes ${first}-${last}/${size}`;
    headers['Content-Length'] = String(last - first + 1);
    if (req.method === 'HEAD') return new Response(null, { status, headers });
    // The whole range is counted up front, so downloads at once can't overrun the budget; what a download that stops
    // early didn't stream is given back, so requests that hang up at once can't use the budget up.
    const length = last - first + 1;
    if (!spend(creator, length)) return plain('no-store');
    return new Response(metered(streamSegments(segments, first, last, fetchImpl), (sent) => refund(creator, length - sent)), { status, headers });
  };
}
