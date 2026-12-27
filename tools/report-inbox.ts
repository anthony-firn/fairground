/**
 * The moderators' report inbox. Reads the reports the app gift-wraps to the moderators' keys (src/reports.ts) from
 * their relays, and keeps each as a ticket due 48 hours after it arrived, in a local file only its owner can read.
 * Reports of child sexual abuse and of intimate images shared without consent arrive only here: they are never public.
 *
 *   node tools/report-inbox.ts keygen <key-file> --relay wss://... [--relay ...]   # once: prints the settings to build the app with
 *   node tools/report-inbox.ts pull <tickets.json> --key <key-file> [--relay wss://...]... [--members-relay wss://...]...
 *   node tools/report-inbox.ts close <tickets.json> <ticket id>
 *
 * `FAIRGROUND_REPORT_KEY="$(cat <key-file>)"` can stand in for `--key`. The key file holds the Nostr key, the X-Wing
 * seed and the relays given at keygen; the app is built with their public halves and those relays, and sends reports
 * nowhere else. `pull` reads those relays (or the `--relay` ones), and looks up which reporters are Fairground members
 * on the default relays (or the `--members-relay` ones). Open tickets list members' reports first, then by due time,
 * at most 10 open per reporter. The printed summary names the reason and what was reported, never its text; the ticket
 * file holds the full reports, so keep it as private as the key. Reports are post-quantum gift wraps, which other
 * Nostr apps can't open.
 */
import { constants, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { base64 } from '@scure/base';
import { npubEncode } from 'nostr-tools/nip19';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import WebSocket from 'ws';
import { DEFAULT_RELAYS } from '../src/defaults.ts';
import { KIND } from '../src/kinds.ts';
import { membersFrom } from '../src/network.ts';
import { addTickets, OPEN_PER_REPORTER, reportRelays, type InboxKeys, type ReceivedReport, type Ticket } from '../src/reports.ts';
import { openReport } from '../src/reportwrap.ts';
import { now, printable } from '../src/tags.ts';

// Node's built-in WebSocket recurses endlessly in nostr-tools' error handling when a relay is unreachable.
useWebSocketImplementation(WebSocket);

interface TicketFile {
  /** When the last pull started. */
  pulledAt?: number;
  tickets: Ticket[];
}

interface KeyFile {
  nostrKey: string;
  kemSeed: string;
  relays: string[];
}

/** Gift wraps are dated up to two days early (NIP-59), so each pull looks back three days past the last one. */
const LOOKBACK = 3 * 86_400;
const HEX64 = /^[0-9a-f]{64}$/;

const flagValues = (args: string[], flag: string) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));

function readKey(args: string[], env: Record<string, string | undefined>): InboxKeys & { relays: string[] } {
  const at = args.indexOf('--key');
  const raw = at >= 0 ? readFileSync(args[at + 1], 'utf8') : env.FAIRGROUND_REPORT_KEY;
  if (!raw) throw new Error('give the inbox key with --key <key-file> or FAIRGROUND_REPORT_KEY');
  let key: Partial<KeyFile>;
  try {
    key = JSON.parse(raw);
  } catch {
    throw new Error('the inbox key is not JSON');
  }
  if (!HEX64.test(key.nostrKey ?? '') || !HEX64.test(key.kemSeed ?? '')) throw new Error('the inbox key needs nostrKey and kemSeed');
  return { secret: hexToBytes(key.nostrKey!), kemSecret: hexToBytes(key.kemSeed!), relays: reportRelays((key.relays ?? []).join(',')) };
}

/** Opens a file for reading without following a symbolic link; undefined when there is none. */
function readNoLink(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new Error(`${path} is a symbolic link; give the ticket file itself`);
    throw e;
  }
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

const readTickets = (path: string): TicketFile => {
  const text = readNoLink(path);
  return text === undefined ? { tickets: [] } : JSON.parse(text);
};

/**
 * Writes the tickets to a new file with a random name, created exclusively (so never through a link or over a file
 * someone left there) and readable only by its owner, then renames it over the ticket file.
 */
