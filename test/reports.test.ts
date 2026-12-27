import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { base64 } from '@scure/base';
import { npubEncode } from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import {
  addTickets, inboxKem, inboxKey, KEM_SIZES, messageRumor, OPEN_PER_REPORTER, parseReport, PRIVATE_ONLY, REPORT_REASONS, REPORT_SKEW, reportRelays,
  reportRoute, TICKET_HOURS, type InboxKeys, type PrivateReport, type ReportInbox, type Ticket,
} from '../src/reports.ts';
import { openReport, REPORT_KEM, wrapForInbox, wrapReport } from '../src/reportwrap.ts';
import { startDevRelay } from '../tools/dev-relay.ts';
import { run as inboxTool } from '../tools/report-inbox.ts';
import { actor } from './helpers.ts';

const T0 = 1_790_000_000;
const kemSeed = generateSecretKey();
const keys: InboxKeys = { secret: generateSecretKey(), kemSecret: kemSeed };
const inbox: ReportInbox = { pubkey: getPublicKey(keys.secret), kem: ml_kem768_x25519.keygen(kemSeed).publicKey };
const reporter = actor();
const offender = actor();
const post = { id: 'ab'.repeat(32), kind: 1 };
const csam: PrivateReport = { type: 'fairground/report', reason: 'csam', target: { pubkey: offender.pubkey, event: post } };
const kemTag = (wrap: Event) => wrap.tags.find((t) => t[0] === 'kem')!;
/** The wrap re-signed by its one-time key with other tags, as someone holding that key could. */
const retagged = (wrap: Event, once: Uint8Array, tags: string[][]) => finalizeEvent({ kind: wrap.kind, created_at: wrap.created_at, tags, content: wrap.content }, once);

test('a report reaches only the moderators: relays can read neither what was reported nor who signed it', () => {
  const wrap = wrapReport(csam, reporter.nostrKey, inbox, T0);
  assert.equal(wrap.kind, 1059);
  assert.deepEqual(wrap.tags.map((t) => t.slice(0, 2)), [['p', inbox.pubkey], ['kem', REPORT_KEM]], 'relays see only that someone sent the moderators something');
  assert.notEqual(wrap.pubkey, reporter.pubkey);
  for (const text of ['csam', post.id, offender.pubkey, reporter.pubkey]) assert.ok(!JSON.stringify(wrap).includes(text), `the wrap does not show ${text}`);

  const opened = openReport(wrap, keys);
  assert.deepEqual(opened?.report, csam);
  assert.equal(opened?.from, reporter.pubkey, 'the moderators can answer the reporter');
  assert.equal(opened?.at, T0);
  assert.equal(openReport(wrap, { ...keys, secret: generateSecretKey() }), undefined, 'no other Nostr key opens it');
  const forwarded = wrapForInbox(messageRumor(offender.pubkey, 'Report', csam), reporter.nostrKey, inbox);
  assert.equal(openReport(forwarded, keys), undefined, 'a report addressed to someone else, wrapped for the inbox, is not one');
  // A private message that is not a report, or a report with junk in it, makes no ticket.
  assert.equal(openReport(wrapForInbox(messageRumor(inbox.pubkey, 'hello'), reporter.nostrKey, inbox), keys), undefined);
  assert.equal(openReport(wrapForInbox(messageRumor(inbox.pubkey, 'x', { ...csam, reason: 'nope' }), reporter.nostrKey, inbox), keys), undefined);
});

