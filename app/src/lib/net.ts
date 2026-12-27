/**
 * The relay connection. It also remembers which relay delivered each post first, so donations reach the relays that
 * actually served the reader (see commons.ts).
 */
import type { Filter } from 'nostr-tools/filter';
import { SimplePool } from 'nostr-tools/pool';
import type { Event, EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import { DEFAULT_RELAYS } from '@core/defaults.ts';
import { normalizeRelayUrl } from '@core/memos.ts';
import { periodOf } from '@core/support.ts';
import { linkedRelays, RelayHealth } from '@core/relayhealth.ts';
import { load, markUsed, save } from './storage.ts';
import { LOCAL_PILOT } from './pilot.ts';

/** Relays that refuse a connection rest for a while instead of being retried on every query (relayhealth.ts). */
export const relayHealth = new RelayHealth();

export const pool = new SimplePool();
pool.onRelayConnectionFailure = (url) => relayHealth.failed(url);
pool.onRelayConnectionSuccess = (url) => relayHealth.succeeded(url);
pool.allowConnectingToRelay = (url) => relayHealth.allow(url, relays());

/** `?relay=ws://localhost:7777` (repeatable) points the app at other relays, e.g. the dev relay (local ones only in a release build). */
const override = linkedRelays(location.search, import.meta.env.DEV);

export function relays(): string[] {
  if (LOCAL_PILOT) return [import.meta.env.VITE_LOCAL_RELAY];
  return override.length ? override : load<string[]>('relays', DEFAULT_RELAYS);
}

export function setRelays(urls: string[]): void {
  save('relays', [...new Set(urls.map(normalizeRelayUrl))]);
}

/** Test builds (VITE_READONLY=1) read real relays without writing anything to them. */
const READ_ONLY = import.meta.env.VITE_READONLY === '1';

export async function publish(ev: Event): Promise<number> {
  markUsed();
  if (READ_ONLY) return relays().length;
  const results = await Promise.allSettled(pool.publish(relays(), ev));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  if (!ok) throw new Error('No relay accepted it. Check your connection and try again.');
  return ok;
}

export const query = (filter: Filter, maxWait = 4000): Promise<Event[]> => pool.querySync(relays(), filter, { maxWait });

export function subscribe(
  filter: Filter,
  onevent: (ev: Event) => void,
  oneose?: () => void,
  opts: { relays?: string[]; onauth?: (evt: EventTemplate) => Promise<VerifiedEvent> } = {},
): () => void {
  const sub = pool.subscribeMany(opts.relays ?? relays(), filter, { onevent, oneose, onauth: opts.onauth });
  return () => sub.close();
}

export async function publishTo(targets: string[], ev: Event): Promise<number> {
  markUsed();
  if (LOCAL_PILOT) targets = relays();
  if (READ_ONLY) return targets.length;
  const results = await Promise.allSettled(pool.publish(targets, ev));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  if (!ok) throw new Error('No relay accepted it. Check your connection and try again.');
  return ok;
}

/**
 * Publishes to these relays only, on connections of its own that never sign in (NIP-42) and close afterwards, so the
 * relay can't tie the event to an account this app signed in as. It still sees the connection's IP address.
 */
export async function publishSignedOut(targets: string[], ev: Event): Promise<number> {
  markUsed();
  if (READ_ONLY) return targets.length;
  const own = new SimplePool();
  try {
    const results = await Promise.allSettled(own.publish(targets, ev));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    if (!ok) throw new Error('No relay accepted it. Check your connection and try again.');
    return ok;
  } finally {
    own.destroy();
  }
}

const firstRelay = new Map<string, string>();
const credited = new Set<string>();

/** Subscribes on each relay separately, so every event is attributed to the relay that delivered it first. */
export function subscribeAttributed(filter: Filter, onevent: (ev: Event) => void, oneose?: () => void): () => void {
  let pending = relays().length;
  const subs = relays().map((url) => pool.subscribeMany([url], filter, {
    onevent(ev) {
      if (!firstRelay.has(ev.id)) firstRelay.set(ev.id, normalizeRelayUrl(url));
      onevent(ev);
    },
    oneose() {
      if (--pending === 0) oneose?.();
    },
  }));
  return () => subs.forEach((s) => s.close());
}

type Credits = Record<string, Record<string, number>>;

/** Called when the reader actually saw a post: credits the relay that delivered it first, once. */
export function markSeen(eventId: string): void {
  const relay = firstRelay.get(eventId);
  if (!relay || credited.has(eventId)) return;
  credited.add(eventId);
  const credits = load<Credits>('credits', {});
  const month = periodOf(Math.floor(Date.now() / 1000));
  credits[month] = { ...credits[month], [relay]: (credits[month]?.[relay] ?? 0) + 1 };
  save('credits', credits);
}

/** Relay credits for the current and previous month, which donations are weighted by. */
export function recentCredits(): Map<string, number> {
  const credits = load<Credits>('credits', {});
  const months = Object.keys(credits).sort().slice(-2);
  const total = new Map<string, number>();
  for (const m of months) for (const [relay, n] of Object.entries(credits[m])) total.set(relay, (total.get(relay) ?? 0) + n);
  return total;
}
