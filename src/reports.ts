/**
 * Private reports. A report goes to the moderators' key as a private message (NIP-17: sealed and gift-wrapped, as the
 * app's messages are), so relays see neither who reported nor what, and a report of child sexual abuse or of intimate
 * images shared without consent never becomes a public event that points people to the material. The moderators'
 * inbox (tools/report-inbox.ts) keeps each report as a ticket due 48 hours after it arrived.
 *
 * Off unless the app is built with the moderators' key (VITE_REPORT_INBOX); without it, reports stay public NIP-56
 * events, as before.
 */
import { decode, npubEncode } from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { getEventHash, getPublicKey, type Event } from 'nostr-tools/pure';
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

/** The report as text, for reading it in any app that shows NIP-17 messages. */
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

/** A report gift-wrapped for the moderators, exactly as the app sends it through dm.ts. */
export const wrapReport = (report: PrivateReport, reporterKey: Uint8Array, inbox: string, at = now()): Event =>
  nip59.wrapEvent(messageRumor(inbox, reportText(report), report, at), reporterKey, inbox);

export interface ReceivedReport {
  /** The rumor's hash: the same report fetched twice has the same id. */
  id: string;
  from: string;
  /** When the reporter sent it, by their clock. */
  at: number;
  report: PrivateReport;
}

/** Opens a gift wrap with the moderators' key: the report inside, or undefined when it holds none for this key. */
export function openReport(wrap: Event, inboxSecret: Uint8Array): ReceivedReport | undefined {
  try {
    // Checks the seal's signature and that the rumor is the sealer's own.
    const rumor = nip59.unwrapEvent(wrap, inboxSecret);
    if (rumor.kind !== 14 || rumor.tags.find((t) => t[0] === 'p')?.[1] !== getPublicKey(inboxSecret) || !Number.isSafeInteger(rumor.created_at)) return undefined;
    const report = parseReport(JSON.parse(rumor.tags.find((t) => t[0] === 'fairground')?.[1] ?? 'null'));
    return report && { id: getEventHash(rumor), from: rumor.pubkey, at: rumor.created_at, report };
  } catch {
    return undefined;
  }
}

/** Hours from a report's arrival to its ticket's due time. */
export const TICKET_HOURS = 48;

export interface Ticket {
  id: string;
  from: string;
  reason: PrivateReason;
  target: ReportTarget;
  note?: string;
  /** The earlier of when the inbox first saw the report and when the reporter sent it. */
  receivedAt: number;
  dueAt: number;
  status: 'open' | 'closed';
  closedAt?: number;
}

/** Adds a ticket, due `TICKET_HOURS` after arrival, for each report that has none yet. */
export function addTickets(tickets: Ticket[], received: ReceivedReport[], seenAt: number): Ticket[] {
  const known = new Set(tickets.map((t) => t.id));
  const added: Ticket[] = [];
  for (const r of received) {
    if (known.has(r.id)) continue;
    known.add(r.id);
    const receivedAt = Math.max(0, Math.min(seenAt, r.at));
    added.push({
      id: r.id, from: r.from, reason: r.report.reason, target: r.report.target, ...(r.report.note ? { note: r.report.note } : {}),
      receivedAt, dueAt: receivedAt + TICKET_HOURS * 3600, status: 'open',
    });
  }
  return [...tickets, ...added];
}