test('the gift wrap is post-quantum: it opens only with the X-Wing key, its ciphertext is bound in, and classical wraps are refused', () => {
  const once = generateSecretKey();
  const wrap = wrapForInbox(messageRumor(inbox.pubkey, 'r', csam, T0), reporter.nostrKey, inbox, once);
  assert.equal(base64.decode(kemTag(wrap)[2]).length, KEM_SIZES.cipherText);
  assert.deepEqual(openReport(wrap, keys)?.report, csam, 'round trip');
  assert.equal(openReport(wrap, { ...keys, kemSecret: generateSecretKey() }), undefined, 'the right Nostr key with the wrong X-Wing key opens nothing');

  // Whoever holds the one-time key can re-sign the wrap; changing the ciphertext still breaks the conversation key.
  const p = ['p', inbox.pubkey];
  const other = base64.encode(ml_kem768_x25519.encapsulate(inbox.kem).cipherText);
  assert.equal(openReport(retagged(wrap, once, [p, ['kem', REPORT_KEM, other]]), keys), undefined, 'another valid ciphertext');
  const flipped = base64.decode(kemTag(wrap)[2]);
  flipped[0] ^= 1;
  assert.equal(openReport(retagged(wrap, once, [p, ['kem', REPORT_KEM, base64.encode(flipped)]]), keys), undefined, 'an altered ciphertext');
  assert.equal(openReport(retagged(wrap, once, [p, ['kem', REPORT_KEM, kemTag(wrap)[2].slice(8)]]), keys), undefined, 'a short ciphertext');
  assert.equal(openReport(retagged(wrap, once, [p]), keys), undefined, 'a missing ciphertext');
  assert.equal(openReport(retagged(wrap, once, [p, kemTag(wrap), kemTag(wrap)]), keys), undefined, 'two kem tags');
  assert.equal(openReport(retagged(wrap, once, [p, ['kem', 'ml-kem-512', kemTag(wrap)[2]]]), keys), undefined, 'another algorithm');
  assert.deepEqual(openReport(retagged(wrap, once, [p, kemTag(wrap)]), keys)?.report, csam, 're-signed unchanged, it still opens');
  assert.equal(openReport({ ...wrap, tags: [p] }, keys), undefined, 'a tag removed without re-signing fails the signature');

  const classical = nip59.wrapEvent(messageRumor(inbox.pubkey, 'r', csam, T0), reporter.nostrKey, inbox.pubkey);
  assert.equal(openReport(classical, keys), undefined, 'a plain NIP-59 wrap, on the classical key alone, is refused');
});

test('child abuse and intimate-image reports are never public; other reports stay public as before', () => {
  assert.deepEqual([...PRIVATE_ONLY].sort(), ['csam', 'ncii']);
  for (const reason of REPORT_REASONS) {
    assert.deepEqual(reportRoute(reason, true), { private: true, public: !PRIVATE_ONLY.has(reason) }, reason);
    assert.equal(reportRoute(reason, false).private, false, 'private reports are off without the moderators\' key');
  }
  assert.deepEqual(reportRoute('csam', false), { private: false, public: false });
  assert.deepEqual(reportRoute('spam', false), { private: false, public: true }, 'with the feature off, reports are public as today');
  assert.equal(inboxKey(undefined), undefined, 'off by default');
  assert.equal(inboxKey(''), undefined);
  assert.equal(inboxKey('not a key'), undefined);
  assert.equal(inboxKey(inbox.pubkey), inbox.pubkey);
  assert.equal(inboxKey(npubEncode(inbox.pubkey)), inbox.pubkey);
  assert.equal(inboxKem(undefined), undefined);
  assert.equal(inboxKem(base64.encode(inbox.kem.slice(1))), undefined, 'a key of the wrong size');
  assert.deepEqual(inboxKem(base64.encode(inbox.kem)), inbox.kem);
  assert.deepEqual(reportRelays(undefined), []);
  assert.deepEqual(reportRelays('wss://a.test, http://b.test ws://c.test,ws://localhost:7777 wss://a.test'), ['wss://a.test', 'ws://localhost:7777'], 'wss:, or ws: on this machine');
});

test('reports are checked and copied without anything extra; message reports carry only what the reporter sends', () => {
  const messages = { type: 'fairground/report', reason: 'ncii', target: { pubkey: offender.pubkey, messages: [{ text: 'a link', at: T0 }] }, note: 'my photo' };
  assert.deepEqual(parseReport({ ...messages, extra: 'x', target: { ...messages.target, extra: 1 } }), messages);
  assert.equal(parseReport({ ...csam, reason: 'other-reason' }), undefined);
  assert.equal(parseReport({ ...csam, target: { pubkey: 'npub1x' } }), undefined);
  assert.equal(parseReport({ ...csam, target: { ...csam.target, event: { id: 'short', kind: 1 } } }), undefined);
  assert.equal(parseReport({ ...messages, target: { ...messages.target, messages: Array(11).fill({ text: 'x', at: T0 }) } }), undefined);
  assert.equal(parseReport({ ...messages, note: 'x'.repeat(2001) }), undefined);
});

