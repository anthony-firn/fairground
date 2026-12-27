/**
 * The app's side of safety: the reader's safety settings, accounts blocked for posting sexual content involving
 * minors, and reports. Which accounts appear at all is decided by membership (members.ts).
 */
import { finalizeEvent, type Event } from 'nostr-tools/pure';
import { reportTemplate, type ReportReason } from '@core/commerce.ts';
import { detectLanguage } from '@core/language.ts';
import { inboxKem, inboxKey, PRIVATE_ONLY, REPORT_LIMITS, reportRelays, reportRoute, type PrivateReason, type PrivateReport, type ReportInbox } from '@core/reports.ts';
import { assess } from '@core/safety.ts';
import { readerLangs } from './language.ts';
import type { Account } from './account.ts';
import type { Message } from './dm.ts';
import { getProfile } from './hooks.ts';
import { publish, publishSignedOut } from './net.ts';
import { load, save } from './storage.ts';

/**
 * The moderators' keys and relays, set when the app is built (VITE_REPORT_INBOX, VITE_REPORT_INBOX_KEM and
 * VITE_REPORT_RELAYS, src/reports.ts). Off by default: without all three, reports are public NIP-56 events only, as before.
 */
const INBOX_KEY = inboxKey(import.meta.env.VITE_REPORT_INBOX);
const INBOX_KEM = inboxKem(import.meta.env.VITE_REPORT_INBOX_KEM);
const INBOX_RELAYS = reportRelays(import.meta.env.VITE_REPORT_RELAYS);
const INBOX: ReportInbox | undefined = INBOX_KEY && INBOX_KEM && INBOX_RELAYS.length ? { pubkey: INBOX_KEY, kem: INBOX_KEM } : undefined;
export const privateReports = !!INBOX;

export interface SafetySettings {
  showSensitive: boolean;
  showOffensive: boolean;
  allLanguages: boolean;
}

export const safetySettings = (): SafetySettings => ({
  showSensitive: load('showSensitive', false),
  showOffensive: load('showOffensive', false),
  allLanguages: load('allLanguages', false),
});

const blocked = new Set(load<string[]>('blocked', []));

export const isBlocked = (pubkey: string): boolean => blocked.has(pubkey);

function block(pubkey: string) {
  if (blocked.has(pubkey)) return;
  blocked.add(pubkey);
  save('blocked', [...blocked].slice(-2000));
}

/**
 * Whether a post may be shown at all. Sexual content involving minors blocks its author for good, whatever the
 * settings. `following` relaxes the bot rule for accounts the reader chose to follow.
 */
export function allowed(ev: Event, settings: SafetySettings, following = false): boolean {
  if (blocked.has(ev.pubkey)) return false;
  const verdict = assess(ev, getProfile(ev.pubkey));
  if (verdict.block) {
    block(ev.pubkey);
    return false;
  }
  if (verdict.hide === 'sexual' && !settings.showSensitive) return false;
  if (verdict.hide === 'hate' && !settings.showOffensive) return false;
  if (verdict.hide === 'spam' || verdict.hide === 'junk') return false;
  if (verdict.hide === 'bot' && !following) return false;
  if (!settings.allLanguages && !following) {
    const lang = detectLanguage(ev.content);
    if (lang && !readerLangs().has(lang)) return false;
  }
  return true;
}

export function hideAccount(pubkey: string): void {
  const muted = new Set(load<string[]>('muted', []));
  muted.add(pubkey);
  save('muted', [...muted]);
}

/**
 * Sends a report to the moderators privately, to their relays only, on a connection that never signs in; the reporter
 * keeps no copy. Throws when no relay took it.
 */
async function sendPrivately(account: Account, report: PrivateReport) {
  // Loaded on first use, so builds with private reports off don't carry the post-quantum code.
  const { wrapReport } = await import('@core/reportwrap.ts');
  await publishSignedOut(INBOX_RELAYS, wrapReport(report, account.nostrKey, INBOX!));
}

/**
 * Hides the account here and reports the post. With private reports on, the moderators get it privately, and child
 * abuse and intimate-image reports go nowhere else; other reasons are also published as NIP-56 reports, so other
 * readers' clients can weigh them, as they always are with private reports off.
 */
export async function report(account: Account, target: Event, reason: PrivateReason): Promise<void> {
  hideAccount(target.pubkey);
  if (reason === 'illegal' || PRIVATE_ONLY.has(reason)) block(target.pubkey);
  const route = reportRoute(reason, privateReports);
  if (route.private) await sendPrivately(account, { type: 'fairground/report', reason, target: { pubkey: target.pubkey, event: { id: target.id, kind: target.kind } } });
  if (route.public) await publish(finalizeEvent(reportTemplate(target, reason as ReportReason), account.nostrKey)).catch(() => undefined);
}

/** How many of an account's latest messages a conversation report includes. */
export const REPORT_MESSAGES = 5;

/** Reports a conversation to the moderators with the account's latest messages in it, and hides the account. Private reports only. */
export async function reportMessages(account: Account, pubkey: string, messages: Message[], reason: PrivateReason): Promise<void> {
  if (!INBOX) return;
  hideAccount(pubkey);
  if (reason === 'illegal' || PRIVATE_ONLY.has(reason)) block(pubkey);
  const theirs = messages.filter((m) => m.from === pubkey).slice(-REPORT_MESSAGES).map((m) => ({ text: m.text.slice(0, REPORT_LIMITS.messageChars), at: m.at }));
  await sendPrivately(account, { type: 'fairground/report', reason, target: { pubkey, messages: theirs } });
}
