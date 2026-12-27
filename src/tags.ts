import type { Event } from 'nostr-tools/pure';

export const tag = (ev: Pick<Event, 'tags'>, name: string): string[] | undefined => ev.tags.find((t) => t[0] === name);

export const tagValue = (ev: Pick<Event, 'tags'>, name: string): string | undefined => tag(ev, name)?.[1];

/** The id in an `e` tag carrying the given NIP-10-style marker. */
export const markedEvent = (ev: Pick<Event, 'tags'>, marker: string): string | undefined =>
  ev.tags.find((t) => t[0] === 'e' && t[3] === marker)?.[1];

export const now = (): number => Math.floor(Date.now() / 1000);

/** C0 and C1 controls (but tab and newline) and bidirectional overrides, which can rewrite a terminal or a log viewer. */
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** Text with control characters replaced by `?`, safe to print to a terminal; `oneLine` also turns newlines into spaces. */
export const printable = (s: string, oneLine = false): string => {
  const safe = s.replace(CONTROL_CHARS, '?');
  return oneLine ? safe.replace(/[\n\t]/g, ' ') : safe;
};

/**
 * An https: URL that parses, with a host: the only kind of media, link or recording URL Fairground uses; a tag from a
 * relay may hold anything. Parsed with new URL rather than URL.canParse, which the iOS 15 and 16 web views the app
 * supports lack.
 */
export const isHttpsUrl = (v: unknown): v is string => {
  if (typeof v !== 'string' || !v.startsWith('https://')) return false;
  try {
    return new URL(v).host !== '';
  } catch {
    return false;
  }
};

/** Oldest first, then by id, so every client picks the same event from a tie. */
export const byTime = (a: Event, b: Event): number => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