function writeTickets(path: string, file: TicketFile) {
  let isLink = false;
  try {
    isLink = lstatSync(path).isSymbolicLink();
  } catch {
    // No ticket file yet.
  }
  if (isLink) throw new Error(`${path} is a symbolic link; give the ticket file itself`);
  const tmp = `${path}.${bytesToHex(randomBytes(8))}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 1)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Every event matching the filter on these relays, signing in (NIP-42) with the inbox key where a relay asks. */
function fetchAll(pool: SimplePool, relays: string[], filter: Parameters<SimplePool['subscribeEose']>[1], secret?: Uint8Array): Promise<Event[]> {
  const found = new Map<string, Event>();
  return new Promise((resolve) => {
    pool.subscribeEose(relays, filter, {
      maxWait: 8000,
      onevent: (ev) => found.set(ev.id, ev),
      ...(secret ? { onauth: async (template) => finalizeEvent(template, secret) } : {}),
      onclose: () => resolve([...found.values()]),
    });
  });
}

/** Open tickets in the order to handle them: members' reports first, then soonest due. */
const inOrder = (tickets: Ticket[]) =>
  tickets.filter((t) => t.status === 'open').sort((a, b) => Number(a.member === false) - Number(b.member === false) || a.dueAt - b.dueAt);

/**
 * Adds a ticket for each new report on the inbox relays, and returns the tickets that are still open, in order.
 * `memberRelays` are where reporters' Fairground key bindings are looked up.
 */
export async function pull(path: string, keys: InboxKeys, relays: string[], at = now(), memberRelays: string[] = DEFAULT_RELAYS): Promise<Ticket[]> {
  if (!relays.length) throw new Error('no inbox relays: give --relay, or keep the ones from keygen in the key file');
  const file = readTickets(path);
  const inbox = getPublicKey(keys.secret);
  const pool = new SimplePool();
  try {
    const since = file.pulledAt === undefined ? undefined : Math.max(0, file.pulledAt - LOOKBACK);
    const wraps = await fetchAll(pool, relays, { kinds: [1059], '#p': [inbox], ...(since === undefined ? {} : { since }) }, keys.secret);
    const known = new Set(file.tickets.map((t) => t.id));
    const reports = wraps.map((w) => openReport(w, keys)).filter((r): r is ReceivedReport => !!r && !known.has(r.id));
    const senders = [...new Set(reports.map((r) => r.from))];
    const bindings = senders.length ? await fetchAll(pool, memberRelays, { kinds: [KIND.pqBinding], authors: senders }) : [];
    file.tickets = addTickets(file.tickets, reports, at, membersFrom(bindings));
    file.pulledAt = at;
    writeTickets(path, file);
  } finally {
    pool.destroy();
  }
  return inOrder(file.tickets);
}

/** One line per ticket: what was reported and when it is due, without any reported text. */
export function summary(t: Ticket, at = now()): string {
  const left = t.dueAt - at;
  const due = left < 0 ? 'OVERDUE' : `${Math.floor(left / 3600)}h left`;
  const what = t.target.event ? `event ${t.target.event.id}` : t.target.messages ? `${t.target.messages.length} messages` : 'account';
  const from = t.member === false ? '  (reporter is not a Fairground member)' : '';
  return `${t.id.slice(0, 12)}  due ${new Date(t.dueAt * 1000).toISOString()} (${due})  ${t.reason}  ${what} from ${npubEncode(t.target.pubkey)}${from}`;
}

async function command(args: string[], env: Record<string, string | undefined>, at: number): Promise<string> {
  const [name, path, ...rest] = args;
  if (name === 'keygen' && path && !path.startsWith('--')) {
    const relays = reportRelays(flagValues(rest, '--relay').join(','));
    if (!relays.length || rest.length !== relays.length * 2) throw new Error('give the inbox relays: keygen <key-file> --relay wss://... [--relay ...]');
    const secret = generateSecretKey();
    const kemSeed = randomBytes(32);
    // `wx` never overwrites a key that already exists; only the owner can read the file.
    writeFileSync(path, `${JSON.stringify({ nostrKey: bytesToHex(secret), kemSeed: bytesToHex(kemSeed), relays })}\n`, { flag: 'wx', mode: 0o600 });
    const pubkey = getPublicKey(secret);
    const kem = base64.encode(ml_kem768_x25519.keygen(kemSeed).publicKey);
    return [`VITE_REPORT_INBOX=${pubkey}`, `VITE_REPORT_INBOX_KEM=${kem}`, `VITE_REPORT_RELAYS=${relays.join(',')}`, npubEncode(pubkey)].join('\n');
  }
  if (name === 'pull' && path) {
    const key = readKey(rest, env);
    const given = reportRelays(flagValues(rest, '--relay').join(','));
    const members = reportRelays(flagValues(rest, '--members-relay').join(','));
    const open = await pull(path, key, given.length ? given : key.relays, at, members.length ? members : DEFAULT_RELAYS);
    const full = [...new Set(open.map((t) => t.from))].filter((f) => open.filter((t) => t.from === f).length >= OPEN_PER_REPORTER);
    const note = full.length ? [`${full.length} reporter(s) have ${OPEN_PER_REPORTER} open tickets; their further reports wait until some are closed`] : [];
    return open.length ? [...open.map((t) => summary(t, at)), ...note].join('\n') : 'no open tickets';
  }
  if (name === 'close' && path && rest.length === 1 && rest[0].length >= 8) {
    const file = readTickets(path);
    const matches = file.tickets.filter((t) => t.id.startsWith(rest[0]));
    if (matches.length !== 1) throw new Error(matches.length ? 'more than one ticket starts with that id' : 'no ticket has that id');
    Object.assign(matches[0], { status: 'closed', closedAt: at });
    writeTickets(path, file);
    return `closed ${matches[0].id}`;
  }
  throw new Error('usage: keygen <key-file> --relay <url>... | pull <tickets.json> [--key <key-file>] [--relay <url>]... [--members-relay <url>]... | close <tickets.json> <ticket id>');
}

/** Runs one command and returns what it prints, without control characters that could rewrite the terminal. */
export async function run(args: string[], env: Record<string, string | undefined> = process.env, at = now()): Promise<string> {
  return printable(await command(args, env, at));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (out) => process.stdout.write(`${out}\n`),
    (e) => {
      process.stderr.write(`${printable(e instanceof Error ? e.message : String(e))}\n`);
      process.exit(1);
    },
  );
}