test('each report becomes one ticket, due 48 hours after it was sent, which can be no earlier than three days before the inbox saw it', () => {
  const one = openReport(wrapReport(csam, reporter.nostrKey, inbox, T0), keys)!;
  let tickets: Ticket[] = addTickets([], [one], T0 + 600);
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].receivedAt, T0, 'the clock starts when the reporter sent it, if the inbox saw it later');
  assert.equal(tickets[0].dueAt, T0 + TICKET_HOURS * 3600);
  assert.equal(tickets[0].status, 'open');
  tickets = addTickets(tickets, [one], T0 + 7200);
  assert.equal(tickets.length, 1, 'the same report fetched again is the same ticket');
  const ahead = openReport(wrapReport(csam, reporter.nostrKey, inbox, T0 + 99_999), keys)!;
  assert.equal(addTickets([], [ahead], T0).at(0)?.receivedAt, T0, 'a reporter clock running ahead cannot push the due time back');
  // Reviewer finding: a report dated 1970 was due in 1970 and sorted ahead of every real one.
  const backdated = openReport(wrapReport(csam, generateSecretKey(), inbox, 0), keys)!;
  assert.equal(addTickets([], [backdated], T0)[0].receivedAt, T0 - REPORT_SKEW, 'a backdated report is kept within three days');

  // One reporter gets at most OPEN_PER_REPORTER open tickets; the rest wait until some are closed.
  const spammer = generateSecretKey();
  const flood = Array.from({ length: 25 }, (_, i) => openReport(wrapReport({ ...csam, note: `n${i}` }, spammer, inbox, T0 + i), keys)!);
  const capped = addTickets(addTickets([], [one], T0), flood, T0 + 60, new Set([reporter.pubkey]));
  assert.equal(capped.length, 1 + OPEN_PER_REPORTER);
  assert.ok(capped.slice(1).every((t) => t.member === false), 'tickets from a key with no Fairground binding say so');
  capped.slice(1, 4).forEach((t) => Object.assign(t, { status: 'closed' }));
  assert.equal(addTickets(capped, flood, T0 + 120).length, 1 + OPEN_PER_REPORTER + 3, 'closing tickets makes room for the waiting reports');
});

