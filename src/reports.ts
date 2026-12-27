/**
 * Private reports. A report goes to the moderators' key as a private message, sealed and gift-wrapped as NIP-17 and
 * NIP-59 do, with the gift wrap's encryption made post-quantum (reportwrap.ts, which the app loads only when it sends a
 * report). Relays can't read a report or see who signed it, and a report of child sexual abuse or of intimate images
 * shared without consent never becomes a public event that points people to the material. A relay that takes a report
 * does see the connection it came on: its IP address, and the account, if that connection had signed in, which is why
 * the app sends reports on a connection of their own that never signs in. The moderators' inbox
 * (tools/report-inbox.ts) keeps each report as a ticket due 48 hours after it was sent.
 *
 * Off unless the app is built with the moderators' key, their post-quantum key and their relays (VITE_REPORT_INBOX,
 * VITE_REPORT_INBOX_KEM, VITE_REPORT_RELAYS); without them, reports stay public NIP-56 events, as before.
 */
import { base64 } from '@scure/base';
import { decode, npubEncode } from 'nostr-tools/nip19';
import { now } from './tags.ts';

export const REPORT_REASONS = ['csam', 'ncii', 'illegal', 'spam', 'impersonation', 'nudity', 'profanity', 'malware', 'other'] as const;
export type PrivateReason = (typeof REPORT_REASONS)[number];

/** Reasons that are only ever sent privately, never published as public reports. */
export const PRIVATE_ONLY: ReadonlySet<PrivateReason> = new Set(['csam', 'ncii']);

/**
 * Where a report goes: to the moderators privately when the app has their key, and as a public NIP-56 report unless
 * its reason is private-only. Without the key, private-only reasons go nowhere, so the app doesn't offer them.
 */
export const reportRoute = (reason: PrivateReason, inbox: boolean): { private: boolean; public: boolean } =>
  ({ private: inbox, public: !PRIVATE_ONLY.has(reason) });

export interface ReportTarget {
  /** The account reported. */
  pubkey: string;
  /** The event reported (a post, a listing, an episode), when there is one. */
  event?: { id: string; kind: number };
  /** Private messages have no public copy, so the reporter sends the ones reported. */
  messages?: { text: string; at: number }[];
}

export interface PrivateReport {
  type: 'fairground/report';
  reason: PrivateReason;
  target: ReportTarget;
  note?: string;
}

export const REPORT_LIMITS = { messages: 10, messageChars: 5000, noteChars: 2000 };

const HEX64 = /^[0-9a-f]{64}$/;

const REASON_TEXT: Record<PrivateReason, string> = {
  csam: 'child sexual abuse',
  ncii: 'intimate images shared without consent',
  illegal: 'other illegal content',
  spam: 'spam or scam',
  impersonation: 'impersonation',
  nudity: 'sexual content',
  profanity: 'hate or harassment',
  malware: 'malware',
  other: 'something else',
};

/** The moderators' public key from a build setting (hex or npub), or undefined when it is unset or malformed. */
export function inboxKey(raw: string | undefined): string | undefined {
  const v = raw?.trim() ?? '';
  if (HEX64.test(v)) return v;
  try {
    const decoded = decode(v);
    return decoded.type === 'npub' ? decoded.data : undefined;
  } catch {
    return undefined;
  }
}

/** A well-formed report, copied without anything else the sender added, or undefined. */
export function parseReport(data: unknown): PrivateReport | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const r = data as Record<string, unknown>;
  const t = r.target as Record<string, unknown> | null | undefined;
  if (r.type !== 'fairground/report' || !REPORT_REASONS.includes(r.reason as PrivateReason) || !t || typeof t !== 'object') return undefined;
  if (typeof t.pubkey !== 'string' || !HEX64.test(t.pubkey)) return undefined;
  const ev = t.event as Record<string, unknown> | null | undefined;
  if (ev !== undefined && (!ev || typeof ev.id !== 'string' || !HEX64.test(ev.id) || !Number.isSafeInteger(ev.kind))) return undefined;
  const messages = t.messages as { text?: unknown; at?: unknown }[] | undefined;
  if (messages !== undefined && (!Array.isArray(messages) || messages.length > REPORT_LIMITS.messages
    || !messages.every((m) => m && typeof m.text === 'string' && m.text.length <= REPORT_LIMITS.messageChars && Number.isSafeInteger(m.at)))) return undefined;
  if (r.note !== undefined && (typeof r.note !== 'string' || r.note.length > REPORT_LIMITS.noteChars)) return undefined;
  const target: ReportTarget = { pubkey: t.pubkey };
  if (ev) target.event = { id: ev.id as string, kind: ev.kind as number };
  if (messages) target.messages = messages.map((m) => ({ text: m.text as string, at: m.at as number }));
  return { type: 'fairground/report', reason: r.reason as PrivateReason, target, ...(r.note ? { note: r.note as string } : {}) };
}

