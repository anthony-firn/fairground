/**
 * The moderators' report inbox. Reads the reports the app gift-wraps to the moderators' key (src/reports.ts) from
 * relays, and keeps each as a ticket due 48 hours after it arrived, in a local file only its owner can read. Reports of
 * child sexual abuse and of intimate images shared without consent arrive only here: they are never public.
 *
 *   node tools/report-inbox.ts keygen <key-file>             # once: prints the public key to build the app with (VITE_REPORT_INBOX)
 *   node tools/report-inbox.ts pull <tickets.json> --key <key-file> [--relay wss://...]...   # or FAIRGROUND_REPORT_KEY="$(cat <key-file>)"
 *   node tools/report-inbox.ts close <tickets.json> <ticket id>
 *
 * The app delivers reports to the relays in the key's NIP-17 relay list (kind 10050), else to the reporter's relays.
 * `pull` reads the given relays, or the default ones plus that list. The printed summary names the reason and what was
 * reported, never its text; the ticket file holds the full reports, so keep it as private as the key. The moderators
 * can also read and answer reports in any app that reads NIP-17 messages, signed in with the key.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { npubEncode } from 'nostr-tools/nip19';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { DEFAULT_RELAYS } from '../src/defaults.ts';
import { addTickets, openReport, type ReceivedReport, type Ticket } from '../src/reports.ts';
import { now } from '../src/tags.ts';

// Node's built-in WebSocket recurses endlessly in nostr-tools' error handling when a relay is unreachable.
useWebSocketImplementation(WebSocket);

interface TicketFile {
  /** When the last pull started. */
  pulledAt?: number;
  tickets: Ticket[];
}

/** Gift wraps are dated up to two days early (NIP-59), so each pull looks back three days past the last one. */
const LOOKBACK = 3 * 86_400;

function readKey(args: string[], env: Record<string, string | undefined>): Uint8Array {
  const at = args.indexOf('--key');
  const raw = at >= 0 ? readFileSync(args[at + 1], 'utf8') : env.FAIRGROUND_REPORT_KEY;
  if (!raw) throw new Error('give the inbox key with --key <key-file> or FAIRGROUND_REPORT_KEY');
  let key: { nostrKey?: string };
  try {
    key = JSON.parse(raw);
  } catch {
    throw new Error('the inbox key is not JSON');
  }
  if (!/^[0-9a-f]{64}$/.test(key.nostrKey ?? '')) throw new Error('the inbox key needs nostrKey');
  return hexToBytes(key.nostrKey!);
}

const readTickets = (path: string): TicketFile => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { tickets: [] });

function writeTickets(path: string, file: TicketFile) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(file, null, 1)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Every event matching the filter on these relays, signing in (NIP-42) with the inbox key where a relay asks. */
function fetchAll(pool: SimplePool, relays: string[], filter: Parameters<SimplePool['subscribeEose']>[1], secret: Uint8Array): Promise<Event[]> {
  const found = new Map<string, Event>();
  return new Promise((resolve) => {
    pool.subscribeEose(relays, filter, {
      maxWait: 8000,
      onevent: (ev) => found.set(ev.id, ev),
      onauth: async (template) => finalizeEvent(template, secret),
      onclose: () => resolve([...found.values()]),
    });
  });
}

/** Adds a ticket for each new report on the relays, and returns the tickets that are still open, soonest due first. */
export async function pull(path: string, secret: Uint8Array, relays: string[], at = now()): Promise<Ticket[]> {
  const file = readTickets(path);
  const inbox = getPublicKey(secret);
  const pool = new SimplePool();
  try {
    let targets = relays;
    if (!targets.length) {
      const lists = await fetchAll(pool, DEFAULT_RELAYS, { kinds: [10050], authors: [inbox] }, secret);
      const latest = lists.sort((a, b) => b.created_at - a.created_at)[0];
      const listed = latest?.tags.filter((t) => t[0] === 'relay' && /^wss:\/\//.test(t[1] ?? '')).map((t) => t[1]) ?? [];
      targets = [...new Set([...DEFAULT_RELAYS, ...listed.slice(0, 8)])];
    }
    const since = file.pulledAt === undefined ? undefined : Math.max(0, file.pulledAt - LOOKBACK);
    const wraps = await fetchAll(pool, targets, { kinds: [1059], '#p': [inbox], ...(since === undefined ? {} : { since }) }, secret);
    const reports = wraps.map((w) => openReport(w, secret)).filter((r): r is ReceivedReport => !!r);
    file.tickets = addTickets(file.tickets, reports, at);
    file.pulledAt = at;
    writeTickets(path, file);
  } finally {
    pool.destroy();
  }
  return file.tickets.filter((t) => t.status === 'open').sort((a, b) => a.dueAt - b.dueAt);
}

/** One line per ticket: what was reported and when it is due, without any reported text. */
export function summary(t: Ticket, at = now()): string {
  const left = t.dueAt - at;
  const due = left < 0 ? 'OVERDUE' : `${Math.floor(left / 3600)}h left`;
  const what = t.target.event ? `event ${t.target.event.id}` : t.target.messages ? `${t.target.messages.length} messages` : 'account';
  return `${t.id.slice(0, 12)}  due ${new Date(t.dueAt * 1000).toISOString()} (${due})  ${t.reason}  ${what} from ${npubEncode(t.target.pubkey)}`;
}

/** Runs one command and returns what it prints. */
export async function run(args: string[], env: Record<string, string | undefined> = process.env, at = now()): Promise<string> {
  const [command, path, ...rest] = args;
  if (command === 'keygen' && path && !rest.length) {
    const secret = generateSecretKey();
    // `wx` never overwrites a key that already exists; only the owner can read the file.
    writeFileSync(path, `${JSON.stringify({ nostrKey: bytesToHex(secret) })}\n`, { flag: 'wx', mode: 0o600 });
    const pubkey = getPublicKey(secret);
    return `VITE_REPORT_INBOX=${pubkey}\n${npubEncode(pubkey)}`;
  }
  if (command === 'pull' && path) {
    const relays = rest.flatMap((a, i) => (rest[i - 1] === '--relay' ? [a] : []));
    const open = await pull(path, readKey(rest, env), relays, at);
    return open.length ? open.map((t) => summary(t, at)).join('\n') : 'no open tickets';
  }
  if (command === 'close' && path && rest.length === 1 && rest[0].length >= 8) {
    const file = readTickets(path);
    const matches = file.tickets.filter((t) => t.id.startsWith(rest[0]));
    if (matches.length !== 1) throw new Error(matches.length ? 'more than one ticket starts with that id' : 'no ticket has that id');
    Object.assign(matches[0], { status: 'closed', closedAt: at });
    writeTickets(path, file);
    return `closed ${matches[0].id}`;
  }
  throw new Error('usage: keygen <key-file> | pull <tickets.json> [--key <key-file>] [--relay <url>]... | close <tickets.json> <ticket id>');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (out) => process.stdout.write(`${out}\n`),
    (e) => {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