test('the inbox tool pulls reports from its own relays into tickets, members first, prints no reported text, and closes tickets', async () => {
  const relay = await startDevRelay(7804);
  const dir = mkdtempSync(path.join(tmpdir(), 'fg-inbox-'));
  try {
    const keyFile = path.join(dir, 'inbox.json');
    const printed = await inboxTool(['keygen', keyFile, '--relay', relay.url]);
    const lines = printed.split('\n');
    assert.match(lines[0], /^VITE_REPORT_INBOX=[0-9a-f]{64}$/);
    assert.match(lines[1], /^VITE_REPORT_INBOX_KEM=[A-Za-z0-9+/]+=*$/);
    assert.equal(lines[2], `VITE_REPORT_RELAYS=${relay.url}`);
    assert.match(lines[3], /^npub1/);
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    await assert.rejects(inboxTool(['keygen', keyFile, '--relay', relay.url]), /EEXIST/);
    await assert.rejects(inboxTool(['keygen', path.join(dir, 'other.json')]), /give the inbox relays/);
    const built: ReportInbox = { pubkey: inboxKey(lines[0].split('=')[1])!, kem: inboxKem(lines[1].slice('VITE_REPORT_INBOX_KEM='.length))! };

    const ncii: PrivateReport = { type: 'fairground/report', reason: 'ncii', target: { pubkey: offender.pubkey, messages: [{ text: 'secret-photo-link', at: T0 }] } };
    const outsider = generateSecretKey();
    relay.events.push(
      reporter.binding,
      wrapReport(ncii, reporter.nostrKey, built, T0),
      wrapReport(csam, reporter.nostrKey, inbox, T0),
      wrapReport({ ...csam, note: '\u001b]0;pwned\u0007' }, outsider, built, 0),
    );
    const tickets = path.join(dir, 'tickets.json');
    const env = { FAIRGROUND_REPORT_KEY: readFileSync(keyFile, 'utf8') };
    const pull = (at: number) => inboxTool(['pull', tickets, '--members-relay', relay.url], env, at);
    const out = await pull(T0 + 3600);
    const [first, second, ...rest] = out.split('\n');
    assert.match(first, /^[0-9a-f]{12} {2}due .+ \(47h left\) {2}ncii {2}1 messages from npub1\S+$/, 'a member\'s report comes first');
    assert.match(second, /OVERDUE\) {2}csam {2}event .+\(reporter is not a Fairground member\)$/, 'a backdated report from outside the app is flagged and sorted after');
    assert.equal(rest.length, 0, 'a wrap for another inbox is not this one\'s');
    assert.ok(!out.includes('secret-photo-link') && !out.includes('\u001b'), 'the summary never prints what was reported');
    assert.equal(statSync(tickets).mode & 0o777, 0o600, 'only the operator can read the tickets');
    const file = JSON.parse(readFileSync(tickets, 'utf8')) as { tickets: Ticket[]; pulledAt: number };
    assert.equal(file.tickets.length, 2);
    assert.equal(file.tickets.find((t) => t.reason === 'ncii')?.dueAt, T0 + 48 * 3600);
    assert.equal(file.pulledAt, T0 + 3600);

    await pull(T0 + 7200);
    assert.equal((JSON.parse(readFileSync(tickets, 'utf8')) as { tickets: Ticket[] }).tickets.length, 2, 'pulling again adds nothing twice');
    for (const t of file.tickets) await inboxTool(['close', tickets, t.id.slice(0, 12)], env, T0 + 7300);
    assert.equal(await pull(T0 + 7400), 'no open tickets');
    await assert.rejects(inboxTool(['pull', tickets, '--relay', relay.url], {}), /FAIRGROUND_REPORT_KEY/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary files are left behind');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await relay.close();
  }
});

test('the ticket file is never written through a file or link someone left beside it (reviewer finding)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fg-inbox-'));
  try {
    const t = { id: 'ab'.repeat(32), from: 'cd'.repeat(32), reason: 'csam', target: { pubkey: 'ef'.repeat(32), messages: [{ text: 'SENSITIVE', at: T0 }] }, receivedAt: T0, dueAt: T0 + 48 * 3600, status: 'open' };
    const tickets = path.join(dir, 'tickets.json');
    writeFileSync(tickets, JSON.stringify({ tickets: [t] }), { mode: 0o600 });
    writeFileSync(`${tickets}.tmp`, '', { mode: 0o644 });
    chmodSync(`${tickets}.tmp`, 0o644);
    await inboxTool(['close', tickets, t.id.slice(0, 12)], {}, T0 + 10);
    assert.equal(statSync(tickets).mode & 0o777, 0o600, 'a world-readable file left at <path>.tmp does not lend its permissions');
    assert.equal(readFileSync(`${tickets}.tmp`, 'utf8'), '');

    const leak = path.join(dir, 'readable-by-others.txt');
    writeFileSync(leak, '', { mode: 0o644 });
    const t2 = path.join(dir, 't2.json');
    writeFileSync(t2, JSON.stringify({ tickets: [t] }), { mode: 0o600 });
    symlinkSync(leak, `${t2}.tmp`);
    await inboxTool(['close', t2, t.id.slice(0, 12)], {}, T0 + 10);
    assert.equal(readFileSync(leak, 'utf8'), '', 'a link left at <path>.tmp is not written through');

    const linked = path.join(dir, 'linked.json');
    symlinkSync(t2, linked);
    await assert.rejects(inboxTool(['close', linked, t.id.slice(0, 12)], {}, T0 + 10), /symbolic link/, 'a ticket file that is a link is refused');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
