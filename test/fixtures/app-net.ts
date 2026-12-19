/**
 * A relay in memory, standing in for `app/src/lib/net.ts` in tests of app modules. Like a relay, it keeps the newest
 * replaceable event per author, kind and `d` tag; on a tie the later one wins, so tests don't depend on event ids.
 */
import type { Filter } from 'nostr-tools/filter';
import type { Event } from 'nostr-tools/pure';

export const relay = { events: [] as Event[], published: [] as Event[], queries: 0 };

const slot = (e: Event) => `${e.kind}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`;

export async function publish(ev: Event): Promise<number> {
  relay.published.push(ev);
  const old = relay.events.findIndex((e) => slot(e) === slot(ev));
  if (old < 0) relay.events.push(ev);
  else if (ev.created_at >= relay.events[old].created_at) relay.events[old] = ev;
  return 1;
}

export async function query(filter: Filter): Promise<Event[]> {
  relay.queries++;
  await new Promise((resolve) => setImmediate(resolve));
  return relay.events.filter((e) => (!filter.kinds || filter.kinds.includes(e.kind)) && (!filter.authors || filter.authors.includes(e.pubkey)));
}