/** The report as text: the rumor's readable content. */
export function reportText(r: PrivateReport): string {
  const { event, messages } = r.target;
  const what = event ? `Event ${event.id} (kind ${event.kind})` : messages ? `${messages.length} private messages` : 'Account';
  return [`Report: ${REASON_TEXT[r.reason]}`, `${what} from ${npubEncode(r.target.pubkey)}`, ...(messages ?? []).map((m) => `> ${m.text}`), r.note ?? '']
    .filter(Boolean)
    .join('\n');
}

/** A private message's rumor (NIP-17 kind 14), as app/src/lib/dm.ts sends it: readable text, data in a `fairground` tag. */
export function messageRumor(to: string, text: string, data?: unknown, created_at = now()) {
  const tags = [['p', to]];
  if (data !== undefined) tags.push(['fairground', JSON.stringify(data)]);
  return { kind: 14, content: text, tags, created_at };
}

/** Sizes in bytes of an X-Wing public key, ciphertext and secret key (a seed). */
export const KEM_SIZES = { publicKey: 1216, cipherText: 1120, secretKey: 32 } as const;

/** Where reports go, pinned in the app when it is built. */
export interface ReportInbox {
  /** The moderators' Nostr public key (hex). */
  pubkey: string;
  /** Their X-Wing public key. */
  kem: Uint8Array;
}

/** The moderators' keys, which only their inbox tool holds. */
export interface InboxKeys {
  /** The Nostr secret key. */
  secret: Uint8Array;
  /** The X-Wing secret key: a 32-byte seed. */
  kemSecret: Uint8Array;
}

/** The moderators' X-Wing public key from a build setting (base64), or undefined when it is unset or malformed. */
export function inboxKem(raw: string | undefined): Uint8Array | undefined {
  try {
    const key = base64.decode(raw?.trim() ?? '');
    return key.length === KEM_SIZES.publicKey ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The moderators' relays from a build setting (separated by commas or spaces): wss: URLs, or ws: on this machine; at most 8. */
export function reportRelays(raw: string | undefined): string[] {
  const ok = (u: string) => {
    try {
      const url = new URL(u);
      return url.protocol === 'wss:' || (url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    } catch {
      return false;
    }
  };
  return [...new Set((raw ?? '').split(/[\s,]+/).filter(ok))].slice(0, 8);
}

export interface ReceivedReport {
  /** The rumor's hash: the same report fetched twice has the same id. */
  id: string;
  from: string;
  /** When the reporter sent it, by their clock, which anyone can set: see `addTickets`. */
  at: number;
  report: PrivateReport;
}

/** Hours from a report's arrival to its ticket's due time. */
export const TICKET_HOURS = 48;
/** How far before the inbox saw it a report may say it was sent: the three days a pull looks back. */
export const REPORT_SKEW = 3 * 86_400;
/** Open tickets one reporter can have; reports past that are currently dropped. */
export const OPEN_PER_REPORTER = 10;

export interface Ticket {
  id: string;
  from: string;
  reason: PrivateReason;
  target: ReportTarget;
  note?: string;
  /**
   * When the reporter sent it, kept within the three days before the inbox first saw it (`REPORT_SKEW`), so a report
   * can't date itself into the past to look overdue.
   */
  receivedAt: number;
  dueAt: number;
  status: 'open' | 'closed';
  closedAt?: number;
  /** False when the reporter has no Fairground key binding: the report came from outside the app. */
  member?: boolean;
}

/**
 * Adds a ticket, due `TICKET_HOURS` after arrival, for each report that has none yet, up to `OPEN_PER_REPORTER` open
 * tickets per reporter. The rest are skipped; the inbox tool looks back only three days, so today they are dropped.
 * `members` are the reporters with a Fairground key binding; when given, every new ticket says whether its reporter is
 * one.
 */
export function addTickets(tickets: Ticket[], received: ReceivedReport[], seenAt: number, members?: ReadonlySet<string>): Ticket[] {
  const known = new Set(tickets.map((t) => t.id));
  const open = new Map<string, number>();
  for (const t of tickets) if (t.status === 'open') open.set(t.from, (open.get(t.from) ?? 0) + 1);
  const added: Ticket[] = [];
  for (const r of [...received].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))) {
    if (known.has(r.id) || (open.get(r.from) ?? 0) >= OPEN_PER_REPORTER) continue;
    known.add(r.id);
    open.set(r.from, (open.get(r.from) ?? 0) + 1);
    const receivedAt = Math.min(seenAt, Math.max(seenAt - REPORT_SKEW, r.at));
    added.push({
      id: r.id, from: r.from, reason: r.report.reason, target: r.report.target, ...(r.report.note ? { note: r.report.note } : {}),
      receivedAt, dueAt: receivedAt + TICKET_HOURS * 3600, status: 'open', ...(members ? { member: members.has(r.from) } : {}),
    });
  }
  return [...tickets, ...added];
}
