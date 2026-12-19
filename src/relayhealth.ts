/**
 * Relays are run by other people and sometimes refuse connections (a 503 during maintenance, a full server, an outage).
 * A relay that fails to connect rests for a while: the app stops opening sockets to it, so one refusing relay costs one
 * failed handshake instead of one per query, and reads and posts carry on through the others. Rests double from one
 * minute up to thirty and end at the first successful connection. A resting relay is still tried when every relay is
 * resting, so the app never goes quiet on its own.
 */
import { normalizeURL } from 'nostr-tools/utils';

const MINUTE = 60_000;
const MAX_REST = 30 * MINUTE;

export interface RelayRest {
  failures: number;
  /** Milliseconds since the epoch when the relay is tried again. */
  until: number;
}

export class RelayHealth {
  private rests = new Map<string, RelayRest>();
  private now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  failed(url: string): void {
    const key = normalizeURL(url);
    const failures = (this.rests.get(key)?.failures ?? 0) + 1;
    this.rests.set(key, { failures, until: this.now() + Math.min(MAX_REST, MINUTE * 2 ** (failures - 1)) });
  }

  succeeded(url: string): void {
    this.rests.delete(normalizeURL(url));
  }

  /** The rest a relay is on now, if any. */
  resting(url: string): RelayRest | undefined {
    const rest = this.rests.get(normalizeURL(url));
    return rest && this.now() < rest.until ? rest : undefined;
  }

  /** Whether to open a connection to `url`, given the relays the reader has configured. */
  allow(url: string, configured: string[]): boolean {
    return !this.resting(url) || configured.every((r) => this.resting(r));
  }
}

/**
 * Relays a `?relay=` link points the app at. A release build takes only relays on this machine (local testing), so a
 * link can't quietly move someone's reads, posts and sign-in to another relay; development builds take any.
 */
export function linkedRelays(search: string, anyHost: boolean): string[] {
  return new URLSearchParams(search).getAll('relay').filter((r) => {
    try {
      const { protocol, hostname } = new URL(r);
      return (protocol === 'ws:' || protocol === 'wss:') && (anyHost || ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
    } catch {
      return false;
    }
  });
}
